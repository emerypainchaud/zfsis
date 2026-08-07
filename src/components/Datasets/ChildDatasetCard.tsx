import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Copy,
  FolderOpen,
  FolderSearch,
  HardDrive,
  MoreHorizontal,
  Pencil,
  Power,
  PowerOff,
  Shield,
  Trash2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { deriveNodeRole, formatBytes, nodeRoleLabel, type DatasetNode } from '@/lib/types';

interface ChildDatasetCardProps {
  node: DatasetNode;
  /** Segments below the pool, for the derived role. */
  depth: number;
  isLoading: boolean;
  onOpen: (node: DatasetNode) => void;
  onCopyPath: (path: string) => void;
  onMount: (node: DatasetNode) => void;
  onUnmount: (node: DatasetNode) => void;
  onRename: (node: DatasetNode) => void;
  onReapplyPermissions: (node: DatasetNode) => void;
  onDelete: (node: DatasetNode) => void;
  onBrowseFiles: (node: DatasetNode) => void;
}

/**
 * One child of the selected dataset - a project under a group, or a partition
 * under a project. The old PartitionCard with the role derived instead of assumed.
 */
export function ChildDatasetCard({
  node,
  depth,
  isLoading,
  onOpen,
  onCopyPath,
  onMount,
  onUnmount,
  onRename,
  onReapplyPermissions,
  onDelete,
  onBrowseFiles,
}: ChildDatasetCardProps) {
  const role = deriveNodeRole(node, depth);
  const isLeaf = node.children.length === 0;
  const Icon = isLeaf ? HardDrive : FolderOpen;

  return (
    <div
      className={cn(
        'group rounded-md border bg-card p-sp-3 transition-colors duration-token hover:border-accent hover:bg-surface0',
        !node.mounted && 'opacity-60'
      )}
    >
      <div className="flex items-center justify-between gap-sp-3">
        <button
          type="button"
          onClick={() => onOpen(node)}
          className="focus-token flex min-w-0 flex-1 items-center gap-sp-2 rounded-sm text-left"
        >
          {/* No mount pip: an unmounted card recedes instead (see the wrapper's
              opacity), and the chip beside the name says the word outright. */}
          <div className="shrink-0">
            <div className="flex h-7 w-7 items-center justify-center rounded-sm bg-secondary">
              <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            </div>
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-sp-2">
              <span className="truncate text-fs-sm font-medium">{node.name}</span>
              {/* Whisper label, matching the detail header: the role is
                  annotation, not a status light. */}
              <span className="chip chip-quiet">{nodeRoleLabel(role)}</span>
            </div>
            <div className="flex items-center gap-sp-2 text-fs-xs text-muted-foreground">
              <span className="max-w-[240px] truncate">{node.mountpoint}</span>
              {!isLeaf && (
                <span className="metric shrink-0">
                  · {node.children.length} {role === 'group' ? 'project' : 'partition'}
                  {node.children.length === 1 ? '' : 's'}
                </span>
              )}
            </div>
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-sp-3">
          <div className="hidden text-right sm:block">
            <p className="text-fs-xs text-muted-foreground">Used</p>
            <p className="metric text-fs-sm font-medium">{formatBytes(node.used)}</p>
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 rounded-sm opacity-0 transition-opacity duration-token group-hover:opacity-100"
                disabled={isLoading}
                aria-label={`Actions for ${node.name}`}
              >
                <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              {isLeaf && (
                <DropdownMenuItem onClick={() => onBrowseFiles(node)} disabled={!node.mounted}>
                  <FolderSearch className="h-4 w-4 mr-2" aria-hidden="true" />
                  Open in Data Mover
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => onCopyPath(node.mountpoint)}>
                <Copy className="h-4 w-4 mr-2" aria-hidden="true" />
                Copy path
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {node.mounted ? (
                <DropdownMenuItem onClick={() => onUnmount(node)}>
                  <PowerOff className="h-4 w-4 mr-2" aria-hidden="true" />
                  Unmount
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem onClick={() => onMount(node)}>
                  <Power className="h-4 w-4 mr-2" aria-hidden="true" />
                  Mount
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => onRename(node)} disabled={node.mounted}>
                <Pencil className="h-4 w-4 mr-2" aria-hidden="true" />
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => onReapplyPermissions(node)}
                disabled={!node.mounted}
              >
                <Shield className="h-4 w-4 mr-2" aria-hidden="true" />
                Reapply permissions
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onClick={() => onDelete(node)}
              >
                <Trash2 className="h-4 w-4 mr-2" aria-hidden="true" />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </div>
  );
}
