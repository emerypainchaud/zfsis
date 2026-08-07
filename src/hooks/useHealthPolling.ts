import { useEffect, useRef, useCallback, useState } from 'react';
import { usePoolStore } from '@/stores/poolStore';
import { useSettingsStore } from '@/stores/settingsStore';

interface HealthPollingState {
  isPolling: boolean;
  isRefreshing: boolean;
  lastRefreshTime: Date | null;
  error: string | null;
}

// Bounds for the user-configured poll interval (seconds)
const MIN_POLL_INTERVAL = 10;
const MAX_POLL_INTERVAL = 3600;

// After the system wakes from sleep, refreshing immediately joins a stampede of ZFS
// work. Wait a short randomized delay instead so wake isn't hammered.
const WAKE_DELAY_MIN_MS = 5000;
const WAKE_DELAY_MAX_MS = 15000;

/**
 * What one poll tick should do.
 *
 * `stagger` — the clock jumped well past the interval, so the machine slept.
 * `defer`   — nothing to update, the window is hidden in the tray.
 * `refresh` — an ordinary tick on a visible window.
 *
 * The ORDER of the two guards is the whole point, and it used to be the other
 * way round: a tick that landed while the window was hidden returned early, and
 * the sleep gap it was standing on was thrown away with it. The wake was then
 * invisible to the visibility handler, which refreshed immediately on unhide —
 * i.e. the stagger that exists to keep the app out of the post-wake stampede was
 * defeated by exactly the case it was written for, the window sitting in the
 * tray while the laptop sleeps.
 *
 * A slept-and-hidden tick therefore reports `stagger`, not `defer`:
 * `scheduleWakeRefresh` already knows how to hold its result back until the
 * window is visible again, and a deferral does not.
 */
export type TickDecision = 'refresh' | 'defer' | 'stagger';

export function decideTick(input: {
  /** Milliseconds since the last tick. */
  elapsed: number;
  /** The configured poll interval, in milliseconds. */
  pollInterval: number;
  hidden: boolean;
}): TickDecision {
  if (input.elapsed > input.pollInterval * 2) return 'stagger';
  if (input.hidden) return 'defer';
  return 'refresh';
}

export function useHealthPolling(): HealthPollingState {
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wakeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Timestamp of the last tick, used to detect a system sleep (see below)
  const lastTickRef = useRef<number>(Date.now());
  // Set when a refresh was skipped because the window was hidden in the tray
  const pendingWhileHiddenRef = useRef(false);

  const [state, setState] = useState<HealthPollingState>({
    isPolling: false,
    isRefreshing: false,
    lastRefreshTime: null,
    error: null,
  });

  const selectedPool = usePoolStore(poolState => poolState.selectedPool);
  const refreshHealth = usePoolStore(poolState => poolState.refreshHealth);
  const settings = useSettingsStore(settingsState => settingsState.settings);

  // Memoize the refresh function with loading state tracking
  const stableRefreshHealth = useCallback(async () => {
    setState(prev => ({ ...prev, isRefreshing: true, error: null }));
    try {
      await refreshHealth();
      setState(prev => ({
        ...prev,
        isRefreshing: false,
        lastRefreshTime: new Date(),
      }));
    } catch (error) {
      setState(prev => ({
        ...prev,
        isRefreshing: false,
        error: error instanceof Error ? error.message : 'Failed to refresh health',
      }));
    }
  }, [refreshHealth]);

  // Refresh after a short random delay instead of immediately (post-wake)
  const scheduleWakeRefresh = useCallback(() => {
    if (wakeTimeoutRef.current) return; // already scheduled

    const delay = WAKE_DELAY_MIN_MS + Math.random() * (WAKE_DELAY_MAX_MS - WAKE_DELAY_MIN_MS);
    wakeTimeoutRef.current = setTimeout(() => {
      wakeTimeoutRef.current = null;
      lastTickRef.current = Date.now();

      if (document.visibilityState === 'hidden') {
        pendingWhileHiddenRef.current = true;
        return;
      }
      stableRefreshHealth();
    }, delay);
  }, [stableRefreshHealth]);

  useEffect(() => {
    // Clear existing timers
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    if (wakeTimeoutRef.current) {
      clearTimeout(wakeTimeoutRef.current);
      wakeTimeoutRef.current = null;
    }

    // Don't poll if no pool selected
    if (!selectedPool || !settings) {
      setState(prev => ({ ...prev, isPolling: false }));
      return;
    }

    setState(prev => ({ ...prev, isPolling: true }));

    const rawInterval = settings.healthPollInterval || 60;
    const boundedInterval = Math.max(MIN_POLL_INTERVAL, Math.min(MAX_POLL_INTERVAL, rawInterval));
    const pollInterval = boundedInterval * 1000;

    lastTickRef.current = Date.now();

    // Initial health check - deferred if the window is hidden in the tray
    if (document.visibilityState === 'hidden') {
      pendingWhileHiddenRef.current = true;
    } else {
      stableRefreshHealth();
    }

    intervalRef.current = setInterval(() => {
      const now = Date.now();
      const decision = decideTick({
        elapsed: now - lastTickRef.current,
        pollInterval,
        hidden: document.visibilityState === 'hidden',
      });

      // A gap well beyond the interval means the system slept. Don't fire right at
      // wake, when every other timer and ZFS itself are already busy.
      if (decision === 'stagger') {
        // `lastTickRef` is deliberately NOT advanced here: the gap has to stay
        // visible to `handleVisibilityChange`, or showing the window in the
        // seconds after a wake would refresh immediately and rejoin the
        // stampede. `scheduleWakeRefresh` clears it when its timer fires.
        scheduleWakeRefresh();
        return;
      }

      lastTickRef.current = now;

      // The window sits hidden in the tray most of the time; there is nothing to
      // update, so skip and refresh once when it becomes visible again.
      if (decision === 'defer') {
        pendingWhileHiddenRef.current = true;
        return;
      }

      stableRefreshHealth();
    }, pollInterval);

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (!pendingWhileHiddenRef.current) return;
      pendingWhileHiddenRef.current = false;

      // Unhiding often coincides with a wake, so stagger in that case too
      const elapsed = Date.now() - lastTickRef.current;
      if (elapsed > pollInterval * 2) {
        lastTickRef.current = Date.now();
        scheduleWakeRefresh();
      } else {
        stableRefreshHealth();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      if (wakeTimeoutRef.current) {
        clearTimeout(wakeTimeoutRef.current);
        wakeTimeoutRef.current = null;
      }
      setState(prev => ({ ...prev, isPolling: false }));
    };
  }, [selectedPool?.name, settings?.healthPollInterval, stableRefreshHealth, scheduleWakeRefresh]);

  return state;
}
