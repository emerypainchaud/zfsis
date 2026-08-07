// Ported from pigeon (internal, gitlab.pitchblackcompany.com/operations/infrastructure/pigeon) core/ui/src/lib/util/sequence.js — internal-use license.
//
// VFX frame-sequence collapsing (spec-05 §D3).
//
// A shot directory holds thousands of numbered frames; listing them one row per
// file is unreadable. This collapses each frame run into ONE row —
// `sh0470.[1001-1150].exr` with a count — that can be expanded to the
// individual frames, and whose selection means "the whole run".
//
// PURE, like util/miller-nav.js: the grouping rules are where the bugs live
// (padding, gaps, prefixes that end in digits), and the repo's vitest setup can
// only reach plain modules. The views own rendering + selection.
//
// GAPS ARE A FEATURE, NOT AN EDGE CASE. Missing frames are the single thing a
// VFX artist scans a sequence for, so a run reports `missing` explicitly rather
// than silently presenting 148 files as `[1001-1150]`.

/** The minimum an entry needs for collapsing; real rows carry more. */
export interface SeqEntry {
    name: string
    isDir?: boolean
    size?: number
    modTime?: string | number | null
    /** set on frames emitted under an expanded run row */
    runKey?: string
    [key: string]: unknown
}

/** A collapsed frame-run display row. */
export interface RunRow {
    isRun: true
    isDir: false
    key: string
    name: string
    count: number
    lo: number
    hi: number
    pad: number
    prefix: string
    ext: string
    missing: number
    size: number
    modTime: number
    frames: SeqEntry[]
}

/** Whatever `collapseSequences` puts in the list: a run row or a passed-through entry. */
export type DisplayRow = RunRow | SeqEntry

export interface ParsedFrame {
    prefix: string
    digits: string
    ext: string
    frame: number
    pad: number
}

// A frame name is `<prefix><digits><ext>` where the prefix must end in a
// NON-digit — otherwise the split of `shot001.1001.exr` is ambiguous. The
// extension is required: `render.1001` (no ext) is not treated as a frame,
// because in practice VFX frames always carry one and requiring it avoids
// collapsing arbitrary numbered files.
const FRAME_RE = /^(.*[^0-9])([0-9]+)(\.[A-Za-z0-9]+)$/

// Two frames already read as a run in VFX (a 2-frame plate is a sequence), and
// the row stays expandable either way.
export const MIN_RUN = 2

/** Split a filename into its sequence parts, or null if it isn't a frame. */
export function parseFrame(name: string): ParsedFrame | null {
    const m = FRAME_RE.exec(name)
    if (!m) return null
    const [, prefix, digits, ext] = m
    return { prefix, digits, ext, frame: parseInt(digits, 10), pad: digits.length }
}

// Same prefix, same extension AND same zero-padding width. Padding is part of
// the identity by VFX convention: `a.1.exr` and `a.0001.exr` are two different
// sequences, and merging them would render a nonsense range.
// `/` is the separator because it cannot appear in a filename component, so no
// prefix/pad/ext combination can collide with another.
function runKey(p: ParsedFrame): string { return `${p.prefix}/${p.pad}/${p.ext}` }

/** `sh0470.` + 1001..1150 + `.exr` → `sh0470.[1001-1150].exr` */
export function runLabel(prefix: string, lo: number, hi: number, pad: number, ext: string): string {
    const f = (n: number) => String(n).padStart(pad, '0')
    return `${prefix}[${f(lo)}-${f(hi)}]${ext}`
}

/** True when a display row is a collapsed run (TS narrowing helper). */
export function isRunRow(row: DisplayRow | null | undefined): row is RunRow {
    return !!row && (row as RunRow).isRun === true
}

/**
 * Collapse frame runs in an already-filtered/sorted entry list.
 *
 * @param entries  the rows the view would otherwise render
 * @param expanded a Set of run keys the user has expanded
 * @returns rows in display order. A run row is
 *   {isRun:true, key, name, count, size, modTime, frames[], lo, hi, pad, missing, isDir:false}
 *   and, when expanded, is followed by its frames (each carrying runKey).
 *   Directories and non-frame files pass through untouched.
 */
export function collapseSequences(entries: SeqEntry[] = [], expanded: Set<string> = new Set()): DisplayRow[] {
    // Bucket candidates by run key, preserving first-appearance order so the
    // caller's sort still drives where each run lands.
    const buckets = new Map<string, Array<{ entry: SeqEntry; parsed: ParsedFrame }>>()
    const order: string[] = []
    for (const e of entries) {
        if (e.isDir) continue
        const p = parseFrame(e.name)
        if (!p) continue
        const k = runKey(p)
        if (!buckets.has(k)) { buckets.set(k, []); order.push(k) }
        buckets.get(k)!.push({ entry: e, parsed: p })
    }
    // Only buckets that actually reach MIN_RUN collapse; a lone `a.1001.exr`
    // must render as its plain self, not a 1-frame "run".
    const runs = new Map<string, Array<{ entry: SeqEntry; parsed: ParsedFrame }>>()
    for (const k of order) {
        const members = buckets.get(k)!
        if (members.length < MIN_RUN) continue
        runs.set(k, members)
    }
    if (!runs.size) return [...entries]

    const memberOf = new Map<string, string>()   // entry name → run key
    for (const [k, members] of runs) for (const m of members) memberOf.set(m.entry.name, k)

    const out: DisplayRow[] = []
    const emitted = new Set<string>()
    for (const e of entries) {
        const k = memberOf.get(e.name)
        if (k === undefined) { out.push(e); continue }         // dir or non-frame
        if (emitted.has(k)) continue                           // its run already went out
        emitted.add(k)

        const members = runs.get(k)!
        const frames = members.map(m => m.parsed.frame).sort((a, b) => a - b)
        const lo = frames[0], hi = frames[frames.length - 1]
        const { prefix, pad, ext } = members[0].parsed
        // Distinct frame numbers, so a duplicate-numbered file can't make
        // `missing` go negative.
        const distinct = new Set(frames).size
        const run: RunRow = {
            isRun: true,
            isDir: false,
            key: k,
            name: runLabel(prefix, lo, hi, pad, ext),
            count: members.length,
            lo, hi, pad, prefix, ext,
            missing: Math.max(0, (hi - lo + 1) - distinct),
            size: members.reduce((s, m) => s + (m.entry.size || 0), 0),
            modTime: members.reduce((t, m) => {
                const v = m.entry.modTime ? new Date(m.entry.modTime).getTime() : 0
                return v > t ? v : t
            }, 0),
            // Sorted by frame number — the order an artist expects on expand,
            // regardless of how the caller sorted the flat list.
            frames: members
                .slice()
                .sort((a, b) => a.parsed.frame - b.parsed.frame)
                .map(m => ({ ...m.entry, runKey: k })),
        }
        out.push(run)
        if (expanded.has(k)) out.push(...run.frames)
    }
    return out
}

/** Every real entry a display row stands for — one item, or a run's frames. */
export function rowEntries(row: DisplayRow | null | undefined): Array<SeqEntry | null | undefined> {
    return isRunRow(row) ? row.frames : [row as SeqEntry | null | undefined]
}

/** How many real files the display rows represent (runs count as their frames). */
export function realCount(rows: DisplayRow[] = []): number {
    return rows.reduce((n, r) => n + (isRunRow(r) ? r.count : 1), 0)
}
