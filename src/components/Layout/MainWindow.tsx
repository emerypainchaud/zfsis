import { useState, useEffect, useCallback, useMemo, lazy, Suspense } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Sidebar, type View } from './Sidebar';
import { DatasetTree } from '@/components/Datasets/DatasetTree';
import { DatasetDetail } from '@/components/Datasets/DatasetDetail';
import { CreateDatasetDialog } from '@/components/Datasets/CreateDatasetDialog';
import { JobsStrip } from '@/components/Jobs/JobsStrip';
import { JobsDrawer } from '@/components/Jobs/JobsDrawer';
import { PoolStatus } from '@/components/Health/PoolStatus';
import { SettingsPanel } from '@/components/Settings/SettingsPanel';
import { SetupWizard } from '@/components/Settings/SetupWizard';
import { useSettingsStore } from '@/stores/settingsStore';
import { usePoolStore } from '@/stores/poolStore';
import { useDatasetStore } from '@/stores/datasetStore';
import { useFileBrowserStore, registerFsChangedListener } from '@/stores/fileBrowserStore';
import { useJobStore, registerJobListeners } from '@/stores/jobStore';
import { useHealthPolling } from '@/hooks/useHealthPolling';
import { Toaster } from '@/components/ui/toaster';
import { resolveSystemState } from '@/components/ui/status-strip';
import { StatusDot } from '@/components/ui/status-dot';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useToast } from '@/hooks/use-toast';
import { createListenerRegistry } from '@/lib/listener-registry';
import { cn } from '@/lib/utils';
import { Database, Loader2, KeyRound, PanelLeft, PanelLeftClose } from 'lucide-react';
import logoImage from '@/assets/logo.png';
import { getHealthStatus, type DatasetNode, type PowerWakeEvent } from '@/lib/types';
import { version as appVersion } from '../../../package.json';
import * as api from '@/lib/tauri';

/**
 * The file browser is the heaviest view in the app (dual panes, the drag and
 * selection machinery, the sequence collapser) and most sessions never open it,
 * so it loads on demand rather than riding in the initial bundle.
 */
const FileBrowser = lazy(() =>
  import('@/components/Files/FileBrowser').then((m) => ({ default: m.FileBrowser }))
);

