import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  FolderKanban,
  Settings,
  Activity,
  Plus,
  PanelLeftClose,
  PanelLeft,
  Power,
  PowerOff,
  FolderOpen,
  Loader2,
} from 'lucide-react';
import logoImage from '@/assets/logo.png';
import { usePoolStore } from '@/stores/poolStore';
import { useProjectStore } from '@/stores/projectStore';
import { ConfirmUnmountDialog } from '@/components/ui/confirm-unmount-dialog';
import { getHealthStatus } from '@/lib/types';
import { useState, useMemo, useCallback } from 'react';

interface SidebarProps {
  currentView: 'projects' | 'health' | 'settings';
  onViewChange: (view: 'projects' | 'health' | 'settings') => void;
  onCreateProject: () => void;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
}

export function Sidebar({
  currentView,
  onViewChange,
  onCreateProject,
  collapsed,
  onCollapsedChange
}: SidebarProps) {
  const { selectedPool, health } = usePoolStore();
  const { projects, pinnedPaths, selectProject, getProjectIcon, isMounted, mountProject, unmountProject } = useProjectStore();
  const healthStatus = health ? getHealthStatus(health.state) : 'unknown';
  const [loadingMount, setLoadingMount] = useState<string | null>(null);
  const [unmountTarget, setUnmountTarget] = useState<{ path: string; name: string } | null>(null);

  const healthColors = {
    online: 'bg-emerald-500',
    degraded: 'bg-amber-500',
    faulted: 'bg-red-500',
    offline: 'bg-slate-400',
    unknown: 'bg-slate-400',
  };

  const pinnedProjects = useMemo(
    () => projects.filter(p => pinnedPaths.includes(p.fullPath)),
    [projects, pinnedPaths]
  );

  const handleUnmountConfirm = useCallback(async () => {
    if (!unmountTarget) return;
    setLoadingMount(unmountTarget.path);
    try {
      await unmountProject(unmountTarget.path);
      setUnmountTarget(null);
    } catch (error) {
      console.error('Unmount failed:', error);
      throw error;
    } finally {
      setLoadingMount(null);
    }
  }, [unmountTarget, unmountProject]);

  // Memoized mount handler to avoid stale closures in map callback
  const handleMount = useCallback(async (projectPath: string) => {
    setLoadingMount(projectPath);
    try {
      await mountProject(projectPath);
    } catch (error) {
      console.error('Mount failed:', error);
    } finally {
      setLoadingMount(null);
    }
  }, [mountProject]);

  const handleUnmountRequest = useCallback((projectPath: string, projectName: string) => {
    setUnmountTarget({ path: projectPath, name: projectName });
  }, []);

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
          'w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all duration-200',
          collapsed && 'justify-center px-2',
          active
            ? 'bg-primary text-primary-foreground shadow-sm'
            : 'text-muted-foreground hover:text-foreground hover:bg-accent'
        )}
      >
        <Icon className={cn('h-[18px] w-[18px]', active ? 'opacity-100' : 'opacity-70')} aria-hidden="true" />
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
        <TooltipProvider delayDuration={0}>
          <Tooltip>
            <TooltipTrigger asChild>{content}</TooltipTrigger>
            <TooltipContent side="right" className="font-medium">
              {label}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      );
    }

    return content;
  };

  return (
    <aside
      className={cn(
        'h-full flex flex-col bg-card/50 backdrop-blur-sm border-r transition-all duration-300 ease-out',
        collapsed ? 'w-[68px]' : 'w-60'
      )}
      aria-label="Main navigation"
    >
      {/* Header */}
      <div className="p-4 flex items-center justify-between">
        {!collapsed && (
          <div className="flex items-center gap-2.5">
            <img
              src={logoImage}
              alt="ZFSIS Logo"
              className="w-8 h-8 rounded-lg object-contain"
            />
            <div>
              <h1 className="font-semibold text-sm tracking-tight">ZFSIS</h1>
              <p className="text-[10px] text-muted-foreground font-medium">Storage Manager</p>
            </div>
          </div>
        )}
        <Button
          variant="ghost"
          size="icon"
          className={cn(
            'h-8 w-8 rounded-lg text-muted-foreground hover:text-foreground',
            collapsed && 'mx-auto'
          )}
          onClick={() => onCollapsedChange(!collapsed)}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-expanded={!collapsed}
        >
          {collapsed ? (
            <PanelLeft className="h-4 w-4" aria-hidden="true" />
          ) : (
            <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
      </div>

      {/* Main Navigation */}
      <nav className={cn('flex-1 overflow-y-auto hide-scrollbar', collapsed ? 'px-2' : 'px-3')} aria-label="Primary">
        <div className="space-y-1">
          <NavItem
            icon={FolderKanban}
            label="Projects"
            active={currentView === 'projects'}
            onClick={() => onViewChange('projects')}
          />
        </div>

        {/* New Project Button */}
        {selectedPool && currentView === 'projects' && (
          <div className="mt-4">
            {collapsed ? (
              <TooltipProvider delayDuration={0}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      size="icon"
                      className="w-full h-10 rounded-xl"
                      onClick={onCreateProject}
                      aria-label="Create new project"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="right">New Project</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : (
              <Button
                className="w-full justify-start gap-2 rounded-xl h-10"
                onClick={onCreateProject}
                aria-label="Create new project"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                New Project
              </Button>
            )}
          </div>
        )}

        {/* Pinned Projects */}
        {pinnedProjects.length > 0 && (
          <div className="mt-6">
            {!collapsed && (
              <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider px-3 mb-2" id="pinned-projects-label">
                Pinned
              </p>
            )}
            <div className="space-y-1" role="list" aria-labelledby={!collapsed ? "pinned-projects-label" : undefined} aria-label={collapsed ? "Pinned projects" : undefined}>
              {pinnedProjects.map((project) => {
                const icon = getProjectIcon(project.fullPath);
                const mounted = isMounted(project.fullPath);
                const isLoading = loadingMount === project.fullPath;

                const handleMountClick = (e: React.MouseEvent) => {
                  e.stopPropagation();
                  if (mounted) {
                    handleUnmountRequest(project.fullPath, project.name);
                  } else {
                    handleMount(project.fullPath);
                  }
                };

                if (collapsed) {
                  return (
                    <div key={project.fullPath} role="listitem">
                    <TooltipProvider delayDuration={0}>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            onClick={() => {
                              selectProject(project);
                              onViewChange('projects');
                            }}
                            aria-label={`Select project ${project.name}, ${mounted ? 'mounted' : 'unmounted'}`}
                            className={cn(
                              'w-full flex items-center justify-center p-2 rounded-lg transition-all relative',
                              'text-muted-foreground hover:text-foreground hover:bg-accent'
                            )}
                          >
                            {icon ? (
                              <img
                                src={`data:image/png;base64,${icon}`}
                                alt=""
                                aria-hidden="true"
                                className="w-6 h-6 rounded object-cover"
                              />
                            ) : (
                              <FolderOpen className="h-5 w-5" aria-hidden="true" />
                            )}
                            {/* Mount status dot */}
                            <span
                              className={cn(
                                'absolute bottom-1 right-1 w-2 h-2 rounded-full border border-card',
                                mounted ? 'bg-emerald-500' : 'bg-slate-400'
                              )}
                              aria-hidden="true"
                            />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent side="right" className="flex items-center gap-2">
                          <span className="font-medium">{project.name}</span>
                          <span className={cn(
                            'text-xs px-1.5 py-0.5 rounded',
                            mounted ? 'bg-emerald-500/20 text-emerald-500' : 'bg-slate-500/20 text-slate-400'
                          )}>
                            {mounted ? 'Mounted' : 'Unmounted'}
                          </span>
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                    </div>
                  );
                }

                return (
                  <div
                    key={project.fullPath}
                    className={cn(
                      'group flex items-center gap-2 px-2 py-1.5 rounded-lg transition-all',
                      'hover:bg-accent'
                    )}
                    role="listitem"
                  >
                    {/* Project icon or folder icon */}
                    <button
                      onClick={() => {
                        selectProject(project);
                        onViewChange('projects');
                      }}
                      aria-label={`Select project ${project.name}, ${mounted ? 'mounted' : 'unmounted'}`}
                      className="flex items-center gap-2 flex-1 min-w-0"
                    >
                      <div className="relative flex-shrink-0">
                        {icon ? (
                          <img
                            src={`data:image/png;base64,${icon}`}
                            alt=""
                            aria-hidden="true"
                            className="w-7 h-7 rounded object-cover"
                          />
                        ) : (
                          <div className="w-7 h-7 rounded bg-secondary flex items-center justify-center">
                            <FolderOpen className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                          </div>
                        )}
                        {/* Mount status dot */}
                        <span
                          className={cn(
                            'absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-card',
                            mounted ? 'bg-emerald-500' : 'bg-slate-400'
                          )}
                          aria-hidden="true"
                        />
                      </div>
                      <span className="truncate text-sm text-muted-foreground group-hover:text-foreground">
                        {project.name}
                      </span>
                    </button>

                    {/* Quick mount/unmount button */}
                    <TooltipProvider delayDuration={0}>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className={cn(
                              'h-6 w-6 opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0',
                              mounted ? 'text-amber-500 hover:text-amber-600' : 'text-emerald-500 hover:text-emerald-600'
                            )}
                            onClick={handleMountClick}
                            disabled={isLoading}
                            aria-label={isLoading ? `${mounted ? 'Unmounting' : 'Mounting'} ${project.name}` : `${mounted ? 'Unmount' : 'Mount'} ${project.name}`}
                          >
                            {isLoading ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                            ) : mounted ? (
                              <PowerOff className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : (
                              <Power className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="right">
                          {mounted ? 'Unmount' : 'Mount'}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </nav>

      {/* Bottom Section */}
      <div className={cn('border-t', collapsed ? 'p-2' : 'p-3')}>
        {/* Pool Status */}
        {selectedPool && (
          <div className={cn(
            'mb-3 rounded-xl bg-secondary/50',
            collapsed ? 'p-2' : 'px-3 py-2.5'
          )}>
            {collapsed ? (
              <TooltipProvider delayDuration={0}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <div className="flex justify-center">
                      <div className={cn('w-2.5 h-2.5 rounded-full relative', healthColors[healthStatus])}>
                        {healthStatus === 'online' && (
                          <span className="absolute inset-0 rounded-full bg-emerald-500 animate-ping opacity-50" />
                        )}
                      </div>
                    </div>
                  </TooltipTrigger>
                  <TooltipContent side="right">
                    <p className="font-medium">{selectedPool.name}</p>
                    <p className="text-xs text-muted-foreground capitalize">{health?.state || 'Checking...'}</p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : (
              <div className="flex items-center gap-2.5">
                <div className={cn('w-2 h-2 rounded-full relative', healthColors[healthStatus])}>
                  {healthStatus === 'online' && (
                    <span className="absolute inset-0 rounded-full bg-emerald-500 animate-ping opacity-50" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium truncate">{selectedPool.name}</div>
                  <div className="text-[10px] text-muted-foreground capitalize">
                    {health?.state || 'Checking...'}
                  </div>
                </div>
                {health?.scanStatus?.inProgress && (
                  <Badge variant="secondary" className="text-[10px] font-medium h-5">
                    {health.scanStatus.percentComplete.toFixed(0)}%
                  </Badge>
                )}
              </div>
            )}
          </div>
        )}

        {/* Bottom Nav */}
        <div className="space-y-1">
          <NavItem
            icon={Activity}
            label="Pool Health"
            active={currentView === 'health'}
            onClick={() => onViewChange('health')}
            badge={health && health.errors > 0 ? (
              <Badge variant="destructive" className="h-5 text-[10px] font-semibold">
                {health.errors}
              </Badge>
            ) : undefined}
          />

          <NavItem
            icon={Settings}
            label="Settings"
            active={currentView === 'settings'}
            onClick={() => onViewChange('settings')}
          />
        </div>
      </div>

      <ConfirmUnmountDialog
        open={!!unmountTarget}
        onOpenChange={(open) => !open && setUnmountTarget(null)}
        onConfirm={handleUnmountConfirm}
        itemName={unmountTarget?.name || ''}
        itemType="project"
      />
    </aside>
  );
}
