import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  ChevronRight,
  Copy,
  FolderInput,
  ImagePlus,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Power,
  PowerOff,
  Shield,
  Trash2,
} from 'lucide-react';
import {
  datasetBreadcrumb,
  formatBytes,
  nodeRoleLabel,
  type DatasetNode,
  type NodeRole,
} from '@/lib/types';

interface DatasetDetailHeaderProps {
  node: DatasetNode;
  role: NodeRole;
  icon: string | null;
  pinned: boolean;
  isLoading: boolean;
  onCopyPath: (path: string) => void;
  onMount: () => void;
  onUnmount: () => void;
  onRename: () => void;
  onMove: () => void;
  /**
   * Is there anywhere left in the pool to put this? False for a dataset whose
   * only other parents would be inside its own subtree, or too shallow to hold
   * the datasets it carries - see `moveTargets`.
   */
  canMove: boolean;
  onReapplyPermissions: () => void;
  onTogglePin: () => void;
  onChangeIcon: () => void;
  onDelete: () => void;
  /**
   * What a dataset created here would be, or `null` when this node is at the
   * floor of the hierarchy. `null` removes the create button outright - a
   * partition holds files, not datasets, so the action does not exist rather
   * than existing-but-disabled.
   */
  childRole: NodeRole | null;
  onCreateChild: () => void;
}

export function DatasetDetailHeader({
  node,
  role,
  icon,
  pinned,
  isLoading,
  onCopyPath,
  onMount,
  onUnmount,
  onRename,
  onMove,
  canMove,
  onReapplyPermissions,
  onTogglePin,
  onChangeIcon,
  onDelete,
  childRole,
  onCreateChild,
}: DatasetDetailHeaderProps) {
  const breadcrumb = datasetBreadcrumb(node.fullPath);

  return (
    // The detail header is chrome, so it sits on the crust plane like every
    // other bar in the shell rather than on a translucent blur of the content.
    // `shrink-0`: it is the fixed row of the page's flex column, and what is
    // under it takes the rest.
    <div className="z-10 shrink-0 border-b border-surface0 bg-crust">
      <div className="px-sp-4 py-sp-3">
        <div className="flex items-start justify-between gap-sp-3">
          <div className="flex min-w-0 items-center gap-sp-3">
            {/* No decorative glyph tile: the name and role chip already say what
                this is. A custom icon is user content, so it alone earns a slot. */}
            {icon && (
              <img
                src={`data:image/png;base64,${icon}`}
                alt=""
                className="h-8 w-8 shrink-0 rounded-sm object-cover"
              />
            )}

            <div className="min-w-0">
              {/* Wrapping, because a chip cannot shrink: without this the row
                  overflows its `min-w-0` parent and paints over the actions on
                  the right at any window narrower than the copy needs. */}
              {/* Whisper labels, not status lights. What a node IS (its role,
                  that it is pinned) is annotation, so it wears `chip-quiet`:
                  hairline border, muted ink, no fill. Colour in this row is
                  reserved for something being WRONG.

                  And "Mounted" renders nothing at all - mounted is the normal
                  state of a dataset, and a label that is present 95% of the time
                  teaches the eye to skip the row it lives in. Only the exception
                  speaks. */}
              <div className="flex flex-wrap items-center gap-x-sp-2 gap-y-1">
                <h1 className="min-w-0 truncate text-[1rem] font-bold">{node.name}</h1>
                <span className="chip chip-quiet">{nodeRoleLabel(role)}</span>
                {pinned && (
                  <span className="chip chip-quiet">
                    <Pin className="h-2.5 w-2.5" aria-hidden="true" />
                    Pinned
                  </span>
                )}
                {!node.mounted && <span className="chip chip-quiet">Not mounted</span>}
              </div>

              {breadcrumb.includes('›') && (
                <p className="mt-0.5 truncate text-fs-xs text-overlay0">{breadcrumb}</p>
              )}

              <button
                onClick={() => onCopyPath(node.mountpoint)}
                className="focus-token group mt-0.5 flex items-center gap-1.5 rounded-sm text-fs-sm text-muted-foreground transition-colors duration-token hover:text-foreground"
              >
                <span className="max-w-[360px] truncate">{node.mountpoint}</span>
                <Copy
                  className="h-3 w-3 opacity-0 transition-opacity duration-token group-hover:opacity-100"
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-sp-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 rounded-sm text-fs-sm"
                  disabled={isLoading}
                >
                  Actions
                  <ChevronRight className="ml-1 h-3.5 w-3.5 rotate-90" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                {node.mounted ? (
                  <DropdownMenuItem onClick={onUnmount}>
                    <PowerOff className="h-4 w-4 mr-2" aria-hidden="true" />
                    Unmount (recursive)
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onClick={onMount}>
                    <Power className="h-4 w-4 mr-2" aria-hidden="true" />
                    Mount (recursive)
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={onRename} disabled={node.mounted}>
                  <Pencil className="h-4 w-4 mr-2" aria-hidden="true" />
                  Rename
                </DropdownMenuItem>
                {/* Gated exactly like Rename - both are one `zfs rename`, and
                    both need the dataset unmounted first. */}
                <DropdownMenuItem onClick={onMove} disabled={node.mounted || !canMove}>
                  <FolderInput className="h-4 w-4 mr-2" aria-hidden="true" />
                  Move to…
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onReapplyPermissions} disabled={!node.mounted}>
                  <Shield className="h-4 w-4 mr-2" aria-hidden="true" />
                  Reapply permissions
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onChangeIcon} disabled={!node.mounted}>
                  <ImagePlus className="h-4 w-4 mr-2" aria-hidden="true" />
                  Change icon
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={onTogglePin}>
                  {pinned ? (
                    <>
                      <PinOff className="h-4 w-4 mr-2" aria-hidden="true" />
                      Unpin
                    </>
                  ) : (
                    <>
                      <Pin className="h-4 w-4 mr-2" aria-hidden="true" />
                      Pin to sidebar
                    </>
                  )}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            {childRole && (
              <Button
                variant="accent"
                size="sm"
                className="h-7 rounded-sm text-fs-sm"
                onClick={onCreateChild}
              >
                <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                New {nodeRoleLabel(childRole)}
              </Button>
            )}

            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 rounded-sm text-destructive hover:bg-destructive/10 hover:text-destructive"
              aria-label={`Delete ${node.name}`}
              onClick={onDelete}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>

        {/* Metrics are one quiet line of prose, not a rack of icon tiles.
            Numbers stay tabular; everything else is muted. */}
        <p className="metric mt-sp-2 text-fs-sm text-muted-foreground">
          <span className="font-semibold text-foreground">{formatBytes(node.used)}</span> used
          <span className="mx-1.5 text-overlay0">·</span>
          <span className="font-semibold text-foreground">{formatBytes(node.available)}</span>{' '}
          available
          {node.children.length > 0 && (
            <>
              <span className="mx-1.5 text-overlay0">·</span>
              <span className="font-semibold text-foreground">{node.children.length}</span>{' '}
              {role === 'group'
                ? node.children.length === 1
                  ? 'project'
                  : 'projects'
                : node.children.length === 1
                  ? 'partition'
                  : 'partitions'}
            </>
          )}
        </p>
      </div>
    </div>
  );
}
