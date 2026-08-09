import { create } from 'zustand';
import type { DatasetNode } from '@/lib/types';
import { datasetPool } from '@/lib/types';
import * as api from '@/lib/tauri';

/**
 * The dataset hierarchy of the selected pool, plus the per-node UI state that
 * hangs off it (pins, icons, expansion, selection).
 *
 * One `getDatasetTree` call is the single source of truth for structure AND
 * mount status - the old store kept a separate `mountStatus` map fed by its own
 * batched sweep, which could disagree with the listing it was drawn next to.
 */
interface DatasetState {
  /** The pool root. Its `children` are the top-level datasets. */
  tree: DatasetNode | null;
  /** Every node in the tree by full path, rebuilt on each load. */
  nodesByPath: Map<string, DatasetNode>;
  expandedPaths: Set<string>;
  selectedPath: string | null;
  pinnedPaths: string[];
  /** base64 PNG per dataset path, for display */
  projectIcons: Map<string, string>;
  isLoading: boolean;
  /** Lock so two icon sweeps cannot interleave their batch updates. */
  isLoadingIcons: boolean;
  error: string | null;

  // Tree
  loadTree: (pool: string) => Promise<void>;
  /** Coalesce refetch bursts (a recursive tray mount fires one event per dataset). */
  scheduleTreeRefresh: (pool: string) => void;
  getNode: (path: string) => DatasetNode | undefined;
  getSelectedNode: () => DatasetNode | null;
  isMounted: (path: string) => boolean;
  /** Every mounted childless dataset - the things a file pane can be rooted at. */
  getMountedLeaves: () => DatasetNode[];

  // Selection + expansion
  selectNode: (path: string | null) => void;
  toggleExpanded: (path: string) => void;
  setExpanded: (path: string, expanded: boolean) => void;

  // Mutations
  createDataset: (parentPath: string, name: string) => Promise<DatasetNode>;
  deleteNode: (path: string) => Promise<void>;
  renameNode: (path: string, newName: string) => Promise<void>;
  /** Re-parent a dataset, keeping its name. The subtree travels with it. */
  moveNode: (path: string, newParentPath: string) => Promise<void>;
  mountNode: (path: string) => Promise<void>;
  unmountNode: (path: string) => Promise<void>;

  // Pins
  loadPinned: () => Promise<void>;
  pinNode: (path: string) => Promise<void>;
  unpinNode: (path: string) => Promise<void>;
  isPinned: (path: string) => boolean;

  // Icons (path-generic: any node can carry one)
  loadIcon: (path: string) => Promise<void>;
  loadPinnedIcons: () => Promise<void>;
  uploadIcon: (path: string, imageBase64: string) => Promise<void>;
  getIcon: (path: string) => string | undefined;
  removeIcon: (path: string) => Promise<void>;
  hasIcon: (path: string) => boolean;
}

/** Tray mount bursts arrive one event per dataset; collapse them into one refetch. */
const TREE_REFRESH_DEBOUNCE_MS = 250;

// Transient plumbing, deliberately outside the store: a pending timer is not
// rendered state, and keeping it in the store would make every consumer re-render
// when a refresh is merely scheduled.
let treeRefreshTimer: ReturnType<typeof setTimeout> | null = null;

/** Walk a subtree depth-first, `node` included. */
function walk(node: DatasetNode, visit: (node: DatasetNode) => void): void {
  visit(node);
  for (const child of node.children ?? []) {
    walk(child, visit);
  }
}

function indexTree(root: DatasetNode): Map<string, DatasetNode> {
  const index = new Map<string, DatasetNode>();
  walk(root, (node) => index.set(node.fullPath, node));
  return index;
}

/** Best-effort tray refresh: a stale tray label must never fail a real action. */
function refreshTray(): void {
  api.refreshTray().catch((e) => console.error('Failed to refresh tray:', e));
}

