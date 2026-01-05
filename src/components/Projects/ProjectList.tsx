import { useState, useCallback, useMemo } from 'react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  FolderOpen,
  Layers,
  Pin,
  PinOff,
  Power,
  PowerOff,
  MoreHorizontal,
  ImagePlus,
  FolderKanban,
  Search,
  X,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useProjectStore } from '@/stores/projectStore';
import { formatBytes } from '@/lib/types';
import { useToast } from '@/hooks/use-toast';
import { IconPickerDialog } from './IconPickerDialog';
import { ConfirmUnmountDialog } from '@/components/ui/confirm-unmount-dialog';

export function ProjectList() {
  const {
    projects,
    partitions,
    selectedProject,
    selectProject,
    isLoading,
    isPinned,
    pinProject,
    unpinProject,
    getProjectIcon,
    loadPartitions,
    isMounted,
    mountProject,
    unmountProject,
  } = useProjectStore();
  const { toast } = useToast();
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [iconPickerProject, setIconPickerProject] = useState<{ path: string; mountpoint: string } | null>(null);
  const [unmountTarget, setUnmountTarget] = useState<{ path: string; name: string } | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  // Filter projects based on search query
  const filteredProjects = useMemo(() => {
    if (!searchQuery.trim()) return projects;
    const query = searchQuery.toLowerCase();
    return projects.filter(p => p.name.toLowerCase().includes(query));
  }, [projects, searchQuery]);

  // Find partitions matching search (for display hint)
  const matchingPartitions = useMemo(() => {
    if (!searchQuery.trim()) return [];
    const query = searchQuery.toLowerCase();
    return partitions.filter(p => p.name.toLowerCase().includes(query));
  }, [partitions, searchQuery]);

  const handleMount = useCallback(async (e: React.MouseEvent, project: typeof projects[0]) => {
    e.stopPropagation();
    setLoadingAction(`mount-${project.fullPath}`);
    try {
      await mountProject(project.fullPath);
      toast({ title: 'Mounted', description: `${project.name} mounted successfully` });
      if (selectedProject?.fullPath === project.fullPath) {
        loadPartitions(project.fullPath);
      }
    } catch (error) {
      toast({
        title: 'Mount failed',
        description: error instanceof Error ? error.message : 'Failed to mount',
        variant: 'destructive'
      });
    } finally {
      setLoadingAction(null);
    }
  }, [mountProject, toast, selectedProject?.fullPath, loadPartitions]);

  const handleUnmountClick = useCallback((e: React.MouseEvent, project: typeof projects[0]) => {
    e.stopPropagation();
    setUnmountTarget({ path: project.fullPath, name: project.name });
  }, []);

  const handleUnmountConfirm = useCallback(async () => {
    if (!unmountTarget) return;
    setLoadingAction(`unmount-${unmountTarget.path}`);
    try {
      await unmountProject(unmountTarget.path);
      toast({ title: 'Unmounted', description: `${unmountTarget.name} unmounted successfully` });
      if (selectedProject?.fullPath === unmountTarget.path) {
        loadPartitions(unmountTarget.path);
      }
      setUnmountTarget(null);
    } catch (error) {
      toast({
        title: 'Unmount failed',
        description: error instanceof Error ? error.message : 'Failed to unmount',
        variant: 'destructive'
      });
      throw error;
    } finally {
      setLoadingAction(null);
    }
  }, [unmountTarget, unmountProject, toast, selectedProject?.fullPath, loadPartitions]);

  const handleTogglePin = useCallback(async (e: React.MouseEvent, project: typeof projects[0]) => {
    e.stopPropagation();
    if (isPinned(project.fullPath)) {
      await unpinProject(project.fullPath);
      toast({ title: 'Unpinned', description: `${project.name} removed from sidebar` });
    } else {
      await pinProject(project.fullPath);
      toast({ title: 'Pinned', description: `${project.name} added to sidebar` });
    }
  }, [isPinned, unpinProject, pinProject, toast]);

  if (isLoading && projects.length === 0) {
    return (
      <div className="w-80 border-r bg-card/30 p-4 space-y-3 shrink-0">
        <div className="space-y-2">
          <Skeleton className="h-5 w-24" />
          <Skeleton className="h-4 w-16" />
        </div>
        <div className="space-y-2 pt-2">
          <Skeleton className="h-20 w-full rounded-xl" />
          <Skeleton className="h-20 w-full rounded-xl" />
          <Skeleton className="h-20 w-full rounded-xl" />
        </div>
      </div>
    );
  }

  if (projects.length === 0) {
    return (
      <div className="w-80 border-r bg-card/30 p-6 shrink-0">
        <div className="flex flex-col items-center justify-center h-full text-center py-16">
          <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center mb-4">
            <FolderKanban className="h-8 w-8 text-muted-foreground/50" />
          </div>
          <p className="font-medium text-sm">No Projects</p>
          <p className="text-xs text-muted-foreground mt-1.5 max-w-[200px]">
            Create your first project to start organizing your media
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="w-80 border-r bg-card/30 overflow-hidden shrink-0 flex flex-col">
      {/* Header */}
      <div className="p-4 border-b bg-card/50 backdrop-blur-sm sticky top-0 z-10 space-y-3">
        <div>
          <h2 className="font-semibold text-base">Projects</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            {filteredProjects.length === projects.length
              ? `${projects.length} project${projects.length !== 1 ? 's' : ''}`
              : `${filteredProjects.length} of ${projects.length} projects`
            }
          </p>
        </div>

        {/* Search Input */}
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
          <Input
            type="text"
            placeholder="Search projects..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-8 pr-8 h-9 text-sm"
          />
          {searchQuery && (
            <Button
              variant="ghost"
              size="icon"
              className="absolute right-1 top-1/2 -translate-y-1/2 h-6 w-6"
              onClick={() => setSearchQuery('')}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>

        {/* Show matching partitions hint */}
        {matchingPartitions.length > 0 && (
          <p className="text-xs text-muted-foreground">
            Also found in partitions: {matchingPartitions.map(p => p.name).join(', ')}
          </p>
        )}
      </div>

      {/* Project List */}
      <div className="flex-1 overflow-y-auto hide-scrollbar p-3 space-y-2">
        {filteredProjects.length === 0 && searchQuery ? (
          <div className="flex flex-col items-center justify-center py-12 text-center">
            <Search className="h-8 w-8 text-muted-foreground/40 mb-3" />
            <p className="text-sm font-medium">No matches</p>
            <p className="text-xs text-muted-foreground mt-1">
              No projects match "{searchQuery}"
            </p>
          </div>
        ) : filteredProjects.map((project) => {
          const pinned = isPinned(project.fullPath);
          const icon = getProjectIcon(project.fullPath);
          const mounted = isMounted(project.fullPath);
          const isSelected = selectedProject?.fullPath === project.fullPath;
          const isActionLoading = loadingAction?.includes(project.fullPath);

          return (
            <div
              key={project.fullPath}
              onClick={() => selectProject(project)}
              className={cn(
                'group relative rounded-xl border bg-card p-3 cursor-pointer transition-all duration-200',
                'hover:shadow-soft hover:border-border/80',
                isSelected && 'ring-2 ring-primary/20 border-primary/40 shadow-soft'
              )}
            >
              {/* Main Content */}
              <div className="flex items-start gap-3">
                {/* Icon with mount status */}
                <div className="relative shrink-0">
                  <div className="w-10 h-10 rounded-lg overflow-hidden bg-gradient-to-br from-primary/90 to-primary/60 flex items-center justify-center shadow-sm">
                    {icon ? (
                      <img
                        src={`data:image/png;base64,${icon}`}
                        alt=""
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <FolderOpen className="h-5 w-5 text-white" />
                    )}
                  </div>
                  {/* Mount status indicator */}
                  <span
                    className={cn(
                      'absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-card',
                      mounted ? 'bg-emerald-500' : 'bg-slate-400'
                    )}
                    title={mounted ? 'Mounted' : 'Unmounted'}
                  />
                </div>

                {/* Info */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium text-sm truncate">{project.name}</span>
                    {pinned && (
                      <Pin className="h-3 w-3 text-amber-500 shrink-0" />
                    )}
                  </div>
                  <div className="flex items-center gap-3 mt-1 text-xs text-muted-foreground">
                    <span className={cn(
                      'px-1.5 py-0.5 rounded text-[10px] font-medium',
                      mounted ? 'bg-emerald-500/15 text-emerald-600' : 'bg-slate-500/15 text-slate-500'
                    )}>
                      {mounted ? 'Mounted' : 'Unmounted'}
                    </span>
                    <span className="font-medium">{formatBytes(project.used)}</span>
                    <span className="flex items-center gap-1">
                      <Layers className="h-3 w-3" />
                      {project.partitionCount}
                    </span>
                  </div>
                </div>

                {/* Menu */}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                    >
                      <MoreHorizontal className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuItem onClick={(e) => handleTogglePin(e as React.MouseEvent, project)}>
                      {pinned ? (
                        <>
                          <PinOff className="h-4 w-4 mr-2" />
                          Unpin
                        </>
                      ) : (
                        <>
                          <Pin className="h-4 w-4 mr-2" />
                          Pin to Sidebar
                        </>
                      )}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={(e) => {
                      e.stopPropagation();
                      setIconPickerProject({ path: project.fullPath, mountpoint: project.mountpoint });
                    }}>
                      <ImagePlus className="h-4 w-4 mr-2" />
                      Change Icon
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>

              {/* Quick Actions - Single toggle button based on mount state */}
              <div className="flex items-center gap-1.5 mt-3 pt-3 border-t border-border/50">
                <TooltipProvider delayDuration={0}>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant={mounted ? "secondary" : "default"}
                        size="sm"
                        className={cn(
                          "h-8 flex-1 text-xs rounded-lg font-medium",
                          mounted && "hover:bg-amber-500/10 hover:text-amber-600"
                        )}
                        onClick={(e) => mounted ? handleUnmountClick(e, project) : handleMount(e, project)}
                        disabled={isActionLoading}
                      >
                        {mounted ? (
                          <>
                            <PowerOff className="h-3.5 w-3.5 mr-1.5" />
                            Unmount
                          </>
                        ) : (
                          <>
                            <Power className="h-3.5 w-3.5 mr-1.5" />
                            Mount
                          </>
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {mounted ? 'Unmount all partitions' : 'Mount all partitions'}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </div>
            </div>
          );
        })}
      </div>

      {/* Icon Picker Dialog */}
      {iconPickerProject && (
        <IconPickerDialog
          open={!!iconPickerProject}
          onOpenChange={(open) => !open && setIconPickerProject(null)}
          projectPath={iconPickerProject.path}
          folderMountpoint={iconPickerProject.mountpoint}
        />
      )}

      {/* Unmount Confirmation Dialog */}
      <ConfirmUnmountDialog
        open={!!unmountTarget}
        onOpenChange={(open) => !open && setUnmountTarget(null)}
        onConfirm={handleUnmountConfirm}
        itemName={unmountTarget?.name || ''}
        itemType="project"
      />
    </div>
  );
}
