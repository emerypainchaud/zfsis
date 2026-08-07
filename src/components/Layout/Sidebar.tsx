import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  FolderKanban,
  FolderSearch,
  Settings,
  Activity,
  Plus,
  Power,
  PowerOff,
  FolderOpen,
  Loader2,
} from 'lucide-react';
import { usePoolStore } from '@/stores/poolStore';
import { useDatasetStore } from '@/stores/datasetStore';
import { ConfirmUnmountDialog } from '@/components/ui/confirm-unmount-dialog';
import { StatusDot } from '@/components/ui/status-dot';
import type { SystemState } from '@/components/ui/status-strip';
import { datasetBreadcrumb, getHealthStatus, type DatasetNode } from '@/lib/types';
import { useState, useMemo, useCallback } from 'react';

export type View = 'datasets' | 'files' | 'health' | 'settings';

interface SidebarProps {
  currentView: View;
  onViewChange: (view: View) => void;
  onCreateDataset: () => void;
  collapsed: boolean;
  /**
   * The one persistent system condition, already resolved by
   * `resolveSystemState`. It renders in the foot beside the pool it is usually
   * about, rather than as a full-width banner across the top of the window.
   */
  systemState: SystemState | null;
}

/** The ink a condition's line takes. Hue is the impact class, nothing else. */
const TINT_TEXT = {
  destructive: 'text-destructive',
  warning: 'text-warning',
  info: 'text-info',
} as const;

/** The icon rail's width when collapsed - pigeon's `.sidebar.collapsed`. */
const RAIL_WIDTH = 'w-[52px]';

/** Expanded width - pigeon's `.sidebar`, to the pixel. */
const SIDEBAR_WIDTH = 'w-[200px]';

/**
 * The navigation rail — pigeon's `Sidebar.svelte`, geometry and all.
 *
 * 200px on the `crust` plane, which is the DARKEST of the three surfaces, so
 * the eye reads "chrome" without needing a heavy border. Items are 7px/20px
 * with a 0.85rem label; sections are titled with a 0.65rem uppercase label at
 * 0.08em tracking. Collapsed it becomes a 52px icon rail where every label
 * moves into a tooltip - nothing is lost, only folded.
 *
 * The active item is marked three ways at once - a `surface0` fill, accent
 * text, and a 2px accent edge on the trailing side - because at this contrast
 * a single one of them is easy to miss at a glance.
 */
