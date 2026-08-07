import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  ChevronRight,
  Columns3,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FolderPlus,
  Layers,
  LayoutGrid,
  List,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ContextMenu, useContextMenu, type ContextMenuItem } from '@/components/ui/context-menu';
import { ConfirmDeleteDialog } from '@/components/ui/confirm-delete-dialog';
import { useDatasetStore } from '@/stores/datasetStore';
import {
  activatesPane,
  activeTab,
  tabTitle,
  tabTooltip,
  useFileBrowserStore,
  VIEW_MODES,
  type PaneId,
  type SortKey,
  type ViewMode,
} from '@/stores/fileBrowserStore';
import { useJobStore, selectQueueCounts } from '@/stores/jobStore';
import { useToast } from '@/hooks/use-toast';
import { datasetBreadcrumb, formatBytes, type DirEntry } from '@/lib/types';
import * as api from '@/lib/tauri';
import { applySelectionClick, type EntryInfo } from '@/lib/pigeon/selection';
import {
  collapseSequences,
  isRunRow,
  type DisplayRow,
  type SeqEntry,
} from '@/lib/pigeon/sequence';
import { formatDateTime } from '@/lib/pigeon/datetime';
import { startEntryDrag } from '@/lib/pigeon/drag';
import { parentDir } from '@/lib/pigeon/fs-drop';
import { isContextMenuKey } from '@/lib/pigeon/context-menu';
import { PromptDialog } from './PromptDialog';
import { EntryIcon, join, rowKey, rowPairs, sortRows, type Pairs } from './entryView';
import { useDropZone, type DropHandlers } from './useDropZone';
import { FileColumns, type MenuTarget } from './FileColumns';
import { useWindowedRows } from './useWindowedRows';

interface FilePaneProps {
  pane: PaneId;
  /** The other pane's current directory, for "Send to <other>". */
  otherPath: string | null;
  otherLabel: string;
  /** Hand a move over to the browser, which owns the confirm dialog. */
  onRequestMove: (sources: string[], destDir: string) => void;
  /**
   * Inline mode, for the pane the dataset detail draws under a partition.
   *
   * Everything that only makes sense inside the two-pane workbench goes away -
   * tabs, the maximize toggle, the dataset picker, the cross-pane send - and the
   * root is fixed by the host instead of being chosen here. The listing, the
   * pathbar, sorting, sequence collapsing and the row context menu are the same
   * code, because forking them is how two file browsers drift apart.
   */
  embedded?: boolean;
  /** Jump to the full Data Mover rooted here. Only rendered when embedded. */
  onOpenInFiles?: () => void;
}

