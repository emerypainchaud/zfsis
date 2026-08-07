// Ported from pigeon (internal, gitlab.pitchblackcompany.com/operations/infrastructure/pigeon) core/ui/src/lib/util/jobs-progress.js — internal-use license.
//
// Jobs: the progress + retention grammar (Goal #378, Chunk B2).
//
// The DECIDING half of the jobs surface, split out of the components for the
// same reason util/wb-keys.js and util/selection.js were: the repo's vitest has
// no component harness, so a rule that lives inside a component file cannot be
// asserted — and "the bar tells the truth" is exactly the kind of rule that
// rots quietly.
//
// The bug class this replaces (the old JobsDock):
//   • `if (!j.files_total) return j.state === 'running' ? 20 : 100` — a running
//     job with no denominator was PINNED at 20%. A number nobody measured.
//   • `style="width:{XPCT[p] ?? 100}%"` — every phase not in the table (which is
//     to say `inbox` and `partial`, the two states that mean *a human still has
//     to do something*) rendered a FULL teal bar. The most misleading pixel in
//     the product: work that stopped for you looked finished.
//
// So the model here has no default. Every row resolves to exactly one MODE, and
// two of those modes deliberately carry no percentage at all:
//
//   bytes / files / live  determinate — a real numerator over a real denominator
//   indeterminate         running, but nothing to divide by → animate, never guess
//   needs-you             stopped FOR A PERSON → never a bar
//   done / failed / cancelled  terminal
//
// The rows are normalized from the feed into ONE shape so the strip, the drawer
// and the status-bar count are three views of one list rather than three counts
// that can disagree — the duplication both mock reviews flagged.
//
// ZFSIS ADAPTATION: pigeon also normalized CROSS-SITE TRANSFERS here
// (`transferProgress` / `normalizeTransfer`, over site codes, mscp percentages,
// inbox parcels and landing locations). ZFSIS has one machine and no transfer
// ledger, so that half is not ported. The `needs-you` MODE is kept — it is the
// slot a job that stopped for a person (an unresolved conflict) lands in, and
// `inStrip`/`stripSummary` still honor it.

/** Done jobs stay visible in the ambient strip this long, then it clears. */
export const DONE_STRIP_MS = 10 * 60 * 1000
/** The drawer keeps this much history (the cutoff the old dock already used). */
export const HISTORY_MS = 24 * 60 * 60 * 1000

/** Phases where the work stopped and a PERSON has to act. Never a progress bar. */
export const NEEDS_YOU: Set<string> = new Set(['inbox', 'partial'])

/** Modes that carry a meaningful `pct` (i.e. something real was divided). */
export const DETERMINATE: Set<string> = new Set(['bytes', 'files', 'live', 'done'])

export type ProgressMode =
    | 'bytes' | 'files' | 'live'
    | 'indeterminate' | 'needs-you'
    | 'done' | 'failed' | 'cancelled'

export interface Progress {
    mode: ProgressMode
    /** null whenever nothing real was divided — NEVER a placeholder number. */
    pct: number | null
}

/** The raw fs-job record the feed serves (pigeon's snake_case field names). */
export interface FsJobFeed {
    job_id?: string
    verb?: string
    state?: string
    files_done?: number | string | null
    files_total?: number | string | null
    failed?: number | string | null
    bytes?: number | string | null
    bytes_total?: number | string | null
    actor?: string
    current?: string
    error?: string
    failures?: unknown[]
    started_at?: string | number | null
    finished_at?: string | number | null
}

/** The ONE row shape the strip, the drawer and the count chip all read. */
export interface JobRow {
    id: string
    jobId: string
    kind: string
    verb: string
    state: string
    live: boolean
    progress: Progress
    filesDone: number
    filesTotal: number
    failed: number
    bytes: number
    bytesTotal: number
    actor: string
    current: string
    error: string
    failures: unknown[]
    startedAt: number
    endedAt: number
    cancellable: boolean
    /** set when the row is waiting on a person rather than on the machine */
    needsYou?: boolean
}

export interface StripSummary {
    rows: JobRow[]
    running: number
    needsYou: number
    failed: number
    done: number
    pct: number | null
    meter: 'determinate' | 'indeterminate' | 'none'
    text: string
}

function num(v: unknown): number {
    const n = Number(v)
    return Number.isFinite(n) ? n : 0
}

function clampPct(v: number): number {
    if (!Number.isFinite(v)) return 0
    return Math.max(0, Math.min(100, v))
}

function ms(t: string | number | null | undefined): number {
    if (!t) return 0
    const v = new Date(t).getTime()
    return Number.isFinite(v) ? v : 0
}

/**
 * Progress for one fs job (copy/move/delete).
 *
 * Denominator preference: BYTES first (`bytes_total`, the #374 field — the
 * single-big-file copy's only honest meter), then FILES, then nothing. A running
 * job with neither is `indeterminate`: the UI animates and states the phase, and
 * never invents the 20% the old dock did.
 */
