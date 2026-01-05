import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  HardDrive,
  Copy,
  MoreHorizontal,
  Power,
  PowerOff,
  Shield,
  Pencil,
  Trash2,
} from 'lucide-react';
import { formatBytes, type Partition } from '@/lib/types';

interface PartitionCardProps {
  partition: Partition;
  isLoading: boolean;
  projectMounted: boolean;
  onCopyPath: (path: string) => void;
  onMount: (path: string, name: string) => void;
  onUnmount: (path: string, name: string) => void;
  onRename: (path: string, name: string) => void;
  onReapplyPermissions: (path: string, name: string) => void;
  onDelete: (path: string, name: string) => void;
}

export function PartitionCard({
  partition,
  isLoading,
  projectMounted,
  onCopyPath,
  onMount,
  onUnmount,
  onRename,
  onReapplyPermissions,
  onDelete,
}: PartitionCardProps) {
  return (
    <div className="group rounded-xl border bg-card p-4 hover:shadow-soft transition-all duration-200">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-lg bg-secondary flex items-center justify-center shrink-0">
            <HardDrive className="h-5 w-5 text-muted-foreground" />
          </div>
          <div className="min-w-0">
            <div className="font-medium text-sm truncate">{partition.name}</div>
            <button
              onClick={() => onCopyPath(partition.mountpoint)}
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors group/path"
            >
              <span className="truncate max-w-[200px]">{partition.mountpoint}</span>
              <Copy className="h-2.5 w-2.5 opacity-0 group-hover/path:opacity-100 transition-opacity shrink-0" />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-4 shrink-0">
          <div className="text-right hidden sm:block">
            <p className="text-xs text-muted-foreground">Used</p>
            <p className="text-sm font-medium">{formatBytes(partition.used)}</p>
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity"
                disabled={isLoading}
              >
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuItem onClick={() => onMount(partition.fullPath, partition.name)}>
                <Power className="h-4 w-4 mr-2" />
                Mount
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => onUnmount(partition.fullPath, partition.name)}>
                <PowerOff className="h-4 w-4 mr-2" />
                Unmount
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => onRename(partition.fullPath, partition.name)}
                disabled={projectMounted}
              >
                <Pencil className="h-4 w-4 mr-2" />
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => onReapplyPermissions(partition.fullPath, partition.name)}
                disabled={!projectMounted}
              >
                <Shield className="h-4 w-4 mr-2" />
                Reapply Permissions
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onClick={() => onDelete(partition.fullPath, partition.name)}
              >
                <Trash2 className="h-4 w-4 mr-2" />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </div>
  );
}
