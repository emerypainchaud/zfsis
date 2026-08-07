import { describe, it, expect } from 'vitest'
import { isContextMenuKey, clampMenuPosition, ensureFocusable } from '../context-menu'

// The three helpers the app actually calls. The capability-gated item BUILDERS
// this file also used to cover (`rowContextMenu` / `emptyContextMenu`) were
// deleted along with their tests: they were a port of pigeon's multi-role
// cluster menu, never imported by anything here, and the pane builds its own
// items inline. See the note at the top of `context-menu.ts`.

describe('isContextMenuKey — keyboard a11y open (SC-3)', () => {
    it('matches the ContextMenu key and Shift+F10', () => {
        expect(isContextMenuKey({ key: 'ContextMenu' })).toBe(true)
        expect(isContextMenuKey({ key: 'F10', shiftKey: true })).toBe(true)
    })
    it('does NOT match plain F10, other keys, or a null event', () => {
        expect(isContextMenuKey({ key: 'F10', shiftKey: false })).toBe(false)
        expect(isContextMenuKey({ key: 'Enter' })).toBe(false)
        expect(isContextMenuKey(null)).toBe(false)
    })
})

// --- Goal #368 SC-3 follow-up (v1.127.1): the two placement/focus defects the
// v1.127.0 deploy verification found. Both of these FAIL against the shipped
// behavior, which is the mutation they guard:
//   * clamp — the component had a SECOND effect that re-wrote `pos` from the raw
//     (x,y) after the clamp, so the effective position was the raw click point;
//     every "stays on screen" assertion below is violated by `{left:x, top:y}`.
//   * focus — the row was focused WITHOUT being made focusable, and .focus() on
//     a tabindex-less <div> is a no-op (the fake element below models that rule).

const VW = 1680, VH = 1000, PAD = 8      // the viewport the defect was seen at
const MW = 200, MH = 260                 // a plausible measured menu rect
const fits = ({ left, top }: { left: number; top: number }, w = MW, h = MH) =>
    left >= 0 && top >= 0 && left + w <= VW - PAD && top + h <= VH - PAD

describe('clampMenuPosition — the menu stays fully on-screen (SC-3)', () => {
    it('leaves a mid-viewport click point untouched', () => {
        const p = clampMenuPosition({ x: 400, y: 300, width: MW, height: MH,
            viewportWidth: VW, viewportHeight: VH })
        expect(p).toEqual({ left: 400, top: 300 })
        expect(fits(p)).toBe(true)
    })

    it('BOTTOM-RIGHT corner: flips both axes and fits (the reported failure)', () => {
        const x = VW - 10, y = VH - 10
        const p = clampMenuPosition({ x, y, width: MW, height: MH,
            viewportWidth: VW, viewportHeight: VH })
        expect(fits(p)).toBe(true)
        expect(p.left).toBe(x - MW)     // flipped left of the cursor
        expect(p.top).toBe(y - MH)      // flipped above the cursor
        expect(p.left).not.toBe(x)      // ← the raw point (old behavior) overflows
        expect(p.top).not.toBe(y)
    })

    it('RIGHT edge only: flips horizontally, keeps the vertical click point', () => {
        const p = clampMenuPosition({ x: VW - 40, y: 120, width: MW, height: MH,
            viewportWidth: VW, viewportHeight: VH })
        expect(fits(p)).toBe(true)
        expect(p.left).toBe(VW - 40 - MW)
        expect(p.top).toBe(120)
    })

    it('BOTTOM edge only: flips vertically, keeps the horizontal click point', () => {
        const p = clampMenuPosition({ x: 300, y: VH - 30, width: MW, height: MH,
            viewportWidth: VW, viewportHeight: VH })
        expect(fits(p)).toBe(true)
        expect(p.left).toBe(300)
        expect(p.top).toBe(VH - 30 - MH)
    })

    it('every corner and edge of the viewport fits', () => {
        for (const x of [0, 1, VW / 2, VW - 1, VW]) {
            for (const y of [0, 1, VH / 2, VH - 1, VH]) {
                const p = clampMenuPosition({ x, y, width: MW, height: MH,
                    viewportWidth: VW, viewportHeight: VH })
                expect(fits(p), `overflow at (${x},${y}) -> ${JSON.stringify(p)}`).toBe(true)
            }
        }
    })

    it('PINS to the edge when even the flip would overflow', () => {
        // A click AT the very edge: flipping puts the menu's far side back on
        // the cursor (still past the pad), so the second pass pins it instead.
        const p = clampMenuPosition({ x: VW, y: VH, width: MW, height: MH,
            viewportWidth: VW, viewportHeight: VH })
        expect(p).toEqual({ left: VW - MW - PAD, top: VH - MH - PAD })
        expect(fits(p)).toBe(true)
    })

    it('a menu LARGER than the viewport degrades to the padded origin', () => {
        // Nothing fits; pinning at `pad` (rather than a negative offset) keeps
        // the menu's first items reachable. Deliberate, hence asserted.
        const p = clampMenuPosition({ x: 100, y: 100, width: 500, height: 500,
            viewportWidth: 300, viewportHeight: 300 })
        expect(p).toEqual({ left: PAD, top: PAD })
    })

    it('never returns a negative offset', () => {
        const p = clampMenuPosition({ x: 5, y: 5, width: MW, height: MH,
            viewportWidth: 180, viewportHeight: 200 })
        expect(p.left).toBeGreaterThanOrEqual(0)
        expect(p.top).toBeGreaterThanOrEqual(0)
    })
})

