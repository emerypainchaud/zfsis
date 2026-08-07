import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

/**
 * Windowed rendering for the flat list view.
 *
 * WHY. A plate directory is 10k+ frames, and `rows.map(...)` over it builds 10k
 * DOM subtrees for the ~20 a pane can actually show. Every selection change,
 * every drop-target move and every re-render then walks all of them. The fix is
 * the oldest one in the book: render only the slice around the viewport and
 * stand two empty spacer elements in for the rest, so the scrollbar still
 * describes the whole listing.
 *
 * NO DEPENDENCY. A virtualiser is a large library for one screen; the maths is
 * four numbers and it is right here, pure and pinned by tests. The hook around
 * it only measures — scroll offset, viewport height, and one real row's height
 * (rather than a hard-coded constant that would silently drift the moment the
 * list's density changes).
 *
 * NOT THE GRID, NOT THE COLUMNS. The grid's tiles wrap their names to one or two
 * lines, so a CSS-grid row is as tall as its tallest tile and there is no single
 * row height to window by; the Miller columns are a different component with a
 * different scroll axis. Both are left alone deliberately.
 */

/** Rows kept rendered above and below the viewport, so a flick does not flash. */
export const ROW_WINDOW_OVERSCAN = 30;

/** Used until a real row has been measured, and if measuring ever returns 0. */
export const DEFAULT_ROW_HEIGHT = 28;

export interface RowWindow {
  /** First rendered index, inclusive. */
  startIndex: number;
  /** One past the last rendered index. */
  endIndex: number;
  /** Pixel height of the spacer standing in for `[0, startIndex)`. */
  topSpacer: number;
  /** Pixel height of the spacer standing in for `[endIndex, count)`. */
  bottomSpacer: number;
}

export interface RowWindowInput {
  count: number;
  rowHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
}

/**
 * Which slice of `count` fixed-height rows to render, and how tall the two
 * spacers standing in for the rest must be.
 *
 * Pure on purpose: the invariant that matters — `topSpacer + rendered rows +
 * bottomSpacer === count * rowHeight`, so the scrollbar never lies — is only
 * assertable if the arithmetic is reachable without a DOM.
 *
 * A `scrollTop` past the end of the content is clamped rather than honoured: a
 * momentum scroll, a shrinking listing and a stale measurement all produce one,
 * and an empty window is a blank pane.
 */
export function computeRowWindow({
  count,
  rowHeight,
  scrollTop,
  viewportHeight,
  overscan = ROW_WINDOW_OVERSCAN,
}: RowWindowInput): RowWindow {
  if (count <= 0) return { startIndex: 0, endIndex: 0, topSpacer: 0, bottomSpacer: 0 };
  // No usable row height means no honest window; render the lot rather than
  // guess, which is also what the very first paint (nothing measured yet) wants.
  if (!(rowHeight > 0)) return { startIndex: 0, endIndex: count, topSpacer: 0, bottomSpacer: 0 };

  const viewport = Math.max(0, viewportHeight);
  const content = count * rowHeight;
  const maxScroll = Math.max(0, content - viewport);
  const top = Math.min(Math.max(0, scrollTop), maxScroll);

  const first = Math.min(count - 1, Math.floor(top / rowHeight));
  // +1 for the row the viewport is straddling at its bottom edge.
  const visible = Math.ceil(viewport / rowHeight) + 1;

  const startIndex = Math.max(0, first - overscan);
  const endIndex = Math.min(count, Math.max(startIndex + 1, first + visible + overscan));

  return {
    startIndex,
    endIndex,
    topSpacer: startIndex * rowHeight,
    bottomSpacer: (count - endIndex) * rowHeight,
  };
}

export interface ScrollIntoViewInput {
  index: number;
  rowHeight: number;
  scrollTop: number;
  viewportHeight: number;
}

/**
 * The `scrollTop` that brings row `index` fully into view, or `null` when it
 * already is.
 *
 * "Nearest" semantics, like `scrollIntoView({ block: 'nearest' })`: a row above
 * the viewport comes to the top edge, one below comes to the bottom edge, and a
 * row already on screen does not move. Returning `null` for the last case is
 * what keeps a plain mouse click — which also moves the selection anchor — from
 * jolting the listing.
 */
export function scrollTopForIndex({
  index,
  rowHeight,
  scrollTop,
  viewportHeight,
}: ScrollIntoViewInput): number | null {
  if (index < 0 || !(rowHeight > 0)) return null;
  const top = index * rowHeight;
  const bottom = top + rowHeight;
  if (top < scrollTop) return top;
  // Aligning the bottom edge must never push the row's own TOP off screen —
  // which it would for a viewport shorter than one row (a pane dragged down to a
  // sliver). Falling back to the top edge is the only reading that shows the row.
  if (bottom > scrollTop + viewportHeight) return Math.max(0, Math.min(bottom - viewportHeight, top));
  return null;
}

