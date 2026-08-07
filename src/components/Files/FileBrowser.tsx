import { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FolderOpen, Plus } from 'lucide-react';
import {
  activeTab,
  knownTransferBytes,
  tabTitle,
  useFileBrowserStore,
  verbPane,
  type PaneId,
  type PaneState,
  type SplitPaneId,
} from '@/stores/fileBrowserStore';
import { useJobStore, selectQueueCounts } from '@/stores/jobStore';
import { useToast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import { datasetPool, type ConflictPolicy } from '@/lib/types';
import {
  gridColumns,
  splitForKey,
  splitFromPointer,
  SPLIT_MAX,
  SPLIT_MIN,
} from '@/lib/pigeon/split';
import { isTextInputTarget } from '@/lib/pigeon/kbd';
import { FilePane } from './FilePane';
import { TransferConfirmDialog, type PendingTransfer } from './TransferConfirmDialog';

const PANE_IDS: SplitPaneId[] = ['left', 'right'];

/**
 * The dual-pane file browser.
 *
 * Two panes rather than one with a destination picker, because every move in
 * this app is "from here to there" and a second pane makes the destination a
 * thing you can see and navigate rather than a path you have to remember.
 *
 * This component owns everything that is true of the WORKBENCH rather than of
 * one pane - pigeon's `Workbench.svelte` split: the context band, the draggable
 * splitter, which pane is maximized, and the keyboard grammar for tabs. A pane
 * owns its tabs, its listing and its verbs; it never knows the geometry.
 */
export function FileBrowser() {
  const panes = useFileBrowserStore((state) => state.panes);
  const storeActivePane = useFileBrowserStore((state) => state.activePane);
  const split = useFileBrowserStore((state) => state.split);
  const maximized = useFileBrowserStore((state) => state.maximized);
  const cloneCapability = useFileBrowserStore((state) => state.cloneCapability);
  const setSplit = useFileBrowserStore((state) => state.setSplit);
  const resetSplit = useFileBrowserStore((state) => state.resetSplit);
  const toggleMaximized = useFileBrowserStore((state) => state.toggleMaximized);
  const openTab = useFileBrowserStore((state) => state.openTab);
  const closeTab = useFileBrowserStore((state) => state.closeTab);
  const cycleTab = useFileBrowserStore((state) => state.cycleTab);
  const activateTab = useFileBrowserStore((state) => state.activateTab);

  const { toast } = useToast();

  // Defence in depth against the embedded pane (the dataset detail's inline one)
  // ever claiming `activePane`: every workbench verb here — ⌘T, ⌘W, Ctrl+Tab,
  // the New tab button, the band's selected segment — acts on a pane that is on
  // screen, whatever the store happens to hold. `FilePane` refuses to set it in
  // the first place; this is the half that cannot be defeated by a future
  // caller. See `activatesPane` / `verbPane`.
  const activePane = verbPane(storeActivePane);

  const startMove = useJobStore((state) => state.startMove);
  const [pending, setPending] = useState<PendingTransfer | null>(null);
  const [dragging, setDragging] = useState(false);
  const rowRef = useRef<HTMLDivElement | null>(null);

  // --------------------------------------------------------------- geometry
  // Widened for the lookup rather than narrowed: `maximized` is typed over every
  // pane the store knows, and a value the workbench does not draw (the embedded
  // one) has to read as "nothing is maximized" — which is exactly `-1`.
  const maximizedIdx = maximized ? (PANE_IDS as PaneId[]).indexOf(maximized) : -1;
  const gridCols = gridColumns({ split, maximizedIdx });

  const startSplitDrag = useCallback(
    (event: React.PointerEvent) => {
      const rect = rowRef.current?.getBoundingClientRect();
      if (!rect) return;
      event.preventDefault();
      setDragging(true);

      const move = (moveEvent: PointerEvent) =>
        setSplit(splitFromPointer(moveEvent.clientX, rect, split));
      const up = (upEvent: PointerEvent) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        setDragging(false);
        // Persist ONCE, at the end of the gesture: a write per pointermove is
        // hundreds of localStorage round trips for one drag.
        setSplit(splitFromPointer(upEvent.clientX, rect, split), true);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    },
    [setSplit, split]
  );

  const splitKeydown = useCallback(
    (event: React.KeyboardEvent) => {
      const next = splitForKey(event.key, split);
      if (next === null) return;
      event.preventDefault();
      setSplit(next, true);
    },
    [setSplit, split]
  );

  // --------------------------------------------------------------- keyboard
  // The tab grammar. Pigeon deliberately left Ctrl+T/Ctrl+W unbound because a
  // web page cannot intercept them; a Tauri webview owns its own window, so here
  // they are ours and the browser-tab muscle memory works.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (isTextInputTarget(target?.tagName)) return;

      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();

      if (mod && !event.shiftKey && !event.altKey && key === 't') {
        event.preventDefault();
        openTab(activePane);
        return;
      }
      if (mod && !event.shiftKey && !event.altKey && key === 'w') {
        event.preventDefault();
        closeTab(activePane, activeTab(panes[activePane]).id);
        return;
      }
      if (event.ctrlKey && event.key === 'Tab') {
        event.preventDefault();
        cycleTab(activePane, event.shiftKey ? -1 : 1);
        return;
      }
      if (event.key === 'Escape' && maximized) {
        // An open dialog owns Escape outright - it is the topmost thing on
        // screen and it cancels itself (pigeon's precedence chain). Un-maximizing
        // a pane behind it is never what the keystroke meant.
        if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
        toggleMaximized(maximized);
      }
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activePane, panes, maximized, openTab, closeTab, cycleTab, toggleMaximized]);

  // --------------------------------------------------------------- transfers
  const requestMove = useCallback(
    (sources: string[], destDir: string) => {
      const tabs = PANE_IDS.map((pane) => activeTab(panes[pane]));

      // Which pane root a path sits under. The panes are rooted at childless
      // datasets, so "same root" and "same dataset" coincide here - and the
      // backend decides for real anyway; this only picks the dialog's wording.
      const rootOf = (path: string) =>
        tabs.find((tab) => tab.rootPath && (path === tab.rootPath || path.startsWith(`${tab.rootPath}/`)))
          ?.rootPath ?? null;

      const destRoot = rootOf(destDir);
      const sameDataset = destRoot !== null && sources.every((source) => rootOf(source) === destRoot);

      // Sizes come from the listings already on screen, so the confirm can say
      // how big a copy would be without walking the tree first. Every OPEN tab is
      // consulted, not just the visible two: a drag can start in one tab and the
      // size is still known from the tab it came from. A selection containing a
      // FOLDER — or anything else whose size is not on screen — has no honest
      // total at all and gets `0`, which is the dialog's no-denominator wording.
      // See `knownTransferBytes`.
      const bytes = knownTransferBytes(
        PANE_IDS.flatMap((pane) => panes[pane].tabs),
        sources
      );
      setPending({ sources, destDir, bytes, sameDataset });
    },
    [panes]
  );

  const handleConfirm = useCallback(
    async (policy: ConflictPolicy) => {
      if (!pending) return;
      try {
        await startMove(pending.sources, pending.destDir, policy);
        toast({
          title: 'Move started',
          description: `${pending.sources.length} item${pending.sources.length === 1 ? '' : 's'} on the way. Watch it in the jobs strip.`,
        });
        setPending(null);
      } catch (error) {
        toast({
          title: 'Could not start the move',
          description: error instanceof Error ? error.message : 'An error occurred',
          variant: 'destructive',
        });
      }
    },
    [pending, startMove, toast]
  );

  const destPool = pending ? poolOf(pending.destDir, panes) : null;

  const leftTab = activeTab(panes.left);
  const rightTab = activeTab(panes.right);
  const otherOf = (pane: PaneId) => (pane === 'left' ? rightTab : leftTab);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-sp-2 bg-base p-sp-2">
      {/* The context band - pigeon's `PageRail`: what this view is, then one
          segment per pane and the live jobs count, then the actions. It is the
          only place both panes are described at once, which is what makes it
          the right home for "which pane does NEW TAB mean". */}
      <div className="flex shrink-0 flex-wrap items-center gap-[2px] gap-y-1.5 rounded-lg border border-surface0 bg-mantle px-sp-3 py-sp-2">
        <span className="mr-2.5 flex items-center gap-sp-2 border-r border-surface0 pr-3.5">
          <span className="flex h-[26px] w-[26px] items-center justify-center rounded-[7px] bg-surface0 text-primary">
            <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
          <span className="whitespace-nowrap text-[0.84rem] font-bold">Data Mover</span>
        </span>

        {PANE_IDS.map((pane, index) => {
          const tab = activeTab(panes[pane]);
          const { label } = tabTitle(tab);
          const folder =
            tab.path && tab.rootPath && tab.path !== tab.rootPath
              ? `…/${tab.path.split('/').filter(Boolean).pop()}`
              : (tab.rootDataset?.split('/').slice(0, -1).join('/') ?? '');
          return (
            <span key={pane} className="flex items-center">
              {index > 0 && (
                <span className="px-0.5 text-[0.72rem] text-surface1" aria-hidden="true">
                  ›
                </span>
              )}
              <BandSegment
                label={`${pane} pane`}
                value={tab.rootDataset ? label : '—'}
                sub={folder}
                selected={activePane === pane}
                title={tab.rootDataset ? `${tab.rootDataset} · ${tab.path ?? ''}` : 'No dataset yet'}
                onClick={() => activateTab(pane, panes[pane].activeTabId)}
              />
            </span>
          );
        })}

        <span className="px-0.5 text-[0.72rem] text-surface1" aria-hidden="true">
          ›
        </span>
        <JobsBandSegment />

        <span className="flex-1" />

        <button
          type="button"
          onClick={() => openTab(activePane)}
          title={`New tab in the ${activePane} pane (⌘T)`}
          className="focus-token inline-flex items-center gap-1.5 rounded-lg border border-transparent px-3 py-1.5 text-[0.66rem] font-bold uppercase tracking-[0.07em] text-overlay1 transition-all duration-token hover:border-surface0 hover:bg-white/[0.04] hover:text-foreground"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          New tab
        </button>
      </div>

      {/* The pane row. The columns come from the ported `gridColumns`, so a
          maximize is a GEOMETRY change - the collapsed pane keeps its tabs and
          its listings, it just renders as an edge strip. */}
      <div ref={rowRef} className="grid min-h-0 flex-1" style={{ gridTemplateColumns: gridCols }}>
        {maximized === 'right' ? (
          <RestoreStrip pane="left" state={panes.left} onRestore={activateTab} />
        ) : (
          <FilePane
            pane="left"
            otherPath={rightTab.path}
            otherLabel={rightTab.rootDataset ? tabTitle(otherOf('left')).label : ''}
            onRequestMove={requestMove}
          />
        )}

        {maximized === null && (
          // An 11px invisible hit zone carrying a 1px hairline drawn centered
          // inside it - a 1px column is a 1px mouse target (pigeon #376).
          <div
            role="separator"
            aria-label="Resize panes"
            aria-orientation="vertical"
            aria-valuemin={SPLIT_MIN}
            aria-valuemax={SPLIT_MAX}
            aria-valuenow={Math.round(split)}
            tabIndex={0}
            title="Drag to resize · double-click for equal panes · ←/→ to nudge"
            onPointerDown={startSplitDrag}
            onDoubleClick={resetSplit}
            onKeyDown={splitKeydown}
            className="group relative flex cursor-col-resize touch-none items-center justify-center focus-token"
          >
            <span
              className={cn(
                'w-px self-stretch transition-colors duration-token',
                dragging ? 'bg-primary' : 'bg-surface0 group-hover:bg-overlay0'
              )}
            />
            {/* Three grip dots, hover-only, so the idle rail stays a hairline. */}
            <span
              className={cn(
                'pointer-events-none absolute flex flex-col gap-[3px] transition-opacity duration-token',
                dragging ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
              )}
              aria-hidden="true"
            >
              {[0, 1, 2].map((dot) => (
                <i
                  key={dot}
                  className={cn(
                    'h-[3px] w-[3px] rounded-full',
                    dragging ? 'bg-primary' : 'bg-overlay0'
                  )}
                />
              ))}
            </span>
          </div>
        )}

        {maximized === 'left' ? (
          <RestoreStrip pane="right" state={panes.right} onRestore={activateTab} />
        ) : (
          <FilePane
            pane="right"
            otherPath={leftTab.path}
            otherLabel={leftTab.rootDataset ? tabTitle(otherOf('right')).label : ''}
            onRequestMove={requestMove}
          />
        )}
      </div>

      <TransferConfirmDialog
        transfer={pending}
        capability={destPool ? cloneCapability.get(destPool) ?? null : null}
        onCancel={() => setPending(null)}
        onConfirm={handleConfirm}
      />
    </div>
  );
}

