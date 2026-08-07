// Ported from pigeon (internal, gitlab.pitchblackcompany.com/operations/infrastructure/pigeon) core/ui/src/lib/util/miller-nav.js — internal-use license.
//
// Miller-columns keyboard navigation model (PB-319 #1).
//
// PURE logic, deliberately split out of the columns view: "which cell does this
// keystroke move to, and does it trigger an action" is the part worth
// regression-testing, and this repo's vitest runs in a node environment with no
// component harness. The component keeps the DOM concerns — roving tabindex,
// scrollIntoView, fetching a descended column.
//
// The Finder column-view model:
//   ↑ ↓        move within the focused column
//   →          drill into the focused folder (stepping into an ALREADY-open
//              folder's loaded column costs no refetch)
//   ←          climb to the parent column, landing on the row you came through
//   Enter      folder → descend; file → select
//   Space      select either
//   Home/End   first/last row of the focused column
//
// `cols` is the columns view's column array: [{path, entries, error, open}].
// `visible(col)` supplies the DOTFILE-FILTERED, sequence-COLLAPSED display-row
// list, so every row index here indexes the list the user actually sees — never
// raw `col.entries`. That is also why the model is generic over the row type: a
// collapsed frame run is one row here exactly as it is in the list view.
//
// ZFSIS ADAPTATION: types only. The decision table, the clamping, the "adopt the
// deepest column when there is no cursor" bootstrap and the `open`-marker climb
// are pigeon's, unchanged — including the deliberate `null` return for keys the
// model does not own, which is what lets the caller skip `preventDefault` and
// hand the keystroke on to type-ahead or to the window.

/** The minimum a display row needs for this model; real rows carry more. */
export interface MillerEntry {
    name: string
    isDir?: boolean
}

/** One column of the walk: a directory, its rows, and which row is opened. */
export interface MillerColumn<E extends MillerEntry = MillerEntry> {
    path: string
    entries: E[]
    error?: string | null
    /** the NAME of the row whose column sits to the right, or null */
    open?: string | null
}

/** The keyboard cursor: a column index and a row index within its VISIBLE rows. */
export interface MillerFocus {
    col: number
    row: number
}

/** What the component must go and do — the model never fetches or mutates. */
export interface MillerAction<E extends MillerEntry = MillerEntry> {
    type: 'descend' | 'select'
    /** the column the entry lives in */
    ci: number
    entry: E
}

/** `focus: null` means "the cursor stays put"; `action: null` means "nothing to do". */
export interface MillerResult<E extends MillerEntry = MillerEntry> {
    focus: MillerFocus | null
    action: MillerAction<E> | null
}

export interface MillerNavOptions<E extends MillerEntry = MillerEntry> {
    cols?: Array<MillerColumn<E>>
    focus?: MillerFocus
    /** the dotfile-filtered, run-collapsed rows of one column */
    visible: (col: MillerColumn<E>) => E[]
}

export const NAV_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' ', 'Home', 'End']

/**
 * @returns `null` when the key isn't ours (the caller must NOT preventDefault),
 *   or a {focus, action} decision when it is handled.
 */
export function millerNav<E extends MillerEntry = MillerEntry>(
    key: string,
    { cols = [], focus = { col: -1, row: -1 }, visible }: MillerNavOptions<E>
): MillerResult<E> | null {
    if (!NAV_KEYS.includes(key)) return null

    const visAt = (ci: number): E[] => (cols[ci] ? visible(cols[ci]) : [])
    // Clamp into range; an empty column yields null so the cursor stays where
    // it is rather than pointing at a row that doesn't exist.
    const at = (ci: number, ri: number): MillerFocus | null => {
        const n = visAt(ci).length
        if (!n) return null
        return { col: ci, row: Math.max(0, Math.min(ri, n - 1)) }
    }
    const nothing: MillerResult<E> = { focus: null, action: null }

    // No cursor yet (the user tabbed in): adopt the deepest column instead of
    // acting on a row they never chose.
    if (focus.col < 0 || !cols[focus.col]) {
        return { focus: at(Math.max(0, cols.length - 1), 0), action: null }
    }

    const entry = visAt(focus.col)[focus.row] ?? null

    switch (key) {
        case 'ArrowDown': return { focus: at(focus.col, focus.row + 1), action: null }
        case 'ArrowUp':   return { focus: at(focus.col, focus.row - 1), action: null }
        case 'Home':      return { focus: at(focus.col, 0), action: null }
        case 'End':       return { focus: at(focus.col, visAt(focus.col).length - 1), action: null }

        case 'ArrowLeft': {
            if (focus.col <= 0) return nothing
            const parent = cols[focus.col - 1]
            // Land on the row we descended through, not row 0.
            const ri = visible(parent).findIndex((x) => x.name === parent.open)
            return { focus: at(focus.col - 1, ri < 0 ? 0 : ri), action: null }
        }

        case 'ArrowRight': {
            if (!entry?.isDir) return nothing
            if (cols[focus.col].open === entry.name && cols[focus.col + 1]) {
                return { focus: at(focus.col + 1, 0), action: null }   // already loaded — no refetch
            }
            return { focus: null, action: { type: 'descend', ci: focus.col, entry } }
        }

        case 'Enter':
            if (!entry) return nothing
            return entry.isDir
                ? { focus: null, action: { type: 'descend', ci: focus.col, entry } }
                : { focus: null, action: { type: 'select', ci: focus.col, entry } }

        case ' ':
            return entry ? { focus: null, action: { type: 'select', ci: focus.col, entry } } : nothing
    }
    return nothing
}
