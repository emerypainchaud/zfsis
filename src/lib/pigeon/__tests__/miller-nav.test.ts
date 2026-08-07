import { describe, it, expect } from 'vitest'
import { millerNav, NAV_KEYS, type MillerColumn, type MillerEntry, type MillerFocus } from '../miller-nav'

// Adapted from pigeon's util/miller-nav.test.js. The fixture, the assertions and
// the mutation notes are pigeon's; what changed is the module path, the types,
// and one added block for the ZFSIS shape a run row introduces (a collapsed
// sequence is one row here too, so `visible` may return rows whose `name` is a
// LABEL — the model must never treat one as a folder).
//
// The dotfile filter the columns view applies — row indices must index THIS,
// not raw col.entries (the off-by-N trap this model exists to prevent).
const visible = (col: MillerColumn): MillerEntry[] => col.entries.filter((e) => !e.name.startsWith('.'))

// /  ->  shots/  ->  sh0470/
//   col0: [.hidden, shots(dir, open), notes.txt]     visible: [shots, notes.txt]
//   col1: [sh0470(dir, open), sh0480(dir)]
//   col2: [a.exr, b.exr]
function tree(): MillerColumn[] {
    return [
        {
            path: '/',
            open: 'shots',
            entries: [
                { name: '.hidden', isDir: false },
                { name: 'shots', isDir: true },
                { name: 'notes.txt', isDir: false },
            ],
        },
        {
            path: '/shots',
            open: 'sh0470',
            entries: [
                { name: 'sh0470', isDir: true },
                { name: 'sh0480', isDir: true },
            ],
        },
        {
            path: '/shots/sh0470',
            open: null,
            entries: [
                { name: 'a.exr', isDir: false },
                { name: 'b.exr', isDir: false },
            ],
        },
    ]
}
const nav = (key: string, focus: MillerFocus, cols: MillerColumn[] = tree()) =>
    millerNav(key, { cols, focus, visible })

describe('millerNav — key ownership', () => {
    it('returns null for keys it does not own, so the caller can skip preventDefault', () => {
        for (const k of ['a', 'Tab', 'Escape', 'PageDown', 'x']) {
            expect(nav(k, { col: 0, row: 0 })).toBeNull()
        }
    })
    it('owns exactly the documented nav keys', () => {
        expect(NAV_KEYS).toEqual(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' ', 'Home', 'End'])
        for (const k of NAV_KEYS) expect(nav(k, { col: 0, row: 0 })).not.toBeNull()
    })
})

describe('millerNav — cursor bootstrap', () => {
    it('adopts the DEEPEST column when there is no cursor (tabbed in)', () => {
        expect(nav('ArrowDown', { col: -1, row: -1 })!.focus).toEqual({ col: 2, row: 0 })
    })
    it('adopts rather than acting, so a bootstrap keystroke never mutates', () => {
        expect(nav('Enter', { col: -1, row: -1 })!.action).toBeNull()
        expect(nav(' ', { col: -1, row: -1 })!.action).toBeNull()
    })
    it('re-bootstraps when the cursor points at a column that no longer exists', () => {
        expect(nav('ArrowUp', { col: 9, row: 3 })!.focus).toEqual({ col: 2, row: 0 })
    })
    it('handles an empty column set without throwing', () => {
        expect(millerNav('ArrowDown', { cols: [], focus: { col: -1, row: -1 }, visible })!.focus).toBeNull()
    })
})

describe('millerNav — vertical movement', () => {
    it('moves down and up within the column', () => {
        expect(nav('ArrowDown', { col: 1, row: 0 })!.focus).toEqual({ col: 1, row: 1 })
        expect(nav('ArrowUp', { col: 1, row: 1 })!.focus).toEqual({ col: 1, row: 0 })
    })
    it('clamps at both ends instead of wrapping', () => {
        expect(nav('ArrowUp', { col: 1, row: 0 })!.focus).toEqual({ col: 1, row: 0 })
        expect(nav('ArrowDown', { col: 1, row: 1 })!.focus).toEqual({ col: 1, row: 1 })
    })
    it('Home/End jump within the column', () => {
        expect(nav('End', { col: 1, row: 0 })!.focus).toEqual({ col: 1, row: 1 })
        expect(nav('Home', { col: 1, row: 1 })!.focus).toEqual({ col: 1, row: 0 })
    })
    it('indexes the DOTFILE-FILTERED list — row 0 of col0 is `shots`, not `.hidden`', () => {
        // Down from row 0 must land on notes.txt (visible index 1), proving the
        // hidden entry is not occupying an index.
        const r = nav('ArrowDown', { col: 0, row: 0 })!
        expect(r.focus).toEqual({ col: 0, row: 1 })
        const cols = tree()
        expect(visible(cols[0])[r.focus!.row].name).toBe('notes.txt')
    })
})

