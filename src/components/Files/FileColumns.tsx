import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import * as api from '@/lib/tauri';
import { formatBytes, type DirEntry } from '@/lib/types';
import { applySelectionClick, type EntryInfo } from '@/lib/pigeon/selection';
import { collapseSequences, isRunRow, type DisplayRow, type SeqEntry } from '@/lib/pigeon/sequence';
import { formatDateTime } from '@/lib/pigeon/datetime';
import { millerNav, type MillerColumn } from '@/lib/pigeon/miller-nav';
import { isContextMenuKey } from '@/lib/pigeon/context-menu';
import { isPathAffected, type PaneSort } from '@/stores/fileBrowserStore';
import { EntryIcon, join, rowKey, rowPairs, sortRows } from './entryView';
import type { DropZone } from './useDropZone';

/**
 * Miller columns — the Finder walk, one column per path level.
 *
 * A SEPARATE COMPONENT, on purpose, and pigeon says why in the one line worth
 * quoting: *"Miller geometry is not a layout of a row list."* List and grid are
 * two arrangements of the same array of rows and can share a render path; a
 * column view is a walk of several directories at once, with its own cursor
 * model, its own fetch story and its own scroll axis. Folding it into the list
 * component would mean a component whose every branch asks "which view is this".
 *
 * What it does NOT own is the vocabulary. The glyphs, the sort order, the
 * `[path, info]` pairs a row stands for, the selection grammar, the context menu
 * and the drop targeting all come from the same modules the list and grid use —
 * `entryView.tsx`, `pigeon/selection.ts`, `pigeon/sequence.ts`, `useDropZone.ts`.
 * A view mode may change layout, never meaning.
 *
 * The keystroke→cell model is `pigeon/miller-nav.ts`, unit-tested apart from any
 * DOM; this component only executes what the model decides, and keeps the DOM
 * concerns pigeon lists: roving tabindex, scrollIntoView, fetching a descended
 * column.
 */

/** One column of the walk. */
interface Column extends MillerColumn<DisplayRow> {
  path: string
  /** raw dirents, pre-sort and pre-collapse */
  raw: DirEntry[];
  entries: DisplayRow[];
  error: string | null;
  open: string | null;
}

/** What a right-click acts on: a row (or the bare background) plus its folder. */
export interface MenuTarget {
  row: DisplayRow | null;
  dir: string;
}

export interface FileColumnsProps {
  /** The dataset mountpoint the walk starts at — never navigates above it. */
  rootPath: string;
  /** The deepest open directory. The walk is `rootPath` … `path`. */
  path: string;
  showHidden: boolean;
  collapseRuns: boolean;
  expandedRuns: Set<string>;
  sort: PaneSort;
  selection: Map<string, EntryInfo>;
  /**
   * The store's listing of `path`.
   *
   * The deepest column is the tab's current directory, which the store already
   * fetches, tokenises and refreshes on `fs-changed` — so it is taken from
   * there rather than fetched twice. Pigeon's columns view exports a `refresh()`
   * that its parent calls for exactly this column and no other; this is the
   * same bargain without the polling.
   */
  liveEntries: DirEntry[];
  liveError: string | null;
  /**
   * The last `fs-changed` batch the store published, with its sequence number.
   *
   * `liveEntries` covers the deepest column and nothing else, so without this an
   * ANCESTOR column kept showing a directory that a drop (or a New folder… from
   * that column's own context menu) had already changed. The columns whose
   * directory the batch touches are refetched; see {@link staleColumns}.
   */
  changes: { seq: number; paths: string[] };
  drop: DropZone;
  onNavigate: (path: string) => void;
  onSelect: (selection: Map<string, EntryInfo>) => void;
  onToggleRun: (key: string) => void;
  onContextMenu: (event: React.MouseEvent, target: MenuTarget) => void;
  onDragStart: (event: React.DragEvent, dir: string, row: DisplayRow) => void;
  /** Mouse-down anywhere in the walk makes this the pane the verbs act on. */
  onActivate: () => void;
}

