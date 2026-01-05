import { useEffect, useRef, useCallback, useState } from 'react';
import { usePoolStore } from '@/stores/poolStore';
import { useSettingsStore } from '@/stores/settingsStore';

interface HealthPollingState {
  isPolling: boolean;
  isRefreshing: boolean;
  lastRefreshTime: Date | null;
  error: string | null;
}

export function useHealthPolling(): HealthPollingState {
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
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

  useEffect(() => {
    // Clear existing interval
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }

    // Don't poll if no pool selected
    if (!selectedPool || !settings) {
      setState(prev => ({ ...prev, isPolling: false }));
      return;
    }

    setState(prev => ({ ...prev, isPolling: true }));

    // Initial health check
    stableRefreshHealth();

    // Set up polling interval with bounds (min 10 seconds, max 1 hour)
    const MIN_POLL_INTERVAL = 10;
    const MAX_POLL_INTERVAL = 3600;
    const rawInterval = settings.healthPollInterval || 60;
    const boundedInterval = Math.max(MIN_POLL_INTERVAL, Math.min(MAX_POLL_INTERVAL, rawInterval));
    const pollInterval = boundedInterval * 1000;
    intervalRef.current = setInterval(() => {
      stableRefreshHealth();
    }, pollInterval);

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      setState(prev => ({ ...prev, isPolling: false }));
    };
  }, [selectedPool?.name, settings?.healthPollInterval, stableRefreshHealth]);

  return state;
}