describe('millerNav — horizontal movement', () => {
    it('→ steps into an ALREADY-open folder without requesting a descend', () => {
        // col0 row0 = `shots`, which is open and whose column (col1) is loaded.
        const r = nav('ArrowRight', { col: 0, row: 0 })!
        expect(r.focus).toEqual({ col: 1, row: 0 })
        expect(r.action).toBeNull()          // no refetch
    })
    it('→ asks for a descend when the folder is not the open one', () => {
        // col1 row1 = `sh0480` (not open) → must fetch.
        const r = nav('ArrowRight', { col: 1, row: 1 })!
        expect(r.action).toEqual({ type: 'descend', ci: 1, entry: expect.objectContaining({ name: 'sh0480' }) })
    })
    it('→ does nothing on a file', () => {
        expect(nav('ArrowRight', { col: 2, row: 0 })).toEqual({ focus: null, action: null })
    })
    it('→ asks for a descend when the folder is open but its column is NOT loaded', () => {
        const cols = tree().slice(0, 2)   // col1 says open:'sh0470' but col2 is gone
        const r = nav('ArrowRight', { col: 1, row: 0 }, cols)!
        expect(r.action).toEqual({ type: 'descend', ci: 1, entry: expect.objectContaining({ name: 'sh0470' }) })
    })
    it('← climbs to the parent and lands on the row we came THROUGH, not row 0', () => {
        // From col2, the parent col1 was opened via `sh0470` = visible index 0.
        expect(nav('ArrowLeft', { col: 2, row: 1 })!.focus).toEqual({ col: 1, row: 0 })
        // From col1, parent col0 was opened via `shots` = visible index 0
        // (raw index 1 — the dotfile would break a naive raw-index lookup).
        expect(nav('ArrowLeft', { col: 1, row: 1 })!.focus).toEqual({ col: 0, row: 0 })
    })
    it('← lands on the second row when the parent was opened through it', () => {
        const cols = tree()
        cols[1].open = 'sh0480'
        expect(nav('ArrowLeft', { col: 2, row: 0 }, cols)!.focus).toEqual({ col: 1, row: 1 })
    })
    it('← at the leftmost column does nothing', () => {
        expect(nav('ArrowLeft', { col: 0, row: 0 })).toEqual({ focus: null, action: null })
    })
    it('← falls back to row 0 when the parent has no open marker', () => {
        const cols = tree()
        cols[1].open = null
        expect(nav('ArrowLeft', { col: 2, row: 0 }, cols)!.focus).toEqual({ col: 1, row: 0 })
    })
})

describe('millerNav — activation', () => {
    it('Enter descends on a folder', () => {
        const r = nav('Enter', { col: 1, row: 1 })!
        expect(r.action).toEqual({ type: 'descend', ci: 1, entry: expect.objectContaining({ name: 'sh0480' }) })
    })
    it('Enter selects on a file (never descends)', () => {
        const r = nav('Enter', { col: 2, row: 0 })!
        expect(r.action).toEqual({ type: 'select', ci: 2, entry: expect.objectContaining({ name: 'a.exr' }) })
    })
    it('Space selects a FOLDER instead of opening it', () => {
        // The regression this guards: a focusable row activates on Space, so
        // without preventDefault + this mapping, Space would OPEN the folder.
        const r = nav(' ', { col: 1, row: 0 })!
        expect(r.action).toEqual({ type: 'select', ci: 1, entry: expect.objectContaining({ name: 'sh0470' }) })
    })
    it('Space selects a file', () => {
        expect(nav(' ', { col: 2, row: 1 })!.action)
            .toEqual({ type: 'select', ci: 2, entry: expect.objectContaining({ name: 'b.exr' }) })
    })
    it('activation on an out-of-range row does nothing', () => {
        expect(nav('Enter', { col: 2, row: 99 })).toEqual({ focus: null, action: null })
    })
})

describe('millerNav — an empty child column keeps the cursor put', () => {
    it('→ into a loaded-but-empty column does not move the cursor', () => {
        const cols = tree()
        cols[2].entries = []
        const r = nav('ArrowRight', { col: 1, row: 0 }, cols)!
        expect(r.focus).toBeNull()
        expect(r.action).toBeNull()
    })
    it('↓ in a column whose visible list is empty (all dotfiles) stays put', () => {
        const cols = tree()
        cols[2].entries = [{ name: '.only', isDir: false }]
        expect(nav('ArrowDown', { col: 2, row: 0 }, cols)!.focus).toBeNull()
    })
})

// ZFSIS addition. `visible` here is the run-COLLAPSED list, so a column can hold
// a row whose name is a label (`sh0010.[1001-1002].exr`) standing for many
// files. The model is generic over rows for exactly that reason: a run is
// `isDir: false`, so → must refuse it and Enter must SELECT rather than descend
// — otherwise the view would try to list a directory that does not exist.
describe('millerNav — collapsed frame runs are ordinary file rows', () => {
    const withRun = (): MillerColumn[] => {
        const cols = tree()
        cols[2].entries = [{ name: 'sh0010.[1001-1002].exr', isDir: false }]
        return cols
    }
    it('→ on a run row does nothing', () => {
        expect(nav('ArrowRight', { col: 2, row: 0 }, withRun())).toEqual({ focus: null, action: null })
    })
    it('Enter on a run row selects it', () => {
        expect(nav('Enter', { col: 2, row: 0 }, withRun())!.action).toEqual({
            type: 'select',
            ci: 2,
            entry: expect.objectContaining({ name: 'sh0010.[1001-1002].exr' }),
        })
    })
})