/** Every directory from `rootPath` down to `path`, inclusive. */
export function walkLevels(rootPath: string, path: string): string[] {
  const relative = path.startsWith(rootPath) ? path.slice(rootPath.length) : '';
  const segments = relative.split('/').filter(Boolean);
  const levels = [rootPath];
  let current = rootPath;
  for (const segment of segments) {
    current = join(current, segment);
    levels.push(current);
  }
  return levels;
}

/**
 * Which columns of the walk an `fs-changed` batch invalidates.
 *
 * The DEEPEST column - the one whose directory is the tab's own - is excluded on
 * purpose: the store already refetches that one and hands the result down as
 * `liveEntries`, so refetching it here too would list the directory the user is
 * looking at twice for every event.
 *
 * Every other column is fair game, and that is the fix: a drop into a column two
 * levels up changes a directory the walk is showing and nothing was refreshing
 * it. Affectedness is {@link isPathAffected}, the same rule the tabs use, so a
 * column and a tab sitting at the same directory can never disagree about
 * whether an event touched them.
 */
export function staleColumns(
  columnPaths: string[],
  changed: string[],
  livePath: string | null
): string[] {
  if (changed.length === 0) return [];
  return columnPaths.filter(
    (dir) => dir !== livePath && changed.some((path) => isPathAffected(dir, path))
  );
}

