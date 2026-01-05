import { create } from 'zustand';
import type { Project, Partition } from '@/lib/types';
import { parseDatasetPath } from '@/lib/types';
import * as api from '@/lib/tauri';

interface ProjectState {
  projects: Project[];
  selectedProject: Project | null;
  partitions: Partition[];
  pinnedPaths: string[];
  // projectIcons now stores base64 PNG data for display
  projectIcons: Map<string, string>;
  // Mount status tracking
  mountStatus: Map<string, boolean>;
  isLoading: boolean;
  // Lock to prevent concurrent icon loading operations
  isLoadingIcons: boolean;
  error: string | null;

  // Actions
  loadProjects: (pool: string) => Promise<void>;
  selectProject: (project: Project | null) => void;
  loadPartitions: (projectPath: string) => Promise<void>;
  createProject: (pool: string, name: string) => Promise<Project>;
  createPartition: (projectPath: string, name: string) => Promise<Partition>;
  deleteProject: (projectPath: string) => Promise<void>;
  deletePartition: (partitionPath: string) => Promise<void>;
  refresh: (pool: string) => Promise<void>;

  // Pinned projects
  loadPinnedProjects: () => Promise<void>;
  pinProject: (projectPath: string) => Promise<void>;
  unpinProject: (projectPath: string) => Promise<void>;
  isPinned: (projectPath: string) => boolean;

  // Project icons (image-based)
  loadProjectIcon: (projectPath: string) => Promise<void>;
  loadPinnedProjectIcons: () => Promise<void>;
  uploadProjectIcon: (projectPath: string, folderMountpoint: string, imageBase64: string) => Promise<void>;
  getProjectIcon: (projectPath: string) => string | undefined;
  removeProjectIcon: (projectPath: string, folderMountpoint: string) => Promise<void>;
  hasIcon: (projectPath: string) => boolean;

  // Mount status
  checkMountStatus: (projectPath: string) => Promise<boolean>;
  loadAllMountStatus: () => Promise<void>;
  isMounted: (projectPath: string) => boolean;
  mountProject: (projectPath: string) => Promise<void>;
  unmountProject: (projectPath: string) => Promise<void>;
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  projects: [],
  selectedProject: null,
  partitions: [],
  pinnedPaths: [],
  projectIcons: new Map(),
  mountStatus: new Map(),
  isLoading: false,
  isLoadingIcons: false,
  error: null,

  loadProjects: async (pool) => {
    set({ isLoading: true, error: null });
    try {
      const projects = await api.listProjects(pool);
      set({ projects, isLoading: false });
      // Load pinned projects and mount status after loading projects
      await get().loadPinnedProjects();
      await get().loadAllMountStatus();
      // Load icons for all pinned projects
      await get().loadPinnedProjectIcons();
    } catch (error) {
      set({
        projects: [],
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to load projects'
      });
    }
  },

  selectProject: (project) => {
    set({ selectedProject: project, partitions: [], error: null });
    if (project) {
      // Capture the project path to validate state consistency after async operations
      const selectedPath = project.fullPath;

      // Load project data in background - don't block UI selection
      (async () => {
        // Check if selection changed before starting async work
        if (get().selectedProject?.fullPath !== selectedPath) {
          return; // Selection changed, abort to prevent stale updates
        }

        try {
          await get().loadPartitions(selectedPath);

          // Re-check after each await to prevent race conditions on rapid selection
          if (get().selectedProject?.fullPath !== selectedPath) {
            return;
          }

          await get().loadProjectIcon(selectedPath);

          if (get().selectedProject?.fullPath !== selectedPath) {
            return;
          }

          // Track recent project for quick access feature
          // Silent failure is intentional - recent tracking is non-critical UX enhancement
          const pathParts = selectedPath.split('/');
          if (pathParts.length >= 2) {
            const [pool, projectName] = pathParts;
            await api.addRecentProject(pool, projectName).catch(() => {
              // Intentionally silent: recent project tracking is best-effort
            });
          }
        } catch (error) {
          console.error('Failed to load project data:', error);
          // Only set error if this project is still selected (prevents stale error states)
          if (get().selectedProject?.fullPath === selectedPath) {
            set({ error: error instanceof Error ? error.message : 'Failed to load project data' });
          }
        }
      })();
    }
  },

