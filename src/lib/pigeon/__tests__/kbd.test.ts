import { describe, it, expect } from 'vitest'
import {
    isTextInputTarget, listShortcuts, columnsShortcuts,
    LIST_SHORTCUTS, COLUMNS_SHORTCUTS, WORKBENCH_BINDINGS,
    type ShortcutRow, type LegendOptions,
} from '../kbd'

// Goal #368 SC-5 — the columns view gains the shortcut legend; the input guard
// keeps '?' typed in the path-edit field from opening it; both legends must list
// ⌘K (the palette shortcut had no legend entry before #368).
//
// PORT NOTE: pigeon imported WORKBENCH_BINDINGS from util/wb-keys.js; the table
// now lives in kbd.ts (see its header), so this file imports it from there.

describe('isTextInputTarget — legend input guard (SC-5c)', () => {
    it('true for text-entry fields (so "?" reaches the field, not the legend)', () => {
        expect(isTextInputTarget('INPUT')).toBe(true)
        expect(isTextInputTarget('TEXTAREA')).toBe(true)
        expect(isTextInputTarget('SELECT')).toBe(true)
    })
    it('false elsewhere (a "?" on a row/button SHOULD toggle the legend)', () => {
        expect(isTextInputTarget('BUTTON')).toBe(false)
        expect(isTextInputTarget('DIV')).toBe(false)
        expect(isTextInputTarget(undefined)).toBe(false)
    })
})

const flat = (rows: ShortcutRow[]) => rows.map(r => `${r[0]} ${r[1]}`).join(' | ')

describe('COLUMNS_SHORTCUTS legend (SC-5b)', () => {
    it('lists ⌘K, Enter, arrow-nav and Space', () => {
        const t = flat(COLUMNS_SHORTCUTS)
        expect(t).toContain('⌘K')
        expect(t).toContain('Enter')
        expect(t).toContain('↑')        // arrow navigation
        expect(t).toContain('Space')
    })
})

describe('LIST_SHORTCUTS legend (SC-5b — ⌘K added)', () => {
    it('now lists the ⌘K palette line (absent pre-#368)', () => {
        expect(flat(LIST_SHORTCUTS)).toContain('⌘K')
    })
})

// --- Goal #372 item 4 (SC-4): the legend only promises keys the embed HAS ----
//
// Pre-#372 both legends were flat constants, so embeds with no command palette
// and no context-menu handler advertised ⌘K and Shift+F10 for keys that do
// nothing there. Every assertion below fails against a constant legend.

const has = (rows: ShortcutRow[], needle: string) => flat(rows).includes(needle)

describe.each([
    ['list/grid', listShortcuts],
    ['columns', columnsShortcuts],
] as Array<[string, (opts?: LegendOptions) => ShortcutRow[]]>)('%s legend — conditional lines are gated (SC-4)', (_name, build) => {
    it('a palette-less embed (a picker) shows NEITHER ⌘K nor Shift+F10', () => {
        const rows = build({ palette: false, contextMenu: false })
        expect(has(rows, '⌘K')).toBe(false)
        expect(has(rows, 'Shift+F10')).toBe(false)
    })

    it('the full pane (palette + context menu) shows BOTH', () => {
        const rows = build({ palette: true, contextMenu: true })
        expect(has(rows, '⌘K')).toBe(true)
        expect(has(rows, 'Shift+F10')).toBe(true)
    })

    it('the two conditions are INDEPENDENT, not one flag', () => {
        const paletteOnly = build({ palette: true, contextMenu: false })
        expect(has(paletteOnly, '⌘K')).toBe(true)
        expect(has(paletteOnly, 'Shift+F10')).toBe(false)
        const menuOnly = build({ palette: false, contextMenu: true })
        expect(has(menuOnly, '⌘K')).toBe(false)
        expect(has(menuOnly, 'Shift+F10')).toBe(true)
    })

    it('called with no options at all, it promises nothing conditional', () => {
        // The prop defaults to false in both components, so a consumer that
        // forgets it under-promises rather than lying.
        expect(has(build(), '⌘K')).toBe(false)
        expect(has(build(undefined), 'Shift+F10')).toBe(false)
    })

    it('the ALWAYS-true lines survive in every combination', () => {
        for (const opts of [{}, { palette: true }, { contextMenu: true }, { palette: true, contextMenu: true }]) {
            const t = flat(build(opts))
            expect(t).toContain('↑')            // arrow navigation
            expect(t).toContain('Space')        // select / deselect
            expect(t).toContain('?')            // this panel
            // Goal #372 item 3: the new modifier grammar is documented in BOTH
            // legends — the columns view had no click grammar listed at all.
            expect(t).toContain('Ctrl+click')
            expect(t).toContain('Shift+click')
        }
    })

    it("'?' is last, so the conditional lines don't strand it mid-list", () => {
        for (const opts of [{}, { palette: true, contextMenu: true }]) {
            const rows = build(opts)
            expect(rows[rows.length - 1][1]).toBe('?')
        }
    })
})