export interface UseWindowedRowsOptions {
  /** How many rows the list holds in total. */
  count: number;
  /** Off for the views this cannot describe (grid) — the window then covers all. */
  enabled?: boolean;
  /** Attribute marking one measurable row inside the scroller. */
  rowAttribute?: string;
}

export interface WindowedRows extends RowWindow {
  /** Attach to the scrolling element. */
  containerRef: React.MutableRefObject<HTMLDivElement | null>;
  /** Attach to the scrolling element's `onScroll`. */
  onScroll: () => void;
  /** The measured row height currently in use. */
  rowHeight: number;
  /** Bring a row into view if it is off-window — the keyboard's half of this. */
  scrollIndexIntoView: (index: number) => void;
}

/**
 * The measuring half: scroll offset, viewport height and one row's real height,
 * fed into `computeRowWindow`.
 *
 * Scroll is sampled on an animation frame rather than per event, so a fast
 * wheel produces at most one re-render per painted frame.
 */
export function useWindowedRows({
  count,
  enabled = true,
  rowAttribute = 'data-file-row',
}: UseWindowedRowsOptions): WindowedRows {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const frame = useRef<number | null>(null);
  const [metrics, setMetrics] = useState({
    scrollTop: 0,
    viewportHeight: 0,
    rowHeight: DEFAULT_ROW_HEIGHT,
  });
  // Mirrored for `scrollIndexIntoView`, which must read the CURRENT height from
  // a stable callback rather than close over the render it was created in.
  const rowHeightRef = useRef(DEFAULT_ROW_HEIGHT);
  rowHeightRef.current = metrics.rowHeight;

  /** Cheap: two property reads, no row lookup. Safe to run per frame. */
  const readViewport = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    setMetrics((prev) =>
      prev.scrollTop === el.scrollTop && prev.viewportHeight === el.clientHeight
        ? prev
        : { ...prev, scrollTop: el.scrollTop, viewportHeight: el.clientHeight }
    );
  }, []);

  const onScroll = useCallback(() => {
    // A view this cannot window (the grid) shares the same scroller; sampling its
    // scroll would re-render the pane for a number nothing reads.
    if (!enabled || frame.current !== null) return;
    if (typeof requestAnimationFrame !== 'function') {
      readViewport();
      return;
    }
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      readViewport();
    });
  }, [enabled, readViewport]);

  useEffect(
    () => () => {
      if (frame.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame.current);
      }
    },
    []
  );

  // Row height is re-measured when the listing changes rather than on scroll:
  // it is a layout read, and the density only moves when the rows do.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || !enabled) return;
    const row = el.querySelector<HTMLElement>(`[${rowAttribute}]`);
    const measured = row?.offsetHeight ?? 0;
    setMetrics((prev) => {
      const next = {
        scrollTop: el.scrollTop,
        viewportHeight: el.clientHeight,
        rowHeight: measured > 0 ? measured : prev.rowHeight,
      };
      return prev.scrollTop === next.scrollTop &&
        prev.viewportHeight === next.viewportHeight &&
        prev.rowHeight === next.rowHeight
        ? prev
        : next;
    });
  }, [count, enabled, rowAttribute]);

  // A pane is resizable (the splitter) and maximizable, so the viewport height
  // is not a mount-time constant.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !enabled || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(readViewport);
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled, readViewport]);

  const scrollIndexIntoView = useCallback((index: number) => {
    const el = containerRef.current;
    if (!el) return;
    const next = scrollTopForIndex({
      index,
      rowHeight: rowHeightRef.current,
      scrollTop: el.scrollTop,
      viewportHeight: el.clientHeight,
    });
    if (next === null) return;
    el.scrollTop = next;
    // The scroll event will follow, but setting `scrollTop` programmatically
    // must not depend on it to widen the window around the row we just aimed at.
    setMetrics((prev) => ({ ...prev, scrollTop: next, viewportHeight: el.clientHeight }));
  }, []);

  const window_ = useMemo(
    () =>
      enabled
        ? computeRowWindow({
            count,
            rowHeight: metrics.rowHeight,
            scrollTop: metrics.scrollTop,
            viewportHeight: metrics.viewportHeight,
          })
        : { startIndex: 0, endIndex: count, topSpacer: 0, bottomSpacer: 0 },
    [enabled, count, metrics.rowHeight, metrics.scrollTop, metrics.viewportHeight]
  );

  return {
    ...window_,
    containerRef,
    onScroll,
    rowHeight: metrics.rowHeight,
    scrollIndexIntoView,
  };
}