  loadPartitions: async (projectPath) => {
    try {
      const partitions = await api.listPartitions(projectPath);
      set({ partitions });

      // Query actual OS mount status for project and all partitions
      const newMountStatus = new Map(get().mountStatus);
      const allPaths = [projectPath, ...partitions.map(p => p.fullPath)];

      await Promise.all(
        allPaths.map(async (path) => {
          try {
            const mounted = await api.isDatasetMounted(path);
            newMountStatus.set(path, mounted);
          } catch {
            // Keep existing status on error
          }
        })
      );

      set({ mountStatus: newMountStatus });
    } catch (error) {
      set({ error: error instanceof Error ? error.message : 'Failed to load partitions' });
    }
  },

  createProject: async (pool, name) => {
    set({ isLoading: true, error: null });
    try {
      const project = await api.createProject(pool, name);
      const projects = [...get().projects, project];
      // ZFS auto-mounts new datasets, so mark as mounted
      const newMountStatus = new Map(get().mountStatus);
      newMountStatus.set(project.fullPath, true);
      set({ projects, mountStatus: newMountStatus, isLoading: false });
      return project;
    } catch (error) {
      set({
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to create project'
      });
      throw error;
    }
  },

  createPartition: async (projectPath, name) => {
    set({ isLoading: true, error: null });
    try {
      const partition = await api.createPartition(projectPath, name);
      const partitions = [...get().partitions, partition];

      // Update project partition count
      const projects = get().projects.map(p =>
        p.fullPath === projectPath
          ? { ...p, partitionCount: p.partitionCount + 1 }
          : p
      );

      // ZFS auto-mounts new datasets, so mark partition as mounted
      // Also query the project's actual mount status since ZFS may have mounted it too
      const newMountStatus = new Map(get().mountStatus);
      newMountStatus.set(partition.fullPath, true);

      // Check and update project mount status from OS
      try {
        const projectMounted = await api.isDatasetMounted(projectPath);
        newMountStatus.set(projectPath, projectMounted);
      } catch {
        // If we can't check, assume it's mounted since partition creation succeeded
        newMountStatus.set(projectPath, true);
      }

      set({ partitions, projects, mountStatus: newMountStatus, isLoading: false });
      return partition;
    } catch (error) {
      set({
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to create partition'
      });
      throw error;
    }
  },

  deleteProject: async (projectPath) => {
    set({ isLoading: true, error: null });
    try {
      await api.deleteDataset(projectPath);
      const projects = get().projects.filter(p => p.fullPath !== projectPath);
      const selectedProject = get().selectedProject?.fullPath === projectPath ? null : get().selectedProject;
      // Also remove from pinned if it was pinned
      const pinnedPaths = get().pinnedPaths.filter(p => p !== projectPath);
      // Remove icon from cache
      const newIcons = new Map(get().projectIcons);
      newIcons.delete(projectPath);
      // Remove mount status entries for deleted project and its partitions
      const newMountStatus = new Map(get().mountStatus);
      for (const key of newMountStatus.keys()) {
        if (key === projectPath || key.startsWith(`${projectPath}/`)) {
          newMountStatus.delete(key);
        }
      }
      set({
        projects,
        selectedProject,
        partitions: selectedProject ? get().partitions : [],
        pinnedPaths,
        projectIcons: newIcons,
        mountStatus: newMountStatus,
        isLoading: false
      });
    } catch (error) {
      set({
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to delete project'
      });
      throw error;
    }
  },