/**
 * The band's live jobs reading.
 *
 * Its own component for the same reason as the pane footer's chip: a running job
 * emits progress several times a second, and subscribing the WORKBENCH to the
 * raw job state re-rendered both panes — every row of both listings — on every
 * tick. A counts selector compared shallowly means a tick only reaches this
 * segment, and only when one of the two numbers actually moved.
 */
function JobsBandSegment() {
  // Running AND waiting: the band segment is a count of jobs, not of workers.
  const { running, queued } = useJobStore(useShallow(selectQueueCounts));
  const setDrawerOpen = useJobStore((state) => state.setDrawerOpen);

  return (
    <BandSegment
      label="jobs"
      value={String(running + queued)}
      live={running > 0}
      title={
        queued > 0
          ? `${running} running · ${queued} queued — click for the jobs panel`
          : 'Running moves and deletes — click for the jobs panel'
      }
      onClick={() => setDrawerOpen(true)}
    />
  );
}

/** One reading in the context band: an uppercase micro-label over a live value. */
function BandSegment({
  label,
  value,
  sub,
  selected,
  live,
  title,
  onClick,
}: {
  label: string;
  value: string;
  sub?: string;
  selected?: boolean;
  live?: boolean;
  title?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={cn(
        'focus-token flex items-baseline gap-[7px] whitespace-nowrap rounded-lg border border-transparent px-3 py-1 transition-all duration-token hover:border-surface0 hover:bg-white/[0.04]',
        selected && 'border-primary/45 bg-primary/[0.08]'
      )}
    >
      <span
        className={cn(
          'text-[0.66rem] font-bold uppercase tracking-[0.07em]',
          selected ? 'text-primary' : 'text-overlay0'
        )}
      >
        {label}
      </span>
      <span
        className={cn(
          'metric text-[1.08rem] font-extrabold',
          live ? 'text-info' : 'text-foreground'
        )}
      >
        {value}
      </span>
      {sub && <span className="metric text-[0.68rem] text-overlay1">{sub}</span>}
    </button>
  );
}