export function FilePane({
  pane,
  otherPath,
  otherLabel,
  onRequestMove,
  embedded = false,
  onOpenInFiles,
}: FilePaneProps) {
  const paneState = useFileBrowserStore((store) => store.panes[pane]);
  const activePane = useFileBrowserStore((store) => store.activePane);
  const maximized = useFileBrowserStore((store) => store.maximized);
  const fsChanges = useFileBrowserStore((store) => store.fsChanges);
  // One selector per action rather than `useFileBrowserStore()` bare: the bare
  // call subscribes to the WHOLE store, so the left pane re-rendered every one
  // of its rows whenever the right pane navigated. The actions themselves are
  // created once and never change identity, which is what lets the row handlers
  // below be stable — and therefore what lets `React.memo` on a row mean
  // anything at all.
  const setRoot = useFileBrowserStore((store) => store.setRoot);
  const navigate = useFileBrowserStore((store) => store.navigate);
  const refresh = useFileBrowserStore((store) => store.refresh);
  const refreshAffected = useFileBrowserStore((store) => store.refreshAffected);
  const setSelection = useFileBrowserStore((store) => store.setSelection);
  const clearSelection = useFileBrowserStore((store) => store.clearSelection);
  const setSort = useFileBrowserStore((store) => store.setSort);
  const setViewMode = useFileBrowserStore((store) => store.setViewMode);
  const toggleHidden = useFileBrowserStore((store) => store.toggleHidden);
  const toggleCollapseRuns = useFileBrowserStore((store) => store.toggleCollapseRuns);
  const toggleRun = useFileBrowserStore((store) => store.toggleRun);
  const setActivePane = useFileBrowserStore((store) => store.setActivePane);
  const openTab = useFileBrowserStore((store) => store.openTab);
  const closeTab = useFileBrowserStore((store) => store.closeTab);
  const activateTab = useFileBrowserStore((store) => store.activateTab);
  const toggleMaximized = useFileBrowserStore((store) => store.toggleMaximized);
  const getMountedLeaves = useDatasetStore((store) => store.getMountedLeaves);
  const nodesByPath = useDatasetStore((store) => store.nodesByPath);
  const startDelete = useJobStore((store) => store.startDelete);
  const { toast } = useToast();

  const { menu, open: openMenu, close: closeMenu } = useContextMenu<MenuTarget | null>();
  // The directory "New folder…" would create in. Usually the pane's own, but a
  // right-click in a Miller column means THAT column's directory — the menu has
  // to act where it was opened, not where the pane's breadcrumb happens to be.
  const [newFolderDir, setNewFolderDir] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<EntryInfo | null>(null);
  const [deleteTargets, setDeleteTargets] = useState<EntryInfo[] | null>(null);

  // Everything below the tab strip is a view of ONE tab - the one showing. The
  // others keep their entries, their selection and their scroll position in the
  // store, so coming back to a tab paints from cache instead of refetching.
  const state = activeTab(paneState);

  // `nodesByPath` is the dep rather than the input: the selector reads the store
  // directly, and a new index is exactly when the mounted leaves can have changed.
  const mountedLeaves = useMemo(() => getMountedLeaves(), [getMountedLeaves, nodesByPath]);

  // An embedded pane is never "the active pane": the concept exists only to aim
  // the workbench's keyboard grammar and "send to other" at one of the two real
  // panes, and an invisible pane holding `activePane` points ⌘T/⌘W at tabs
  // nobody can see. Every activation site in this file goes through here.
  const canActivate = activatesPane(pane, embedded);
  const activate = useCallback(() => {
    if (canActivate) setActivePane(pane);
  }, [canActivate, pane, setActivePane]);

  // ---------------------------------------------------------------- rows
  // List and grid are two ARRANGEMENTS of one array of rows, so they share it —
  // and share every derivation below. Columns is not (see FileColumns), and
  // takes the same pieces through props instead.
  const rows: DisplayRow[] = useMemo(() => {
    const seq: SeqEntry[] = state.entries.map((entry) => ({
      ...entry,
      modTime: entry.mtimeMs,
    }));
    const sorted = sortRows(seq, state.sort);
    return state.collapseRuns ? collapseSequences(sorted, state.expandedRuns) : sorted;
  }, [state.entries, state.sort, state.collapseRuns, state.expandedRuns]);

  /**
   * Every row's real `[path, info]` pairs, expanded ONCE per listing.
   *
   * A collapsed run stands for its frames (see `rowPairs`), so this was the
   * single most-repeated computation in the pane: every row asked for its pairs
   * on every render, to answer "am I selected?", and a 400-frame run rebuilt 400
   * objects to answer it. Now the listing is walked once and both the selection
   * lookup and the click/drag handlers read the result by index.
   */
  const rowPairsByIndex = useMemo<Pairs[]>(() => {
    const dir = state.path;
    if (!dir) return rows.map(() => []);
    return rows.map((row) => rowPairs(dir, row));
  }, [rows, state.path]);

  /**
   * The keys of the rows that are wholly selected — one pass, one Set.
   *
   * Passed down as a plain boolean per row, so a row can be `React.memo`'d on it
   * instead of re-deriving membership from the selection Map on every render.
   */
  const selectedRowKeys = useMemo(() => {
    const keys = new Set<string>();
    rows.forEach((row, index) => {
      const pairs = rowPairsByIndex[index];
      if (pairs.length > 0 && pairs.every(([path]) => state.selection.has(path))) {
        keys.add(rowKey(row));
      }
    });
    return keys;
  }, [rows, rowPairsByIndex, state.selection]);

  /**
   * What the row handlers below need, without closing over it.
   *
   * A handler rebuilt whenever the selection moves is a handler that re-renders
   * every memoized row on every click, which is the whole memo undone. Reading
   * the current listing/selection through a ref keeps all four handlers stable
   * for the pane's lifetime — the same trick `useDropZone` uses for its spring
   * loader, for the same reason.
   */
  const latest = useRef({ rows, rowPairsByIndex, path: state.path, selection: state.selection, anchor: state.anchor });
  latest.current = { rows, rowPairsByIndex, path: state.path, selection: state.selection, anchor: state.anchor };

  /** The real `[path, info]` pairs one display row stands for. */
  const pairsAt = useCallback((index: number): Pairs => latest.current.rowPairsByIndex[index] ?? [], []);

  const handleRowClick = useCallback(
    (index: number, event: React.MouseEvent) => {
      activate();
      const { rows: current, selection, anchor } = latest.current;
      const result = applySelectionClick({
        rowCount: current.length,
        infosAt: pairsAt,
        index,
        selected: selection,
        anchor,
        ctrl: event.metaKey || event.ctrlKey,
        shift: event.shiftKey,
      });
      setSelection(pane, result.selected, result.anchor);
    },
    [pane, pairsAt, setSelection, activate]
  );

  const handleRowDoubleClick = useCallback(
    (row: DisplayRow) => {
      if (isRunRow(row)) {
        toggleRun(pane, row.key);
        return;
      }
      const dir = latest.current.path;
      if (row.isDir && dir) navigate(pane, join(dir, String(row.name)));
    },
    [pane, navigate, toggleRun]
  );

  // ---------------------------------------------------------------- actions
  const selectedInfos = useMemo(() => [...state.selection.values()], [state.selection]);

  const handleMoveToOther = useCallback(
    (infos: EntryInfo[]) => {
      if (!otherPath || infos.length === 0) return;
      onRequestMove(
        infos.map((info) => info.path),
        otherPath
      );
    },
    [otherPath, onRequestMove]
  );

  const handleDeleteConfirm = useCallback(async () => {
    if (!deleteTargets) return;
    try {
      await startDelete(deleteTargets.map((info) => info.path));
      toast({
        title: 'Deleting',
        description: `${deleteTargets.length} item${deleteTargets.length === 1 ? '' : 's'} queued for deletion.`,
      });
      clearSelection(pane);
      setDeleteTargets(null);
    } catch (error) {
      toast({
        title: 'Could not start the delete',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
      throw error;
    }
  }, [deleteTargets, startDelete, toast, clearSelection, pane]);

  const menuItems = useCallback(
    (target: MenuTarget | null): ContextMenuItem[] => {
      const row = target?.row ?? null;
      // Right-clicking a row that is not part of the selection acts on that row
      // alone - the Finder rule, and the only one that makes a stray right-click
      // safe when 400 frames happen to be selected.
      //
      // Addressed by (directory, row) rather than by display index, because the
      // columns view's rows do not live in this pane's `rows` array at all - the
      // menu must work the same wherever it was opened.
      const own = row && target ? rowPairs(target.dir, row) : [];
      const wholeRowSelected = own.length > 0 && own.every(([path]) => state.selection.has(path));
      const targets = own.length > 0 && !wholeRowSelected
        ? own.map(([, info]) => info)
        : selectedInfos;
      const count = targets.length;

      const items: ContextMenuItem[] = [
        {
          id: 'mkdir',
          label: 'New folder…',
          icon: FolderPlus,
          onSelect: () => setNewFolderDir(target?.dir ?? state.path),
        },
      ];

      if (row) {
        // There is no "other pane" beside an embedded one, so the verb is absent
        // rather than permanently disabled - "Open in Data Mover" is the way across.
        if (!embedded) {
          items.push({
            id: 'move',
            label: otherLabel ? `Move to ${otherLabel}` : 'Move to other pane',
            icon: ChevronRight,
            separator: true,
            disabled: !otherPath || count === 0,
            disabledWhy: otherPath ? 'Nothing selected' : 'Pick a folder in the other pane first',
            onSelect: () => handleMoveToOther(targets),
          });
        }

        items.push(
          {
            id: 'rename',
            label: 'Rename…',
            icon: Pencil,
            separator: embedded,
            disabled: count !== 1,
            disabledWhy: 'Select exactly one item',
            onSelect: () => setRenameTarget(targets[0] ?? null),
          },
          {
            id: 'delete',
            label: `Delete${count > 1 ? ` ${count} items` : ''}…`,
            icon: Trash2,
            danger: true,
            separator: true,
            disabled: count === 0,
            disabledWhy: 'Nothing selected',
            onSelect: () => setDeleteTargets(targets),
          }
        );
      }

      return items;
    },
    [state.selection, state.path, selectedInfos, otherLabel, otherPath, handleMoveToOther, embedded]
  );

  // ---------------------------------------------------------------- drag & drop
  //
  // Every folder in every view is a destination, and a folder held under the
  // pointer spring-opens after 600ms so a deep drop can be aimed mid-drag. The
  // rules for which target is live, and which drops are refused, are in
  // `pigeon/fs-drop.ts`; the wiring is in `useDropZone`. This pane only says
  // what a spring-open and an approved move MEAN here.
  const drop = useDropZone({
    onMove: onRequestMove,
    onSpringOpen: (path) => navigate(pane, path),
    onRefuse: (message) =>
      toast({ title: 'That move is not possible', description: message, variant: 'destructive' }),
  });

  /** Drag a row of the list/grid: an unselected one becomes the selection first. */
  const handleDragStart = useCallback(
    (event: React.DragEvent, index: number) => {
      const { rows: current, selection: currentSelection, anchor } = latest.current;
      let selection = currentSelection;
      const pairs = pairsAt(index);
      const whole = pairs.length > 0 && pairs.every(([path]) => selection.has(path));
      if (!whole) {
        // Dragging an unselected row selects it first, so the payload and what
        // the user sees highlighted are the same set.
        const result = applySelectionClick({
          rowCount: current.length,
          infosAt: pairsAt,
          index,
          selected: currentSelection,
          anchor,
        });
        selection = result.selected;
        setSelection(pane, result.selected, result.anchor);
      }

      const first = pairs[0]?.[1];
      if (!first) return;
      // A collapsed run was expanded to its frames by `rowPairs`, so a sequence
      // travels as the whole underlying file set rather than as its label.
      startEntryDrag(event as unknown as { dataTransfer: DataTransfer }, {
        entry: first,
        selected: selection,
      });
    },
    [pairsAt, setSelection, pane]
  );

  /**
   * The same gesture in the columns view, addressed by (directory, row).
   *
   * A column's rows are not in this pane's `rows` array — they belong to
   * whichever directory that column shows — so the selection it establishes is
   * built from the row itself rather than from an index into a list that does
   * not contain it.
   */
  const handleColumnDragStart = useCallback(
    (event: React.DragEvent, dir: string, row: DisplayRow) => {
      const pairs = rowPairs(dir, row);
      if (pairs.length === 0) return;
      let selection = state.selection;
      if (!pairs.every(([path]) => selection.has(path))) {
        selection = new Map(pairs);
        setSelection(pane, selection, -1);
      }
      startEntryDrag(event as unknown as { dataTransfer: DataTransfer }, {
        entry: pairs[0][1],
        selected: selection,
      });
    },
    [state.selection, setSelection, pane]
  );

  // ---------------------------------------------------------------- render
  const breadcrumbs = useMemo(() => {
    if (!state.rootPath || !state.path) return [];
    const relative = state.path.slice(state.rootPath.length).split('/').filter(Boolean);
    let current = state.rootPath;
    return relative.map((segment) => {
      current = join(current, segment);
      return { name: segment, path: current };
    });
  }, [state.rootPath, state.path]);

  // Footer totals. Both are read straight off what is already on screen - the
  // listing and the selection - so the status line never implies a walk of the
  // tree that has not happened. Directories contribute nothing: their `size` is
  // the dirent's own size, not the size of what is inside them.
  const selectedBytes = useMemo(
    () => selectedInfos.reduce((total, info) => total + (info.isDir ? 0 : (info.size ?? 0)), 0),
    [selectedInfos]
  );
  const dirBytes = useMemo(
    () => state.entries.reduce((total, entry) => total + (entry.isDir ? 0 : entry.size), 0),
    [state.entries]
  );

  const isActive = canActivate && activePane === pane;
  const isMaximized = maximized === pane;
  const canSend = !embedded && !!otherPath && selectedInfos.length > 0;

  // ---------------------------------------------------------------- windowing
  // Only the list view: its rows are one fixed height, which is the whole
  // premise. See `useWindowedRows` for why the grid and the columns are not.
  const windowed = state.viewMode === 'list';
  const {
    containerRef: listRef,
    onScroll: onListScroll,
    startIndex,
    endIndex,
    topSpacer,
    bottomSpacer,
    scrollIndexIntoView,
  } = useWindowedRows({ count: rows.length, enabled: windowed });

  // A row selected from off-screen — a keyboard move, a range extended past the
  // window's edge — has to be brought into view, because an unrendered row
  // cannot scroll itself there. `scrollTopForIndex` returns null for a row that
  // is already visible, so an ordinary mouse click (which also moves the anchor)
  // does not jolt the listing.
  useEffect(() => {
    if (windowed && state.anchor >= 0) scrollIndexIntoView(state.anchor);
  }, [windowed, state.anchor, scrollIndexIntoView]);

  return (
    <div
      className={cn(
        // Pigeon's `.browser`: a rounded mantle panel with a surface0 hairline
        // and a soft shadow, floating on the darker `crust` the browser lays
        // down behind it. The active pane raises its border to the accent.
        'flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border bg-mantle',
        embedded ? 'border-surface0' : 'shadow-soft',
        isActive ? 'border-primary/40' : 'border-surface0'
      )}
      onMouseDown={canActivate ? activate : undefined}
    >
      {/* Tab strip — pigeon's `.ptabs`: tabs sit ON the crust and the active one
          rises into the mantle plane the listing is drawn on, so the tab and its
          content read as one surface. The active PANE tints the whole strip. */}
      {!embedded && (
      <div
        role="tablist"
        aria-label={`${pane === 'left' ? 'Left' : 'Right'} pane tabs`}
        className={cn(
          'hide-scrollbar flex shrink-0 items-center gap-[2px] overflow-x-auto border-b border-surface0 px-sp-2 pt-1.5',
          isActive
            ? 'bg-[color-mix(in_srgb,hsl(var(--primary))_4%,hsl(var(--crust)))]'
            : 'bg-crust'
        )}
      >
        {paneState.tabs.map((tab) => {
          const { prefix, label } = tabTitle(tab);
          const selected = tab.id === paneState.activeTabId;
          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={selected ? 0 : -1}
              aria-selected={selected}
              title={tabTooltip(tab)}
              onClick={() => activateTab(pane, tab.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') activateTab(pane, tab.id);
              }}
              // Middle-click closes, the browser-tab idiom people already have.
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  closeTab(pane, tab.id);
                }
              }}
              className={cn(
                'focus-token flex shrink-0 cursor-default select-none items-center gap-1.5 whitespace-nowrap rounded-t-[7px] border border-b-0 px-[11px] py-[5px] text-[0.75rem] transition-colors duration-token',
                selected
                  ? 'border-surface0 bg-mantle font-semibold text-foreground'
                  : 'border-transparent text-overlay1 hover:text-foreground'
              )}
            >
              {prefix && (
                <span className="text-overlay0">
                  {prefix}
                  <span className="px-1 text-surface2">·</span>
                </span>
              )}
              <span className="max-w-[12rem] truncate">{label}</span>
              {/* A tab whose directory changed while it was in the background:
                  the dot says "this will refetch when you come back", which is
                  the truth, rather than silently showing an old listing. */}
              {tab.stale && !selected && (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
                  title="Changed on disk — refreshes when you open it"
                  aria-hidden="true"
                />
              )}
              {/* span-as-button: a real <button> cannot nest inside the tab. */}
              <span
                role="button"
                tabIndex={-1}
                aria-label="Close tab"
                title={paneState.tabs.length > 1 ? 'Close tab' : 'Close this dataset'}
                onClick={(event) => {
                  event.stopPropagation();
                  closeTab(pane, tab.id);
                }}
                className="ml-0.5 inline-flex rounded-[4px] p-0.5 opacity-55 transition-opacity duration-token hover:bg-destructive/20 hover:text-destructive hover:opacity-100"
              >
                <X className="h-2.5 w-2.5" aria-hidden="true" />
              </span>
            </div>
          );
        })}

        <button
          type="button"
          aria-label="New tab"
          title="New tab (⌘T)"
          onClick={() => openTab(pane)}
          className="focus-token inline-flex shrink-0 items-center rounded-[7px] px-2 py-[5px] text-overlay1 transition-colors duration-token hover:text-foreground"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
        </button>

        <span className="flex-1" />

        <button
          type="button"
          aria-label={isMaximized ? 'Restore both panes' : 'Expand this pane'}
          title={isMaximized ? 'Restore both panes' : 'Expand this pane'}
          onClick={() => toggleMaximized(pane)}
          className="focus-token mb-1 inline-flex shrink-0 items-center rounded-[5px] px-1.5 py-1 text-overlay1 transition-colors duration-token hover:text-primary"
        >
          {isMaximized ? (
            <Minimize2 className="h-3 w-3" aria-hidden="true" />
          ) : (
            <Maximize2 className="h-3 w-3" aria-hidden="true" />
          )}
        </button>
      </div>
      )}

      {/* Dataset picker + toolbar */}
      {/* `.cmdbar`: 7px/10px on the mantle, everything 28px tall so the
          picker, the buttons and the pathbar share one baseline. */}
      <div className="shrink-0 space-y-1.5 border-b border-surface0 bg-mantle px-[10px] py-[7px]">
        <div className="flex items-center gap-1.5">
          {embedded ? (
            // The root is the dataset the detail page is about; offering to
            // re-point it here would let the pane disagree with its own header.
            <span className="min-w-0 flex-1 truncate text-fs-xs text-overlay1">
              {state.rootDataset ? datasetBreadcrumb(state.rootDataset) : 'Loading…'}
            </span>
          ) : (
            <Select
              value={state.rootDataset ?? ''}
              onValueChange={(value) => {
                const node = nodesByPath.get(value);
                if (node) setRoot(pane, node);
              }}
            >
              <SelectTrigger className="h-7 min-w-0 flex-1 rounded-[7px] text-fs-xs">
                <SelectValue placeholder="Pick a mounted dataset" />
              </SelectTrigger>
              <SelectContent>
                {mountedLeaves.length === 0 ? (
                  <div className="px-sp-2 py-sp-3 text-fs-xs text-muted-foreground">
                    No mounted datasets. Mount one from the Datasets view.
                  </div>
                ) : (
                  mountedLeaves.map((node) => (
                    <SelectItem key={node.fullPath} value={node.fullPath}>
                      {datasetBreadcrumb(node.fullPath)}
                    </SelectItem>
                  ))
                )}
              </SelectContent>
            </Select>
          )}

          {embedded && onOpenInFiles && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 shrink-0 rounded-[7px] text-fs-xs"
              onClick={onOpenInFiles}
              title="Open this dataset in the two-pane Data Mover"
            >
              <ExternalLink className="mr-1.5 h-3 w-3" aria-hidden="true" />
              Open in Data Mover
            </Button>
          )}

          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            aria-label="Refresh"
            disabled={!state.path}
            onClick={() => refresh(pane)}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', state.isLoading && 'animate-spin')} aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className={cn(
              'h-7 w-7 shrink-0',
              // `.icon-btn.toggled-on`: an accent tint, not just accent ink,
              // so a toggled command reads as pressed rather than as coloured.
              state.collapseRuns &&
                'bg-[color-mix(in_srgb,hsl(var(--primary))_12%,transparent)] text-primary'
            )}
            aria-label={state.collapseRuns ? 'Show every frame' : 'Collapse frame sequences'}
            title={state.collapseRuns ? 'Showing frame runs collapsed' : 'Showing every frame'}
            onClick={() => toggleCollapseRuns(pane)}
          >
            <Layers className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className={cn(
              'h-7 w-7 shrink-0',
              state.showHidden &&
                'bg-[color-mix(in_srgb,hsl(var(--primary))_12%,transparent)] text-primary'
            )}
            aria-label={state.showHidden ? 'Hide dotfiles' : 'Show dotfiles'}
            onClick={() => toggleHidden(pane)}
          >
            {state.showHidden ? (
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </Button>

          {/* The view switcher — pigeon's `.fbviews` group, the same three views
              in the same order (list, columns, grid) and in the same place: the
              command bar, so every pane that has a command bar has it, the
              embedded one included. A segmented group rather than three loose
              buttons: they are one setting with three values. */}
          <ViewSwitcher mode={state.viewMode} onChange={(mode) => setViewMode(pane, mode)} />
        </div>

        {/* Breadcrumb pathbar - the root is the dataset, never above it.
            One control-height bar rather than free-floating chips: it reads as
            an address field, which is what it is. */}
        {/* `.pathbar`: a segmented breadcrumb sunk into the CRUST, i.e. the
            darkest plane, so it reads as an address well rather than as another
            button. Each crumb is its own hit target with its own hover fill. */}
        <div className="hide-scrollbar flex min-h-[28px] min-w-0 items-center gap-0.5 overflow-x-auto rounded-md border border-surface0 bg-crust px-1.5 py-[3px] text-[0.8rem]">
          <button
            type="button"
            className="focus-token shrink-0 rounded-[5px] px-1.5 py-0.5 font-semibold text-subtext0 transition-all [transition-duration:120ms] hover:bg-surface0 hover:text-foreground"
            disabled={!state.rootPath}
            onClick={() => state.rootPath && navigate(pane, state.rootPath)}
          >
            {state.rootDataset?.split('/').pop() ?? '—'}
          </button>
          {breadcrumbs.map((crumb) => (
            <span key={crumb.path} className="flex shrink-0 items-center gap-0.5">
              <span className="select-none text-[0.72rem] text-surface2" aria-hidden="true">
                /
              </span>
              <button
                type="button"
                className={cn(
                  'focus-token rounded-[5px] px-1.5 py-0.5 transition-all [transition-duration:120ms] hover:bg-surface0 hover:text-foreground',
                  // `.crumb.leaf` — where you actually are, in full ink.
                  crumb.path === state.path
                    ? 'font-semibold text-foreground'
                    : 'text-subtext0'
                )}
                onClick={() => navigate(pane, crumb.path)}
              >
                {crumb.name}
              </button>
            </span>
          ))}
        </div>
      </div>

      {/* Verb strip — pigeon's `.pverbs`: the pane's own actions, with the
          cross-pane one accented and pointing at the other pane. Its arrow
          points OUT of this pane, so the two panes mirror each other. */}
      <div className="hide-scrollbar flex shrink-0 items-center gap-[2px] overflow-x-auto border-b border-surface0 bg-mantle px-sp-2 py-1">
        <PaneVerb
          icon={FolderPlus}
          label="New folder"
          disabled={!state.path}
          onClick={() => setNewFolderDir(state.path)}
        />
        {/* Icon-only, like the tab duplicate: in a pane that can be dragged
            down to a fifth of the window, the words belong to the two verbs
            that carry consequence - Delete and the cross-pane Send. Rename is
            a tooltip away, and is in the row context menu besides. */}
        <PaneVerb
          icon={Pencil}
          label="Rename"
          hideLabel
          disabled={selectedInfos.length !== 1}
          onClick={() => setRenameTarget(selectedInfos[0] ?? null)}
        />
        {/* Icon-only: it is a TAB action sitting among file verbs, and the two
            that matter in a narrow pane are the destructive one and the
            cross-pane one. Its tooltip carries the words. */}
        {!embedded && (
          <PaneVerb
            icon={Copy}
            label="Duplicate tab"
            hideLabel
            disabled={!state.path}
            onClick={() => openTab(pane, true)}
          />
        )}
        <span className="flex-1" />
        <PaneVerb
          icon={Trash2}
          label="Delete"
          danger
          disabled={selectedInfos.length === 0}
          onClick={() => setDeleteTargets(selectedInfos)}
        />
        {/* Hidden, not disabled-forever, when the other pane holds no dataset:
            an action that can never work is chrome, not an affordance. */}
        {otherPath && (
          <PaneVerb
            icon={pane === 'left' ? ArrowRightToLine : ArrowLeftToLine}
            iconFirst={pane === 'right'}
            accent
            label={`Send to ${otherLabel || 'other pane'}`}
            title={
              canSend
                ? `Move the selection into ${otherPath}`
                : 'Select something to send first'
            }
            disabled={!canSend}
            onClick={() => handleMoveToOther(selectedInfos)}
          />
        )}
      </div>

      {/* Column headers. Sticky so the labels survive a scroll, and offset by
          the same fixed glyph column the rows start with so Name lines up.
          List-only: a grid has no columns to label, and a Miller walk's sort is
          a property of every column at once rather than of a header row. */}
      {state.viewMode === 'list' && (
        <div className="sticky top-0 z-[2] flex shrink-0 items-center gap-sp-2 border-b border-surface0 bg-mantle px-sp-2">
          <span className="w-4 shrink-0" aria-hidden="true" />
          {(
            [
              ['name', 'Name', 'flex-1 min-w-0 text-left'],
              ['size', 'Size', 'w-20 text-right'],
              ['mtime', 'Modified', 'w-28 text-right'],
            ] as Array<[SortKey, string, string]>
          ).map(([key, label, className]) => (
            <button
              key={key}
              type="button"
              className={cn(
                className,
                'col-label focus-token px-sp-2 py-[7px]',
                state.sort.key === key && 'text-foreground'
              )}
              onClick={() => setSort(pane, key)}
            >
              {label}
              {state.sort.key === key ? (state.sort.dir === 'asc' ? ' ↑' : ' ↓') : ''}
            </button>
          ))}
        </div>
      )}

      {/* The listing. Columns is a different COMPONENT rather than a different
          class on this one — see the note at the top of FileColumns — while list
          and grid are two arrangements of the same `rows`, so they share the
          scroller, the empty/error states and every handler below. */}
      {state.viewMode === 'columns' ? (
        state.error ? (
          <p className="flex items-center gap-sp-2 bg-[color-mix(in_srgb,hsl(var(--destructive))_10%,transparent)] px-[14px] py-sp-2 text-[0.85rem] text-destructive">
            {state.error}
          </p>
        ) : (
          <FileColumns
            rootPath={state.rootPath ?? ''}
            path={state.path ?? ''}
            showHidden={state.showHidden}
            collapseRuns={state.collapseRuns}
            expandedRuns={state.expandedRuns}
            sort={state.sort}
            selection={state.selection}
            liveEntries={state.entries}
            liveError={state.error}
            changes={fsChanges}
            drop={drop}
            onNavigate={(path) => navigate(pane, path)}
            onSelect={(selection) => setSelection(pane, selection, -1)}
            onToggleRun={(key) => toggleRun(pane, key)}
            onContextMenu={openMenu}
            onDragStart={handleColumnDragStart}
            onActivate={activate}
          />
        )
      ) : (
        <div
          ref={listRef}
          onScroll={onListScroll}
          className={cn(
            'hide-scrollbar min-h-0 flex-1 overflow-y-auto bg-mantle',
            // The pane background is a target only when nothing above it is —
            // `useDropZone` guarantees exactly one, so this can be a plain
            // equality rather than "and not over a row".
            drop.isTarget(state.path) && 'bg-primary/5 ring-1 ring-inset ring-primary/40'
          )}
          onContextMenu={(event) =>
            state.path && openMenu(event, { row: null, dir: state.path })
          }
          onKeyDown={(event) => {
            if (isContextMenuKey(event) && state.path) {
              openMenu(event, { row: null, dir: state.path });
            }
          }}
          {...drop.backgroundProps(state.path)}
        >
          {!state.path ? (
            <p className="px-sp-4 py-12 text-center text-[0.85rem] text-overlay0">
              Pick a mounted dataset to browse.
            </p>
          ) : state.error ? (
            // `.error-bar`: a tinted band across the top of the list, not a
            // centred sentence — an error is a condition of the listing.
            <p className="flex items-center gap-sp-2 bg-[color-mix(in_srgb,hsl(var(--destructive))_10%,transparent)] px-[14px] py-sp-2 text-[0.85rem] text-destructive">
              {state.error}
            </p>
          ) : rows.length === 0 ? (
            <p className="px-sp-4 py-12 text-center text-[0.85rem] text-overlay0">
              {state.isLoading ? 'Reading…' : 'This folder is empty.'}
            </p>
          ) : state.viewMode === 'grid' ? (
            // `grid-template-columns: repeat(auto-fill, minmax(…))` — pigeon's
            // `.grid`, so the tile count follows the pane width instead of a
            // fixed column count that would leave a maximised pane half empty.
            <div className="grid grid-cols-[repeat(auto-fill,minmax(7.25rem,1fr))] content-start gap-1.5 p-sp-3">
              {rows.map((row, index) => (
                <FileTile
                  key={rowKey(row)}
                  row={row}
                  index={index}
                  dirPath={state.path as string}
                  selected={selectedRowKeys.has(rowKey(row))}
                  isDropTarget={drop.isTarget(join(state.path as string, String(row.name)))}
                  folderProps={drop.folderProps}
                  onClick={handleRowClick}
                  onDoubleClick={handleRowDoubleClick}
                  onContextMenu={openMenu}
                  onDragStart={handleDragStart}
                />
              ))}
            </div>
          ) : (
            <>
              {/* The rows above the window, as one empty element of their exact
                  total height — so the scrollbar describes the whole listing
                  even though only ~80 rows exist in the DOM. */}
              {topSpacer > 0 && <div style={{ height: topSpacer }} aria-hidden="true" />}
              {rows.slice(startIndex, endIndex).map((row, offset) => {
                const index = startIndex + offset;
                return (
                  <FileRow
                    key={rowKey(row)}
                    row={row}
                    index={index}
                    selected={selectedRowKeys.has(rowKey(row))}
                    isDropTarget={drop.isTarget(join(state.path as string, String(row.name)))}
                    expanded={isRunRow(row) && state.expandedRuns.has(row.key)}
                    folderProps={drop.folderProps}
                    onClick={handleRowClick}
                    onDoubleClick={handleRowDoubleClick}
                    onContextMenu={openMenu}
                    onDragStart={handleDragStart}
                    dirPath={state.path as string}
                  />
                );
              })}
              {bottomSpacer > 0 && <div style={{ height: bottomSpacer }} aria-hidden="true" />}
            </>
          )}

          {state.total > state.entries.length && (
            <p className="metric px-sp-2 py-sp-2 text-fs-xs text-overlay0">
              Showing {state.entries.length} of {state.total} entries.
            </p>
          )}
        </div>
      )}

      <PaneFooter
        count={state.entries.length}
        tabs={embedded ? null : paneState.tabs.length}
        selected={state.selection.size}
        bytes={state.selection.size > 0 ? selectedBytes : dirBytes}
      />

      {menu && <ContextMenu anchor={menu.anchor} items={menuItems(menu.target)} onClose={closeMenu} />}

      <PromptDialog
        open={!!newFolderDir}
        onOpenChange={(open) => !open && setNewFolderDir(null)}
        title="New folder"
        label="Folder name"
        confirmLabel="Create"
        onSubmit={async (name) => {
          if (!newFolderDir) return;
          await api.createDirectory(newFolderDir, name);
          // The menu can be opened on a Miller column two levels up, so the new
          // folder does not necessarily land in the tab's own directory.
          // `refreshAffected` repaints whatever is showing that directory — this
          // tab, another tab, or an ancestor column of this walk — where
          // `refresh(pane)` would refetch the tab and leave the column that was
          // actually clicked showing a listing without the folder in it.
          if (newFolderDir === state.path) await refresh(pane);
          else refreshAffected([newFolderDir]);
        }}
      />

      <PromptDialog
        open={!!renameTarget}
        onOpenChange={(open) => !open && setRenameTarget(null)}
        title="Rename"
        label="New name"
        confirmLabel="Rename"
        initialValue={renameTarget?.name ?? ''}
        onSubmit={async (name) => {
          if (!renameTarget) return;
          await api.renameEntry(renameTarget.path, name);
          clearSelection(pane);
          // Same reasoning as New folder…: the renamed entry can belong to an
          // ancestor column rather than to the tab's own directory.
          const dir = parentDir(renameTarget.path);
          if (dir === state.path) await refresh(pane);
          else refreshAffected([dir]);
        }}
      />

      <ConfirmDeleteDialog
        open={!!deleteTargets}
        onOpenChange={(open) => !open && setDeleteTargets(null)}
        onConfirm={handleDeleteConfirm}
        itemName={deleteTargets?.length === 1 ? deleteTargets[0].name : `${deleteTargets?.length ?? 0} items`}
        itemType={deleteTargets?.length === 1 ? 'item' : 'items'}
        // A fixed word rather than the filename: retyping `sh0470.1042.exr`
        // exactly is busywork that trains people to paste instead of read.
        confirmWord="DELETE"
        warning={<>These files are removed permanently - they do not go to the Trash.</>}
      />
    </div>
  );
}