export function FileColumns({
  rootPath,
  path,
  showHidden,
  collapseRuns,
  expandedRuns,
  sort,
  selection,
  liveEntries,
  liveError,
  changes,
  drop,
  onNavigate,
  onSelect,
  onToggleRun,
  onContextMenu,
  onDragStart,
  onActivate,
}: FileColumnsProps) {
  const [cols, setCols] = useState<Column[]>([]);
  const [focus, setFocus] = useState({ col: -1, row: -1 });
  // The Shift-range anchor, per COLUMN and keyed by row NAME rather than index
  // (pigeon's rule): a range across two columns is meaningless — they are
  // different directories — and a refresh can renumber a column under it.
  const [anchor, setAnchor] = useState<{ ci: number; name: string | null }>({ ci: -1, name: null });

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const walkToken = useRef(0);
  // The walk we last fetched. A descend updates this BEFORE navigating, so the
  // effect below sees its own work land instead of re-walking the whole path.
  const loadedFor = useRef('');
  // A keyboard descend asks for the cursor to follow into the column it opened.
  // Deferred rather than immediate: that column has to be in `cols` before
  // `moveFocus` can clamp a row index against it.
  const setCursorInto = useRef<{ ci: number; path: string } | null>(null);

  // ------------------------------------------------------------------ fetching
  const fetchColumn = useCallback(
    async (dir: string): Promise<Column> => {
      try {
        const page = await api.listDirectory(dir, { limit: 10_000, includeHidden: showHidden });
        return { path: dir, raw: page.entries, entries: [], error: null, open: null };
      } catch (error) {
        return {
          path: dir,
          raw: [],
          entries: [],
          error: error instanceof Error ? error.message : 'Could not read this folder',
          open: null,
        };
      }
    },
    [showHidden]
  );

  const scrollToNewest = useCallback(() => {
    // rAF so the column is laid out before we measure — otherwise scrollWidth is
    // still the old width and the newest column stays just off the right edge.
    requestAnimationFrame(() => {
      const wrap = wrapRef.current;
      if (wrap) wrap.scrollLeft = wrap.scrollWidth;
    });
  }, []);

  const walk = useCallback(
    async (destination: string, scroll: boolean) => {
      const token = ++walkToken.current;
      const levels = walkLevels(rootPath, destination);
      // In parallel: the levels are independent directories, and walking them
      // one at a time makes opening a six-deep path cost six round trips of
      // latency instead of one.
      const fetched = await Promise.all(levels.map(fetchColumn));
      if (walkToken.current !== token) return; // a newer walk started

      for (let i = 0; i < fetched.length - 1; i++) {
        fetched[i].open = levels[i + 1].slice(levels[i].length + 1);
      }
      setCols(fetched);
      if (scroll) scrollToNewest();
    },
    [rootPath, fetchColumn, scrollToNewest]
  );

  useEffect(() => {
    if (!rootPath || !path) {
      setCols([]);
      return;
    }
    const key = `${rootPath}|${path}|${showHidden}`;
    if (key === loadedFor.current) return;
    loadedFor.current = key;
    walk(path, true);
  }, [rootPath, path, showHidden, walk]);

  // The deepest column IS the tab's directory, so the store's listing is the
  // truth for it — including after an `fs-changed` refresh. Ancestor columns get
  // their own refetch below rather than riding on this one.
  useEffect(() => {
    setCols((current) => {
      if (!current.length) return current;
      const last = current[current.length - 1];
      if (last.path !== path) return current;
      if (last.raw === liveEntries && last.error === liveError) return current;
      const next = [...current];
      next[next.length - 1] = { ...last, raw: liveEntries, error: liveError };
      return next;
    });
  }, [liveEntries, liveError, path]);

  // ANCESTOR columns, on an `fs-changed` batch.
  //
  // Pigeon's columns view exports a `refresh()` its parent calls for the deepest
  // column only, and the port inherited that — which was fine while a pane had
  // one directory, and wrong the moment a drop could target any column in the
  // walk. Only the columns the batch actually touched are refetched (see
  // `staleColumns`), so a quiet copy elsewhere in the pool still costs nothing.
  //
  // Keyed by the batch's sequence number rather than by the paths array: the
  // effect also re-runs when `cols` changes, and only a NEW batch is work.
  const seenFsSeq = useRef(0);
  const refetchToken = useRef(0);
  useEffect(() => {
    if (changes.seq === seenFsSeq.current) return;
    seenFsSeq.current = changes.seq;

    const targets = staleColumns(cols.map((col) => col.path), changes.paths, path);
    if (targets.length === 0) return;

    const token = ++refetchToken.current;
    Promise.all(targets.map(fetchColumn)).then((fetched) => {
      if (refetchToken.current !== token) return; // a newer refetch superseded this
      setCols((current) => {
        let next = current;
        for (const column of fetched) {
          const index = next.findIndex((candidate) => candidate.path === column.path);
          // The walk moved under the fetch and no longer holds this directory.
          if (index === -1) continue;
          if (next === current) next = [...current];
          // `open` is geometry, not content: which child this column walks into
          // is still true, so only the listing is replaced.
          next[index] = { ...next[index], raw: column.raw, error: column.error };
        }
        return next;
      });
    });
  }, [changes, cols, path, fetchColumn]);

  // ------------------------------------------------------------------- rows
  /**
   * A column's DISPLAY rows: sorted, then run-collapsed — the SAME pipeline the
   * list view runs, so a column and a list of the same directory agree on both
   * the order and on what counts as one row. Collapsing honours the tab's
   * toggle: off means every frame is its own row, here as there.
   */
  const rowsOf = useCallback(
    (col: Column): DisplayRow[] => {
      const seq: SeqEntry[] = col.raw.map((entry) => ({ ...entry, modTime: entry.mtimeMs }));
      const sorted = sortRows(seq, sort);
      return collapseRuns ? collapseSequences(sorted, expandedRuns) : sorted;
    },
    [sort, collapseRuns, expandedRuns]
  );

  // Memoised per column so a keystroke does not re-collapse every sequence in
  // the walk; `millerNav` calls `visible` several times per decision.
  const rowsByCol = useMemo(() => cols.map(rowsOf), [cols, rowsOf]);
  const visibleFor = useCallback(
    (col: MillerColumn<DisplayRow>) => {
      const index = cols.findIndex((candidate) => candidate.path === col.path);
      return index >= 0 ? rowsByCol[index] : rowsOf(col as Column);
    },
    [cols, rowsByCol, rowsOf]
  );

  const rowsAt = useCallback((ci: number) => rowsByCol[ci] ?? [], [rowsByCol]);

  // ------------------------------------------------------------- navigation
  const openDir = useCallback(
    async (ci: number, row: DisplayRow, takeCursor = false) => {
      const col = cols[ci];
      if (!col) return;
      const dir = join(col.path, String(row.name));
      const child = await fetchColumn(dir);
      // Claim the walk BEFORE navigating: the effect above must recognise the
      // path it is about to be handed as work already done, or it re-fetches
      // every ancestor for a step the user has already seen happen.
      loadedFor.current = `${rootPath}|${dir}|${showHidden}`;
      setCols((current) => {
        const kept = current.slice(0, ci + 1);
        kept[ci] = { ...kept[ci], open: String(row.name) };
        return [...kept, child];
      });
      onNavigate(dir);
      scrollToNewest();
      // A KEYBOARD descend takes the cursor into the column it just opened
      // (pigeon's `descend`); a mouse one leaves it where the pointer is. An
      // empty child column no-ops, so the cursor stays put rather than
      // pointing at a row that does not exist.
      if (takeCursor) {
        setCursorInto.current = { ci: ci + 1, path: dir };
      }
    },
    [cols, fetchColumn, onNavigate, rootPath, showHidden, scrollToNewest]
  );

  // --------------------------------------------------------------- selection
  const applyClick = useCallback(
    (ci: number, ri: number, modifiers: { ctrl: boolean; shift: boolean }) => {
      const rows = rowsAt(ci);
      const col = cols[ci];
      if (!col) return;
      const passed =
        anchor.ci === ci ? rows.findIndex((row) => rowKey(row) === anchor.name) : -1;
      const result = applySelectionClick({
        rowCount: rows.length,
        infosAt: (i) => rowPairs(col.path, rows[i]),
        index: ri,
        selected: selection,
        anchor: passed,
        ...modifiers,
      });
      onSelect(result.selected);
      if (result.anchor >= 0 && result.anchor !== passed) {
        setAnchor({ ci, name: rowKey(rows[result.anchor]) });
      }
    },
    [rowsAt, cols, anchor, selection, onSelect]
  );

  const rowSelected = useCallback(
    (dir: string, row: DisplayRow) => {
      const pairs = rowPairs(dir, row);
      return pairs.length > 0 && pairs.every(([p]) => selection.has(p));
    },
    [selection]
  );

  const rowPartial = useCallback(
    (dir: string, row: DisplayRow) => {
      if (!isRunRow(row)) return false;
      const pairs = rowPairs(dir, row);
      const hit = pairs.filter(([p]) => selection.has(p)).length;
      return hit > 0 && hit < pairs.length;
    },
    [selection]
  );

  /**
   * Move the keyboard cursor.
   *
   * `dragAnchor` is what separates a KEYBOARD move from a mouse one, and it is
   * not cosmetic: pigeon moves the cursor and the Shift anchor together for
   * arrows/Home/End/descend, and leaves the anchor alone for everything else. A
   * click that dragged the anchor with it would re-anchor on the row being
   * clicked, and Shift+click would then always range from itself to itself —
   * i.e. never select a range at all.
   */
  const moveFocus = useCallback(
    (ci: number, ri: number, dragAnchor = false) => {
      const rows = rowsAt(ci);
      if (!rows.length) return;
      const row = Math.max(0, Math.min(ri, rows.length - 1));
      setFocus((current) =>
        current.col === ci && current.row === row ? current : { col: ci, row }
      );
      if (dragAnchor) setAnchor({ ci, name: rowKey(rows[row]) });
    },
    [rowsAt]
  );

  // The deferred half of a keyboard descend: the opened column is in `cols` now,
  // so the cursor can land in it.
  useEffect(() => {
    const pending = setCursorInto.current;
    if (!pending || cols[pending.ci]?.path !== pending.path) return;
    setCursorInto.current = null;
    moveFocus(pending.ci, 0, true);
  }, [cols, moveFocus]);

  // Roving tabindex: the focused cell is the real `document.activeElement`, so a
  // screen reader reports the actual cursor and Tab enters the walk once
  // instead of walking every row.
  useEffect(() => {
    if (focus.col < 0) return;
    const el = wrapRef.current?.querySelector<HTMLElement>(
      `[data-ci="${focus.col}"][data-ri="${focus.row}"]`
    );
    if (!el || el === document.activeElement) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [focus, cols]);

  // A walk that got shorter under the cursor (navigating away, an ancestor that
  // vanished) must drop it rather than leave it pointing at a missing column.
  useEffect(() => {
    setFocus((current) => (current.col >= cols.length ? { col: -1, row: -1 } : current));
  }, [cols.length]);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      const current = rowsAt(focus.col)[focus.row] ?? null;

      if (isContextMenuKey(event) && current) {
        event.preventDefault();
        onContextMenu(event as unknown as React.MouseEvent, {
          row: current,
          dir: cols[focus.col].path,
        });
        return;
      }
      // Enter on a collapsed run EXPANDS it — a run has no directory to open,
      // and this is the meaning Enter carries on a run in the list view too.
      // Intercepted here rather than taught to millerNav, which stays generic
      // over "rows" and knows nothing of sequences.
      if (event.key === 'Enter' && isRunRow(current)) {
        event.preventDefault();
        onToggleRun(current.key);
        return;
      }

      const decision = millerNav<DisplayRow>(event.key, {
        cols,
        focus,
        visible: visibleFor,
      });
      if (!decision) return; // not ours — leave the keystroke alone
      event.preventDefault();
      event.stopPropagation();

      // A keyboard move takes the Shift anchor with it — see moveFocus.
      if (decision.focus) moveFocus(decision.focus.col, decision.focus.row, true);
      if (decision.action?.type === 'descend') {
        openDir(decision.action.ci, decision.action.entry, true);
      } else if (decision.action?.type === 'select') {
        applyClick(decision.action.ci, focus.row, { ctrl: true, shift: false });
      }
    },
    [rowsAt, focus, cols, visibleFor, moveFocus, openDir, applyClick, onContextMenu, onToggleRun]
  );

  // --------------------------------------------------------------- leaf info
  // Finder shows a preview column for a chosen FILE; there is no directory to
  // open, so the space the next column would have taken says what the file is
  // instead of standing empty.
  const leaf = useMemo(() => {
    const row = rowsAt(focus.col)[focus.row] ?? null;
    if (!row || row.isDir) return null;
    if (focus.col !== cols.length - 1) return null;
    return { row, dir: cols[focus.col]?.path ?? '' };
  }, [rowsAt, focus, cols]);

  // The info column appears exactly where the NEXT column would have been —
  // which on a walk that already fills the pane is past the right edge. Caught
  // on the live app: choosing a file appeared to do nothing at all, because the
  // panel it produced was off-screen. Keyed by identity rather than by the
  // object, which is new on every render and would scroll forever.
  const leafKey = leaf ? `${leaf.dir}|${rowKey(leaf.row)}` : '';
  useEffect(() => {
    if (leafKey) scrollToNewest();
  }, [leafKey, scrollToNewest]);

  if (!rootPath || !path) {
    return (
      <p className="px-sp-4 py-12 text-center text-[0.85rem] text-overlay0">
        Pick a mounted dataset to browse.
      </p>
    );
  }

  return (
    <div
      ref={wrapRef}
      className="hide-scrollbar flex min-h-0 flex-1 overflow-x-auto overflow-y-hidden bg-mantle"
      onMouseDown={onActivate}
    >
      {cols.map((col, ci) => {
        const rows = rowsByCol[ci] ?? [];
        return (
          <div
            key={col.path}
            className={cn(
              'flex w-[15rem] shrink-0 flex-col overflow-y-auto border-r border-surface0 p-1 transition-colors duration-100',
              // The column background is the drop target for ITS directory —
              // the columns-geometry twin of the list's pane background.
              drop.isTarget(col.path) && 'bg-primary/5 ring-1 ring-inset ring-primary/40'
            )}
            onContextMenu={(event) => {
              event.preventDefault();
              onContextMenu(event, { row: null, dir: col.path });
            }}
            {...drop.backgroundProps(col.path)}
          >
            {col.error ? (
              <p className="flex items-start gap-sp-2 p-sp-3 text-[0.72rem] text-destructive">
                <TriangleAlert className="mt-px h-3 w-3 shrink-0" aria-hidden="true" />
                {col.error}
              </p>
            ) : rows.length === 0 ? (
              <p className="p-sp-3 text-[0.72rem] text-overlay0">empty</p>
            ) : (
              rows.map((row, ri) => (
                <ColumnCell
                  key={rowKey(row)}
                  row={row}
                  dir={col.path}
                  ci={ci}
                  ri={ri}
                  opened={col.open === String(row.name)}
                  selected={rowSelected(col.path, row)}
                  partial={rowPartial(col.path, row)}
                  focused={focus.col === ci && focus.row === ri}
                  tabbable={
                    (focus.col === ci && focus.row === ri) ||
                    (focus.col < 0 && ci === cols.length - 1 && ri === 0)
                  }
                  isDropTarget={drop.isTarget(join(col.path, String(row.name)))}
                  expanded={isRunRow(row) && expandedRuns.has(row.key)}
                  drop={drop}
                  onKeyDown={onKeyDown}
                  // A mouse move of the cursor leaves the Shift anchor where it
                  // was, so Shift+click still has a range to draw.
                  onFocus={() => moveFocus(ci, ri)}
                  onClick={(event) => {
                    onActivate();
                    moveFocus(ci, ri);
                    const ctrl = event.metaKey || event.ctrlKey;
                    const shift = event.shiftKey;
                    // A plain click on a folder is NAVIGATION here — that is
                    // what a Miller column IS. Ctrl/Cmd-click selects it
                    // instead, so walking through a folder never silently
                    // re-aims the verb strip at the folder you walked through.
                    if (row.isDir && !ctrl && !shift) {
                      openDir(ci, row);
                      return;
                    }
                    applyClick(ci, ri, { ctrl, shift });
                  }}
                  onToggleRun={onToggleRun}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    moveFocus(ci, ri);
                    onContextMenu(event, { row, dir: col.path });
                  }}
                  onDragStart={(event) => onDragStart(event, col.path, row)}
                />
              ))
            )}
          </div>
        );
      })}

      {leaf && <LeafInfo row={leaf.row} dir={leaf.dir} />}
    </div>
  );
}