export function fsJobProgress(j: FsJobFeed = {}): Progress {
    const state = j.state || 'running'
    if (state === 'failed') return { mode: 'failed', pct: null }
    if (state === 'cancelled') return { mode: 'cancelled', pct: null }
    if (state === 'done') return { mode: 'done', pct: 100 }

    const bytesTotal = num(j.bytes_total)
    if (bytesTotal > 0) return { mode: 'bytes', pct: clampPct((num(j.bytes) / bytesTotal) * 100) }

    const filesTotal = num(j.files_total)
    if (filesTotal > 0) return { mode: 'files', pct: clampPct((num(j.files_done) / filesTotal) * 100) }

    return { mode: 'indeterminate', pct: null }
}

/**
 * One fs job → the shared row shape.
 * Display labels are the component's job; this keeps the raw fields so the
 * module stays free of UI dependencies.
 */
export function normalizeFsJob(j: FsJobFeed = {}): JobRow {
    const progress = fsJobProgress(j)
    return {
        id: `fs:${j.job_id}`,
        jobId: j.job_id ?? '',
        kind: 'fs',
        verb: j.verb || 'copy',
        state: j.state || 'running',
        live: (j.state || 'running') === 'running',
        progress,
        filesDone: num(j.files_done),
        filesTotal: num(j.files_total),
        failed: num(j.failed),
        bytes: num(j.bytes),
        bytesTotal: num(j.bytes_total),
        actor: j.actor || '',
        current: j.current || '',
        // Goal #396: WHY it failed, not only how many. `error` is the
        // representative reason; `failures` is the per-file list. Both have to
        // be mapped here or they never reach the row the drawer renders.
        error: j.error || '',
        failures: Array.isArray(j.failures) ? j.failures : [],
        startedAt: ms(j.started_at),
        endedAt: ms(j.finished_at),
        // Cancel is cooperative and only meaningful while it runs.
        cancellable: (j.state || 'running') === 'running',
    }
}

/** Newest-first, live rows ahead of finished ones. */
export function sortRows(rows: JobRow[] = []): JobRow[] {
    return [...rows].sort((a, b) => {
        if (a.live !== b.live) return a.live ? -1 : 1
        return (b.startedAt || 0) - (a.startedAt || 0)
    })
}

/**
 * Ambient-strip retention: running always; finished for DONE_STRIP_MS, then the
 * strip clears (the drawer keeps them for a day). A row that never recorded an
 * end time but is no longer live falls back to its start time, so a missing
 * `finished_at` can't pin a finished job to the strip forever.
 */
export function inStrip(row: JobRow | null | undefined, now: number = Date.now(), window: number = DONE_STRIP_MS): boolean {
    if (!row) return false
    if (row.live) return true
    // needs-you is NOT "finished" — it is work waiting on a person, so it does not
    // age out the way a completed copy does. It stays up until the person deals
    // with it; the feed's own 24h horizon is what bounds it.
    if (row.progress?.mode === 'needs-you') return true
    const end = row.endedAt || row.startedAt || 0
    if (!end) return false
    return now - end <= window
}

/** Drawer retention: everything live, plus the last 24h. */
export function inHistory(row: JobRow | null | undefined, now: number = Date.now(), window: number = HISTORY_MS): boolean {
    if (!row) return false
    if (row.live) return true
    const end = row.endedAt || row.startedAt || 0
    if (!end) return false
    return now - end <= window
}

function plural(n: number, one: string, many: string): string { return `${n} ${n === 1 ? one : many}` }

/**
 * What the 25px strip says, and the one aggregate meter it draws.
 *
 * The meter averages the DETERMINATE live rows only — averaging a guess into a
 * real measurement is how an aggregate starts lying. When nothing live can be
 * measured the meter is `null` and the strip animates instead.
 */
export function stripSummary(rows: JobRow[] = [], now: number = Date.now()): StripSummary {
    const visible = rows.filter(r => inStrip(r, now))
    const live = visible.filter(r => r.live)
    const needsYou = visible.filter(r => r.progress?.mode === 'needs-you')
    const failed = visible.filter(r => r.progress?.mode === 'failed')
    const done = visible.filter(r => r.progress?.mode === 'done' || r.progress?.mode === 'cancelled')

    const measurable = live.filter(r => DETERMINATE.has(r.progress?.mode) && r.progress?.pct !== null)
    const pct = measurable.length
        ? clampPct(measurable.reduce((s, r) => s + (r.progress.pct as number), 0) / measurable.length)
        : null

    const parts: string[] = []
    if (live.length) parts.push(plural(live.length, 'job running', 'jobs running'))
    if (needsYou.length) parts.push(`${needsYou.length} needs you`)
    if (failed.length) parts.push(plural(failed.length, 'failed', 'failed'))
    if (!parts.length && done.length) parts.push(plural(done.length, 'job done', 'jobs done'))

    return {
        rows: visible,
        running: live.length,
        needsYou: needsYou.length,
        failed: failed.length,
        done: done.length,
        pct,
        // Determinate aggregate → a filled meter; live but unmeasurable → the
        // indeterminate sweep; nothing live → no meter at all.
        meter: pct !== null ? 'determinate' : (live.length ? 'indeterminate' : 'none'),
        text: parts.join(' · ') || 'No jobs',
    }
}