export const useDatasetStore = create<DatasetState>((set, get) => ({
  tree: null,
  nodesByPath: new Map(),
  expandedPaths: new Set(),
  selectedPath: null,
  pinnedPaths: [],
  projectIcons: new Map(),
  isLoading: false,
  isLoadingIcons: false,
  error: null,

  loadTree: async (pool) => {
    set({ isLoading: true, error: null });
    try {
      const tree = await api.getDatasetTree(pool);
      const nodesByPath = indexTree(tree);

      // A dataset that disappeared (deleted, or renamed from the CLI) must not
      // leave a selection pointing at nothing - the detail pane would render a
      // node that no longer exists.
      const selectedPath = get().selectedPath;
      const stillExists = selectedPath !== null && nodesByPath.has(selectedPath);

      set({
        tree,
        nodesByPath,
        selectedPath: stillExists ? selectedPath : null,
        isLoading: false,
      });

      await get().loadPinned();
      await get().loadPinnedIcons();
    } catch (error) {
      set({
        tree: null,
        nodesByPath: new Map(),
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to load datasets',
      });
    }
  },

  scheduleTreeRefresh: (pool) => {
    if (treeRefreshTimer) clearTimeout(treeRefreshTimer);
    treeRefreshTimer = setTimeout(() => {
      treeRefreshTimer = null;
      get().loadTree(pool);
    }, TREE_REFRESH_DEBOUNCE_MS);
  },

  getNode: (path) => get().nodesByPath.get(path),

  getSelectedNode: () => {
    const { selectedPath, nodesByPath } = get();
    return selectedPath ? nodesByPath.get(selectedPath) ?? null : null;
  },

  isMounted: (path) => get().nodesByPath.get(path)?.mounted ?? false,

  getMountedLeaves: () => {
    const tree = get().tree;
    if (!tree) return [];
    const leaves: DatasetNode[] = [];
    for (const child of tree.children) {
      walk(child, (node) => {
        if (node.mounted && node.children.length === 0) leaves.push(node);
      });
    }
    return leaves;
  },

  selectNode: (path) => {
    set({ selectedPath: path, error: null });
    if (!path) return;

    // Everything below is best-effort decoration for a selection that has
    // already happened, so each await re-checks that the selection still stands
    // - rapid clicking must not let a slow icon load overwrite a newer one.
    (async () => {
      if (get().selectedPath !== path) return;

      try {
        await get().loadIcon(path);
      } catch (error) {
        console.error('Failed to load dataset details:', error);
        if (get().selectedPath === path) {
          set({ error: error instanceof Error ? error.message : 'Failed to load dataset details' });
        }
      }
    })();
  },

  toggleExpanded: (path) => {
    const expandedPaths = new Set(get().expandedPaths);
    if (expandedPaths.has(path)) expandedPaths.delete(path);
    else expandedPaths.add(path);
    set({ expandedPaths });
  },

  setExpanded: (path, expanded) => {
    const expandedPaths = new Set(get().expandedPaths);
    if (expanded) expandedPaths.add(path);
    else expandedPaths.delete(path);
    set({ expandedPaths });
  },

  createDataset: async (parentPath, name) => {
    set({ error: null });
    try {
      const node = await api.createDataset(parentPath, name);

      // The new dataset changes the shape of the tree (a project can become a
      // group), and roles are derived from that shape - so refetch rather than
      // splicing the node in and deriving from a half-updated tree.
      await get().loadTree(datasetPool(parentPath));
      get().setExpanded(parentPath, true);
      return node;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : 'Failed to create dataset' });
      throw error;
    }
  },

  deleteNode: async (path) => {
    set({ error: null });
    try {
      await api.deleteDataset(path);

      const pinnedPaths = get().pinnedPaths.filter((p) => p !== path);
      const projectIcons = new Map(get().projectIcons);
      projectIcons.delete(path);
      set({
        pinnedPaths,
        projectIcons,
        selectedPath: get().selectedPath === path ? null : get().selectedPath,
      });

      await get().loadTree(datasetPool(path));
      refreshTray();
    } catch (error) {
      set({ error: error instanceof Error ? error.message : 'Failed to delete dataset' });
      throw error;
    }
  },

  renameNode: async (path, newName) => {
    set({ error: null });
    try {
      await api.renameDataset(path, newName);

      const parent = path.slice(0, path.lastIndexOf('/'));
      const newPath = `${parent}/${newName}`;
      // Cascades pins, icons, recents and mount state across the whole subtree -
      // a renamed group would otherwise strand every partition row beneath it.
      await api.updateProjectPath(path, newPath);

      const wasSelected = get().selectedPath === path;
      set({ selectedPath: wasSelected ? newPath : get().selectedPath });

      await get().loadTree(datasetPool(path));
      refreshTray();
    } catch (error) {
      set({ error: error instanceof Error ? error.message : 'Failed to rename dataset' });
      throw error;
    }
  },

  moveNode: async (path, newParentPath) => {
    set({ error: null });
    try {
      await api.moveDataset(path, newParentPath);

      const name = path.slice(path.lastIndexOf('/') + 1);
      const newPath = `${newParentPath}/${name}`;
      // Same cascade a rename needs, and for the same reason: every descendant's
      // path changed too, so pins, icons, recents and saved mount state have to
      // be repointed before the tree is refetched under them.
      await api.updateProjectPath(path, newPath);

      const wasSelected = get().selectedPath === path;
      set({ selectedPath: wasSelected ? newPath : get().selectedPath });

      await get().loadTree(datasetPool(newPath));
      refreshTray();
    } catch (error) {
      set({ error: error instanceof Error ? error.message : 'Failed to move dataset' });
      throw error;
    }
  },

  mountNode: async (path) => {
    const pool = datasetPool(path);
    const node = get().nodesByPath.get(path);
    try {
      await api.mountRecursive(path);

      // Remember the intent for the whole subtree so a reboot restores exactly
      // what was mounted, not just the dataset that was clicked.
      if (node) {
        const paths: string[] = [];
        walk(node, (n) => paths.push(n.fullPath));
        await Promise.allSettled(paths.map((p) => api.setMountState(p, pool, true)));
      }

      get().scheduleTreeRefresh(pool);
      refreshTray();
    } catch (error) {
      console.error('Failed to mount dataset:', error);
      throw error;
    }
  },

  unmountNode: async (path) => {
    const pool = datasetPool(path);
    const node = get().nodesByPath.get(path);
    try {
      await api.unmountRecursive(path);

      if (node) {
        const paths: string[] = [];
        walk(node, (n) => paths.push(n.fullPath));
        await Promise.allSettled(paths.map((p) => api.setMountState(p, pool, false)));
      }

      get().scheduleTreeRefresh(pool);
      refreshTray();
    } catch (error) {
      console.error('Failed to unmount dataset:', error);
      throw error;
    }
  },

  loadPinned: async () => {
    try {
      set({ pinnedPaths: await api.getPinnedProjects() });
    } catch (error) {
      console.error('Failed to load pinned datasets:', error);
    }
  },

  pinNode: async (path) => {
    if (get().pinnedPaths.includes(path)) return;
    try {
      await api.pinProject(path);
      set({ pinnedPaths: [...get().pinnedPaths, path] });
      refreshTray();
    } catch (error) {
      console.error('Failed to pin dataset:', error);
      throw error;
    }
  },

  unpinNode: async (path) => {
    try {
      await api.unpinProject(path);
      set({ pinnedPaths: get().pinnedPaths.filter((p) => p !== path) });
      refreshTray();
    } catch (error) {
      console.error('Failed to unpin dataset:', error);
      throw error;
    }
  },

  isPinned: (path) => get().pinnedPaths.includes(path),

  loadIcon: async (path) => {
    try {
      const iconBase64 = await api.getProjectIcon(path);
      if (!iconBase64) return;
      const projectIcons = new Map(get().projectIcons);
      projectIcons.set(path, iconBase64);
      set({ projectIcons });
    } catch (error) {
      console.error('Failed to load dataset icon:', error);
    }
  },

  loadPinnedIcons: async () => {
    if (get().isLoadingIcons) return;
    set({ isLoadingIcons: true });

    try {
      const existing = get().projectIcons;
      const results = await Promise.all(
        get()
          .pinnedPaths.filter((path) => !existing.has(path))
          .map(async (path) => {
            try {
              const iconBase64 = await api.getProjectIcon(path);
              return iconBase64 ? { path, iconBase64 } : null;
            } catch {
              // Silently ignored: most datasets simply have no icon
              return null;
            }
          })
      );

      const found = results.filter((r): r is { path: string; iconBase64: string } => r !== null);
      if (found.length > 0) {
        // Re-read rather than reusing `existing`: a single-icon load may have
        // landed while this sweep was in flight, and it must not be dropped.
        const projectIcons = new Map(get().projectIcons);
        for (const { path, iconBase64 } of found) projectIcons.set(path, iconBase64);
        set({ projectIcons });
      }
    } finally {
      set({ isLoadingIcons: false });
    }
  },

  uploadIcon: async (path, imageBase64) => {
    try {
      // The backend derives the target folders from ZFS - it applies them with sudo
      const iconBase64 = await api.uploadProjectIcon(path, imageBase64);
      const projectIcons = new Map(get().projectIcons);
      projectIcons.set(path, iconBase64);
      set({ projectIcons });
    } catch (error) {
      console.error('Failed to upload dataset icon:', error);
      throw error;
    }
  },

  getIcon: (path) => get().projectIcons.get(path),

  removeIcon: async (path) => {
    try {
      await api.removeProjectIcon(path);
      const projectIcons = new Map(get().projectIcons);
      projectIcons.delete(path);
      set({ projectIcons });
    } catch (error) {
      console.error('Failed to remove dataset icon:', error);
      throw error;
    }
  },

  hasIcon: (path) => get().projectIcons.has(path),
}));
