// Ported from pigeon (internal, gitlab.pitchblackcompany.com/operations/infrastructure/pigeon) core/ui/src/lib/util/context-menu.js — internal-use license.
//
// Placement + focus + keyboard helpers for the right-click menu (Goal #368 SC-3).
//
// PURE, split out of the shell component because the repo's vitest setup can
// only reach plain modules (node environment, no component-test harness) and
// these are the bits whose edge cases shipped broken in v1.127.0 and are
// therefore worth pinning: `clampMenuPosition` (viewport clamp), `ensureFocusable`
// (focus return to a non-focusable row) and `isContextMenuKey` (keyboard open).
// The `ContextMenu` component in `components/ui` owns rendering and keyboard nav.
//
// WHAT USED TO BE HERE. Pigeon's port also carried `rowContextMenu` /
// `emptyContextMenu`, capability-gated item BUILDERS for a multi-role cluster
// tool. ZFSIS is a single-user desktop app with no roles, and the pane builds its
// own items inline (`FilePane.menuItems`), so the builders were dead the day they
// landed — never imported, only tested. They are gone rather than kept "in case":
// a gate for capabilities that do not exist yet would be guesswork, and the real
// one can be written against the real requirement.

/** The keydown fields `isContextMenuKey` inspects. */
export interface ContextMenuKeyEvent {
    key?: string
    shiftKey?: boolean
}

/** True when a keystroke should open the context menu on the focused row
 *  (Shift+F10 or the dedicated ContextMenu key) — a11y parity for mouse-less use. */
export function isContextMenuKey(ev: ContextMenuKeyEvent | null | undefined): boolean {
    if (!ev) return false
    return ev.key === 'ContextMenu' || !!(ev.shiftKey && ev.key === 'F10')
}

export interface ClampMenuPositionOptions {
    x?: number
    y?: number
    width?: number
    height?: number
    viewportWidth?: number
    viewportHeight?: number
    pad?: number
}

/**
 * Clamp/flip a menu of `width`×`height` opened at click point (`x`,`y`) so the
 * WHOLE rect stays inside a `viewportWidth`×`viewportHeight` viewport (SC-3).
 *
 * Flip first (put the menu on the other side of the cursor, the Finder/Explorer
 * behavior), and only if that still overflows — a menu wider/taller than the
 * space either side of the cursor — pin it to the far edge. A menu LARGER than
 * the viewport itself cannot fit; it is pinned at `pad` and overflows the far
 * edge, which is the only remaining option (asserted in the tests so the
 * degradation is deliberate rather than a surprise).
 *
 * Pure, so the corner cases (right edge, bottom edge, both, oversized menu) are
 * unit-testable — the component only supplies the measured rect + window size.
 *
 * @returns viewport-relative position (position:fixed)
 */
export function clampMenuPosition({ x = 0, y = 0, width = 0, height = 0,
                                    viewportWidth = 0, viewportHeight = 0, pad = 8 }: ClampMenuPositionOptions = {}): { left: number; top: number } {
    let left = x, top = y
    if (left + width > viewportWidth - pad) left = Math.max(pad, x - width)                   // flip left of cursor
    if (left + width > viewportWidth - pad) left = Math.max(pad, viewportWidth - width - pad) // still over → pin right edge
    if (top + height > viewportHeight - pad) top = Math.max(pad, y - height)                  // flip above cursor
    if (top + height > viewportHeight - pad) top = Math.max(pad, viewportHeight - height - pad)
    return { left, top }
}

/** The element surface `ensureFocusable` needs (so tests can fake a row). */
export interface FocusableLike {
    focus?: unknown
    tabIndex?: number
    hasAttribute?: (name: string) => boolean
    setAttribute?: (name: string, value: string) => void
}

/**
 * Make `el` programmatically focusable, so `el.focus()` actually moves focus.
 *
 * Why this exists: the workbench's LIST and GRID rows are plain `<div>`s with no
 * `tabindex`, so restoring focus to the triggering row after the menu closed was
 * a silent no-op (`document.activeElement` fell back to `<body>`). Adding
 * `tabindex="-1"` makes the row focusable programmatically WITHOUT putting it in
 * the tab order.
 *
 * An element that already declares a `tabindex` is left alone — that is the
 * COLUMNS roving-tabindex contract (rows carry `tabindex` 0/-1 and the component
 * owns which is which); overwriting it would break keyboard navigation.
 * Natively-focusable elements (`tabIndex >= 0`, e.g. `<button>`) need nothing.
 *
 * @returns the element (focusable), or null when there is none
 */
export function ensureFocusable<T extends FocusableLike>(el: T | null | undefined): T | null {
    if (!el || typeof el.focus !== 'function') return null
    const declared = typeof el.hasAttribute === 'function' && el.hasAttribute('tabindex')
    if (!declared && !((el.tabIndex ?? -1) >= 0) && typeof el.setAttribute === 'function') {
        el.setAttribute('tabindex', '-1')
    }
    return el
}
