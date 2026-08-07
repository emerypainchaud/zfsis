import { describe, it, expect } from 'vitest'
import { applySelectionClick, type EntryInfo, type SelectionClickOptions } from '../selection'

// Goal #372 item 3 (SC-3) — the standard click grammar.
// Goal #379 — the anchor half of that grammar re-ratified to the OS rule.
//
// MUTATION NOTE. Each block below states which behavior it fails against,
// because "the util is new so of course its tests pass" is worthless:
//   * plain click        → the COLUMNS view toggle-ACCUMULATED (a plain click
//                          never cleared), so `{R}` was `{prior…, R}`.
//   * Shift+click        → LIST/GRID unioned the range into the existing
//                          selection, so an unrelated pre-selected row survived.
//   * Ctrl+click anchor  → #372 froze the anchor on the last PLAIN click, so a
//                          Shift-range after a Ctrl-toggle measured from a row
//                          the user had since moved away from. #379 restores the
//                          Explorer/Finder rule (re-anchor on the toggle) — the
//                          two assertions naming #379 fail against #372's code.
//   * Shift in columns   → did not exist at all.

// Five flat rows, the SC-3 fixture. Row i is file `f<i>` at `/f<i>`.
const ROWS = [0, 1, 2, 3, 4].map(i => ({ name: `f${i}` }))
const infoOf = (r: { name: string }): EntryInfo => ({ path: `/${r.name}`, name: r.name, isDir: false, size: 10 })
const infosAt = (i: number) => new Map<string, EntryInfo>([[`/${ROWS[i].name}`, infoOf(ROWS[i])]])
const base = { rowCount: ROWS.length, infosAt }
const names = (m: Map<string, EntryInfo>) => [...m.values()].map(v => v.name).sort()

const click = (state: SelectionClickOptions, index: number, mods: SelectionClickOptions = {}) =>
    applySelectionClick({ ...base, ...state, index, ...mods })

describe('plain click — selects EXACTLY that row (SC-3a)', () => {
    it('replaces whatever was selected before', () => {
        const prior = new Map<string, EntryInfo>([['/f3', infoOf(ROWS[3])], ['/f4', infoOf(ROWS[4])]])
        const r = click({ selected: prior }, 0)
        expect(names(r.selected)).toEqual(['f0'])           // NOT ['f0','f3','f4'] — the columns bug
        expect(r.selected.size).toBe(1)
    })

    it('does not mutate the Map it was handed (the components bind it)', () => {
        const prior = new Map<string, EntryInfo>([['/f3', infoOf(ROWS[3])]])
        const r = click({ selected: prior }, 0)
        expect(prior.size).toBe(1)
        expect(prior.has('/f3')).toBe(true)
        expect(r.selected).not.toBe(prior)
    })

    it('sets the anchor to the clicked row', () => {
        expect(click({ selected: new Map(), anchor: 4 }, 1).anchor).toBe(1)
    })

    it('re-clicking the same row is idempotent, not a toggle-off', () => {
        const a = click({ selected: new Map() }, 2)
        const b = click({ selected: a.selected, anchor: a.anchor }, 2)
        expect(names(b.selected)).toEqual(['f2'])
    })
})

describe('Ctrl/Cmd + click — toggle-add / toggle-remove (SC-3b)', () => {
    it('adds without clearing, then removes on a second press', () => {
        const one = click({ selected: new Map() }, 0)                       // {f0}
        const two = click({ selected: one.selected, anchor: one.anchor }, 2, { ctrl: true })
        expect(names(two.selected)).toEqual(['f0', 'f2'])
        const back = click({ selected: two.selected, anchor: two.anchor }, 2, { ctrl: true })
        expect(names(back.selected)).toEqual(['f0'])
    })

    // Goal #379 (2026-07-28) reversed #372 here: the OS moves the anchor to the
    // toggled row. Both assertions below FAIL against the stays-put code they
    // replace (which returned 0 for each).
    it('MOVES the anchor to the toggled row (OS re-anchor — Goal #379)', () => {
        const one = click({ selected: new Map() }, 0)
        const two = click({ selected: one.selected, anchor: one.anchor }, 2, { ctrl: true })
        const back = click({ selected: two.selected, anchor: two.anchor }, 2, { ctrl: true })
        expect(two.anchor).toBe(2)
        expect(back.anchor).toBe(2)     // toggling OFF re-anchors too — the row was still touched
    })

    it('a Shift+click after a Ctrl-toggle ranges from the TOGGLED row, not the plain-clicked one', () => {
        const one = click({ selected: new Map() }, 0)                                   // anchor 0
        const two = click({ selected: one.selected, anchor: one.anchor }, 2, { ctrl: true })   // anchor 2
        const ranged = click({ selected: two.selected, anchor: two.anchor }, 4, { shift: true })
        expect(names(ranged.selected)).toEqual(['f2', 'f3', 'f4'])   // stays-put would give f0..f4
    })

    it('with NO anchor yet, it SETS one — so a following Shift+click draws a range', () => {
        const first = click({ selected: new Map(), anchor: -1 }, 1, { ctrl: true })
        expect(first.anchor).toBe(1)
        const ranged = click({ selected: first.selected, anchor: first.anchor }, 3, { shift: true })
        expect(names(ranged.selected)).toEqual(['f1', 'f2', 'f3'])
    })

    it('Cmd and Ctrl are the same gesture (the caller ORs metaKey into ctrl)', () => {
        // Guards the wiring contract rather than the util: both platforms must
        // reach this branch, so the components pass `ctrlKey || metaKey`.
        const r = click({ selected: new Map<string, EntryInfo>([['/f0', infoOf(ROWS[0])]]) }, 1, { ctrl: true })
        expect(names(r.selected)).toEqual(['f0', 'f1'])
    })
})