/**
 * One entry in the pane's verb strip.
 *
 * Pigeon's `.verb`: quiet by default, tinted only for the two verbs that carry
 * consequence - the accented cross-pane send and the red delete.
 */
function PaneVerb({
  icon: Icon,
  label,
  title,
  disabled,
  danger,
  accent,
  hideLabel,
  iconFirst = true,
  onClick,
}: {
  icon: typeof FolderPlus;
  label: string;
  title?: string;
  disabled?: boolean;
  danger?: boolean;
  accent?: boolean;
  hideLabel?: boolean;
  iconFirst?: boolean;
  onClick: () => void;
}) {
  const glyph = <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  return (
    <button
      type="button"
      title={title ?? label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'focus-token inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-[0.75rem] text-subtext0 transition-colors duration-token',
        !disabled && 'hover:bg-surface0 hover:text-foreground',
        !disabled && danger && 'hover:bg-destructive/15 hover:text-destructive',
        accent && !disabled &&
          'bg-[color-mix(in_srgb,hsl(var(--primary))_16%,transparent)] font-semibold text-primary hover:bg-[color-mix(in_srgb,hsl(var(--primary))_26%,transparent)] hover:text-primary',
        disabled && 'cursor-default opacity-35'
      )}
    >
      {iconFirst && glyph}
      {!hideLabel && <span>{label}</span>}
      {!iconFirst && glyph}
    </button>
  );
}

