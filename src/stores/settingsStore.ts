import { create } from 'zustand';
import type { AppSettings } from '@/lib/types';
import * as api from '@/lib/tauri';

interface SettingsState {
  settings: AppSettings | null;
  isLoading: boolean;
  error: string | null;

  // Actions
  loadSettings: () => Promise<void>;
  updateSettings: (settings: Partial<AppSettings>) => Promise<void>;
  setSelectedPool: (pool: string) => Promise<void>;
  completeFirstLaunch: () => Promise<void>;
}

const defaultSettings: AppSettings = {
  selectedPool: null,
  scrubScheduleEnabled: true,
  scrubDay: 0, // Sunday
  scrubHour: 3, // 3 AM
  healthPollInterval: 60,
  firstLaunchComplete: false,
  launchAtStartup: false,
  // Mirrors the backend default: a USB pool left imported across sleep can panic
  // the kernel on wake, so the protection is on unless it is turned off.
  exportPoolOnSleep: true,
};

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: null,
  isLoading: false,
  error: null,

  loadSettings: async () => {
    set({ isLoading: true, error: null });
    try {
      const settings = await api.getSettings();
      set({ settings, isLoading: false });
    } catch (error) {
      set({
        settings: defaultSettings,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to load settings'
      });
    }
  },

  updateSettings: async (newSettings) => {
    const current = get().settings;
    if (!current) return;

    const updated = { ...current, ...newSettings };
    // Optimistic update
    set({ settings: updated, error: null });

    try {
      await api.saveSettings(updated);
    } catch (error) {
      // Rollback to previous settings on failure
      set({
        settings: current,
        error: error instanceof Error ? error.message : 'Failed to save settings'
      });
      throw error; // Re-throw so callers can handle
    }
  },

  setSelectedPool: async (pool) => {
    await get().updateSettings({ selectedPool: pool });
  },

  completeFirstLaunch: async () => {
    await get().updateSettings({ firstLaunchComplete: true });
  },
}));
