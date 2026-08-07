/**
 * The pane/tab model for the file browser — the DECIDING half.
 *
 * Adapted from pigeon's workbench (`core/ui/src/lib/views/Workbench.svelte` +
 * `util/wb-session.js`), where a pane owns a list of tabs and a "current" one,
 * and every tab owns its own location, view state and selection. Pigeon keeps
 * that arithmetic inline in a Svelte component; here it lives in a plain module
 * for the same reason its splitter geometry does — a rule that cannot be
 * asserted drifts. Everything below is PURE: no store, no fetching, no DOM. The
 * zustand store owns the doing (listing, tokens, events); this owns the shape.
 *
 * The one deliberate divergence from pigeon: a pane can never be tab-less, and
 * closing the LAST tab does not close the pane — it resets that tab to the
 * dataset-picker state. ZFSIS panes are always two and always present, so
 * "close the only tab" has to mean something, and "empty the pane" is the only
 * honest reading.
 */

import type { DirEntry } from '@/lib/types';
import type { EntryInfo } from '@/lib/pigeon/selection';

/**
 * `left`/`right` are the Files view's two panes. `embedded` is the single pane
 * the dataset detail draws inline, rooted at whatever leaf is selected - the
 * same machinery, a third slot, rather than a second listing implementation.
 */
export type PaneId = 'left' | 'right' | 'embedded';

/** The two panes the Files view owns. `embedded` is deliberately not one. */
export type SplitPaneId = Exclude<PaneId, 'embedded'>;

/** The two panes the Files view owns; `embedded` is nobody's "other pane". */
export const SPLIT_PANES: SplitPaneId[] = ['left', 'right'];

/** Every pane the store keeps state for. */
export const ALL_PANES: PaneId[] = ['left', 'right', 'embedded'];
export type SortKey = 'name' | 'size' | 'mtime';

export interface PaneSort {
  key: SortKey;
  dir: 'asc' | 'desc';
}

/**
 * How a tab draws its directory — pigeon's `layout` prop, same three views and
 * the same names (`FileBrowser.svelte`: `'list' | 'grid' | 'columns'`).
 */
export type ViewMode = 'list' | 'grid' | 'columns';

/**
 * The switcher's order, left to right, which is pigeon's: list, columns, grid.
 * Not alphabetical and not "simplest first" — it is the order of how much of the
 * tree each one shows, so the control reads as a zoom rather than as a menu.
 */
export const VIEW_MODES: ViewMode[] = ['list', 'columns', 'grid'];

export function isViewMode(value: unknown): value is ViewMode {
  return VIEW_MODES.includes(value as ViewMode);
}

/** The `localStorage`-shaped subset the view-mode preference touches. */
export interface PrefStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * The DEFAULT view a new tab opens in — a device preference, like the split.
 *
 * Only the default is persisted. A per-tab override is session state: someone
 * who flips one tab to columns to walk a tree is answering a question, not
 * changing how they work, and restoring that on the next launch would be the app
 * remembering the wrong half of what happened.
 */
export function readViewMode(storage: PrefStorage | null | undefined, key: string): ViewMode {
  try {
    const value = storage?.getItem(key);
    return isViewMode(value) ? value : 'list';
  } catch {
    return 'list'; // private mode / storage disabled
  }
}

export function writeViewMode(
  storage: PrefStorage | null | undefined,
  key: string,
  mode: ViewMode
): void {
  try {
    storage?.setItem(key, mode);
  } catch {
    /* private mode — a preference that cannot be saved must not break the click */
  }
}

/**
 * One tab: a dataset plus a location inside it, and everything that is true
 * only while you are looking at that location.
 *
 * `rootPath` is the mountpoint the tab is anchored at and is the only thing that
 * bounds navigation on the frontend - the backend does the real containment
 * check on every call, this just keeps the breadcrumb from offering a way out.
 */