interface ColumnCellProps {
  row: DisplayRow;
  dir: string;
  ci: number;
  ri: number;
  opened: boolean;
  selected: boolean;
  partial: boolean;
  focused: boolean;
  tabbable: boolean;
  isDropTarget: boolean;
  expanded: boolean;
  drop: DropZone;
  onKeyDown: (event: React.KeyboardEvent) => void;
  onFocus: () => void;
  onClick: (event: React.MouseEvent) => void;
  onToggleRun: (key: string) => void;
  onContextMenu: (event: React.MouseEvent) => void;
  onDragStart: (event: React.DragEvent) => void;
}

function ColumnCell({
  row,
  dir,
  ci,
  ri,
  opened,
  selected,
  partial,
  focused,
  tabbable,
  isDropTarget,
  expanded,
  drop,
  onKeyDown,
  onFocus,
  onClick,
  onToggleRun,
  onContextMenu,
  onDragStart,
}: ColumnCellProps) {
  const run = isRunRow(row) ? row : null;
  const isDir = !!row.isDir;
  const path = join(dir, String(row.name));

  return (
    <div
      role="row"
      data-ci={ci}
      data-ri={ri}
      tabIndex={tabbable ? 0 : -1}
      draggable
      aria-selected={selected}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onDragStart={onDragStart}
      {...(isDir ? drop.folderProps(path) : {})}
      className={cn(
        'flex cursor-default select-none items-center gap-[7px] rounded-md px-2 py-1 text-[0.78rem] outline-none transition-colors duration-100',
        selected
          ? 'bg-[color-mix(in_srgb,hsl(var(--primary))_16%,transparent)] text-primary'
          : partial
            ? 'bg-[color-mix(in_srgb,hsl(var(--primary))_6%,transparent)]'
            : opened
              ? 'bg-surface0 text-foreground'
              : 'text-subtext0 hover:bg-white/[0.03] hover:text-foreground',
        // The keyboard cursor is a distinct THIRD state: it has to read on top
        // of both "the walked path" and "chosen for a verb", so it is an inset
        // ring rather than another background wash (pigeon's `.mrow.mfocus`).
        focused && 'ring-[1.5px] ring-inset ring-primary',
        isDropTarget && 'bg-primary/10 ring-1 ring-inset ring-primary'
      )}
    >
      <EntryIcon row={row} className="h-3.5 w-3.5 shrink-0" />
      <span className={cn('min-w-0 flex-1 truncate', isDir && 'font-medium text-info')}>
        {String(row.name)}
      </span>
      {run && (
        <>
          <span className="metric shrink-0 text-[0.62rem] text-overlay0">({run.count})</span>
          {run.missing > 0 && (
            <span
              className="metric shrink-0 rounded-full bg-warning/15 px-1.5 text-[0.6rem] font-bold text-warning"
              title={`${run.missing} frames missing between ${run.lo} and ${run.hi}`}
            >
              ◌ {run.missing}
            </span>
          )}
          {/* A mouse affordance for the run, so expanding is not Enter-only.
              stopPropagation so the chevron expands WITHOUT re-selecting. */}
          <span
            role="button"
            tabIndex={-1}
            aria-expanded={expanded}
            aria-label={expanded ? `Collapse ${run.name}` : `Expand ${run.name}`}
            title={expanded ? 'Collapse this sequence' : 'Expand this sequence'}
            onClick={(event) => {
              event.stopPropagation();
              onToggleRun(run.key);
            }}
            className="shrink-0 rounded-[4px] px-0.5 text-overlay0 hover:bg-surface1 hover:text-foreground"
          >
            {expanded ? '▾' : '▸'}
          </span>
        </>
      )}
      {isDir && <ChevronRight className="h-3 w-3 shrink-0 text-overlay0" aria-hidden="true" />}
    </div>
  );
}