describe('Shift + click — the contiguous range from the anchor (SC-3c)', () => {
    // Goal #379 REWROTE this sequence's tail. Under #372's stays-put anchor the
    // final Shift+click ranged from f0 (→ f0..f4); under the OS re-anchor the
    // two Ctrl-toggles have moved the anchor to f2, so the range is f2..f4 and
    // the earlier f0 — selected by the plain click and never toggled off —
    // survives because Shift REPLACES with the range… which is exactly why the
    // expectation is f2,f3,f4 and NOT f0..f4.
    it('the SC-3 sequence end to end: click f0, ctrl f2 twice, shift f4 → f2..f4 (re-anchored)', () => {
        let s = click({ selected: new Map() }, 0)
        s = click({ selected: s.selected, anchor: s.anchor }, 2, { ctrl: true })
        s = click({ selected: s.selected, anchor: s.anchor }, 2, { ctrl: true })   // back to {f0}
        expect(names(s.selected)).toEqual(['f0'])
        expect(s.anchor).toBe(2)                                   // #379: the toggles moved it
        s = click({ selected: s.selected, anchor: s.anchor }, 4, { shift: true })
        expect(names(s.selected)).toEqual(['f2', 'f3', 'f4'])
        expect(s.selected.size).toBe(3)
    })

    it('REPLACES the selection with the range — an unrelated row does not survive', () => {
        const prior = new Map<string, EntryInfo>([['/f4', infoOf(ROWS[4])]])
        const r = click({ selected: prior, anchor: 0 }, 2, { shift: true })
        expect(names(r.selected)).toEqual(['f0', 'f1', 'f2'])   // pre-#372 list/grid kept f4 too
    })

    it('works BACKWARDS (click below the anchor, shift above it)', () => {
        const r = click({ selected: new Map(), anchor: 3 }, 1, { shift: true })
        expect(names(r.selected)).toEqual(['f1', 'f2', 'f3'])
    })

    it('keeps the anchor put, so successive Shift-clicks re-draw from the same origin', () => {
        const wide = click({ selected: new Map(), anchor: 1 }, 4, { shift: true })
        expect(wide.anchor).toBe(1)
        const narrow = click({ selected: wide.selected, anchor: wide.anchor }, 2, { shift: true })
        expect(names(narrow.selected)).toEqual(['f1', 'f2'])    // narrowing works because it replaces
    })

    it('Ctrl+Shift UNIONS the range into the existing selection', () => {
        const prior = new Map<string, EntryInfo>([['/f4', infoOf(ROWS[4])]])
        const r = click({ selected: prior, anchor: 0 }, 1, { ctrl: true, shift: true })
        expect(names(r.selected)).toEqual(['f0', 'f1', 'f4'])
    })

    it('with NO anchor it degrades to a plain click (and establishes one)', () => {
        const r = click({ selected: new Map<string, EntryInfo>([['/f0', infoOf(ROWS[0])]]), anchor: -1 }, 3, { shift: true })
        expect(names(r.selected)).toEqual(['f3'])
        expect(r.anchor).toBe(3)
    })

    it('with a STALE anchor (row filtered/navigated away) it degrades the same way', () => {
        const r = click({ selected: new Map(), anchor: 99 }, 2, { shift: true })
        expect(names(r.selected)).toEqual(['f2'])
        expect(r.anchor).toBe(2)
    })
})

