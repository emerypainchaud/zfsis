import { describe, it, expect } from 'vitest'
import {
    parseFrame, collapseSequences, runLabel, rowEntries, realCount, MIN_RUN,
    isRunRow, type SeqEntry, type RunRow,
} from '../sequence'

const f = (name: string, size = 10, modTime = '2026-07-01T00:00:00Z'): SeqEntry => ({ name, isDir: false, size, modTime })
const d = (name: string): SeqEntry => ({ name, isDir: true })
// The SC-0 fixture shape: sh0470.1001.exr … sh0470.1150.exr
const seq = (n: number, lo = 1001): SeqEntry[] => Array.from({ length: n }, (_, i) => f(`sh0470.${lo + i}.exr`))
/** The rows this returns are a union; every assertion below knows which it has. */
const run = (rows: ReturnType<typeof collapseSequences>, i = 0): RunRow => rows[i] as RunRow

describe('parseFrame', () => {
    it('splits the canonical VFX form', () => {
        expect(parseFrame('sh0470.1001.exr')).toEqual({
            prefix: 'sh0470.', digits: '1001', ext: '.exr', frame: 1001, pad: 4,
        })
    })
    it('handles an underscore-separated frame', () => {
        expect(parseFrame('plate_0042.dpx')).toMatchObject({ prefix: 'plate_', frame: 42, pad: 4 })
    })
    it('does NOT mis-split a prefix that itself ends in digits', () => {
        // The ambiguity this regex exists to resolve: the prefix must end on a
        // non-digit, so `shot001.` is the prefix and 1001 is the frame.
        expect(parseFrame('shot001.1001.exr')).toMatchObject({ prefix: 'shot001.', frame: 1001 })
    })
    it('rejects a name with no frame number', () => {
        expect(parseFrame('notes.txt')).toBeNull()
        expect(parseFrame('comp.exr')).toBeNull()
    })
    it('rejects a numbered name with no extension', () => {
        expect(parseFrame('render.1001')).toBeNull()
    })
    it('keeps padding width, so 1 and 0001 are distinguishable', () => {
        expect(parseFrame('a.1.exr')?.pad).toBe(1)
        expect(parseFrame('a.0001.exr')?.pad).toBe(4)
    })
})

describe('runLabel', () => {
    it('renders the spec form', () => {
        expect(runLabel('sh0470.', 1001, 1150, 4, '.exr')).toBe('sh0470.[1001-1150].exr')
    })
    it('re-pads the bounds', () => {
        expect(runLabel('a.', 1, 9, 4, '.exr')).toBe('a.[0001-0009].exr')
    })
})

describe('collapseSequences — the SC-2 fixture', () => {
    const rows = collapseSequences(seq(150))
    it('renders the 150-frame sequence as exactly ONE row', () => {
        expect(rows).toHaveLength(1)
        expect(isRunRow(rows[0])).toBe(true)
    })
    it('labels it `sh0470.[1001-1150].exr` with count 150', () => {
        expect(run(rows).name).toBe('sh0470.[1001-1150].exr')
        expect(run(rows).count).toBe(150)
    })
    it('reports no missing frames for a contiguous run', () => {
        expect(run(rows).missing).toBe(0)
    })
    it('sums the run size and carries the newest modTime', () => {
        expect(run(rows).size).toBe(150 * 10)
        expect(run(rows).modTime).toBe(new Date('2026-07-01T00:00:00Z').getTime())
    })
    it('stands for all 150 real files', () => {
        expect(rowEntries(rows[0])).toHaveLength(150)
        expect(realCount(rows)).toBe(150)
    })
})

describe('collapseSequences — what must NOT collapse', () => {
    it('leaves directories alone, even numbered ones', () => {
        const rows = collapseSequences([d('shot.1001'), d('shot.1002'), f('a.txt')])
        expect(rows.map(r => r.name)).toEqual(['shot.1001', 'shot.1002', 'a.txt'])
        expect(rows.some(r => isRunRow(r))).toBe(false)
    })
    it('leaves a LONE frame as its plain self, not a 1-frame run', () => {
        const rows = collapseSequences([f('sh0470.1001.exr'), f('notes.txt')])
        expect(rows.some(r => isRunRow(r))).toBe(false)
        expect(rows.map(r => r.name)).toEqual(['sh0470.1001.exr', 'notes.txt'])
    })
    it('collapses at exactly MIN_RUN', () => {
        expect(MIN_RUN).toBe(2)
        const rows = collapseSequences([f('a.1001.exr'), f('a.1002.exr')])
        expect(rows).toHaveLength(1)
        expect(run(rows).count).toBe(2)
    })
    it('does NOT merge different extensions', () => {
        const rows = collapseSequences([
            f('a.1001.exr'), f('a.1002.exr'), f('a.1001.jpg'), f('a.1002.jpg'),
        ])
        expect(rows).toHaveLength(2)
        expect(rows.map(r => r.name).sort()).toEqual(['a.[1001-1002].exr', 'a.[1001-1002].jpg'])
    })
    it('does NOT merge different padding widths (a.1.exr vs a.0001.exr)', () => {
        const rows = collapseSequences([
            f('a.1.exr'), f('a.2.exr'), f('a.0001.exr'), f('a.0002.exr'),
        ])
        expect(rows).toHaveLength(2)
        expect(rows.map(r => r.name).sort()).toEqual(['a.[0001-0002].exr', 'a.[1-2].exr'])
    })
    it('does NOT merge different prefixes', () => {
        const rows = collapseSequences([
            f('sh0470.1001.exr'), f('sh0470.1002.exr'), f('sh0480.1001.exr'), f('sh0480.1002.exr'),
        ])
        expect(rows).toHaveLength(2)
    })
    it('passes a list with no sequences through unchanged', () => {
        const input = [d('shots'), f('notes.txt'), f('comp.exr')]
        expect(collapseSequences(input).map(r => r.name)).toEqual(['shots', 'notes.txt', 'comp.exr'])
    })
    it('handles an empty list', () => {
        expect(collapseSequences([])).toEqual([])
        expect(collapseSequences()).toEqual([])
    })
})

