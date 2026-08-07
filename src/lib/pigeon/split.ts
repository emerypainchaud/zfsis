// Ported from pigeon (internal, gitlab.pitchblackcompany.com/operations/infrastructure/pigeon) core/ui/src/lib/util/split.js — internal-use license.
//
// Workbench pane-splitter geometry — goal #376 (Chunk B3).
//
// PURE, split out of the shell component for the same reason as
// util/context-menu.js: the repo's vitest setup can only reach plain modules
// (there is no component-test harness), and the splitter has real behavior
// worth pinning — a clamped range, a pointer→percent mapping, a keyboard nudge
// (the a11y contract: `role="separator"` promises arrow-key resize), and a
// double-click reset. The component keeps the DOM/DOM-events; this file owns
// the arithmetic.

/** Narrowest either pane may get, as a percentage of the pane row. */
export const SPLIT_MIN = 20
/** Widest either pane may get (mirror of SPLIT_MIN). */
export const SPLIT_MAX = 80
/** Equal columns — what a fresh session starts at and what dblclick restores. */
export const SPLIT_DEFAULT = 50
/** Percentage points one arrow keypress moves the split. */
export const SPLIT_STEP = 2

/** The `localStorage`-shaped subset this module touches (so tests can fake it). */
export interface SplitStorage {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
}

export interface SplitRect {
    left?: number
    width?: number
}

export interface GridColumnsOptions {
    split?: number
    /** 0 or 1 when that pane is maximized; -1 for the normal two-pane row */
    maximizedIdx?: number
    hitPx?: number
    stripPx?: number
}

/** Clamp any number into [SPLIT_MIN, SPLIT_MAX]; non-numbers → SPLIT_DEFAULT. */
export function clampSplit(v: unknown): number {
    const n = typeof v === 'number' ? v : parseFloat(v as string)
    if (!Number.isFinite(n)) return SPLIT_DEFAULT
    return Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, n))
}

/**
 * Read the persisted split from a storage-like object.
 *
 * An out-of-range or unparseable stored value falls back to SPLIT_DEFAULT
 * rather than being clamped: a stored `5` is not "the user wanted 20", it is a
 * value this build never writes (someone hand-edited localStorage, or an older
 * build used a different scale) — so start even instead of pinning them to a
 * near-collapsed pane they never chose.
 */
export function readSplit(storage: SplitStorage | null | undefined, key: string): number {
    try {
        const v = parseFloat(storage?.getItem(key) as string)
        return v >= SPLIT_MIN && v <= SPLIT_MAX ? v : SPLIT_DEFAULT
    } catch {
        return SPLIT_DEFAULT   // private mode / storage disabled
    }
}

/** Persist a split, swallowing private-mode failures (never breaks a drag). */
export function writeSplit(storage: SplitStorage | null | undefined, key: string, split: number): void {
    try { storage?.setItem(key, String(Math.round(split))) } catch { /* private mode */ }
}

/**
 * Pointer x → split percent, clamped. `rect` is the pane row's bounding box.
 * A zero-width rect (never laid out / display:none) keeps the current value —
 * dividing by it would yield Infinity and slam the split to a bound.
 */
export function splitFromPointer(clientX: number, rect: SplitRect | null | undefined, current: number = SPLIT_DEFAULT): number {
    const width = rect?.width || 0
    if (!width) return clampSplit(current)
    return clampSplit(((clientX - (rect?.left || 0)) / width) * 100)
}

/**
 * Keyboard resize for the separator (the `role="separator"` a11y contract).
 *
 * Left/Right nudge by SPLIT_STEP, Home/End jump to the bounds, and Enter — the
 * keyboard twin of the double-click — restores equal columns. Returns the new
 * split, or `null` when the key isn't ours (so the caller leaves the event
 * alone instead of swallowing Tab).
 */
export function splitForKey(key: string, current: number): number | null {
    const cur = clampSplit(current)
    switch (key) {
        case 'ArrowLeft':  return clampSplit(cur - SPLIT_STEP)
        case 'ArrowRight': return clampSplit(cur + SPLIT_STEP)
        case 'Home':       return SPLIT_MIN
        case 'End':        return SPLIT_MAX
        case 'Enter':      return SPLIT_DEFAULT
        default:           return null
    }
}

/**
 * The `grid-template-columns` value for the pane row.
 *
 * `hitPx` is the divider's HIT ZONE (~11px), not the visible hairline — the
 * hairline is 1px drawn centered inside it, so the column has to be wide
 * enough to grab with a mouse (a 1px column is a 1px target).
 */
export function gridColumns({ split = SPLIT_DEFAULT, maximizedIdx = -1, hitPx = 11, stripPx = 26 }: GridColumnsOptions = {}): string {
    if (maximizedIdx === 0) return `1fr ${stripPx}px`
    if (maximizedIdx === 1) return `${stripPx}px 1fr`
    const s = clampSplit(split)
    return `${s}fr ${hitPx}px ${100 - s}fr`
}