/**
 * The pane's status line: what is here, how many tabs hold it, what is picked,
 * how big it is.
 *
 * Purely a read-out of state the pane already holds - it asks the backend for
 * nothing, so it cannot disagree with the rows above it. The one exception is
 * the jobs chip, which is the same count the strip and the drawer read - and
 * which subscribes to the job store ITSELF (see `JobsChip`) rather than taking
 * the numbers as props.
 */
function PaneFooter({
  count,
  tabs,
  selected,
  bytes,
}: {
  count: number;
  /** `null` in the embedded pane, which has no tab strip to count. */
  tabs: number | null;
  selected: number;
  bytes: number;
}) {
  return (
    // Pigeon's `StatusBar.svelte`: the crust plane again (it is chrome, like
    // the sidebar), 0.7rem type, and a faint accent wash across the whole bar
    // the moment anything is selected — the bar itself reports the selection.
    <div
      className={cn(
        'flex min-h-[26px] shrink-0 flex-wrap items-center gap-[10px] border-t px-sp-3 py-1 text-[0.7rem] text-overlay1',
        selected > 0
          ? 'border-t-[color:color-mix(in_srgb,hsl(var(--primary))_25%,transparent)] bg-[linear-gradient(0deg,color-mix(in_srgb,hsl(var(--primary))_6%,hsl(var(--crust))),color-mix(in_srgb,hsl(var(--primary))_3%,hsl(var(--crust))))]'
          : 'border-surface0 bg-crust'
      )}
    >
      <span className="metric text-[0.72rem] text-overlay0">
        <b className="font-semibold text-subtext0">{count}</b> item{count === 1 ? '' : 's'}
        {tabs !== null && (
          <>
            <span className="px-1 text-surface2">·</span>
            <b className="font-semibold text-subtext0">{tabs}</b> tab{tabs === 1 ? '' : 's'}
          </>
        )}
      </span>
      {selected > 0 && (
        <span className="metric text-[0.76rem] font-semibold text-foreground">
          {selected} selected
        </span>
      )}
      <JobsChip />
      <span className="metric ml-auto text-[0.72rem] text-overlay0">{formatBytes(bytes)}</span>
    </div>
  );
}

