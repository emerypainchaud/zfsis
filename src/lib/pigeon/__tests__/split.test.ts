import { describe, it, expect } from 'vitest'
import {
    SPLIT_MIN, SPLIT_MAX, SPLIT_DEFAULT, SPLIT_STEP,
    clampSplit, readSplit, writeSplit, splitFromPointer, splitForKey, gridColumns,
    type SplitStorage,
} from '../split'

// Fake Storage — the two failure modes the real one has: a value that isn't
// what we wrote (hand-edited / older build) and a throwing storage (Safari
// private mode), both of which used to be swallowed inline in the component.
function fakeStorage(initial: Record<string, string> = {}) {
    const map: Record<string, string> = { ...initial }
    return {
        getItem: (k: string) => (k in map ? map[k] : null),
        setItem: (k: string, v: string) => { map[k] = String(v) },
        _map: map,
    }
}
const throwingStorage: SplitStorage = {
    getItem(): string { throw new Error('SecurityError') },
    setItem(): void { throw new Error('SecurityError') },
}

describe('clampSplit', () => {
    it('passes an in-range value through untouched', () => {
        expect(clampSplit(33)).toBe(33)
        expect(clampSplit(SPLIT_MIN)).toBe(SPLIT_MIN)
        expect(clampSplit(SPLIT_MAX)).toBe(SPLIT_MAX)
    })
    it('clamps to the bounds — a pane can never collapse', () => {
        expect(clampSplit(0)).toBe(SPLIT_MIN)
        expect(clampSplit(-40)).toBe(SPLIT_MIN)
        expect(clampSplit(100)).toBe(SPLIT_MAX)
        expect(clampSplit(1e9)).toBe(SPLIT_MAX)
    })
    it('falls back to even columns for junk', () => {
        expect(clampSplit(NaN)).toBe(SPLIT_DEFAULT)
        expect(clampSplit(undefined)).toBe(SPLIT_DEFAULT)
        expect(clampSplit('nope')).toBe(SPLIT_DEFAULT)
        expect(clampSplit(Infinity)).toBe(SPLIT_DEFAULT)
    })
})

describe('readSplit', () => {
    it('reads a stored in-range split', () => {
        expect(readSplit(fakeStorage({ k: '62' }), 'k')).toBe(62)
    })
    it('defaults when unset', () => {
        expect(readSplit(fakeStorage(), 'k')).toBe(SPLIT_DEFAULT)
    })
    it('DEFAULTS (not clamps) an out-of-range stored value', () => {
        // deliberate: a stored 5 is a value this build never writes, so start
        // even rather than pinning the user to a near-collapsed pane.
        expect(readSplit(fakeStorage({ k: '5' }), 'k')).toBe(SPLIT_DEFAULT)
        expect(readSplit(fakeStorage({ k: '95' }), 'k')).toBe(SPLIT_DEFAULT)
        expect(readSplit(fakeStorage({ k: 'abc' }), 'k')).toBe(SPLIT_DEFAULT)
    })
    it('survives a throwing storage and a null storage', () => {
        expect(readSplit(throwingStorage, 'k')).toBe(SPLIT_DEFAULT)
        expect(readSplit(null, 'k')).toBe(SPLIT_DEFAULT)
    })
})

describe('writeSplit', () => {
    it('persists a rounded integer', () => {
        const s = fakeStorage()
        writeSplit(s, 'k', 41.7)
        expect(s._map.k).toBe('42')
    })
    it('never throws on a disabled storage', () => {
        expect(() => writeSplit(throwingStorage, 'k', 50)).not.toThrow()
        expect(() => writeSplit(null, 'k', 50)).not.toThrow()
    })
})

describe('splitFromPointer', () => {
    const rect = { left: 100, width: 1000 }
    it('maps the pointer to a percentage of the row', () => {
        expect(splitFromPointer(400, rect, 50)).toBe(30)
        expect(splitFromPointer(700, rect, 50)).toBe(60)
    })
    it('clamps at the edges instead of collapsing a pane', () => {
        expect(splitFromPointer(100, rect, 50)).toBe(SPLIT_MIN)   // 0%
        expect(splitFromPointer(1100, rect, 50)).toBe(SPLIT_MAX)  // 100%
        expect(splitFromPointer(-500, rect, 50)).toBe(SPLIT_MIN)
    })
    it('keeps the current split when the row has no width (never Infinity)', () => {
        expect(splitFromPointer(400, { left: 0, width: 0 }, 37)).toBe(37)
        expect(splitFromPointer(400, null, 37)).toBe(37)
    })
})

describe('splitForKey', () => {
    it('nudges by one step per arrow press', () => {
        expect(splitForKey('ArrowRight', 50)).toBe(50 + SPLIT_STEP)
        expect(splitForKey('ArrowLeft', 50)).toBe(50 - SPLIT_STEP)
    })
    it('clamps the nudge at the bounds', () => {
        expect(splitForKey('ArrowLeft', SPLIT_MIN)).toBe(SPLIT_MIN)
        expect(splitForKey('ArrowRight', SPLIT_MAX)).toBe(SPLIT_MAX)
        expect(splitForKey('ArrowLeft', SPLIT_MIN + 1)).toBe(SPLIT_MIN)
    })
    it('Home/End jump to the bounds, Enter re-centers (dblclick twin)', () => {
        expect(splitForKey('Home', 44)).toBe(SPLIT_MIN)
        expect(splitForKey('End', 44)).toBe(SPLIT_MAX)
        expect(splitForKey('Enter', 44)).toBe(SPLIT_DEFAULT)
    })
    it('returns null for keys that are not ours — the caller must not swallow them', () => {
        for (const k of ['Tab', 'a', 'ArrowUp', 'ArrowDown', 'Escape', '']) {
            expect(splitForKey(k, 50)).toBeNull()
        }
    })
})

describe('gridColumns', () => {
    it('puts an 11px HIT ZONE between the panes (not a 1px hairline column)', () => {
        expect(gridColumns({ split: 50 })).toBe('50fr 11px 50fr')
        const hit = parseInt(gridColumns({ split: 50 }).split(' ')[1], 10)
        expect(hit).toBeGreaterThanOrEqual(10)
    })
    it('reflects an off-center split', () => {
        expect(gridColumns({ split: 30 })).toBe('30fr 11px 70fr')
    })
    it('clamps a bad split rather than emitting a broken template', () => {
        expect(gridColumns({ split: 200 })).toBe('80fr 11px 20fr')
        expect(gridColumns({ split: NaN })).toBe('50fr 11px 50fr')
    })
    it('collapses to the restore strip when a pane is maximized', () => {
        expect(gridColumns({ split: 50, maximizedIdx: 0 })).toBe('1fr 26px')
        expect(gridColumns({ split: 50, maximizedIdx: 1 })).toBe('26px 1fr')
    })
})