  deletePartition: async (partitionPath) => {
    set({ isLoading: true, error: null });
    try {
      await api.deleteDataset(partitionPath);
      const partitions = get().partitions.filter(p => p.fullPath !== partitionPath);

      // Update project partition count
      const selectedProject = get().selectedProject;
      const projects = get().projects.map(p =>
        p.fullPath === selectedProject?.fullPath
          ? { ...p, partitionCount: Math.max(0, p.partitionCount - 1) }
          : p
      );

      set({ partitions, projects, isLoading: false });
    } catch (error) {
      set({
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to delete partition'
      });
      throw error;
    }
  },

  refresh: async (pool) => {
    const selectedProject = get().selectedProject;
    await get().loadProjects(pool);

    // Re-select project if it still exists
    if (selectedProject) {
      const stillExists = get().projects.find(p => p.fullPath === selectedProject.fullPath);
      if (stillExists) {
        get().selectProject(stillExists);
      } else {
        set({ selectedProject: null, partitions: [] });
      }
    }
  },

  // Pinned projects
  loadPinnedProjects: async () => {
    try {
      const pinnedPaths = await api.getPinnedProjects();
      set({ pinnedPaths });
    } catch (error) {
      console.error('Failed to load pinned projects:', error);
    }
  },

  pinProject: async (projectPath) => {
    // Check if already pinned to avoid duplicate API calls
    if (get().pinnedPaths.includes(projectPath)) {
      return;
    }
    try {
      await api.pinProject(projectPath);
      set({ pinnedPaths: [...get().pinnedPaths, projectPath] });
      // Refresh tray menu to show new pinned project
      api.refreshTray().catch((e) => console.error('Failed to refresh tray:', e));
    } catch (error) {
      console.error('Failed to pin project:', error);
    }
  },

  unpinProject: async (projectPath) => {
    try {
      await api.unpinProject(projectPath);
      set({ pinnedPaths: get().pinnedPaths.filter(p => p !== projectPath) });
      // Refresh tray menu to remove unpinned project
      api.refreshTray().catch((e) => console.error('Failed to refresh tray:', e));
    } catch (error) {
      console.error('Failed to unpin project:', error);
    }
  },

  isPinned: (projectPath) => {
    return get().pinnedPaths.includes(projectPath);
  },

  // Project icons (image-based - returns base64 PNG for display)
  loadProjectIcon: async (projectPath) => {
    try {
      const iconBase64 = await api.getProjectIcon(projectPath);
      if (iconBase64) {
        const newIcons = new Map(get().projectIcons);
        newIcons.set(projectPath, iconBase64);
        set({ projectIcons: newIcons });
      }
    } catch (error) {
      console.error('Failed to load project icon:', error);
    }
  },

  loadPinnedProjectIcons: async () => {
    // Prevent concurrent icon loading operations
    if (get().isLoadingIcons) {
      return;
    }

    set({ isLoadingIcons: true });

    try {
      const pinnedPaths = get().pinnedPaths;
      const existingIcons = get().projectIcons;

      // Load icons for all pinned projects that don't already have icons loaded
      // Collect all results first, then batch update to avoid race conditions
      const iconResults = await Promise.all(
        pinnedPaths
          .filter((projectPath) => !existingIcons.has(projectPath))
          .map(async (projectPath) => {
            try {
              const iconBase64 = await api.getProjectIcon(projectPath);
              return iconBase64 ? { projectPath, iconBase64 } : null;
            } catch {
              // Silently ignore - project may not have an icon
              return null;
            }
          })
      );

      // Batch update all icons at once to prevent race conditions
      const validResults = iconResults.filter((r): r is { projectPath: string; iconBase64: string } => r !== null);
      if (validResults.length > 0) {
        // Re-fetch current icons to merge with any that were added during our async operation
        const currentIcons = new Map(get().projectIcons);
        for (const { projectPath, iconBase64 } of validResults) {
          currentIcons.set(projectPath, iconBase64);
        }
        set({ projectIcons: currentIcons });
      }
    } finally {
      set({ isLoadingIcons: false });
    }
  },

