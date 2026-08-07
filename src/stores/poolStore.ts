import { create } from 'zustand';
import type { Pool, PoolHealth } from '@/lib/types';
import * as api from '@/lib/tauri';

interface PoolState {
  pools: Pool[];
  selectedPool: Pool | null;
  health: PoolHealth | null;
  isLoading: boolean;
  error: string | null;
  lastHealthCheck: Date | null;

  // Actions
  loadPools: () => Promise<void>;
  selectPool: (poolName: string) => void;
  refreshHealth: () => Promise<void>;
  triggerScrub: () => Promise<void>;
}

// Guards against concurrent health refreshes (see refreshHealth). Kept outside the
// store because it is transient plumbing, not rendered state.
let healthRefreshInFlight = false;

export const usePoolStore = create<PoolState>((set, get) => ({
  pools: [],
  selectedPool: null,
  health: null,
  isLoading: false,
  error: null,
  lastHealthCheck: null,

  loadPools: async () => {
    set({ isLoading: true, error: null });
    try {
      const pools = await api.listPools();
      set({ pools, isLoading: false, error: null });
    } catch (error) {
      set({
        pools: [],
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to load pools'
      });
    }
  },

  selectPool: (poolName) => {
    const pool = get().pools.find(p => p.name === poolName) || null;
    set({ selectedPool: pool, health: null, error: null });

    // Refresh health for new pool
    if (pool) {
      get().refreshHealth();
    }
  },

  refreshHealth: async () => {
    const pool = get().selectedPool;
    if (!pool) return;

    // Coalesce overlapping refreshes: a slow `zpool status` (common right after wake)
    // must not stack up behind the poll interval and tray/visibility triggers.
    if (healthRefreshInFlight) return;
    healthRefreshInFlight = true;

    try {
      const health = await api.getPoolStatus(pool.name);
      set({ health, lastHealthCheck: new Date(), error: null });
    } catch (error) {
      set({ error: error instanceof Error ? error.message : 'Failed to get pool health' });
    } finally {
      healthRefreshInFlight = false;
    }
  },

  triggerScrub: async () => {
    const pool = get().selectedPool;
    if (!pool) return;

    set({ error: null }); // Clear previous errors
    try {
      await api.triggerScrub(pool.name);
      // Refresh health to show scrub status
      await get().refreshHealth();
    } catch (error) {
      set({ error: error instanceof Error ? error.message : 'Failed to start scrub' });
      throw error;
    }
  },
}));