export function MainWindow() {
  const [currentView, setCurrentView] = useState<View>('datasets');
  const [showCreateDataset, setShowCreateDataset] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [poolRestoreAttempted, setPoolRestoreAttempted] = useState(false);
  // `null` = not asked yet. Only an explicit `false` earns the status strip, so
  // the banner cannot flash during the first render before the keychain answers.
  const [hasCredentials, setHasCredentials] = useState<boolean | null>(null);

  const { settings, loadSettings } = useSettingsStore();
  const { pools, selectedPool, health, loadPools, selectPool } = usePoolStore();
  const { tree, loadTree, scheduleTreeRefresh } = useDatasetStore();
  const setRoot = useFileBrowserStore((state) => state.setRoot);
  const hydrateJobs = useJobStore((state) => state.hydrate);
  const { toast } = useToast();

  useHealthPolling();

  useEffect(() => {
    loadSettings();
    loadPools();
  }, [loadSettings, loadPools]);

  // Credentials can be added or cleared from the Settings panel while the shell
  // stays mounted, so the header indicator re-reads whenever the window is
  // brought forward rather than trusting a single startup answer.
  useEffect(() => {
    const check = () => {
      api.hasCredentials().then(setHasCredentials).catch(() => setHasCredentials(null));
    };
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, []);

  // Primitives in the deps so a new store object identity does not re-run these
  const poolsLoaded = pools.length > 0;
  const selectedPoolName = selectedPool?.name;
  const settingsPoolName = settings?.selectedPool;

  useEffect(() => {
    if (poolsLoaded && settingsPoolName && !selectedPoolName) {
      selectPool(settingsPoolName);
    }
  }, [poolsLoaded, settingsPoolName, selectedPoolName, selectPool]);

  useEffect(() => {
    if (selectedPoolName) loadTree(selectedPoolName);
  }, [selectedPoolName, loadTree]);

  // Auto-import pool and restore mount states on startup
  useEffect(() => {
    if (!settingsPoolName || poolRestoreAttempted) return;

    const restorePool = async () => {
      setPoolRestoreAttempted(true);
      try {
        const result = await api.restorePoolState(settingsPoolName);

        if (result.poolImported) {
          toast({
            title: 'Pool imported',
            description: `${settingsPoolName} has been automatically imported`,
          });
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
        // No toast: the pool may already be imported, or credentials are not set yet
      }
    };

    restorePool();
  }, [settingsPoolName, poolRestoreAttempted, loadPools, toast]);

  useEffect(() => {
    const handleResize = () => {
      if (window.innerWidth < 768) setSidebarCollapsed(true);
    };
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    document.documentElement.classList.add('dark');
  }, []);

  const handleMountChanged = useCallback(() => {
    // A recursive tray mount fires one event per dataset; the store debounces
    // them into a single tree refetch rather than N.
    if (selectedPoolName) scheduleTreeRefresh(selectedPoolName);
    toast({
      title: 'Mount status changed',
      description: 'Updated from the menu bar',
    });
  }, [selectedPoolName, scheduleTreeRefresh, toast]);

  /**
   * The backend exported the pool before the machine slept and has just finished
   * dealing with the other side of that. The tree the window is still showing
   * describes a pool that has been away, so it is refetched either way.
   */
  const handlePowerWake = useCallback(
    (event: { payload: PowerWakeEvent }) => {
      const { pool, reimported, exportFailed, error } = event.payload;

      if (selectedPoolName) {
        loadPools();
        scheduleTreeRefresh(selectedPoolName);
      }

      if (exportFailed) {
        toast({
          title: 'Pool was not exported before sleep',
          description: `${pool} stayed imported while the Mac slept. Check the pool's health - a drive that dropped during sleep can leave it degraded.`,
          variant: 'destructive',
        });
        return;
      }

      if (reimported) {
        toast({ title: 'Pool restored', description: `${pool} was re-imported after sleep.` });
        return;
      }

      toast({
        title: 'Pool not re-imported',
        description: error
          ? `${pool} did not come back after sleep: ${error}`
          : `${pool} did not come back after sleep. Check that the drive is connected.`,
        variant: 'destructive',
      });
    },
    [selectedPoolName, loadPools, scheduleTreeRefresh, toast]
  );

  const handleTriggerScrub = useCallback(() => {
    if (!selectedPoolName) return;
    api
      .triggerScrub(selectedPoolName)
      .then(() => {
        toast({ title: 'Scrub started', description: `Scrub initiated on ${selectedPoolName}` });
      })
      .catch((error) => {
        toast({
          title: 'Scrub failed',
          description: error instanceof Error ? error.message : 'Failed to start scrub',
          variant: 'destructive',
        });
      });
  }, [selectedPoolName, toast]);

  // The window's event listeners.
  //
  // The effect re-runs whenever the handlers change identity - which is on every
  // pool switch, since both close over the selected pool. Registration is
  // ASYNC, so a `listen()` started by the run being replaced can resolve after
  // its cleanup: the registry created inside this run is what that stale promise
  // resolves into, and a disposed registry unlistens the handle immediately
  // rather than adding it to a live set the next cleanup knows nothing about.
  // Two listeners for one event is not a leak you can see - it is every
  // `fs-changed` refreshing the panes twice.
  useEffect(() => {
    const registry = createListenerRegistry();

    const setupListeners = async () => {
      const register = async (name: string, factory: () => Promise<() => void>) => {
        try {
          await registry.register(factory);
        } catch (error) {
          console.error(`Failed to register ${name} listener:`, error);
        }
      };

      await register('tray-mount-changed', () =>
        listen<string>('tray-mount-changed', handleMountChanged)
      );
      await register('trigger-scrub', () => listen('trigger-scrub', handleTriggerScrub));
      await register('power-wake', () => listen<PowerWakeEvent>('power-wake', handlePowerWake));
      await register('file-job', registerJobListeners);
      await register('fs-changed', registerFsChangedListener);
    };

    setupListeners();

    return () => registry.dispose();
  }, [handleMountChanged, handleTriggerScrub, handlePowerWake]);

  // Jobs outlive this window: closing it to the tray does not stop a transfer, and
  // progress events only reach a window that exists. So the list is re-read on
  // every show rather than assumed to be whatever this window happened to witness.
  useEffect(() => {
    hydrateJobs();

    const onVisible = () => {
      if (document.visibilityState === 'visible') hydrateJobs();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', hydrateJobs);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', hydrateJobs);
    };
  }, [hydrateJobs]);

  const browseFiles = useCallback(
    (node: DatasetNode) => {
      setRoot('left', node);
      setCurrentView('files');
    },
    [setRoot]
  );

  // The one persistent system condition, if any. It renders in the SIDEBAR FOOT
  // (a full-width banner spent a whole row of the window on one sentence);
  // everything transient - a scrub starting, a mount succeeding - stays in the
  // toast stack. See status-strip.tsx for why conditions are never allowed to
  // stack.
  const systemState = useMemo(
    () =>
      resolveSystemState({
        hasCredentials,
        selectedPoolName: settingsPoolName,
        poolImported: pools.some((pool) => pool.name === settingsPoolName),
        health,
      }),
    [hasCredentials, settingsPoolName, pools, health]
  );

  const healthStatus = health ? getHealthStatus(health.state) : 'unknown';

  // What the header has to say about the pool, or `null` when the honest answer
  // is "nothing worth a word". A resolved system condition wins, since it is
  // already the highest-priority reading; failing that, a pool state that is not
  // plainly ONLINE still earns its name. A pool that is fine, and a pool that has
  // not answered yet, both render nothing.
  const headerCondition = useMemo(() => {
    if (systemState) return { dot: systemState.dot, label: systemState.short };
    if (health && healthStatus !== 'online') return { dot: healthStatus, label: health.state };
    return null;
  }, [systemState, health, healthStatus]);

  if (settings && !settings.firstLaunchComplete) {
    return <SetupWizard />;
  }

  if (!settings) {
    return (
      <div className="flex items-center justify-center h-screen bg-background">
        <div className="text-center">
          <div className="w-14 h-14 rounded-md bg-primary/10 flex items-center justify-center mx-auto mb-sp-3 animate-pulse">
            <Database className="h-7 w-7 text-primary" aria-hidden="true" />
          </div>
          <div className="flex items-center gap-sp-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span className="text-fs-sm">Loading...</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    // The shell: a fixed-height header, at most one status strip, then the
    // sidebar+main layout row, with the jobs strip pinned to the foot of the
    // content pane.
    //
    // The header takes its height FROM `--app-header-h` rather than the token
    // being a guess about the header (pigeon Goal #395). Everything below is a
    // flex sibling of the header rather than a `position: fixed` rail, so the
    // rest of the shell measures itself against that height automatically -
    // including when the status strip appears and pushes the layout down, which
    // is precisely the case a hard-coded `top: 43px` offset gets wrong.
    <div className="flex h-screen flex-col overflow-hidden bg-background">
      {/* The header IS the macOS title bar (`titleBarStyle: Overlay`,
          `hiddenTitle` in tauri.conf.json): there is no native bar above it, so
          the traffic lights are drawn over this row's leading edge. Hence
          `titlebar-lead`, which reserves exactly their width before any content
          starts, and `data-tauri-drag-region`, which makes the row itself a
          drag handle. Child buttons still take their clicks - a drag region
          only applies where the attributed element is the hit target - and the
          global opt-out rule in index.css covers the rest. */}
      <header
        data-tauri-drag-region
        className="titlebar-lead flex h-header shrink-0 select-none items-center gap-sp-3 border-b border-surface0 bg-crust pr-5"
      >
        <TooltipProvider delayDuration={200}>
          <button
            type="button"
            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!sidebarCollapsed}
            className="focus-token flex rounded-sm p-1 text-overlay0 transition-all [transition-duration:120ms] hover:bg-surface0 hover:text-foreground"
          >
            {sidebarCollapsed ? (
              <PanelLeft className="h-4 w-4" aria-hidden="true" />
            ) : (
              <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
            )}
          </button>

          {/* The brand mark: accent glyph, 1.1rem/700 wordmark, version pill. */}
          <div className="flex items-center gap-sp-2" data-tauri-drag-region>
            <img
              src={logoImage}
              alt=""
              aria-hidden="true"
              className="h-5 w-5 rounded-sm object-contain"
            />
            <span className="text-[1.1rem] font-bold leading-none tracking-tight">ZFSIS</span>
            <span className="chip metric tint-neutral" title={`ZFSIS ${appVersion}`}>
              v{appVersion}
            </span>
          </div>

          {/* The spacer is the largest drag target in the row, deliberately. */}
          <div className="flex-1 self-stretch" data-tauri-drag-region />

          {/* Pool health, and ONLY when it is not simply fine.
              Healthy renders nothing: a permanent green "● ONLINE" is a light
              that is on every day of its life, so it says nothing on the day it
              would matter - and it costs the header a word of noise on all the
              other days. A degraded pool, a faulted one, one that is not
              imported or a missing credential each earn the dot and the word,
              in the hue of the condition. */}
          {selectedPool && headerCondition && (
            <Tooltip>
              <TooltipTrigger asChild>
                <div className="flex items-center gap-1.5" role="status">
                  <StatusDot status={headerCondition.dot} pulse={false} />
                  <span className="text-[0.75rem] text-overlay0">{headerCondition.label}</span>
                </div>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <p className="font-medium">{systemState?.title ?? selectedPool.name}</p>
                <p className="text-xs text-muted-foreground">
                  {systemState?.message ??
                    (health ? `${health.errors} errors` : 'Reading pool status...')}
                </p>
              </TooltipContent>
            </Tooltip>
          )}

          {/* Credentials: present = a quiet key, absent = a dimmed one. The
              banner below says what to do about it; this only says which. */}
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className={cn(
                  'flex items-center transition-opacity duration-token',
                  hasCredentials ? 'text-overlay1 opacity-90' : 'text-overlay1 opacity-35'
                )}
              >
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="sr-only">
                  {hasCredentials ? 'Credentials stored' : 'No credentials stored'}
                </span>
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {hasCredentials === null
                ? 'Checking the keychain...'
                : hasCredentials
                  ? 'Administrator credentials are stored in the keychain'
                  : 'No credentials stored — add one in Settings'}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar
          currentView={currentView}
          onViewChange={setCurrentView}
          onCreateDataset={() => setShowCreateDataset(true)}
          collapsed={sidebarCollapsed}
          systemState={systemState}
        />

        <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {currentView === 'datasets' && (
              <div className="flex h-full min-w-0">
                <DatasetTree />
                <div className="flex flex-1 min-w-0 overflow-hidden">
                  <DatasetDetail onBrowseFiles={browseFiles} />
                </div>
              </div>
            )}

            {currentView === 'files' && (
              <Suspense fallback={<ViewLoading label="Loading the Data Mover" />}>
                <FileBrowser />
              </Suspense>
            )}

            {currentView === 'health' && (
              <div className="flex-1 overflow-auto">
                <PoolStatus />
              </div>
            )}

            {currentView === 'settings' && (
              <div className="flex-1 overflow-auto">
                <SettingsPanel />
              </div>
            )}
          </div>

          {/* Pinned to the foot of the content area: ambient when a job is
              running, absent entirely when nothing is. */}
          <JobsStrip />
          <JobsDrawer />
        </main>
      </div>

      {/* No preselection: the sidebar button is context-free, so the dialog opens
          on the pool root and the user picks the level explicitly. */}
      {tree && (
        <CreateDatasetDialog open={showCreateDataset} onOpenChange={setShowCreateDataset} />
      )}

      <Toaster />
    </div>
  );
}

/** Placeholder for a lazily-loaded view. Quiet: a chunk fetch is milliseconds. */
function ViewLoading({ label }: { label: string }) {
  return (
    <div className="flex flex-1 items-center justify-center gap-sp-2 text-fs-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}