export interface TabState {
  /** Stable identity. Keys the tab strip and the per-tab listing token. */
  id: string;
  /** ZFS dataset this tab is rooted at, for the label and the picker. */
  rootDataset: string | null;
  /** Absolute mountpoint of `rootDataset`. */
  rootPath: string | null;
  /** Absolute path currently listed (always `rootPath` or below it). */
  path: string | null;
  entries: DirEntry[];
  /** Real entry count, which can exceed `entries.length` on a paginated listing. */
  total: number;
  isLoading: boolean;
  error: string | null;
  /** Real filesystem entries, keyed by absolute path (pigeon's selection shape). */
  selection: Map<string, EntryInfo>;
  /** Display-row index the next Shift+click ranges from. */
  anchor: number;
  sort: PaneSort;
  /**
   * Which of the three geometries this tab is drawn in.
   *
   * Per TAB rather than per pane: a tab IS a place you are looking at, and the
   * view is how you are looking at it — pinning it to the pane would make
   * switching tabs silently re-draw the one you arrived at.
   */
  viewMode: ViewMode;
  showHidden: boolean;
  /** Collapse `sh0470.[1001-1150].exr` runs into one row. */
  collapseRuns: boolean;
  /** Run keys the user expanded while collapsing is on. */
  expandedRuns: Set<string>;
  /**
   * Something changed on disk under this tab's directory while it was in the
   * background. Refetched when the tab is next activated rather than now: a
   * listing nobody is looking at is not worth a syscall, but a stale one that
   * comes back into view is a lie.
   */
  stale: boolean;
}

/** One side of the browser: a strip of tabs and the one that is showing. */
export interface PaneState {
  tabs: TabState[];
  activeTabId: string;
}