export function Sidebar({
  currentView,
  onViewChange,
  onCreateDataset,
  collapsed,
  systemState,
}: SidebarProps) {
  const { selectedPool, health } = usePoolStore();
  const { nodesByPath, pinnedPaths, selectNode, getIcon, mountNode, unmountNode } =
    useDatasetStore();
  const healthStatus = health ? getHealthStatus(health.state) : 'unknown';
  /** A scrub in flight is the one healthy thing the foot still reports. */
  const scrubbing = health?.scanStatus?.inProgress ?? false;

  // What the foot says, or `null` for "say nothing". A resolved condition first,
  // then a running scrub; a fine pool is not a thing worth a line.
  const foot = systemState
    ? {
        dot: systemState.dot,
        pulse: false,
        subject: selectedPool?.name ?? systemState.subject ?? 'No pool',
        line: systemState.short,
        tint: TINT_TEXT[systemState.tint],
        title: systemState.title,
        message: systemState.message,
        detail: systemState.detail,
        detailTint: `tint-${systemState.tint}`,
      }
    : scrubbing
      ? {
          dot: healthStatus,
          pulse: true,
          subject: selectedPool?.name ?? 'Pool',
          line: 'Scrubbing',
          tint: 'text-overlay0',
          title: selectedPool?.name ?? 'Pool',
          message: `Scrub ${health?.scanStatus?.percentComplete.toFixed(0) ?? '0'}% complete`,
          detail: `${health?.scanStatus?.percentComplete.toFixed(0) ?? '0'}%`,
          detailTint: 'tint-info',
        }
      : null;
  const [loadingMount, setLoadingMount] = useState<string | null>(null);
  const [unmountTarget, setUnmountTarget] = useState<DatasetNode | null>(null);

  // Pins are flat and can point at any depth - a year group, a project or a
  // global partition - so each carries a breadcrumb rather than a bare name.
  const pinnedNodes = useMemo(
    () =>
      pinnedPaths
        .map((path) => nodesByPath.get(path))
        .filter((node): node is DatasetNode => node !== undefined),
    [pinnedPaths, nodesByPath]
  );

  const handleMount = useCallback(
    async (path: string) => {
      setLoadingMount(path);
      try {
        await mountNode(path);
      } catch (error) {
        console.error('Mount failed:', error);
      } finally {
        setLoadingMount(null);
      }
    },
    [mountNode]
  );

  const handleUnmountConfirm = useCallback(async () => {
    if (!unmountTarget) return;
    setLoadingMount(unmountTarget.fullPath);
    try {
      await unmountNode(unmountTarget.fullPath);
      setUnmountTarget(null);
    } catch (error) {
      console.error('Unmount failed:', error);
      throw error;
    } finally {
      setLoadingMount(null);
    }
  }, [unmountTarget, unmountNode]);

  /** Uppercase group heading. Hidden in the rail - a 0.65rem word is unreadable at 52px. */
  const SectionLabel = ({ children, id }: { children: React.ReactNode; id?: string }) =>
    collapsed ? null : (
      <p className="section-label px-5 pb-1 pt-sp-2" id={id}>
        {children}
      </p>
    );

  const NavItem = ({
    icon: Icon,
    label,
    active,
    onClick,
    badge,
  }: {
    icon: React.ElementType;
    label: string;
    active?: boolean;
    onClick: () => void;
    badge?: React.ReactNode;
  }) => {
    const content = (
      <button
        onClick={onClick}
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'focus-token flex w-full items-center gap-[10px] border-r-2 border-transparent text-left text-[0.85rem] transition-all [transition-duration:120ms]',
          collapsed ? 'justify-center px-0 py-[9px]' : 'px-5 py-[7px]',
          active
            ? // A tinted accent wash on the crust, not a solid surface0 block:
              // it matches the tree row's selected idiom, and the muted primary
              // needs the darker ground to stay legible as ink (5.2:1 here,
              // against 3.7:1 on surface0).
              'border-r-primary bg-[color-mix(in_srgb,hsl(var(--primary))_10%,transparent)] text-primary'
            : 'text-subtext0 hover:bg-surface0 hover:text-foreground'
        )}
      >
        <Icon className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
        {!collapsed && (
          <>
            <span className="flex-1 text-left">{label}</span>
            {badge}
          </>
        )}
      </button>
    );

    if (collapsed) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>{content}</TooltipTrigger>
          <TooltipContent side="right" className="flex items-center gap-sp-2 font-medium">
            {label}
            {badge}
          </TooltipContent>
        </Tooltip>
      );
    }

    return content;
  };

  /** Count badge. Tabular so a column of them does not jitter as numbers change. */
  const CountBadge = ({ value, tone }: { value: number; tone: 'neutral' | 'bad' }) => (
    <span className={cn('chip', tone === 'bad' ? 'tint-destructive' : 'tint-neutral')}>{value}</span>
  );

  return (
    <TooltipProvider delayDuration={0}>
      <aside
        className={cn(
          'flex h-full shrink-0 flex-col justify-between overflow-y-auto border-r border-surface0 bg-crust py-sp-3 transition-[width] duration-200 ease-out',
          collapsed ? RAIL_WIDTH : SIDEBAR_WIDTH
        )}
        aria-label="Main navigation"
      >
        <nav className="flex flex-col overflow-x-hidden" aria-label="Primary">
          <SectionLabel>Views</SectionLabel>
          <NavItem
            icon={FolderKanban}
            label="Datasets"
            active={currentView === 'datasets'}
            onClick={() => onViewChange('datasets')}
          />
          <NavItem
            icon={FolderSearch}
            // The view id stays 'files' - it is a store key, not a word anyone
            // reads. The LABEL is what the user calls it: a Data Mover.
            label="Data Mover"
            active={currentView === 'files'}
            onClick={() => onViewChange('files')}
          />
          <NavItem
            icon={Activity}
            label="Pool Health"
            active={currentView === 'health'}
            onClick={() => onViewChange('health')}
            badge={
              health && health.errors > 0 ? <CountBadge value={health.errors} tone="bad" /> : undefined
            }
          />
          {selectedPool && currentView === 'datasets' && (
            <div className={cn('pt-sp-3', collapsed ? 'px-sp-2' : 'px-sp-3')}>
              {collapsed ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="accent"
                      size="icon"
                      className="h-9 w-9 rounded-md"
                      onClick={onCreateDataset}
                      aria-label="Create new dataset"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="right">New Dataset</TooltipContent>
                </Tooltip>
              ) : (
                <Button
                  variant="accent"
                  size="sm"
                  className="h-8 w-full justify-start gap-sp-2 rounded-md"
                  onClick={onCreateDataset}
                  aria-label="Create new dataset"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  New Dataset
                </Button>
              )}
            </div>
          )}

          {/* Pinned datasets - any depth, flat list with breadcrumbs */}
          {pinnedNodes.length > 0 && (
            <>
              <SectionLabel id="pinned-datasets-label">Pinned</SectionLabel>
              <div
                role="list"
                aria-labelledby={!collapsed ? 'pinned-datasets-label' : undefined}
                aria-label={collapsed ? 'Pinned datasets' : undefined}
              >
                {pinnedNodes.map((node) => {
                  const icon = getIcon(node.fullPath);
                  const mounted = node.mounted;
                  const isLoading = loadingMount === node.fullPath;
                  const breadcrumb = datasetBreadcrumb(node.fullPath);

                  const handleMountClick = (event: React.MouseEvent) => {
                    event.stopPropagation();
                    if (mounted) setUnmountTarget(node);
                    else handleMount(node.fullPath);
                  };

                  const glyph = icon ? (
                    <img
                      src={`data:image/png;base64,${icon}`}
                      alt=""
                      aria-hidden="true"
                      className="h-5 w-5 rounded-sm object-cover"
                    />
                  ) : (
                    <FolderOpen className="h-4 w-4" aria-hidden="true" />
                  );

                  if (collapsed) {
                    return (
                      <div key={node.fullPath} role="listitem">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              onClick={() => {
                                selectNode(node.fullPath);
                                onViewChange('datasets');
                              }}
                              aria-label={`Select ${breadcrumb}, ${mounted ? 'mounted' : 'unmounted'}`}
                              className={cn(
                                'focus-token relative flex w-full items-center justify-center py-2 text-subtext0 transition-colors [transition-duration:120ms] hover:bg-surface0 hover:text-foreground',
                                // Dimmed rather than pipped: the tooltip below
                                // still names the state in full.
                                !mounted && 'opacity-45'
                              )}
                            >
                              {glyph}
                            </button>
                          </TooltipTrigger>
                          <TooltipContent side="right" className="flex items-center gap-sp-2">
                            <span className="font-medium">{breadcrumb}</span>
                            {/* Mounted is the normal state, so it says nothing;
                                only the exception gets a (quiet) word. */}
                            {!mounted && <span className="chip chip-quiet">Not mounted</span>}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={node.fullPath}
                      className={cn(
                        'group flex items-center gap-sp-2 px-5 py-1 transition-colors [transition-duration:120ms] hover:bg-surface0',
                        !mounted && 'opacity-45'
                      )}
                      title={mounted ? undefined : `${node.name} is not mounted`}
                      role="listitem"
                    >
                      <button
                        onClick={() => {
                          selectNode(node.fullPath);
                          onViewChange('datasets');
                        }}
                        aria-label={`Select ${breadcrumb}, ${mounted ? 'mounted' : 'unmounted'}`}
                        className="focus-token flex min-w-0 flex-1 items-center gap-sp-2 rounded-sm"
                      >
                        <span className="flex shrink-0 items-center text-muted-foreground">
                          {glyph}
                        </span>
                        <span className="min-w-0 text-left">
                          <span className="block truncate text-fs-sm text-muted-foreground group-hover:text-foreground">
                            {node.name}
                          </span>
                          {breadcrumb !== node.name && (
                            <span className="block truncate text-[0.65rem] text-overlay0 opacity-70">
                              {breadcrumb}
                            </span>
                          )}
                        </span>
                      </button>

                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className={cn(
                              'h-5 w-5 shrink-0 opacity-0 transition-opacity group-hover:opacity-100',
                              mounted ? 'text-warning hover:text-warning' : 'text-success hover:text-success'
                            )}
                            onClick={handleMountClick}
                            disabled={isLoading}
                            aria-label={`${mounted ? 'Unmount' : 'Mount'} ${node.name}`}
                          >
                            {isLoading ? (
                              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                            ) : mounted ? (
                              <PowerOff className="h-3 w-3" aria-hidden="true" />
                            ) : (
                              <Power className="h-3 w-3" aria-hidden="true" />
                            )}
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="right">{mounted ? 'Unmount' : 'Mount'}</TooltipContent>
                      </Tooltip>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </nav>

        {/* The foot - pigeon's `.sidebar-bottom`: the things that are true of
            the whole app rather than of a view. Settings lives here because it
            is a destination you visit rarely and leave again, not one of the
            three surfaces the work happens on; and the system's condition sits
            under it, beside the pool it is usually about. */}
        <div className="flex shrink-0 flex-col">
          <SectionLabel>Manage</SectionLabel>
          <NavItem
            icon={Settings}
            label="Settings"
            active={currentView === 'settings'}
            onClick={() => onViewChange('settings')}
          />

          {/* The status block, and it exists ONLY when there is a condition to
              report - or a scrub actually running, which is live work rather
              than a standing light.

              A healthy pool used to sit here saying its own name and the word
              ONLINE forever. That is a light that is on every day, so it says
              nothing on the day it would matter, and the pool's name is already
              the head of the tree two panes away. Healthy renders NOTHING.

              Collapsed, the dot alone carries it and the tooltip carries the
              sentence. */}
          {foot && (
            <div
              role="status"
              aria-live="polite"
              data-state-key={systemState?.key}
              className={cn(
                'mt-sp-2 shrink-0 border-t border-surface0 pt-sp-2',
                collapsed ? 'px-0' : 'px-5'
              )}
            >
              {collapsed ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <div className="flex justify-center py-0.5">
                      <StatusDot status={foot.dot} pulse={foot.pulse} />
                    </div>
                  </TooltipTrigger>
                  <TooltipContent side="right" className="max-w-[16rem]">
                    <p className="font-medium">{foot.title}</p>
                    <p className="text-xs capitalize text-muted-foreground">{foot.message}</p>
                  </TooltipContent>
                </Tooltip>
              ) : (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <div className="flex items-center gap-sp-2 text-left">
                      <StatusDot status={foot.dot} pulse={foot.pulse} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-fs-xs font-semibold">{foot.subject}</div>
                        <div className={cn('truncate text-[0.65rem] capitalize', foot.tint)}>
                          {foot.line}
                        </div>
                      </div>
                      {foot.detail && (
                        <span className={cn('chip', foot.detailTint)}>{foot.detail}</span>
                      )}
                    </div>
                  </TooltipTrigger>
                  <TooltipContent side="right" className="max-w-[18rem]">
                    <p className="font-medium">{foot.title}</p>
                    <p className="text-xs capitalize text-muted-foreground">{foot.message}</p>
                  </TooltipContent>
                </Tooltip>
              )}
            </div>
          )}
        </div>

        <ConfirmUnmountDialog
          open={!!unmountTarget}
          onOpenChange={(open) => !open && setUnmountTarget(null)}
          onConfirm={handleUnmountConfirm}
          itemName={unmountTarget?.name || ''}
          itemType="dataset"
        />
      </aside>
    </TooltipProvider>
  );
}
