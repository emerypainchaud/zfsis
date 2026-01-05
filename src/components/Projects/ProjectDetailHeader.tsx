import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  FolderOpen,
  Plus,
  Trash2,
  HardDrive,
  Copy,
  Power,
  PowerOff,
  Shield,
  Pin,
  PinOff,
  ChevronRight,
  Database,
  CircleDot,
  Pencil,
} from 'lucide-react';
import { formatBytes, type Project } from '@/lib/types';

interface ProjectDetailHeaderProps {
  project: Project;
  icon: string | null;
  pinned: boolean;
  projectMounted: boolean;
  isLoading: boolean;
  onCopyPath: (path: string) => void;
  onMountAll: () => void;
  onUnmountAll: () => void;
  onRename: () => void;
  onReapplyPermissions: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
  onNewPartition: () => void;
}

export function ProjectDetailHeader({
  project,
  icon,
  pinned,
  projectMounted,
  isLoading,
  onCopyPath,
  onMountAll,
  onUnmountAll,
  onRename,
  onReapplyPermissions,
  onTogglePin,
  onDelete,
  onNewPartition,
}: ProjectDetailHeaderProps) {
  return (
    <div className="sticky top-0 z-10 bg-background/80 backdrop-blur-md border-b">
      <div className="p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-4 min-w-0">
            {/* Project Icon */}
            <div className="shrink-0 w-14 h-14 rounded-2xl overflow-hidden bg-gradient-to-br from-primary to-primary/60 flex items-center justify-center shadow-lg">
              {icon ? (
                <img
                  src={`data:image/png;base64,${icon}`}
                  alt="Project icon"
                  className="w-full h-full object-cover"
                />
              ) : (
                <FolderOpen className="h-7 w-7 text-white" />
              )}
            </div>

            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-2xl font-bold truncate">{project.name}</h1>
                {pinned && (
                  <Badge variant="secondary" className="h-5 gap-1 text-[10px] font-semibold">
                    <Pin className="h-2.5 w-2.5" />
                    Pinned
                  </Badge>
                )}
              </div>
              <button
                onClick={() => onCopyPath(project.mountpoint)}
                className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors mt-1 group"
              >
                <span className="truncate max-w-[300px]">{project.mountpoint}</span>
                <Copy className="h-3 w-3 opacity-0 group-hover:opacity-100 transition-opacity" />
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" className="h-9 rounded-lg" disabled={isLoading}>
                  Actions
                  <ChevronRight className="h-4 w-4 ml-1 rotate-90" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem onClick={onMountAll}>
                  <Power className="h-4 w-4 mr-2" />
                  Mount All
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onUnmountAll}>
                  <PowerOff className="h-4 w-4 mr-2" />
                  Unmount All
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={onRename} disabled={projectMounted}>
                  <Pencil className="h-4 w-4 mr-2" />
                  Rename
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onReapplyPermissions} disabled={!projectMounted}>
                  <Shield className="h-4 w-4 mr-2" />
                  Reapply Permissions
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={onTogglePin}>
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
              </DropdownMenuContent>
            </DropdownMenu>

            <Button size="sm" className="h-9 rounded-lg" onClick={onNewPartition}>
              <Plus className="mr-1.5 h-4 w-4" />
              New Partition
            </Button>

            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 rounded-lg text-destructive hover:text-destructive hover:bg-destructive/10"
              onClick={onDelete}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* Stats */}
        <div className="flex items-center gap-6 mt-5">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center">
              <Database className="h-4 w-4 text-primary" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Used</p>
              <p className="text-sm font-semibold">{formatBytes(project.used)}</p>
            </div>
          </div>
          <div className="w-px h-8 bg-border" />
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-emerald-500/10 flex items-center justify-center">
              <HardDrive className="h-4 w-4 text-emerald-500" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Available</p>
              <p className="text-sm font-semibold">{formatBytes(project.available)}</p>
            </div>
          </div>
          <div className="w-px h-8 bg-border" />
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-violet-500/10 flex items-center justify-center">
              <CircleDot className="h-4 w-4 text-violet-500" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Partitions</p>
              <p className="text-sm font-semibold">{project.partitionCount}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