/**
 * The leaf column: what the chosen file IS.
 *
 * The one place this view says more than the list does, and it is the space the
 * next column would have occupied — a file has no column to open, so the
 * geometry would otherwise end in a blank gutter.
 */
function LeafInfo({ row, dir }: { row: DisplayRow; dir: string }) {
  const run = isRunRow(row) ? row : null;
  const entry = row as SeqEntry;
  const pairs = rowPairs(dir, row);
  const bytes = pairs.reduce((total, [, info]) => total + (info.size ?? 0), 0);

  return (
    <div className="flex w-[15rem] shrink-0 flex-col items-center gap-sp-2 border-r border-surface0 px-sp-3 py-sp-4 text-center">
      <EntryIcon row={row} className="h-10 w-10" />
      <p className="w-full break-words text-[0.8rem] font-semibold text-foreground">
        {String(entry.name)}
      </p>
      <dl className="w-full space-y-1 text-[0.7rem]">
        {run && (
          <InfoLine
            label="Frames"
            value={
              run.missing > 0 ? `${run.count} · ${run.missing} missing` : String(run.count)
            }
          />
        )}
        <InfoLine label={run ? 'Total size' : 'Size'} value={formatBytes(bytes)} />
        <InfoLine label="Modified" value={formatDateTime(Number(entry.modTime ?? 0) || null)} />
      </dl>
      <p
        className="metric w-full break-all text-left text-[0.62rem] leading-snug text-overlay0"
        title={pairs[0]?.[0] ?? dir}
      >
        {pairs[0]?.[0] ?? dir}
      </p>
    </div>
  );
}

function InfoLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-sp-2">
      <dt className="text-overlay0">{label}</dt>
      <dd className="metric text-subtext0">{value}</dd>
    </div>
  );
}