// Monotonic + a random suffix: monotonic so ordering is debuggable, random so a
// remount cannot collide with ids still held by a pending listing.
let tabSeq = 0;
export function newTabId(): string {
  return `t${++tabSeq}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * A tab in the dataset-picker state — no dataset, nothing listed.
 *
 * `viewMode` is a parameter rather than a constant so a new tab opens in the
 * device's default view; the store passes what it read from storage.
 */
export function emptyTab(viewMode: ViewMode = 'list'): TabState {
  return {
    id: newTabId(),
    rootDataset: null,
    rootPath: null,
    path: null,
    entries: [],
    total: 0,
    isLoading: false,
    error: null,
    selection: new Map(),
    anchor: -1,
    sort: { key: 'name', dir: 'asc' },
    viewMode,
    showHidden: false,
    collapseRuns: true,
    expandedRuns: new Set(),
    stale: false,
  };
}

/** A pane with exactly one, empty, tab. */
export function newPane(viewMode: ViewMode = 'list'): PaneState {
  const tab = emptyTab(viewMode);
  return { tabs: [tab], activeTabId: tab.id };
}

/** The showing tab. Falls back to the first, which is what a corrupt id means. */
export function activeTab(pane: PaneState): TabState {
  return pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0];
}

export function tabIndex(pane: PaneState, tabId: string): number {
  return pane.tabs.findIndex((tab) => tab.id === tabId);
}

/** Apply a partial update to one tab, leaving the pane's other tabs untouched. */
export function withTab(pane: PaneState, tabId: string, changes: Partial<TabState>): PaneState {
  const index = tabIndex(pane, tabId);
  if (index === -1) return pane;
  const tabs = [...pane.tabs];
  tabs[index] = { ...tabs[index], ...changes };
  return { ...pane, tabs };
}

/** Same, for the tab currently showing. */
export function withActiveTab(pane: PaneState, changes: Partial<TabState>): PaneState {
  return withTab(pane, activeTab(pane).id, changes);
}

/**
 * Open a tab and switch to it (pigeon's `openTabAt`: a new tab is always the one
 * you wanted to look at, otherwise the click did nothing visible).
 *
 * With no argument the new tab is in the picker state — which is what the `+`
 * button does when no dataset has been chosen for it yet.
 */
export function openTab(pane: PaneState, tab: TabState = emptyTab()): PaneState {
  return { tabs: [...pane.tabs, tab], activeTabId: tab.id };
}

/** A copy of `tab`'s location under a fresh identity — the "duplicate tab" verb. */
export function duplicateTab(tab: TabState): TabState {
  return {
    ...emptyTab(),
    rootDataset: tab.rootDataset,
    rootPath: tab.rootPath,
    path: tab.path,
    sort: { ...tab.sort },
    // A duplicate is "the same place, again" — arriving in a different geometry
    // than the tab it was made from would make the copy unrecognisable.
    viewMode: tab.viewMode,
    showHidden: tab.showHidden,
    collapseRuns: tab.collapseRuns,
  };
}

/**
 * Switch the showing tab's view.
 *
 * A no-op when it is already that view, so a stray click cannot invalidate the
 * pane's memoised rows or restart the columns walk. This is the reducer half of
 * the store's `setViewMode`, which additionally records the choice as the
 * device's new default.
 */
export function setTabViewMode(pane: PaneState, mode: ViewMode): PaneState {
  if (activeTab(pane).viewMode === mode) return pane;
  return withActiveTab(pane, { viewMode: mode });
}

/**
 * Close a tab.
 *
 * Closing the tab you are looking at moves you to the one that slides into its
 * place, else the one before it (pigeon's `cur` arithmetic, expressed against
 * ids so a splice cannot silently re-point at a different tab). Closing a
 * background tab never moves you.
 *
 * The LAST tab does not close: the pane stays, holding a fresh picker tab. The
 * tab is REPLACED rather than emptied in place, so a pending listing for the
 * old id can't paint into it.
 */
export function closeTab(pane: PaneState, tabId: string): PaneState {
  const index = tabIndex(pane, tabId);
  if (index === -1) return pane;
  // The replacement keeps the view the pane was in: emptying a pane is a change
  // of PLACE, and having the geometry snap back to list at the same time would
  // read as the app losing its footing.
  if (pane.tabs.length === 1) return newPane(pane.tabs[0].viewMode);

  const tabs = pane.tabs.filter((tab) => tab.id !== tabId);
  if (pane.activeTabId !== tabId) return { ...pane, activeTabId: pane.activeTabId, tabs };
  const next = tabs[Math.min(index, tabs.length - 1)];
  return { tabs, activeTabId: next.id };
}

/** Switch to a tab. An unknown id is a no-op, not a reset. */
export function activateTab(pane: PaneState, tabId: string): PaneState {
  if (tabIndex(pane, tabId) === -1) return pane;
  return { ...pane, activeTabId: tabId };
}

/**
 * Move `delta` tabs along, wrapping (Ctrl+Tab / Ctrl+Shift+Tab).
 *
 * Wrapping rather than clamping because cycling is how you reach the first tab
 * from the last without knowing how many there are.
 */
export function cycleTab(pane: PaneState, delta: number): PaneState {
  const count = pane.tabs.length;
  if (count < 2) return pane;
  const from = Math.max(0, tabIndex(pane, pane.activeTabId));
  const to = (((from + delta) % count) + count) % count;
  return { ...pane, activeTabId: pane.tabs[to].id };
}

/**
 * What a tab is called: a subtle prefix and the word that carries the meaning
 * (pigeon's `Madrid · Nido` — site, then place).
 *
 * At the dataset root the pair is `pool · dataset`. Below it, the dataset takes
 * over as the prefix and the current folder is the label — the same trade
 * pigeon makes (`paneTabName` names the folder, not the volume), except the
 * prefix keeps saying which dataset you are in rather than falling back to the
 * pool, because in ZFSIS the dataset is the thing that bounds the navigation.
 */
export function tabTitle(
  tab: Pick<TabState, 'rootDataset' | 'rootPath' | 'path'>
): { prefix: string; label: string } {
  if (!tab.rootDataset || !tab.rootPath) return { prefix: '', label: 'New tab' };

  const segments = tab.rootDataset.split('/').filter(Boolean);
  const leaf = segments[segments.length - 1] ?? tab.rootDataset;
  const pool = segments.length > 1 ? segments[0] : '';

  if (!tab.path || tab.path === tab.rootPath) return { prefix: pool, label: leaf };

  // filter(Boolean) so a trailing slash doesn't name the tab after an empty
  // segment (pigeon's note, and typed paths carry them here too).
  const here = tab.path.split('/').filter(Boolean).pop();
  return here ? { prefix: leaf, label: here } : { prefix: pool, label: leaf };
}

/** The one-line title attribute for a tab: the whole truth, on hover. */
export function tabTooltip(tab: Pick<TabState, 'rootDataset' | 'path'>): string {
  if (!tab.rootDataset) return 'Empty tab — pick a dataset';
  return `${tab.rootDataset} · ${tab.path ?? ''}`;
}

/**
 * Does a filesystem change at `changed` affect a tab sitting at `tabPath`?
 *
 * True for the directory itself and for anything BELOW it: the backend reports
 * the parent of what moved, and a tab parked three levels inside a directory
 * that has just been moved away is showing something that no longer exists.
 * An ancestor is deliberately NOT affected — a tab at `/tank/a` does not need
 * refetching because a file changed in `/tank/a/b/c`, and refreshing every
 * ancestor of every event is how a quiet copy turns into a listing storm.
 */
export function isPathAffected(tabPath: string | null, changed: string): boolean {
  if (!tabPath || !changed) return false;
  return tabPath === changed || tabPath.startsWith(`${changed}/`);
}

/** The ids of every tab in a pane whose directory `paths` touches. */
export function affectedTabIds(pane: PaneState, paths: string[]): string[] {
  return pane.tabs
    .filter((tab) => paths.some((path) => isPathAffected(tab.path, path)))
    .map((tab) => tab.id);
}

/**
 * The pane a WORKBENCH-level verb acts on.
 *
 * `embedded` is not one of the workbench's two panes - it has no tab strip, no
 * maximize and no "other pane" - so ⌘T, ⌘W, Ctrl+Tab and the New tab button
 * aimed at it would open and close tabs nobody can see. Anything that finds
 * `activePane` pointing there falls back to the left pane, which is the one the
 * workbench opens on.
 *
 * This is the defensive half of the rule; {@link activatesPane} is the half that
 * keeps `activePane` from pointing at the embedded pane in the first place.
 */
export function verbPane(activePane: PaneId): SplitPaneId {
  return activePane === 'embedded' ? 'left' : activePane;
}

/**
 * May a click inside `pane` make it the active pane?
 *
 * Only a workbench pane may. The embedded pane is invisible to the workbench -
 * it is drawn on the dataset detail page, has no tab strip and is never a "send
 * to other" destination - so letting a row click there claim `activePane` points
 * every keyboard shortcut at a pane that is not on screen.
 *
 * Both facts are checked, because they can disagree: `embedded` is the flag the
 * host passes, `pane === 'embedded'` is the store slot it is driven from.
 */
export function activatesPane(pane: PaneId, embedded: boolean): boolean {
  return !embedded && pane !== 'embedded';
}

/**
 * The total size of `sources`, taken from the listings already on screen - or
 * `0` when that cannot be told honestly.
 *
 * A DIRECTORY's dirent size is the size of the directory entry itself (a few
 * hundred bytes), never of what is inside it, so a folder in the selection makes
 * the total unknowable without walking the tree. Directories are therefore
 * skipped exactly as the pane footer skips them, and a source whose size is not
 * known collapses the whole answer to `0` rather than contributing a fraction of
 * one: a partial sum presented as "the size of this move" is the same lie as the
 * 96-byte folder it replaces. `0` is the no-denominator signal the confirm
 * dialog already understands ("Copied, then the source is removed").
 */
export function knownTransferBytes(
  tabs: Array<Pick<TabState, 'path' | 'entries'>>,
  sources: string[]
): number {
  if (sources.length === 0) return 0;

  const known = new Map<string, number>();
  for (const tab of tabs) {
    if (!tab.path) continue;
    const prefix = tab.path.endsWith('/') ? tab.path : `${tab.path}/`;
    for (const entry of tab.entries) {
      if (entry.isDir) continue;
      known.set(`${prefix}${entry.name}`, entry.size);
    }
  }

  let total = 0;
  for (const source of sources) {
    const size = known.get(source);
    if (size === undefined) return 0;
    total += size;
  }
  return total;
}