/**
 * A collapsed pane.
 *
 * A maximized pane must never look like a MISSING pane (pigeon #376): the other
 * one collapses to a labeled edge strip listing ALL its tabs, and clicking one
 * restores both panes with THAT tab showing. The tabs stay alive the whole time
 * - their listings, selections and scroll positions are untouched.
 */
function RestoreStrip({
  pane,
  state,
  onRestore,
}: {
  pane: PaneId;
  state: PaneState;
  onRestore: (pane: PaneId, tabId: string) => void;
}) {
  const toggleMaximized = useFileBrowserStore((store) => store.toggleMaximized);
  const maximized = useFileBrowserStore((store) => store.maximized);

  return (
    <div
      className="flex flex-col items-center gap-1.5 overflow-hidden rounded-lg border border-surface0 bg-crust py-sp-2"
      title="Collapsed pane — click a tab to bring it back (Esc)"
    >
      {state.tabs.map((tab) => {
        const { prefix, label } = tabTitle(tab);
        const showing = tab.id === state.activeTabId;
        return (
          <button
            key={tab.id}
            type="button"
            onClick={() => {
              onRestore(pane, tab.id);
              if (maximized) toggleMaximized(maximized);
            }}
            className="focus-token rounded-md px-[2px] py-1.5 hover:bg-primary/15"
          >
            <span
              className={cn(
                'block whitespace-nowrap text-[0.66rem] font-semibold tracking-[0.04em] [writing-mode:vertical-rl]',
                showing ? 'text-foreground' : 'text-overlay1'
              )}
            >
              {showing ? '◂ ' : ''}
              {prefix ? `${prefix} · ${label}` : label}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** Which pool a destination directory belongs to, via the tab it is rooted in. */
function poolOf(destDir: string, panes: Record<PaneId, PaneState>) {
  for (const pane of PANE_IDS) {
    for (const tab of panes[pane].tabs) {
      if (tab.rootPath && tab.rootDataset && destDir.startsWith(tab.rootPath)) {
        return datasetPool(tab.rootDataset);
      }
    }
  }
  return null;
}
