import { describe, it, expect } from 'vitest';
import { decideTick } from '../useHealthPolling';

/**
 * The poll tick's decision.
 *
 * The bug this pins: the tick checked visibility FIRST and returned early, after
 * having already overwritten the "last tick" timestamp with `now`. So the one
 * case the wake stagger was written for — the window sitting hidden in the tray
 * while the laptop sleeps — was the case that defeated it: the tick that landed
 * on wake threw the gap away, and the visibility handler, seeing a tiny elapsed
 * time, refreshed immediately into the post-wake stampede of ZFS work.
 *
 * The gap is therefore decided on before visibility is, and a slept-and-hidden
 * tick asks for the staggered refresh rather than a plain deferral, because
 * `scheduleWakeRefresh` knows how to hold its result back until the window is
 * visible again and a deferral does not.
 */
describe('decideTick', () => {
  const pollInterval = 60_000;

  it('refreshes on an ordinary tick of a visible window', () => {
    expect(decideTick({ elapsed: 60_000, pollInterval, hidden: false })).toBe('refresh');
  });

  it('defers while the window is hidden and the clock behaved', () => {
    expect(decideTick({ elapsed: 61_000, pollInterval, hidden: true })).toBe('defer');
  });

  it('staggers when the clock jumped, even though the window is hidden', () => {
    // THE regression. `defer` here is what erased the wake.
    expect(decideTick({ elapsed: 3 * 60 * 60 * 1000, pollInterval, hidden: true })).toBe('stagger');
  });

  it('staggers a visible window that slept too', () => {
    expect(decideTick({ elapsed: 3 * 60 * 60 * 1000, pollInterval, hidden: false })).toBe(
      'stagger'
    );
  });

  it('draws the sleep line at twice the interval, not at the interval', () => {
    // A tick that runs a little late is a busy machine, not a wake; treating
    // every overrun as a sleep would put a 5-15s delay on ordinary polling.
    expect(decideTick({ elapsed: 2 * pollInterval, pollInterval, hidden: false })).toBe('refresh');
    expect(decideTick({ elapsed: 2 * pollInterval + 1, pollInterval, hidden: false })).toBe(
      'stagger'
    );
  });

  it('scales with the configured interval rather than a fixed threshold', () => {
    // 30 minutes is an ordinary tick on a 20-minute interval and a wake on a
    // 10-second one.
    expect(decideTick({ elapsed: 30 * 60_000, pollInterval: 20 * 60_000, hidden: false })).toBe(
      'refresh'
    );
    expect(decideTick({ elapsed: 30 * 60_000, pollInterval: 10_000, hidden: false })).toBe(
      'stagger'
    );
  });
});