/**
 * The footer's live jobs count.
 *
 * ITS OWN COMPONENT because a job in flight emits a progress event several times
 * a second, and the pane used to subscribe to the raw `jobs`/`live` state to
 * render this one chip - so every tick re-rendered the whole listing while a
 * move was running, which is precisely when the listing must stay cheap. The
 * subscription is a COUNTS selector compared shallowly, so a progress tick that
 * does not change "how many running, how many waiting" re-renders nothing at
 * all, and one that does re-renders this chip alone.
 */
function JobsChip() {
  const { running, queued } = useJobStore(useShallow(selectQueueCounts));
  const setDrawerOpen = useJobStore((store) => store.setDrawerOpen);

  if (running + queued === 0) return null;

  return (
    <button
      type="button"
      onClick={() => setDrawerOpen(true)}
      title="Jobs — one runs at a time; click for the jobs panel"
      className={cn(
        'focus-token metric inline-flex items-center gap-1 rounded-full px-2 py-[1px] text-[0.66rem]',
        // Waiting is not working: a queue with nothing running wears the
        // quiet plane, not the in-flight hue.
        running > 0
          ? 'bg-[color-mix(in_srgb,hsl(var(--info))_14%,transparent)] text-info'
          : 'bg-surface0 text-overlay1'
      )}
    >
      {running > 0 && `${running} running`}
      {running > 0 && queued > 0 && ' · '}
      {queued > 0 && `${queued} queued`}
    </button>
  );
}

