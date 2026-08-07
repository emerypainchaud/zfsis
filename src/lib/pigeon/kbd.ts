// Ported from pigeon (internal, gitlab.pitchblackcompany.com/operations/infrastructure/pigeon) core/ui/src/lib/util/kbd.js — internal-use license.
//
// Keyboard helpers + the shortcut-legend vocabularies (Goal #368 SC-5).
//
// PURE + shared so the two file-browser views (list/grid and columns) apply the
// SAME text-input guard and the legends can't drift. The repo's vitest can only
// reach plain modules, so the legend contents (which the SC asserts must
// include ⌘K, Enter, arrow-nav, Space) and the input guard live here where they
// can be tested directly.
//
// ZFSIS NOTE: pigeon read the pane-verb rows from `util/wb-keys.js`, whose other
// half is a keydown RESOLVER wired to pigeon's workbench state (tabs, maximize,
// modal chain, capability gate). Only the BINDING TABLE is portable, so it lives
// here — the legend is still RENDERED from the same table the keydown wiring
// must read, which is the property the original was protecting.

// A '?' (or any browser key) pressed while a text field is focused must reach
// the field, not toggle the shortcut legend. The list view's handleKey has
// always guarded on this; the columns view gained no legend until #368, so its
// handler must guard the same way (SC-5c: '?' in the path-edit input does NOT
// open it).
export function isTextInputTarget(tagName: string | null | undefined): boolean {
    return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT'
}

/** One wired pane verb. `keys` is BOTH the legend text and the test's input. */
export interface PaneBinding {
    verb: string
    keys: string
    label: string
    /** 'list' marks a binding that only fires while focus is inside a file listing */
    scope?: string
}

/**
 * The complete wired set (pigeon's `WORKBENCH_BINDINGS`, verbatim). `keys` is
 * BOTH the legend text and the test's input, so a binding cannot be renamed in
 * one place only.
 *
 * Deliberately NOT bound (pigeon's note, still true here):
 *   Ctrl+T / Ctrl+W  — a half-working tab grammar is worse than none.
 *   Ctrl+K, Ctrl+L   — already owned (palette / path-edit).
 */
export const WORKBENCH_BINDINGS: PaneBinding[] = [
    { verb: 'selectAll', keys: 'Ctrl+A', label: 'Select all' },
    { verb: 'clearSelection', keys: 'Esc', label: 'Clear selection' },
    { verb: 'trash', keys: 'Delete', label: 'Move to trash' },
    { verb: 'rename', keys: 'F2', label: 'Rename' },
    { verb: 'copy', keys: 'Ctrl+C', label: 'Copy' },
    { verb: 'cut', keys: 'Ctrl+X', label: 'Cut' },
    { verb: 'paste', keys: 'Ctrl+V', label: 'Paste here' },
    { verb: 'sendToOther', keys: 'Ctrl+Enter', label: 'Send to other pane' },
    { verb: 'switchPane', keys: 'Tab', label: 'Switch pane (in the file list)', scope: 'list' },
]

/** The key text for one verb — what the ⌘K palette shows beside that entry. */
export function keysFor(verb: string): string {
    return WORKBENCH_BINDINGS.find(b => b.verb === verb)?.keys || ''
}

/** One legend row: `[what it does, the key text]`. */
export type ShortcutRow = [string, string]

// --- legend composition (Goal #372 item 4) ---------------------------------
//
// The ⌘K and Shift+F10 lines are NOT universally true. The file browser is
// embedded in more than one place, and only some embeds mount a command palette
// or wire `oncontextmenu`. Listing keys that do nothing where they're listed is
// worse than listing nothing: the user presses ⌘K, nothing happens, and the
// legend has lied.
//
// So each conditional line is gated on the condition that actually makes it work
// (SC-4), and the two conditions are independent rather than one blunt flag:
//   * `palette`     — a command palette exists in this embed
//   * `contextMenu` — the embed wired an `oncontextmenu` handler, which IS what
//                     makes Shift+F10 do anything (see isContextMenuKey)
// Base rows (arrow nav, Enter, Space, '?') are always true and always listed.

const LIST_BASE: ShortcutRow[] = [
    ['Move focus', '↑ ↓'],
    ['Open folder', 'Enter'],
    ['Up one level', 'Backspace'],
    ['Select / deselect', 'Space'],
    ['Select just this', 'Click'],
    ['Add / remove one', 'Ctrl+click'],
    ['Range select', 'Shift+click'],
    // Goal #379 truth fix: the union-range gesture has always worked (it is the
    // `ctrl && shift` branch of selection.ts) and was never listed.
    ['Add a range', 'Ctrl+Shift+click'],
    ['Edit path', 'Ctrl+L'],
]

// Goal #379 truth fix: in GRID layout ← → move by one tile (the list view binds
// them only when layout === 'grid'), which no legend said.
const GRID_ROW: ShortcutRow = ['Move left / right', '← →']

const COLUMNS_BASE: ShortcutRow[] = [
    ['Move within column', '↑ ↓'],
    ['Into folder', '→'],
    ['Back to parent', '←'],
    ['Open / expand run', 'Enter'],
    ['Select / deselect', 'Space'],
    ['Select just this', 'Click'],
    ['Add / remove one', 'Ctrl+click'],
    ['Range select', 'Shift+click'],
    ['Add a range', 'Ctrl+Shift+click'],
]

export interface LegendOptions {
    palette?: boolean
    contextMenu?: boolean
    verbs?: boolean
    grid?: boolean
}

function withOptional(base: ShortcutRow[], { palette = false, contextMenu = false, verbs = false, grid = false }: LegendOptions = {}): ShortcutRow[] {
    const out = [...base]
    if (grid) out.push(GRID_ROW)
    // Goal #379: the pane VERB rows are RENDERED from the binding table — the
    // same table the keydown resolver is built from — so a legend row and its
    // wiring cannot disagree. Conditional because only the full embed wires them
    // (a picker embed must not promise keys that do nothing there — the #372
    // SC-4 rule).
    if (verbs) for (const b of WORKBENCH_BINDINGS) out.push([b.label, b.keys])
    if (palette) out.push(['Command palette', '⌘K'])
    if (contextMenu) out.push(['Right-click menu', 'Shift+F10'])
    out.push(['This panel', '?'])
    return out
}

/** List/grid legend for one embed's capabilities. */
export function listShortcuts(opts?: LegendOptions): ShortcutRow[] { return withOptional(LIST_BASE, opts) }

/** Columns (Miller) legend for one embed's capabilities. */
export function columnsShortcuts(opts?: LegendOptions): ShortcutRow[] { return withOptional(COLUMNS_BASE, opts) }

// The full legends — every optional line present. This is the shape a
// fully-featured embed renders, and what #368's SC-5 assertions are written
// against.
export const LIST_SHORTCUTS = listShortcuts({ palette: true, contextMenu: true, verbs: true, grid: true })
export const COLUMNS_SHORTCUTS = columnsShortcuts({ palette: true, contextMenu: true, verbs: true })
