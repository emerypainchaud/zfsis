import { describe, it, expect } from 'vitest';
import {
  computeRowWindow,
  scrollTopForIndex,
  DEFAULT_ROW_HEIGHT,
  ROW_WINDOW_OVERSCAN,
} from '../useWindowedRows';

/**
 * The windowing arithmetic behind the list view.
 *
 * The invariant every case below re-checks: the two spacers plus the rendered
 * rows always add up to the full content height. That is the whole contract with
 * the scrollbar — get it wrong and the listing either cannot be scrolled to its
 * end or claims to be taller than it is.
 */

const H = DEFAULT_ROW_HEIGHT; // 28
const VIEW = 560; // exactly 20 rows tall, so the numbers below stay readable

/** topSpacer + rendered + bottomSpacer === count * rowHeight. */
function expectHeightsBalance(
  win: ReturnType<typeof computeRowWindow>,
  count: number,
  rowHeight: number
) {
  const rendered = (win.endIndex - win.startIndex) * rowHeight;
  expect(win.topSpacer + rendered + win.bottomSpacer).toBe(count * rowHeight);
}

describe('computeRowWindow', () => {
  it('renders nothing for an empty list', () => {
    const win = computeRowWindow({ count: 0, rowHeight: H, scrollTop: 0, viewportHeight: VIEW });
    expect(win).toEqual({ startIndex: 0, endIndex: 0, topSpacer: 0, bottomSpacer: 0 });
  });

  it('renders every row when there are fewer than the window holds', () => {
    const count = 12;
    const win = computeRowWindow({ count, rowHeight: H, scrollTop: 0, viewportHeight: VIEW });
    expect(win.startIndex).toBe(0);
    expect(win.endIndex).toBe(count);
    // Nothing is standing in for anything, so there are no spacers at all.
    expect(win.topSpacer).toBe(0);
    expect(win.bottomSpacer).toBe(0);
    expectHeightsBalance(win, count, H);
  });

  it('at the top, starts at 0 and leaves the rest to the bottom spacer', () => {
    const count = 10_000;
    const win = computeRowWindow({ count, rowHeight: H, scrollTop: 0, viewportHeight: VIEW });
    expect(win.startIndex).toBe(0);
    expect(win.topSpacer).toBe(0);
    // 20 visible + the straddled row + the trailing overscan.
    expect(win.endIndex).toBe(21 + ROW_WINDOW_OVERSCAN);
    expect(win.bottomSpacer).toBe((count - win.endIndex) * H);
    // The whole point: ~80 rows, not 10 000.
    expect(win.endIndex - win.startIndex).toBeLessThan(90);
    expectHeightsBalance(win, count, H);
  });

  it('scrolled to the middle, windows around the first visible row', () => {
    const count = 10_000;
    const first = 5000;
    const win = computeRowWindow({
      count,
      rowHeight: H,
      scrollTop: first * H,
      viewportHeight: VIEW,
    });
    expect(win.startIndex).toBe(first - ROW_WINDOW_OVERSCAN);
    expect(win.endIndex).toBe(first + 21 + ROW_WINDOW_OVERSCAN);
    expect(win.topSpacer).toBe(win.startIndex * H);
    expect(win.bottomSpacer).toBe((count - win.endIndex) * H);
    expectHeightsBalance(win, count, H);
  });

  it('clamps a scroll past the end onto the last rows instead of going blank', () => {
    const count = 500;
    const win = computeRowWindow({
      count,
      rowHeight: H,
      // Far beyond the content: momentum scrolling and a listing that shrank
      // under an open pane both produce this.
      scrollTop: count * H * 4,
      viewportHeight: VIEW,
    });
    expect(win.endIndex).toBe(count);
    expect(win.bottomSpacer).toBe(0);
    expect(win.endIndex - win.startIndex).toBeGreaterThan(0);
    // The last row is inside the window, which is what "clamped" has to mean.
    expect(win.startIndex).toBeLessThan(count - 1);
    expectHeightsBalance(win, count, H);
  });

  it('treats a negative scroll (rubber-banding) as the top', () => {
    const count = 500;
    const win = computeRowWindow({ count, rowHeight: H, scrollTop: -200, viewportHeight: VIEW });
    expect(win.startIndex).toBe(0);
    expect(win.topSpacer).toBe(0);
    expectHeightsBalance(win, count, H);
  });

  it('renders everything when no row height has been measured yet', () => {
    // The first paint, before the layout effect has seen a real row.
    const win = computeRowWindow({ count: 400, rowHeight: 0, scrollTop: 0, viewportHeight: VIEW });
    expect(win).toEqual({ startIndex: 0, endIndex: 400, topSpacer: 0, bottomSpacer: 0 });
  });

  it('never yields an empty window while rows exist', () => {
    const count = 3;
    // A zero-height viewport (a pane collapsed to an edge strip) still has to
    // hand back at least one row, or the list paints nothing on restore.
    const win = computeRowWindow({ count, rowHeight: H, scrollTop: 0, viewportHeight: 0 });
    expect(win.endIndex).toBeGreaterThan(win.startIndex);
    expectHeightsBalance(win, count, H);
  });

  it('keeps the spacers balanced at every scroll offset', () => {
    const count = 1234;
    for (let top = -50; top <= count * H + 200; top += 337) {
      expectHeightsBalance(
        computeRowWindow({ count, rowHeight: H, scrollTop: top, viewportHeight: VIEW }),
        count,
        H
      );
    }
  });
});

describe('scrollTopForIndex', () => {
  it('leaves a row that is already fully visible alone', () => {
    expect(
      scrollTopForIndex({ index: 5, rowHeight: H, scrollTop: 0, viewportHeight: VIEW })
    ).toBeNull();
  });

  it('brings a row above the viewport to the top edge', () => {
    expect(scrollTopForIndex({ index: 10, rowHeight: H, scrollTop: 1000, viewportHeight: VIEW }))
      .toBe(10 * H);
  });

  it('brings a row below the viewport to the bottom edge', () => {
    // Row 40 ends at 41*28 = 1148; the viewport must end there too.
    expect(scrollTopForIndex({ index: 40, rowHeight: H, scrollTop: 0, viewportHeight: VIEW }))
      .toBe(41 * H - VIEW);
  });

  it('never asks for a negative scroll', () => {
    expect(scrollTopForIndex({ index: 0, rowHeight: H, scrollTop: 0, viewportHeight: 10 })).toBe(0);
  });

  it('does nothing without an index or a measured row height', () => {
    expect(scrollTopForIndex({ index: -1, rowHeight: H, scrollTop: 0, viewportHeight: VIEW })).toBeNull();
    expect(scrollTopForIndex({ index: 3, rowHeight: 0, scrollTop: 0, viewportHeight: VIEW })).toBeNull();
  });
});
