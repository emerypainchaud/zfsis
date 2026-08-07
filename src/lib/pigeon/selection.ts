// Ported from pigeon (internal, gitlab.pitchblackcompany.com/operations/infrastructure/pigeon) core/ui/src/lib/util/selection.js — internal-use license.
//
// The click-selection grammar every file manager shares (Goal #372 item 3).
//
// User report: *"it selects on clicks, but it should be with ctrl/cmd or shift
// select"*. The columns view toggle-ACCUMULATED on a plain click (click three
// files, three stay selected) and had no Shift-range at all; list/grid replaced
// on a plain click but UNIONED a Shift-range into whatever was already selected.
// Two views, two different grammars, neither fully standard.
//
// PURE, like util/miller-nav.js and util/context-menu.js, and for the same
// reason: the repo's vitest has no component harness (no jsdom), so the part
// worth pinning — which exact SET a gesture produces — has to live where it can
// be asserted directly. It is also the only way the two browser components can
// stop drifting: they now call ONE function.
//
// The grammar (Finder / Explorer / GNOME Files all agree):
//
//   plain click       → selection becomes exactly this row       (replace + re-anchor)
//   Ctrl/Cmd + click  → this row joins or leaves the selection    (toggle + re-anchor)
//   Shift + click     → the contiguous run anchor…row             (replace with the range)
//   Ctrl/Cmd + Shift  → that range added to the current selection (union)
//
// DISPLAY ROWS vs REAL ENTRIES: a collapsed frame run (`sh0470.[1001-1150].exr`)
// is ONE row standing for 150 real files, and selecting it means selecting all
// 150. So a row is addressed by its index and resolved to `[path, info]` pairs
// through the caller's `infosAt`. That accessor is LAZY on purpose — a shot
// directory can hold six figures of frames, and materializing every row's pairs
// on every click would make clicking cost O(all entries) instead of O(one row).

/** The value a selection Map carries for one real filesystem entry. */
export interface EntryInfo {
    path: string
    name: string
    isDir?: boolean
    size?: number
}

/** `path → info` for every real entry ONE display row stands for. */
export type RowInfos = Map<string, EntryInfo> | Array<[string, EntryInfo]>

export interface SelectionClickOptions {
    /** total display rows (bounds the index + the range) */
    rowCount?: number
    /** the real `path → info` entries display row `i` stands for */
    infosAt?: (i: number) => RowInfos | null | undefined
    /** the clicked display row */
    index?: number
    /** the current selection */
    selected?: Map<string, EntryInfo>
    /** the anchor row index, or -1 when there is none */
    anchor?: number
    /** Ctrl (Windows/Linux) or Cmd (macOS) was held */
    ctrl?: boolean
    /** Shift was held */
    shift?: boolean
}

export interface SelectionClickResult {
    selected: Map<string, EntryInfo>
    anchor: number
}

/**
 * The ANCHOR is the LAST-TOUCHED row: plain-clicked, arrowed to, or Ctrl-toggled.
 *
 * Goal #379 (2026-07-28) RE-RATIFIED this to match the OS exactly, reversing
 * #372's stays-put deviation (which this comment used to defend). Explorer and
 * Finder both re-anchor on Ctrl/Cmd+click, and the users are Windows-first
 * artists for whom selection is muscle memory — an invisible deviation from the
 * OS reads as BROKEN rather than as different (Jakob's law). The stays-put
 * behavior protected "Ctrl-pick a few rows, then Shift-extend from the row I
 * originally clicked", a pattern Explorer users never reach for because their OS
 * has never done it. So: a Ctrl/Cmd-toggle MOVES the anchor to the toggled row,
 * and a following Shift+click ranges from there.
 *
 * If this is ever reversed AGAIN, it is still one line in the `ctrl` branch —
 * but it is a user-facing grammar change both times, so it needs a ratification,
 * not a tidy-up.
 *
 * @returns a NEW Map (never the one passed in — the components bind it, so
 *          mutation in place wouldn't re-render) plus the anchor to carry forward.
 */
export function applySelectionClick({
    rowCount = 0,
    infosAt = () => [],
    index = -1,
    selected = new Map<string, EntryInfo>(),
    anchor = -1,
    ctrl = false,
    shift = false,
}: SelectionClickOptions = {}): SelectionClickResult {
    if (!(index >= 0 && index < rowCount)) return { selected, anchor }
    const pairsAt = (i: number): Array<[string, EntryInfo]> => {
        const v = infosAt(i)
        if (!v) return []
        return v instanceof Map ? [...v] : v
    }

    // Shift+click — the contiguous run between the anchor and the click. Without
    // a usable anchor (nothing clicked yet, or the anchor row has since been
    // filtered/navigated away) there is no range to draw, so it degrades to a
    // plain click, which is also what re-establishes the anchor.
    if (shift && anchor >= 0 && anchor < rowCount) {
        const lo = Math.min(anchor, index)
        const hi = Math.max(anchor, index)
        const next = ctrl ? new Map(selected) : new Map<string, EntryInfo>()
        for (let i = lo; i <= hi; i++) for (const [p, info] of pairsAt(i)) next.set(p, info)
        return { selected: next, anchor }
    }

    // Ctrl/Cmd+click — toggle this row. A run counts as selected only when EVERY
    // frame is, so a partially-selected run fills rather than empties (one press
    // completes it) — the same tri-state rule the row checkbox has always used.
    if (ctrl) {
        const own = pairsAt(index)
        const whole = own.length > 0 && own.every(([p]) => selected.has(p))
        const next = new Map(selected)
        for (const [p, info] of own) {
            if (whole) next.delete(p)
            else next.set(p, info)
        }
        // The toggled row BECOMES the anchor (Goal #379 — the Explorer/Finder
        // rule, see the block comment above), so a following Shift+click ranges
        // from the row the user last actually touched.
        return { selected: next, anchor: index }
    }

    // Plain click — this row and nothing else, and it becomes the anchor.
    return { selected: new Map(pairsAt(index)), anchor: index }
}
