import { useState, useEffect, useRef, useCallback } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Sidebar } from './Sidebar';
import { ProjectList } from '@/components/Projects/ProjectList';
import { ProjectDetail } from '@/components/Projects/ProjectDetail';
import { CreateProjectDialog } from '@/components/Projects/CreateProjectDialog';
import { PoolStatus } from '@/components/Health/PoolStatus';
import { SettingsPanel } from '@/components/Settings/SettingsPanel';
import { SetupWizard } from '@/components/Settings/SetupWizard';
import { useSettingsStore } from '@/stores/settingsStore';
import { usePoolStore } from '@/stores/poolStore';
import { useProjectStore } from '@/stores/projectStore';
import { useHealthPolling } from '@/hooks/useHealthPolling';
import { Toaster } from '@/components/ui/toaster';
import { useToast } from '@/hooks/use-toast';
import { Database, Loader2 } from 'lucide-react';
import * as api from '@/lib/tauri';

type View = 'projects' | 'health' | 'settings';

export function MainWindow() {
  const [currentView, setCurrentView] = useState<View>('projects');
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [poolRestoreAttempted, setPoolRestoreAttempted] = useState(false);

  const { settings, loadSettings } = useSettingsStore();
  const { pools, selectedPool, loadPools, selectPool } = usePoolStore();
  const { selectedProject, loadProjects, loadAllMountStatus } = useProjectStore();
  const { toast } = useToast();

  // Health polling hook
  useHealthPolling();

  // Load settings and pools on mount
  useEffect(() => {
    loadSettings();
    loadPools();
  }, [loadSettings, loadPools]);

  // Select pool from settings when pools are loaded
  // Use primitive values in deps to avoid re-runs on object reference changes
  const poolsLoaded = pools.length > 0;
  const selectedPoolName = selectedPool?.name;
  const settingsPoolName = settings?.selectedPool;

  useEffect(() => {
    // Wait for pools to be loaded and settings to have a selected pool
    if (poolsLoaded && settingsPoolName && !selectedPoolName) {
      selectPool(settingsPoolName);
    }
  }, [poolsLoaded, settingsPoolName, selectedPoolName, selectPool]);

  // Load projects when pool is selected
  useEffect(() => {
    if (selectedPoolName) {
      loadProjects(selectedPoolName);
    }
  }, [selectedPoolName, loadProjects]);

  // Auto-import pool and restore mount states on startup
  useEffect(() => {
    if (!settingsPoolName || poolRestoreAttempted) return;

    const restorePool = async () => {
      setPoolRestoreAttempted(true);
      try {
        console.log(`Attempting to restore pool state for: ${settingsPoolName}`);
        const result = await api.restorePoolState(settingsPoolName);

        if (result.poolImported) {
          toast({
            title: 'Pool imported',
            description: `${settingsPoolName} has been automatically imported`,
          });
          // Reload pools after import
          loadPools();
        }

        if (result.datasetsMounted > 0) {
          toast({
            title: 'Datasets restored',
            description: `${result.datasetsMounted} dataset(s) mounted based on previous state`,
          });
        }

        if (result.errors.length > 0) {
          console.warn('Pool restore errors:', result.errors);
        }
      } catch (error) {
        console.error('Failed to restore pool state:', error);
        // Don't show error toast - pool might already be imported or credentials not set yet
      }
    };

    restorePool();
  }, [settingsPoolName, poolRestoreAttempted, loadPools, toast]);

  // Auto-collapse sidebar on small screens
  useEffect(() => {
    const handleResize = () => {
      if (window.innerWidth < 768) {
        setSidebarCollapsed(true);
      }
    };

    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Apply dark mode
  useEffect(() => {
    document.documentElement.classList.add('dark');
  }, []);

  // Use refs to safely handle async listener registration
  const mountedRef = useRef(true);
  const unsubscribersRef = useRef<Array<() => void>>([]);

  // Memoize handlers to prevent unnecessary re-registrations
  const handleMountChanged = useCallback((event: { payload: string }) => {
    loadAllMountStatus();
    const projectName = event.payload.split('/').pop() || event.payload;
    toast({
      title: 'Mount status changed',
      description: `${projectName} mount status updated from menu bar`,
    });
  }, [loadAllMountStatus, toast]);

  const handleTriggerScrub = useCallback(() => {
    if (selectedPoolName) {
      api.triggerScrub(selectedPoolName)
        .then(() => {
          toast({
            title: 'Scrub started',
            description: `Scrub initiated on ${selectedPoolName}`,
          });
        })
        .catch((error) => {
          toast({
            title: 'Scrub failed',
            description: error instanceof Error ? error.message : 'Failed to start scrub',
            variant: 'destructive',
          });
        });
    }
  }, [selectedPoolName, toast]);

  // Listen for tray events with proper async cleanup
  useEffect(() => {
    mountedRef.current = true;

    // Register listeners
    const setupListeners = async () => {
      try {
        const unlistenMount = await listen<string>('tray-mount-changed', handleMountChanged);
        if (mountedRef.current) {
          unsubscribersRef.current.push(unlistenMount);
        } else {
          unlistenMount(); // Cleanup if unmounted during registration
        }
      } catch (error) {
        console.error('Failed to register tray-mount-changed listener:', error);
      }

      try {
        const unlistenScrub = await listen('trigger-scrub', handleTriggerScrub);
        if (mountedRef.current) {
          unsubscribersRef.current.push(unlistenScrub);
        } else {
          unlistenScrub(); // Cleanup if unmounted during registration
        }
      } catch (error) {
        console.error('Failed to register trigger-scrub listener:', error);
      }
    };

    setupListeners();

    return () => {
      mountedRef.current = false;
      unsubscribersRef.current.forEach((unlisten) => unlisten());
      unsubscribersRef.current = [];
    };
  }, [handleMountChanged, handleTriggerScrub]);

  // Show setup wizard if first launch
  if (settings && !settings.firstLaunchComplete) {
    return <SetupWizard />;
  }

  // Loading state
  if (!settings) {
    return (
      <div className="flex items-center justify-center h-screen bg-background">
        <div className="text-center">
          <div className="w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center mx-auto mb-4 animate-pulse">
            <Database className="h-8 w-8 text-primary" />
          </div>
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span className="text-sm">Loading...</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen bg-background overflow-hidden">
      <Sidebar
        currentView={currentView}
        onViewChange={setCurrentView}
        onCreateProject={() => setShowCreateProject(true)}
        collapsed={sidebarCollapsed}
        onCollapsedChange={setSidebarCollapsed}
      />

      <main className="flex-1 overflow-hidden flex flex-col min-w-0">
        {currentView === 'projects' && (
          <div className="flex h-full min-w-0">
            <ProjectList />
            <div className="flex-1 min-w-0 overflow-hidden">
              {selectedProject ? (
                <ProjectDetail />
              ) : (
                <div className="flex items-center justify-center h-full bg-background/50">
                  <div className="text-center">
                    <div className="w-16 h-16 rounded-2xl bg-muted/50 flex items-center justify-center mx-auto mb-4">
                      <Database className="h-8 w-8 text-muted-foreground/40" />
                    </div>
                    <p className="text-sm text-muted-foreground">Select a project to view details</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {currentView === 'health' && (
          <div className="flex-1 overflow-auto bg-background/50">
            <PoolStatus />
          </div>
        )}

        {currentView === 'settings' && (
          <div className="flex-1 overflow-auto bg-background/50">
            <SettingsPanel />
          </div>
        )}
      </main>

      <CreateProjectDialog
        open={showCreateProject}
        onOpenChange={setShowCreateProject}
      />

      <Toaster />
    </div>
  );
}
