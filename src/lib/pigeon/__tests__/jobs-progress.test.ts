import { describe, it, expect } from 'vitest'
import {
    DONE_STRIP_MS, HISTORY_MS, NEEDS_YOU,
    fsJobProgress, normalizeFsJob,
    sortRows, inStrip, inHistory, stripSummary,
    type JobRow,
} from '../jobs-progress'

// PORT NOTE: pigeon's suite also exercised `transferProgress`/`normalizeTransfer`
// (cross-site transfers). ZFSIS has no transfer ledger, so those are not ported —
// but the `needs-you` MODE is, and the rows that used to come from a transfer are
// built here directly so the retention + summary rules stay pinned.

const NOW = Date.parse('2026-07-28T12:00:00Z')
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()

/** A row that stopped for a PERSON (an unresolved conflict), not for the machine. */
const needsYouRow = (id: string, endedAgo: number): JobRow => ({
    ...normalizeFsJob({ job_id: id, state: 'partial', finished_at: iso(endedAgo) }),
    progress: { mode: 'needs-you', pct: null },
    needsYou: true,
})

describe('fsJobProgress', () => {
    it('prefers BYTES when bytes_total is present (the #374 field)', () => {
        // The single-big-file copy: one file, so a file-count bar is 0% for the
        // whole transfer and then 100%. Bytes is the only honest meter.
        const p = fsJobProgress({ state: 'running', files_total: 1, files_done: 0, bytes: 250, bytes_total: 1000 })
        expect(p).toEqual({ mode: 'bytes', pct: 25 })
    })

    it('falls back to FILE COUNT when bytes_total is absent (pre-#374 feed)', () => {
        const p = fsJobProgress({ state: 'running', files_total: 8, files_done: 2 })
        expect(p).toEqual({ mode: 'files', pct: 25 })
    })

    it('a running job with NO denominator is indeterminate — never the old 20% pin', () => {
        const p = fsJobProgress({ state: 'running' })
        expect(p.mode).toBe('indeterminate')
        expect(p.pct).toBeNull()
        expect(p.pct).not.toBe(20)
    })

    it('bytes_total of 0 does not divide by zero', () => {
        expect(fsJobProgress({ state: 'running', bytes: 40, bytes_total: 0 }).mode).toBe('indeterminate')
    })

    it('clamps an over-reported numerator to 100', () => {
        expect(fsJobProgress({ state: 'running', bytes: 5000, bytes_total: 1000 }).pct).toBe(100)
    })

    it('terminal states carry their own mode', () => {
        expect(fsJobProgress({ state: 'done' })).toEqual({ mode: 'done', pct: 100 })
        expect(fsJobProgress({ state: 'failed' })).toEqual({ mode: 'failed', pct: null })
        expect(fsJobProgress({ state: 'cancelled' })).toEqual({ mode: 'cancelled', pct: null })
    })
})

describe('needs-you — stopped FOR A PERSON, never a bar', () => {
    it('the phases that mean "your turn" are named, and carry no percentage', () => {
        for (const phase of ['inbox', 'partial']) {
            expect(NEEDS_YOU.has(phase)).toBe(true)
        }
        const row = needsYouRow('n', 1000)
        expect(row.progress.mode).toBe('needs-you')
        expect(row.progress.pct).toBeNull()
    })
})

describe('normalize', () => {
    it('an fs job becomes the shared row shape', () => {
        const r = normalizeFsJob({
            job_id: 'j1', verb: 'move', state: 'running', actor: 'nmarois',
            files_total: 10, files_done: 4,
            bytes: 100, bytes_total: 400, current: 'a.mov', started_at: iso(5000),
        })
        expect(r.id).toBe('fs:j1')
        expect(r.kind).toBe('fs')
        expect(r.live).toBe(true)
        expect(r.cancellable).toBe(true)
        expect(r.progress).toEqual({ mode: 'bytes', pct: 25 })
        expect(r.startedAt).toBe(NOW - 5000)
        expect(r.endedAt).toBe(0)
    })

    it('a finished fs job is not live and not cancellable', () => {
        const r = normalizeFsJob({ job_id: 'j2', state: 'done', files_total: 3, files_done: 3, finished_at: iso(1000) })
        expect(r.live).toBe(false)
        expect(r.cancellable).toBe(false)
        expect(r.endedAt).toBe(NOW - 1000)
    })

    it('carries the failure reason and the per-file list through to the row', () => {
        const r = normalizeFsJob({ job_id: 'j3', state: 'failed', error: 'EACCES', failures: [{ path: '/a' }] })
        expect(r.error).toBe('EACCES')
        expect(r.failures).toHaveLength(1)
        expect(r.progress).toEqual({ mode: 'failed', pct: null })
    })
})