/**
 * The pane's view switcher.
 *
 * A segmented group, not three loose icon buttons: this is ONE setting with
 * three values, and pigeon groups it (`.fbviews`, `role="group"`) for the same
 * reason. `aria-pressed` rather than a radiogroup because each button is also
 * independently meaningful as "show me this view".
 */
function ViewSwitcher({
  mode,
  onChange,
}: {
  mode: ViewMode;
  onChange: (mode: ViewMode) => void;
}) {
  const ICONS: Record<ViewMode, typeof List> = {
    list: List,
    columns: Columns3,
    grid: LayoutGrid,
  };
  const TITLES: Record<ViewMode, string> = {
    list: 'List view',
    columns: 'Columns view, Finder-style',
    grid: 'Grid view — type-glyph tiles',
  };

  return (
    <span
      role="group"
      aria-label="View"
      className="flex shrink-0 items-center gap-px rounded-[7px] border border-surface0 bg-crust p-px"
    >
      {VIEW_MODES.map((value) => {
        const Icon = ICONS[value];
        const on = mode === value;
        return (
          <button
            key={value}
            type="button"
            aria-pressed={on}
            aria-label={TITLES[value]}
            title={TITLES[value]}
            onClick={() => onChange(value)}
            className={cn(
              'focus-token inline-flex h-[22px] w-[22px] items-center justify-center rounded-[5px] transition-colors duration-token',
              on
                ? 'bg-[color-mix(in_srgb,hsl(var(--primary))_16%,transparent)] text-primary'
                : 'text-overlay1 hover:bg-surface0 hover:text-foreground'
            )}
          >
            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        );
      })}
    </span>
  );
}

