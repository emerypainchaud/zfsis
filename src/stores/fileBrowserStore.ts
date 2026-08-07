import { create } from 'zustand';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { CloneCapability, DatasetNode } from '@/lib/types';
import { datasetPool } from '@/lib/types';
import * as api from '@/lib/tauri';
import type { EntryInfo } from '@/lib/pigeon/selection';
import { clampSplit, readSplit, writeSplit, SPLIT_DEFAULT } from '@/lib/pigeon/split';
import {
  ALL_PANES,
  activateTab,
  activeTab,
  affectedTabIds,
  closeTab,
  cycleTab,
  duplicateTab,
  emptyTab,
  newPane,
  openTab,
  readViewMode,
  setTabViewMode,
  withActiveTab,
  withTab,
  writeViewMode,
  type PaneId,
  type PaneState,
  type PaneSort,
  type SortKey,
  type SplitPaneId,
  type TabState,
  type ViewMode,
} from './fileBrowserTabs';

export type { PaneId, PaneSort, PaneState, SortKey, SplitPaneId, TabState, ViewMode };
export {
  activatesPane,
  activeTab,
  isPathAffected,
  knownTransferBytes,
  tabTitle,
  tabTooltip,
  verbPane,
  VIEW_MODES,
} from './fileBrowserTabs';

interface FileBrowserState {
  panes: Record<PaneId, PaneState>;
  /** The pane keyboard shortcuts, the context band and "send to other" act on. */
  activePane: PaneId;
  /** Left pane width as a percentage of the pane row. */
  split: number;
  /** The pane filling the row, if any; the other collapses to an edge strip. */
  maximized: PaneId | null;
  /** Clone capability per pool, so a move dialog can say instant vs copy. */
  cloneCapability: Map<string, CloneCapability>;
  /**
   * The last `fs-changed` batch, with a monotonic sequence number.
   *
   * A tab refetches itself (see `refreshAffected`), but the Miller walk shows
   * several directories at once and the store knows nothing about the ancestor
   * columns. Publishing the batch lets the columns view invalidate exactly the
   * columns the change touched, instead of a walk quietly going stale after a
   * drop into a column two levels up. The sequence number is what makes a
   * repeat of the SAME paths a new event.
   */
  fsChanges: { seq: number; paths: string[] };

  setRoot: (pane: PaneId, dataset: DatasetNode) => Promise<void>;
  navigate: (pane: PaneId, path: string) => Promise<void>;
  refresh: (pane: PaneId) => Promise<void>;
  /** Refresh every tab, in either pane, whose directory `paths` touches. */
  refreshAffected: (paths: string[]) => void;

  setSelection: (pane: PaneId, selection: Map<string, EntryInfo>, anchor: number) => void;
  clearSelection: (pane: PaneId) => void;
  setSort: (pane: PaneId, key: SortKey) => void;
  /** Switch the showing tab's geometry, and make it the device default. */
  setViewMode: (pane: PaneId, mode: ViewMode) => void;
  toggleHidden: (pane: PaneId) => void;
  toggleCollapseRuns: (pane: PaneId) => void;
  toggleRun: (pane: PaneId, runKey: string) => void;
  setActivePane: (pane: PaneId) => void;

  // --- tabs -----------------------------------------------------------------
  /** A new picker tab, focused. `duplicate` copies the current location instead. */
  openTab: (pane: PaneId, duplicate?: boolean) => void;
  /** Close a tab; the last one resets to the picker state rather than vanishing. */
  closeTab: (pane: PaneId, tabId: string) => void;
  /** Show a tab, refetching it first if it went stale in the background. */
  activateTab: (pane: PaneId, tabId: string) => void;
  cycleTab: (pane: PaneId, delta: number) => void;

  // --- geometry -------------------------------------------------------------
  setSplit: (split: number, persist?: boolean) => void;
  resetSplit: () => void;
  toggleMaximized: (pane: PaneId) => void;

  loadCloneCapability: (pool: string) => Promise<CloneCapability | null>;
}

/**
 * Device preference, not session state — the same split pigeon keeps in
 * `localStorage` under `pigeon.wb.split` while the tab SHAPE lives elsewhere.
 */
const SPLIT_KEY = 'zfsis.files.split';

/**
 * The DEFAULT view new tabs open in — the same class of preference as the split,
 * so it lives beside it. Pigeon persists its `layout` per workbench SESSION;
 * ZFSIS keeps only the default, because a tab here is short-lived (⌘T/⌘W) and
 * restoring a session's worth of per-tab geometry would mean restoring the tabs.
 */
const VIEW_KEY = 'zfsis.files.view';