  uploadProjectIcon: async (projectPath, folderMountpoint, imageBase64) => {
    try {
      // Fetch partitions fresh to ensure we have the latest data
      const partitions = await api.listPartitions(projectPath);
      const allMountpoints = [folderMountpoint, ...partitions.map(p => p.mountpoint)];

      const iconBase64 = await api.uploadProjectIcon(projectPath, allMountpoints, imageBase64);
      const newIcons = new Map(get().projectIcons);
      newIcons.set(projectPath, iconBase64);
      set({ projectIcons: newIcons });
    } catch (error) {
      console.error('Failed to upload project icon:', error);
      throw error;
    }
  },

  getProjectIcon: (projectPath) => {
    return get().projectIcons.get(projectPath);
  },

  removeProjectIcon: async (projectPath, folderMountpoint) => {
    try {
      // Fetch partitions fresh to ensure we have the latest data
      const partitions = await api.listPartitions(projectPath);
      const allMountpoints = [folderMountpoint, ...partitions.map(p => p.mountpoint)];

      await api.removeProjectIcon(projectPath, allMountpoints);
      const newIcons = new Map(get().projectIcons);
      newIcons.delete(projectPath);
      set({ projectIcons: newIcons });
    } catch (error) {
      console.error('Failed to remove project icon:', error);
      throw error;
    }
  },

  hasIcon: (projectPath) => {
    return get().projectIcons.has(projectPath);
  },

  // Mount status functions
  checkMountStatus: async (projectPath) => {
    try {
      const mounted = await api.isDatasetMounted(projectPath);
      const newStatus = new Map(get().mountStatus);
      newStatus.set(projectPath, mounted);
      set({ mountStatus: newStatus });
      return mounted;
    } catch (error) {
      console.error('Failed to check mount status:', error);
      return false;
    }
  },

  loadAllMountStatus: async () => {
    const projects = get().projects;
    const partitions = get().partitions;
    const newStatus = new Map<string, boolean>();

    // Check mount status for all projects
    await Promise.all(
      projects.map(async (project) => {
        try {
          const mounted = await api.isDatasetMounted(project.fullPath);
          newStatus.set(project.fullPath, mounted);
        } catch {
          // Default to unmounted on error - safe fallback
          newStatus.set(project.fullPath, false);
        }
      })
    );

    // Also check mount status for all currently loaded partitions
    await Promise.all(
      partitions.map(async (partition) => {
        try {
          const mounted = await api.isDatasetMounted(partition.fullPath);
          newStatus.set(partition.fullPath, mounted);
        } catch {
          // Default to unmounted on error - safe fallback
          newStatus.set(partition.fullPath, false);
        }
      })
    );

    set({ mountStatus: newStatus });
  },

  isMounted: (projectPath) => {
    return get().mountStatus.get(projectPath) ?? false;
  },

  mountProject: async (projectPath) => {
    const parsed = parseDatasetPath(projectPath);
    if (!parsed) {
      throw new Error(`Invalid project path format: ${projectPath}`);
    }
    try {
      await api.mountProjectRecursive(parsed.pool, parsed.project);
      // Update mount status
      const newStatus = new Map(get().mountStatus);
      newStatus.set(projectPath, true);
      set({ mountStatus: newStatus });
      // Refresh tray menu to update mount status indicator
      api.refreshTray().catch((e) => console.error('Failed to refresh tray:', e));
    } catch (error) {
      console.error('Failed to mount project:', error);
      throw error;
    }
  },

  unmountProject: async (projectPath) => {
    const parsed = parseDatasetPath(projectPath);
    if (!parsed) {
      throw new Error(`Invalid project path format: ${projectPath}`);
    }
    try {
      await api.unmountProjectRecursive(parsed.pool, parsed.project);
      // Update mount status
      const newStatus = new Map(get().mountStatus);
      newStatus.set(projectPath, false);
      set({ mountStatus: newStatus });
      // Refresh tray menu to update mount status indicator
      api.refreshTray().catch((e) => console.error('Failed to refresh tray:', e));
    } catch (error) {
      console.error('Failed to unmount project:', error);
      throw error;
    }
  },
}));