interface FileRowProps {
  row: DisplayRow;
  index: number;
  dirPath: string;
  selected: boolean;
  isDropTarget: boolean;
  expanded: boolean;
  /**
   * `drop.folderProps`, NOT the whole `DropZone`.
   *
   * `useDropZone` returns a fresh object literal every render, so passing the
   * zone itself would make every row's props new every time and defeat the memo
   * below; `folderProps` is a stable callback and is all a row needs.
   */
  folderProps: (path: string) => DropHandlers;
  onClick: (index: number, event: React.MouseEvent) => void;
  onDoubleClick: (row: DisplayRow) => void;
  onContextMenu: (event: React.MouseEvent, target: MenuTarget) => void;
  onDragStart: (event: React.DragEvent, index: number) => void;
}

/**
 * One list row.
 *
 * `memo` because a directory holds thousands of these and almost nothing that
 * re-renders the pane changes any given one: a drop target moving, a job
 * ticking, a selection landing three rows away. Every prop is a primitive, a
 * value from a `useMemo`d array, or a handler stable for the pane's lifetime
 * (see the `latest` ref up top) — which is what makes the comparison bite
 * instead of always failing on a new closure.
 */
const FileRow = memo(function FileRow({
  row,
  index,
  dirPath,
  selected,
  isDropTarget,
  expanded,
  folderProps,
  onClick,
  onDoubleClick,
  onContextMenu,
  onDragStart,
}: FileRowProps) {
  const run = isRunRow(row) ? row : null;
  const entry = row as DirEntry & SeqEntry;
  const isDir = !!entry.isDir;
  const path = join(dirPath, String(entry.name));

  return (
    <div
      role="row"
      // What `useWindowedRows` measures one row's height from, so the windowing
      // follows the list's real density instead of a constant that would drift.
      data-file-row=""
      tabIndex={-1}
      draggable
      aria-selected={selected}
      onClick={(event) => onClick(index, event)}
      onDoubleClick={() => onDoubleClick(row)}
      onContextMenu={(event) => onContextMenu(event, { row, dir: dirPath })}
      onDragStart={(event) => onDragStart(event, index)}
      // A FILE row installs no drop handlers at all, so the event bubbles to the
      // background — dropping on a file means dropping in the folder it is in,
      // which is both the truthful reading and the one that keeps exactly one
      // target lit.
      {...(isDir ? folderProps(path) : {})}
      className={cn(
        // `.file-row`: a 2px transparent left edge every row carries (so
        // nothing shifts on selection), a barely-there white hover wash, and a
        // tinted accent fill plus an accent edge when selected. 0.85rem type
        // and 6px/8px cells — the pigeon list density.
        'flex cursor-default select-none items-center gap-sp-2 border-l-2 border-transparent px-sp-2 py-1.5 text-[0.85rem] transition-colors duration-100',
        selected
          ? 'border-l-primary bg-[color-mix(in_srgb,hsl(var(--primary))_9%,transparent)] hover:bg-[color-mix(in_srgb,hsl(var(--primary))_13%,transparent)]'
          : 'hover:bg-white/[0.025]',
        // The drop wash has to survive on top of a selected row's own tint, so
        // it is a fill AND a full ring rather than the ring alone.
        isDropTarget && 'bg-primary/15 ring-1 ring-inset ring-primary',
        // A frame under an expanded run is indented so the run it belongs to
        // stays legible as a group.
        entry.runKey && 'pl-7'
      )}
    >
      {/* Fixed-width glyph cell: the kind icon varies in ink, not in width, so
          every name in the list starts on the same pixel. */}
      <span className="flex w-4 shrink-0 items-center justify-center">
        <EntryIcon row={row} className="h-3.5 w-3.5" />
      </span>

      {/* Directory names take the blue of their glyph; files stay in the
          ordinary text colour. Hue is the kind, weight is not. */}
      <span
        className={cn(
          'min-w-0 flex-1 truncate',
          isDir ? 'font-medium text-info' : 'text-foreground'
        )}
      >
        {String(entry.name)}
      </span>

      {run && (
        <span className="metric shrink-0 text-[0.7rem] text-overlay1">
          {run.count} frames
          {run.missing > 0 && <span className="text-warning"> · {run.missing} missing</span>}
          {expanded ? ' ▾' : ' ▸'}
        </span>
      )}

      <span className="metric w-20 shrink-0 text-right text-[0.78rem] text-subtext0">
        {isDir ? '—' : formatBytes(Number(entry.size ?? 0))}
      </span>
      <span className="metric w-28 shrink-0 text-right text-[0.78rem] text-subtext0">
        {formatDateTime(Number(entry.modTime ?? 0) || null)}
      </span>
    </div>
  );
});