// A collapsed frame run is ONE display row standing for N real files — the
// grammar has to apply to the whole run, or a range spanning one would select a
// fraction of a sequence.
describe('collapsed frame runs — a row can stand for many entries', () => {
    const FRAMES = ['a.1001.exr', 'a.1002.exr', 'a.1003.exr']
    interface RowFixture { name?: string; run?: string[] }
    const RUN_ROWS: RowFixture[] = [{ name: 'before' }, { run: FRAMES }, { name: 'after' }]
    const pairsFor = (r: RowFixture): Array<[string, EntryInfo]> => (r.run
        ? r.run.map(n => [`/${n}`, { path: `/${n}`, name: n, isDir: false, size: 1 }] as [string, EntryInfo])
        : [[`/${r.name}`, { path: `/${r.name}`, name: r.name as string, isDir: false, size: 1 }]])
    const runBase = { rowCount: RUN_ROWS.length, infosAt: (i: number) => pairsFor(RUN_ROWS[i]) }

    it('a plain click on the run selects every frame and nothing else', () => {
        const r = applySelectionClick({ ...runBase, index: 1, selected: new Map() })
        expect(names(r.selected)).toEqual([...FRAMES].sort())
    })

    it('a range spanning the run pulls in all of its frames', () => {
        const r = applySelectionClick({ ...runBase, index: 2, anchor: 0, selected: new Map(), shift: true })
        expect(r.selected.size).toBe(FRAMES.length + 2)
    })

    it('Ctrl on a PARTIALLY selected run FILLS it (one press completes the run)', () => {
        const partial = new Map<string, EntryInfo>([['/a.1002.exr', { path: '/a.1002.exr', name: 'a.1002.exr' }]])
        const r = applySelectionClick({ ...runBase, index: 1, selected: partial, ctrl: true })
        expect(r.selected.size).toBe(FRAMES.length)
    })

    it('…and Ctrl on a FULLY selected run empties it', () => {
        const full = applySelectionClick({ ...runBase, index: 1, selected: new Map() }).selected
        const r = applySelectionClick({ ...runBase, index: 1, selected: full, ctrl: true })
        expect(r.selected.size).toBe(0)
    })
})

describe('guards — a bad index changes nothing', () => {
    it('out-of-range / negative index returns the SAME selection and anchor', () => {
        const prior = new Map<string, EntryInfo>([['/f1', infoOf(ROWS[1])]])
        for (const index of [-1, 5, 99]) {
            const r = click({ selected: prior, anchor: 1 }, index)
            expect(r.selected).toBe(prior)      // identity: no spurious re-render
            expect(r.anchor).toBe(1)
        }
    })

    it('an empty row space is inert', () => {
        const r = applySelectionClick({ rowCount: 0, infosAt: () => [], index: 0, selected: new Map() })
        expect(r.selected.size).toBe(0)
    })

    it('accepts both a Map and an array of pairs from infosAt', () => {
        const asArray = applySelectionClick({
            rowCount: 1, infosAt: () => [['/x', { path: '/x', name: 'x' }]], index: 0, selected: new Map(),
        })
        const asMap = applySelectionClick({
            rowCount: 1, infosAt: () => new Map([['/x', { path: '/x', name: 'x' }]]), index: 0, selected: new Map(),
        })
        expect(names(asArray.selected)).toEqual(['x'])
        expect(names(asMap.selected)).toEqual(names(asArray.selected))
    })
})

// The regression the brief called out by name: whatever consumes the selection
// (the pane verb strip / Send, the context menu, a drag payload) reads the Map
// this returns. Modifiers change how the set is BUILT, never its shape.
describe('selection contract — the produced set is a plain Map<path, info>', () => {
    it('entries keep path/name/isDir/size, keyed by path', () => {
        const r = click({ selected: new Map() }, 0)
        expect([...r.selected.keys()]).toEqual(['/f0'])
        expect(r.selected.get('/f0')).toMatchObject({ path: '/f0', name: 'f0', isDir: false, size: 10 })
    })

    it('a Shift-built set is indistinguishable in shape from a click-built one', () => {
        const ranged = click({ selected: new Map(), anchor: 0 }, 1, { shift: true })
        for (const [k, v] of ranged.selected) {
            expect(k).toBe(v.path)
            expect(typeof v.name).toBe('string')
            expect(typeof v.isDir).toBe('boolean')
        }
    })
})