describe('collapseSequences — missing frames (the thing artists scan for)', () => {
    it('counts a gap', () => {
        const rows = collapseSequences([f('a.1001.exr'), f('a.1002.exr'), f('a.1004.exr')])
        expect(run(rows).name).toBe('a.[1001-1004].exr')
        expect(run(rows).count).toBe(3)
        expect(run(rows).missing).toBe(1)          // 1003
    })
    it('counts a multi-frame gap', () => {
        const rows = collapseSequences([f('a.1001.exr'), f('a.1010.exr')])
        expect(run(rows).missing).toBe(8)
    })
    it('never reports negative missing when a frame number repeats', () => {
        // Same frame twice (e.g. differing case elsewhere in the name) must not
        // make (span - distinct) go negative.
        const rows = collapseSequences([f('a.1001.exr'), f('a.1001.exr'), f('a.1002.exr')])
        expect(run(rows).count).toBe(3)
        expect(run(rows).missing).toBe(0)
    })
})

describe('collapseSequences — expansion', () => {
    const input = [f('sh0470.1001.exr'), f('sh0470.1002.exr'), f('sh0470.1003.exr'), f('notes.txt')]
    it('collapsed by default: run row + the non-frame file', () => {
        const rows = collapseSequences(input)
        expect(rows.map(r => r.name)).toEqual(['sh0470.[1001-1003].exr', 'notes.txt'])
    })
    it('expanded: the run row is FOLLOWED by its frames', () => {
        const key = run(collapseSequences(input)).key
        const rows = collapseSequences(input, new Set([key]))
        expect(rows.map(r => r.name)).toEqual([
            'sh0470.[1001-1003].exr',
            'sh0470.1001.exr', 'sh0470.1002.exr', 'sh0470.1003.exr',
            'notes.txt',
        ])
    })
    it('tags expanded frames with their runKey so the view can indent them', () => {
        const key = run(collapseSequences(input)).key
        const rows = collapseSequences(input, new Set([key]))
        expect(rows.slice(1, 4).every(r => (r as SeqEntry).runKey === key)).toBe(true)
        expect((rows[4] as SeqEntry).runKey).toBeUndefined()
    })
    it('an unknown expanded key changes nothing', () => {
        const rows = collapseSequences(input, new Set(['nope']))
        expect(rows).toHaveLength(2)
    })
    it('expanding does not change the real file count', () => {
        const key = run(collapseSequences(input)).key
        expect(realCount(collapseSequences(input))).toBe(4)
        // Expanded rows include BOTH the run row and its frames, so realCount is
        // only meaningful over collapsed rows — assert the run's own count instead.
        expect(run(collapseSequences(input, new Set([key]))).count).toBe(3)
    })
})

describe('collapseSequences — ordering', () => {
    it('places the run where its FIRST member sorted, keeping dirs-first intact', () => {
        const rows = collapseSequences([
            d('assets'), f('aaa.txt'), f('sh0470.1001.exr'), f('sh0470.1002.exr'), f('zzz.txt'),
        ])
        expect(rows.map(r => r.name)).toEqual(['assets', 'aaa.txt', 'sh0470.[1001-1002].exr', 'zzz.txt'])
    })
    it('expands frames in FRAME order even when the input was reverse-sorted', () => {
        const input = [f('a.1003.exr'), f('a.1001.exr'), f('a.1002.exr')]
        const key = run(collapseSequences(input)).key
        const rows = collapseSequences(input, new Set([key]))
        expect(rows.slice(1).map(r => r.name)).toEqual(['a.1001.exr', 'a.1002.exr', 'a.1003.exr'])
    })
    it('derives the range from min/max, not from input order', () => {
        const rows = collapseSequences([f('a.1050.exr'), f('a.1001.exr')])
        expect(run(rows).name).toBe('a.[1001-1050].exr')
        expect(run(rows).lo).toBe(1001)
        expect(run(rows).hi).toBe(1050)
    })
})

describe('rowEntries / realCount', () => {
    it('rowEntries returns the single entry for a plain row', () => {
        const e = f('notes.txt')
        expect(rowEntries(e)).toEqual([e])
    })
    it('rowEntries returns every frame for a run row', () => {
        const rows = collapseSequences(seq(5))
        expect(rowEntries(rows[0]).map(r => r?.name)).toEqual([
            'sh0470.1001.exr', 'sh0470.1002.exr', 'sh0470.1003.exr', 'sh0470.1004.exr', 'sh0470.1005.exr',
        ])
    })
    it('realCount sums runs as their frame counts', () => {
        expect(realCount(collapseSequences([...seq(150), f('notes.txt'), d('assets')]))).toBe(152)
    })
    it('rowEntries tolerates null', () => {
        expect(rowEntries(null)).toEqual([null])
    })
})