interface FileTileProps {
  row: DisplayRow;
  index: number;
  dirPath: string;
  selected: boolean;
  isDropTarget: boolean;
  /** See `FileRowProps.folderProps` — the stable callback, not the zone. */
  folderProps: (path: string) => DropHandlers;
  onClick: (index: number, event: React.MouseEvent) => void;
  onDoubleClick: (row: DisplayRow) => void;
  onContextMenu: (event: React.MouseEvent, target: MenuTarget) => void;
  onDragStart: (event: React.DragEvent, index: number) => void;
}

/**
 * One grid tile: the same row, arranged as a card.
 *
 * Pigeon's `.tile` — a big type GLYPH, the name, and one line of meta.
 * Thumbnails are explicitly a non-goal there ("§D3's honest non-goals") and are
 * one here too: this promises nothing it cannot render, and a plate directory of
 * 4K EXRs is not a thing to decode on a listing.
 *
 * It takes the same `index` the list row does, because grid and list share one
 * `rows` array and therefore one index space — which is what lets them share the
 * selection grammar, the context menu and the drag handler outright instead of
 * each growing its own.
 *
 * `memo`'d for the same reason the list row is. The grid is NOT windowed — a
 * tile's name wraps to one or two lines, so a CSS-grid row is as tall as its
 * tallest tile and there is no single row height to window by — which makes the
 * memo the only thing standing between a 10k-entry folder and 10k re-renders per
 * job tick.
 */
const FileTile = memo(function FileTile({
  row,
  index,
  dirPath,
  selected,
  isDropTarget,
  folderProps,
  onClick,
  onDoubleClick,
  onContextMenu,
  onDragStart,
}: FileTileProps) {
  const run = isRunRow(row) ? row : null;
  const entry = row as DirEntry & SeqEntry;
  const isDir = !!entry.isDir;
  const path = join(dirPath, String(entry.name));

  return (
    <div
      role="gridcell"
      tabIndex={-1}
      draggable
      aria-selected={selected}
      title={run ? `${run.count} frames · ${run.lo}–${run.hi}` : path}
      onClick={(event) => onClick(index, event)}
      onDoubleClick={() => onDoubleClick(row)}
      onContextMenu={(event) => onContextMenu(event, { row, dir: dirPath })}
      onDragStart={(event) => onDragStart(event, index)}
      {...(isDir ? folderProps(path) : {})}
      className={cn(
        'flex cursor-default select-none flex-col items-center gap-1 rounded-lg border border-transparent px-1.5 py-sp-3 text-center transition-colors duration-100',
        selected
          ? 'border-primary/40 bg-[color-mix(in_srgb,hsl(var(--primary))_12%,transparent)]'
          : 'hover:bg-white/[0.035]',
        isDropTarget && 'border-primary bg-primary/15 ring-1 ring-inset ring-primary'
      )}
    >
      <EntryIcon row={row} className="h-7 w-7" />
      {/* Two lines then an ellipsis: a plate name is long and truncating it to
          one line loses the shot, which is the part being read. */}
      <span
        className={cn(
          'line-clamp-2 w-full break-all text-[0.72rem] leading-tight',
          isDir ? 'font-medium text-info' : 'text-foreground'
        )}
      >
        {String(entry.name)}
      </span>
      <span className="metric text-[0.62rem] text-overlay0">
        {run ? (
          <>
            {run.count} frames
            {run.missing > 0 && <span className="text-warning"> · {run.missing} missing</span>}
          </>
        ) : isDir ? (
          'folder'
        ) : (
          formatBytes(Number(entry.size ?? 0))
        )}
      </span>
    </div>
  );
});