// A minimal element honoring the ONE DOM rule this fix turns on: .focus() moves
// focus only when the element is focusable (natively, or via a tabindex attr).
function fakeRow({ tabindex = null, native = false }: { tabindex?: string | null; native?: boolean } = {}) {
    const attrs: Record<string, string> = tabindex === null ? {} : { tabindex: String(tabindex) }
    return {
        attrs,
        focused: false,
        get tabIndex() { return 'tabindex' in attrs ? Number(attrs.tabindex) : (native ? 0 : -1) },
        hasAttribute(n: string) { return n in attrs },
        setAttribute(n: string, v: string) { attrs[n] = String(v) },
        focus(this: { focused: boolean; tabIndex: number }) { if ('tabindex' in attrs || this.tabIndex >= 0) this.focused = true },
    }
}

describe('ensureFocusable — focus returns to the triggering row (SC-3)', () => {
    it('a LIST/GRID row (<div>, no tabindex) does NOT take focus unaided', () => {
        const row = fakeRow()               // the shipped behavior…
        row.focus()
        expect(row.focused).toBe(false)     // …focus fell through to <body>
    })

    it('…and DOES once made focusable', () => {
        const row = fakeRow()
        expect(ensureFocusable(row)).toBe(row)
        expect(row.attrs.tabindex).toBe('-1')   // programmatic only, not tab-reachable
        row.focus()
        expect(row.focused).toBe(true)
    })

    it('leaves a COLUMNS roving tabindex alone (both states)', () => {
        for (const t of ['0', '-1']) {
            const row = fakeRow({ tabindex: t })
            ensureFocusable(row)
            expect(row.attrs.tabindex).toBe(t)  // roving contract untouched
            row.focus()
            expect(row.focused).toBe(true)
        }
    })

    it('leaves a natively focusable element (<button>) unannotated', () => {
        const btn = fakeRow({ native: true })
        ensureFocusable(btn)
        expect(btn.hasAttribute('tabindex')).toBe(false)
        btn.focus()
        expect(btn.focused).toBe(true)
    })

    it('returns null for no element / a non-element (empty-space menu)', () => {
        expect(ensureFocusable(null)).toBe(null)
        expect(ensureFocusable(undefined)).toBe(null)
        expect(ensureFocusable({})).toBe(null)
    })
})