describe('the exported constants are the fully-featured legends', () => {
    it('LIST_SHORTCUTS / COLUMNS_SHORTCUTS equal the everything-on build', () => {
        // Goal #379 added two more capabilities to "everything on": the pane
        // verb keys (both views) and the grid ← → row (list/grid only — the
        // columns view's ← → mean parent/child, already in COLUMNS_BASE).
        expect(LIST_SHORTCUTS).toEqual(listShortcuts({ palette: true, contextMenu: true, verbs: true, grid: true }))
        expect(COLUMNS_SHORTCUTS).toEqual(columnsShortcuts({ palette: true, contextMenu: true, verbs: true }))
    })
})

// --- Goal #379: legend TRUTH -----------------------------------------------
//
// Two rows were missing outright (the grid's ← → and the Ctrl+Shift+click union
// range — both have worked since #372/#363 and neither was ever listed), and the
// nine pane-verb rows must be RENDERED from the wiring table rather than
// re-typed here. Every assertion below fails against the pre-#379 legend.

describe('truth fixes — gestures that worked but were never listed', () => {
    it('Ctrl+Shift+click (union range) is listed in BOTH legends, always', () => {
        for (const build of [listShortcuts, columnsShortcuts]) {
            for (const opts of [{}, { palette: true, contextMenu: true, verbs: true }]) {
                expect(has(build(opts), 'Ctrl+Shift+click')).toBe(true)
            }
        }
    })

    it('the grid ← → row appears ONLY for a grid embed (list has no horizontal axis)', () => {
        expect(has(listShortcuts({ grid: true }), '← →')).toBe(true)
        expect(has(listShortcuts({ grid: false }), '← →')).toBe(false)
        expect(has(listShortcuts({}), '← →')).toBe(false)
    })
})

describe('pane verb rows are gated on the embed, and rendered from the wiring', () => {
    it('a picker embed (no verbs) advertises none of them', () => {
        for (const build of [listShortcuts, columnsShortcuts]) {
            const rows = build({ palette: false, contextMenu: false })
            for (const b of WORKBENCH_BINDINGS) expect(has(rows, b.keys)).toBe(false)
        }
    })

    it('the full embed advertises EVERY wired binding, with its exact key text', () => {
        for (const build of [listShortcuts, columnsShortcuts]) {
            const rows = build({ palette: true, contextMenu: true, verbs: true })
            for (const b of WORKBENCH_BINDINGS) {
                expect(rows).toContainEqual([b.label, b.keys])
            }
        }
    })

    it('verbs is independent of palette / contextMenu', () => {
        const verbsOnly = listShortcuts({ verbs: true })
        expect(has(verbsOnly, 'F2')).toBe(true)
        expect(has(verbsOnly, '⌘K')).toBe(false)
        expect(has(verbsOnly, 'Shift+F10')).toBe(false)
    })

    it("'?' stays last even with every new row switched on", () => {
        const rows = listShortcuts({ palette: true, contextMenu: true, verbs: true, grid: true })
        expect(rows[rows.length - 1][1]).toBe('?')
    })
})
