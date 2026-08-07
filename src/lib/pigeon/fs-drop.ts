// In the manner of pigeon's core/ui/src/lib/util/fs-drag.js — internal-use license.
//
// What a drop MEANS, as pure predicates.
//
// Pigeon's `fs-drag.js` is the same IDEA with different content: there, the
// rules that had to stop drifting were the capability gates (`canDragRows`,
// `canDropTransfer`, `dropTransferMode`), because a drop could start a copy or a
// move depending on a modifier and on what the operator was allowed to do. Its
// stated reason for existing is the one that applies here verbatim: "the three
// gate SITES live in the components; this file is the single source of the rule
// so the three can't drift", and a rule inside a component cannot be asserted by
// this repo's vitest.
//
// ZFSIS has no viewer/operator split and no copy/move modifier — every drop is a
// move, and the backend authorises it — so the rules worth pinning are the
// GEOMETRIC ones instead: which directory a drop lands in when list rows, grid
// tiles, column cells and three kinds of background are all live targets at
// once, and which drops are refused before a job is ever queued.
//
// The drop sites are now four (list row, grid tile, column cell, background) in
// two components, so this file is what keeps them saying the same thing.
//
// A NOTE ON WHAT THE HIGHLIGHT CAN KNOW. During `dragover` the browser refuses
// to hand over `dataTransfer` DATA (only its `types`) — that is a deliberate
// privacy rule, not an oversight. So the highlight is geometric: it can tell
// "this is one of our entry drags" from the types list and nothing more. The
// guards below therefore run at DROP time, where the payload is readable. A
// refused drop is silent for the two cases the user did not mean as an action
// (dropping something back where it already lives) and explained for the two
// they did (dropping a folder into itself).

import { ENTRY_MIME } from './drag'

/** The parent directory of an absolute path. `/a/b/c` → `/a/b`. */
export function parentDir(path: string): string {
    const cut = path.lastIndexOf('/')
    // `/top` → `/`, not `''`: the empty string is not a directory, and a
    // caller comparing it against a real dest would silently never match.
    if (cut <= 0) return '/'
    return path.slice(0, cut)
}

/**
 * Is `path` strictly inside `ancestor`?
 *
 * The trailing separator is not optional. Without it `/vol/plates_old` reads as
 * inside `/vol/plates`, and the self-drop guard would refuse a perfectly legal
 * move between two sibling directories that happen to share a prefix.
 */
export function isInside(ancestor: string, path: string): boolean {
    if (!ancestor || !path) return false
    const base = ancestor.endsWith('/') ? ancestor : `${ancestor}/`
    return path.startsWith(base)
}

/**
 * Is this drag one of ours?
 *
 * Read from `dataTransfer.types`, which IS available during dragover — so a
 * drag of a desktop file, a text selection or a browser link never lights up a
 * folder row as if the app were about to move it somewhere.
 */
export function hasEntryPayload(types: readonly string[] | DOMStringList | null | undefined): boolean {
    if (!types) return false
    // DOMStringList has `contains`; a plain array does not. Array.from covers
    // both without asking callers to normalise first.
    return Array.from(types as ArrayLike<string>).includes(ENTRY_MIME)
}

/**
 * Which directory a drop lands in.
 *
 * EXACTLY ONE target is active at a time, and a hovered folder always wins over
 * the background it is drawn on. This is the whole of the precedence rule, in
 * one place, so the views cannot disagree about what is highlighted versus what
 * would actually receive the files.
 */
export function dropDestination(
    hoveredFolder: string | null | undefined,
    backgroundDir: string | null | undefined
): string | null {
    return hoveredFolder || backgroundDir || null
}

/** The one thing this module needs of a DOM element: can it contain a node. */
export interface ContainmentTarget {
    contains(node: unknown): boolean
}

/**
 * Is this `dragleave` a real departure from the element that fired it?
 *
 * `dragleave` also fires on a parent the instant the pointer crosses into one of
 * its OWN children — a folder row is a glyph, a name and a chevron, so simply
 * moving across the row fires several. Only a leave whose `relatedTarget` lands
 * outside `currentTarget` means the pointer actually left.
 *
 * Both drop targets need this and for the same reason. Without it on a folder
 * row the 600ms spring-load timer is cancelled and re-armed every time the
 * pointer crosses one of the row's own spans, so a folder held steady under the
 * pointer never springs open — the gesture the whole timer exists for.
 *
 * A null `relatedTarget` (the pointer left the window, or landed on something
 * that is not a node) IS a departure: nothing can be contained by anything.
 */
export function isRealDragLeave(
    currentTarget: ContainmentTarget | null | undefined,
    relatedTarget: unknown
): boolean {
    if (!currentTarget || !relatedTarget) return true
    return !currentTarget.contains(relatedTarget)
}

/** Why a drop does nothing. `null` in `DropPlan.reason` means "go ahead". */
export type DropRefusal = 'empty' | 'same-dir' | 'into-self' | 'into-descendant'

export interface DropPlan {
    /** the directory the sources would move into */
    dest: string
    /** the sources that would actually move — never includes a no-op */
    sources: string[]
    /** why nothing happens, or null when the move is on */
    reason: DropRefusal | null
}

/**
 * Decide a drop before anything is queued.
 *
 * The order of the guards is the point:
 *
 *   1. nothing to move, or nowhere to move it   → `empty`
 *   2. the destination IS one of the things being dragged → `into-self`
 *   3. the destination is INSIDE one of them    → `into-descendant`
 *   4. everything left already lives there      → `same-dir`
 *
 * (3) is checked before (4) because a mixed drag — one folder plus a file that
 * already sits in the destination — is still an illegal move of the folder, and
 * discovering that only after the harmless half was filtered away would let it
 * through. The backend refuses (2) and (3) as well; this exists so the refusal
 * is instant and legible rather than arriving as a failed job.
 */
export function planDrop(sources: string[], dest: string | null | undefined): DropPlan {
    const to = dest ?? ''
    if (!to || sources.length === 0) return { dest: to, sources: [], reason: 'empty' }

    if (sources.includes(to)) return { dest: to, sources: [], reason: 'into-self' }
    if (sources.some((source) => isInside(source, to))) {
        return { dest: to, sources: [], reason: 'into-descendant' }
    }

    // Dropping onto the folder something already lives in is a no-op, not an
    // error — silently ignoring it beats a job that renames every file to -1.
    // Filtered per source rather than all-or-nothing, so a drag that mixes
    // "already here" with "not here" still moves the half that means something.
    const moving = sources.filter((source) => parentDir(source) !== to)
    if (moving.length === 0) return { dest: to, sources: [], reason: 'same-dir' }

    return { dest: to, sources: moving, reason: null }
}

/**
 * What to tell the user about a refusal — `null` when the honest answer is
 * nothing.
 *
 * Dropping a file back into its own folder is not a mistake worth a toast: the
 * user aimed at where the file already is, saw it not move, and that is the
 * complete story. Dropping a folder into itself IS worth one, because the
 * highlight promised a destination and then nothing happened, and the reason is
 * not visible on screen.
 */
export function dropRefusalMessage(reason: DropRefusal | null): string | null {
    switch (reason) {
        case 'into-self':
            return 'A folder cannot be moved into itself.'
        case 'into-descendant':
            return 'A folder cannot be moved into one of its own subfolders.'
        default:
            return null
    }
}