describe('retention', () => {
    const running = normalizeFsJob({ job_id: 'r', state: 'running', started_at: iso(60_000) })
    const justDone = normalizeFsJob({ job_id: 'd', state: 'done', finished_at: iso(60_000) })
    const oldDone = normalizeFsJob({ job_id: 'o', state: 'done', finished_at: iso(DONE_STRIP_MS + 60_000) })
    const ancient = normalizeFsJob({ job_id: 'a', state: 'done', finished_at: iso(HISTORY_MS + 60_000) })

    it('running is always in the strip', () => {
        expect(inStrip(running, NOW)).toBe(true)
    })
    it('a recently-done job keeps the strip up; past the window it clears', () => {
        expect(inStrip(justDone, NOW)).toBe(true)
        expect(inStrip(oldDone, NOW)).toBe(false)
    })
    it('needs-you does NOT age out of the strip — it is waiting on a person, not finished', () => {
        const old = needsYouRow('old', DONE_STRIP_MS + 60_000)
        expect(old.live).toBe(false)
        expect(inStrip(old, NOW)).toBe(true)
    })
    it('the drawer still lists what the strip dropped, for 24h', () => {
        expect(inHistory(oldDone, NOW)).toBe(true)
        expect(inHistory(ancient, NOW)).toBe(false)
    })
    it('a finished row with no end time falls back to its start time', () => {
        const noEnd = normalizeFsJob({ job_id: 'n', state: 'done', started_at: iso(DONE_STRIP_MS + 1000) })
        expect(noEnd.endedAt).toBe(0)
        expect(inStrip(noEnd, NOW)).toBe(false)
        expect(inHistory(noEnd, NOW)).toBe(true)
    })
})

describe('sortRows', () => {
    it('live rows first, then newest', () => {
        const rows = [
            normalizeFsJob({ job_id: 'old', state: 'done', started_at: iso(9000), finished_at: iso(8000) }),
            normalizeFsJob({ job_id: 'new', state: 'done', started_at: iso(1000), finished_at: iso(500) }),
            normalizeFsJob({ job_id: 'live', state: 'running', started_at: iso(50_000) }),
        ]
        expect(sortRows(rows).map(r => r.jobId)).toEqual(['live', 'new', 'old'])
    })
})

describe('stripSummary', () => {
    it('averages only the MEASURABLE live rows into the aggregate meter', () => {
        const rows = [
            normalizeFsJob({ job_id: 'a', state: 'running', bytes: 20, bytes_total: 100, started_at: iso(1000) }),
            normalizeFsJob({ job_id: 'b', state: 'running', files_total: 10, files_done: 6, started_at: iso(1000) }),
            // unmeasurable — must not drag the average toward a made-up number
            normalizeFsJob({ job_id: 'c', state: 'running', started_at: iso(1000) }),
        ]
        const s = stripSummary(rows, NOW)
        expect(s.running).toBe(3)
        expect(s.pct).toBe(40)          // (20 + 60) / 2
        expect(s.meter).toBe('determinate')
        expect(s.text).toBe('3 jobs running')
    })

    it('live but nothing measurable → an indeterminate meter, never a number', () => {
        const s = stripSummary([normalizeFsJob({ job_id: 'c', state: 'running', started_at: iso(10) })], NOW)
        expect(s.pct).toBeNull()
        expect(s.meter).toBe('indeterminate')
    })

    it('a failed job stays in the strip window so the drawer it opens can show it', () => {
        const s = stripSummary([normalizeFsJob({ job_id: 'f', state: 'failed', finished_at: iso(60_000) })], NOW)
        expect(s.failed).toBe(1)
        expect(s.rows).toHaveLength(1)
    })

    it('needs-you rows are counted and named, and draw no meter of their own', () => {
        const s = stripSummary([needsYouRow('t', 1000)], NOW)
        expect(s.needsYou).toBe(1)
        expect(s.running).toBe(0)
        expect(s.meter).toBe('none')
        expect(s.text).toBe('1 needs you')
    })

    it('mixes the counts into one honest line', () => {
        const s = stripSummary([
            normalizeFsJob({ job_id: 'a', state: 'running', files_total: 4, files_done: 1, started_at: iso(1000) }),
            needsYouRow('t', 1000),
            normalizeFsJob({ job_id: 'f', state: 'failed', finished_at: iso(1000) }),
        ], NOW)
        expect(s.text).toBe('1 job running · 1 needs you · 1 failed')
    })

    it('drops rows past the strip window entirely', () => {
        const s = stripSummary([
            normalizeFsJob({ job_id: 'o', state: 'done', finished_at: iso(DONE_STRIP_MS + 5000) }),
        ], NOW)
        expect(s.rows).toEqual([])
        expect(s.text).toBe('No jobs')
    })
})