function storage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // private mode / storage disabled
  }
}

// One monotonic token per TAB. A listing that returns after a newer navigation
// started is dropped rather than painted - clicking through folders faster than
// the filesystem answers must not land you in a directory you already left.
// Keyed by tab id, not by pane: closing a tab must not re-point a pending
// listing at whichever tab took its index.
const listToken = new Map<string, number>();

export const useFileBrowserStore = create<FileBrowserState>((set, get) => {
  function patchPane(pane: PaneId, next: PaneState) {
    set({ panes: { ...get().panes, [pane]: next } });
  }

  /** Apply a partial update to one tab without touching the pane's others. */
  function patchTab(pane: PaneId, tabId: string, changes: Partial<TabState>) {
    patchPane(pane, withTab(get().panes[pane], tabId, changes));
  }

  function activeIdOf(pane: PaneId): string {
    return activeTab(get().panes[pane]).id;
  }

  async function list(pane: PaneId, tabId: string, path: string) {
    const token = (listToken.get(tabId) ?? 0) + 1;
    listToken.set(tabId, token);
    patchTab(pane, tabId, { isLoading: true, error: null, stale: false });

    const tab = get().panes[pane].tabs.find((candidate) => candidate.id === tabId);
    try {
      // No `limit`: the page size is the BACKEND's decision, and mirroring its
      // default here only created a constant that could drift out of step with
      // the one that actually governs. The page says how many entries came back
      // and how many exist (`total`/`hasMore`), which is everything the client
      // needs to tell the truth in the footer.
      const page = await api.listDirectory(path, {
        includeHidden: tab?.showHidden ?? false,
      });
      if (listToken.get(tabId) !== token) return;

      patchTab(pane, tabId, {
        path,
        entries: page.entries,
        total: page.total,
        isLoading: false,
        error: null,
        stale: false,
      });
    } catch (error) {
      if (listToken.get(tabId) !== token) return;
      patchTab(pane, tabId, {
        isLoading: false,
        error: error instanceof Error ? error.message : 'Could not read this folder',
      });
    }
  }

  const defaultView = readViewMode(storage(), VIEW_KEY);

  return {
    panes: {
      left: newPane(defaultView),
      right: newPane(defaultView),
      embedded: newPane(defaultView),
    },
    activePane: 'left',
    split: readSplit(storage(), SPLIT_KEY),
    maximized: null,
    cloneCapability: new Map(),
    fsChanges: { seq: 0, paths: [] },

    setRoot: async (pane, dataset) => {
      const tabId = activeIdOf(pane);
      patchTab(pane, tabId, {
        rootDataset: dataset.fullPath,
        rootPath: dataset.mountpoint,
        path: dataset.mountpoint,
        entries: [],
        total: 0,
        selection: new Map(),
        anchor: -1,
        expandedRuns: new Set(),
      });

      // The probe is cached backend-side, so asking on every root change costs a
      // round trip and keeps the move dialog's label honest after a pool change.
      get().loadCloneCapability(datasetPool(dataset.fullPath));

      await list(pane, tabId, dataset.mountpoint);
    },

    navigate: async (pane, path) => {
      const tabId = activeIdOf(pane);
      // Selection is per-directory: carrying it across a navigation would let a
      // later "delete selected" act on files the user can no longer see.
      patchTab(pane, tabId, { selection: new Map(), anchor: -1, expandedRuns: new Set() });
      await list(pane, tabId, path);
    },

    refresh: async (pane) => {
      const tab = activeTab(get().panes[pane]);
      if (tab.path) await list(pane, tab.id, tab.path);
    },

    refreshAffected: (paths) => {
      // Published before the refetches so anything watching a set of directories
      // rather than a tab - the Miller walk - sees the same batch the tabs do.
      set({ fsChanges: { seq: get().fsChanges.seq + 1, paths } });

      // Includes the embedded pane: a job that lands in the dataset you are
      // looking at has to repaint there too, not only in the Files view.
      for (const pane of ALL_PANES) {
        const state = get().panes[pane];
        const visible = activeTab(state).id;
        for (const tabId of affectedTabIds(state, paths)) {
          const tab = get().panes[pane].tabs.find((candidate) => candidate.id === tabId);
          if (!tab?.path) continue;
          // The tab you are looking at refetches now; the ones you are not are
          // only MARKED, and pay for it when you come back to them.
          if (tabId === visible) list(pane, tabId, tab.path);
          else patchTab(pane, tabId, { stale: true });
        }
      }
    },

    setSelection: (pane, selection, anchor) =>
      patchPane(pane, withActiveTab(get().panes[pane], { selection, anchor })),

    clearSelection: (pane) =>
      patchPane(pane, withActiveTab(get().panes[pane], { selection: new Map(), anchor: -1 })),

    setSort: (pane, key) => {
      const current = activeTab(get().panes[pane]).sort;
      // Clicking the active column flips it; a new column starts ascending.
      const dir = current.key === key && current.dir === 'asc' ? 'desc' : 'asc';
      patchPane(pane, withActiveTab(get().panes[pane], { sort: { key, dir } }));
    },

    // The click both switches THIS tab and records the choice as what the next
    // tab should open in — a view switcher that has to be re-clicked in every
    // tab is a control that has not actually been set.
    setViewMode: (pane, mode) => {
      patchPane(pane, setTabViewMode(get().panes[pane], mode));
      writeViewMode(storage(), VIEW_KEY, mode);
    },

    toggleHidden: (pane) => {
      const tab = activeTab(get().panes[pane]);
      patchTab(pane, tab.id, { showHidden: !tab.showHidden });
      get().refresh(pane);
    },

    toggleCollapseRuns: (pane) => {
      const tab = activeTab(get().panes[pane]);
      patchTab(pane, tab.id, { collapseRuns: !tab.collapseRuns, expandedRuns: new Set() });
    },

    toggleRun: (pane, runKey) => {
      const tab = activeTab(get().panes[pane]);
      const expandedRuns = new Set(tab.expandedRuns);
      if (expandedRuns.has(runKey)) expandedRuns.delete(runKey);
      else expandedRuns.add(runKey);
      patchTab(pane, tab.id, { expandedRuns });
    },

    setActivePane: (pane) => set({ activePane: pane }),

    openTab: (pane, duplicate = false) => {
      const state = get().panes[pane];
      // A fresh tab opens in the DEVICE default, not in whatever the tab beside
      // it happens to be showing; a duplicate carries its original's view.
      const tab = duplicate
        ? duplicateTab(activeTab(state))
        : emptyTab(readViewMode(storage(), VIEW_KEY));
      patchPane(pane, openTab(state, tab));
      set({ activePane: pane });
      // A duplicate is a location, not a listing: it has to fetch its own.
      if (duplicate && tab.path) list(pane, tab.id, tab.path);
    },

    closeTab: (pane, tabId) => {
      listToken.delete(tabId);
      patchPane(pane, closeTab(get().panes[pane], tabId));
    },

    activateTab: (pane, tabId) => {
      patchPane(pane, activateTab(get().panes[pane], tabId));
      set({ activePane: pane });
      // Cached entries paint immediately; a tab marked stale while it was in the
      // background refetches now that someone is looking at it.
      const tab = get().panes[pane].tabs.find((candidate) => candidate.id === tabId);
      if (tab?.stale && tab.path) list(pane, tab.id, tab.path);
    },

    cycleTab: (pane, delta) => {
      const next = cycleTab(get().panes[pane], delta);
      patchPane(pane, next);
      get().activateTab(pane, next.activeTabId);
    },

    setSplit: (split, persist = false) => {
      const value = clampSplit(split);
      set({ split: value });
      if (persist) writeSplit(storage(), SPLIT_KEY, value);
    },

    resetSplit: () => {
      set({ split: SPLIT_DEFAULT });
      writeSplit(storage(), SPLIT_KEY, SPLIT_DEFAULT);
    },

    // A maximized pane does not close the other one: its tabs stay alive behind
    // the edge strip, and clicking one restores both panes at that tab.
    toggleMaximized: (pane) => set({ maximized: get().maximized === pane ? null : pane }),

    loadCloneCapability: async (pool) => {
      const cached = get().cloneCapability.get(pool);
      if (cached) return cached;

      try {
        const capability = await api.getCloneCapability(pool);
        const cloneCapability = new Map(get().cloneCapability);
        cloneCapability.set(pool, capability);
        set({ cloneCapability });
        return capability;
      } catch (error) {
        // Not knowing degrades the dialog's wording, never the move itself: the
        // backend's tier ladder probes for real and falls back on its own.
        console.error('Could not read clone capability:', error);
        return null;
      }
    },
  };
});

/**
 * Refresh panes when a job changes something on disk.
 *
 * The backend coalesces `fs-changed` to at most one event a second and sends the
 * affected *parent* directories, which is exactly what a tab displays - so no
 * polling and no refresh for a directory nobody is looking at.
 */
export async function registerFsChangedListener(): Promise<UnlistenFn> {
  return listen<unknown>(api.FS_CHANGED_EVENT, (event) => {
    if (!api.validateFsChanged(event.payload)) return;
    useFileBrowserStore.getState().refreshAffected(event.payload.paths);
  });
}
