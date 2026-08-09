import { useCallback, useMemo, useState } from 'react';
import {
  ChevronRight,
  FolderInput,
  FolderKanban,
  FolderOpen,
  HardDrive,
  ImagePlus,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Power,
  PowerOff,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ContextMenu, useContextMenu, type ContextMenuItem } from '@/components/ui/context-menu';
import { ConfirmDeleteDialog } from '@/components/ui/confirm-delete-dialog';
import { ConfirmUnmountDialog } from '@/components/ui/confirm-unmount-dialog';
import { useDatasetStore } from '@/stores/datasetStore';
import {
  canHoldDatasets,
  datasetDepth,
  deriveNodeRole,
  formatBytes,
  moveTargets,
  type DatasetNode,
  type NodeRole,
} from '@/lib/types';
import { useToast } from '@/hooks/use-toast';
import { CreateDatasetDialog } from './CreateDatasetDialog';
import { MoveDatasetDialog } from './MoveDatasetDialog';
import { RenameDatasetDialog } from './RenameDatasetDialog';
import { IconPickerDialog } from './IconPickerDialog';

/** Does this node, or anything under it, match the filter? */
function matchesQuery(node: DatasetNode, query: string): boolean {
  if (node.name.toLowerCase().includes(query)) return true;
  return node.children.some((child) => matchesQuery(child, query));
}

function roleIcon(role: NodeRole) {
  switch (role) {
    case 'group':
      return FolderKanban;
    case 'project':
      return FolderOpen;
    default:
      return HardDrive;
  }
}

/** One indent step. Guides are drawn on the left edge of each step. */
const INDENT_STEP = 14;

interface RowProps {
  node: DatasetNode;
  depth: number;
  query: string;
  onOpenMenu: (event: React.MouseEvent, node: DatasetNode) => void;
}

function DatasetRow({ node, depth, query, onOpenMenu }: RowProps) {
  const { selectedPath, expandedPaths, selectNode, toggleExpanded, getIcon, isPinned } =
    useDatasetStore();

  const role = deriveNodeRole(node, depth);
  const hasChildren = node.children.length > 0;
  // While filtering, everything on a matching path is open: a hit three levels
  // down that stays hidden behind a collapsed year reads as "no results".
  const expanded = query ? true : expandedPaths.has(node.fullPath);
  const selected = selectedPath === node.fullPath;
  const icon = getIcon(node.fullPath);
  const Icon = roleIcon(role);

  const visibleChildren = query
    ? node.children.filter((child) => matchesQuery(child, query))
    : node.children;

  // A year group is scaffolding, not a destination: it stays a rung quieter than
  // the datasets under it so the eye lands on the things you actually mount.
  const isGroup = role === 'group';

  return (
    <div>
      <div
        role="treeitem"
        aria-selected={selected}
        aria-expanded={hasChildren ? expanded : undefined}
        tabIndex={-1}
        onClick={() => selectNode(node.fullPath)}
        onContextMenu={(event) => onOpenMenu(event, node)}
        title={node.mounted ? undefined : `${node.name} is not mounted`}
        className={cn(
          // Pigeon's `.file-row` treatment at tree density: a 2px left edge that
          // is always present - transparent when idle - so selecting a row cannot
          // shift its text sideways, a barely-there white hover wash, and a
          // tinted accent fill (never a solid one) when selected.
          'group relative flex h-6 cursor-pointer items-center border-l-2 pr-1.5 transition-colors duration-100',
          // Mount state, without a green pip on every row: an unmounted dataset
          // simply recedes. The detail header's chip carries the exact word.
          !node.mounted && 'opacity-45',
          selected
            ? 'border-l-primary bg-[color-mix(in_srgb,hsl(var(--primary))_10%,transparent)] font-medium text-primary hover:bg-[color-mix(in_srgb,hsl(var(--primary))_14%,transparent)]'
            : cn(
                'border-l-transparent hover:bg-white/[0.03] hover:text-foreground',
                isGroup ? 'text-overlay1' : 'text-subtext0'
              )
        )}
      >
        {/* Indent guides: one hairline per ancestor level, sitting exactly under
            that ancestor's chevron. Cheaper to read than counting pixels. */}
        <span className="flex h-6 shrink-0" aria-hidden="true">
          <span className="w-2" />
          {Array.from({ length: Math.max(0, depth - 1) }, (_, level) => (
            <span key={level} className="h-full border-l border-surface0" style={{ width: INDENT_STEP }} />
          ))}
        </span>

        <button
          type="button"
          aria-label={expanded ? `Collapse ${node.name}` : `Expand ${node.name}`}
          onClick={(event) => {
            event.stopPropagation();
            toggleExpanded(node.fullPath);
          }}
          className={cn(
            'focus-token flex h-4 w-3.5 shrink-0 items-center justify-center rounded-sm text-overlay0 transition-colors duration-token hover:text-foreground',
            !hasChildren && 'invisible'
          )}
        >
          <ChevronRight
            className={cn('h-3 w-3 transition-transform duration-token', expanded && 'rotate-90')}
            aria-hidden="true"
          />
        </button>

        {/* One glyph per row, drawn bare - the old surface0 tile behind it was a
            second shape competing with the chevron for the same 20px, and the
            green mount pip on its corner was a third. */}
        <div className="ml-1 mr-1.5 shrink-0">
          {icon ? (
            <img
              src={`data:image/png;base64,${icon}`}
              alt=""
              aria-hidden="true"
              className="h-4 w-4 rounded-[3px] object-cover"
            />
          ) : (
            <Icon
              className={cn(
                'h-3.5 w-3.5 transition-colors duration-token',
                selected ? 'text-primary' : 'text-overlay0 group-hover:text-subtext0'
              )}
              aria-hidden="true"
            />
          )}
        </div>

        <span className={cn('min-w-0 flex-1 truncate text-fs-sm', isGroup && 'tracking-[0.01em]')}>
          {node.name}
        </span>

        {isPinned(node.fullPath) && (
          <Pin className="ml-1 h-2.5 w-2.5 shrink-0 text-warning/80" aria-label="Pinned" />
        )}

        {/* The size and the kebab share one right-hand slot: the metric is
            ambient until you reach for the row, then it hands the space over. */}
        <span className="relative ml-1.5 flex h-5 w-[62px] shrink-0 items-center justify-end">
          <span className="metric text-[0.68rem] text-overlay0 transition-opacity duration-token group-hover:opacity-0">
            {formatBytes(node.used)}
          </span>
          <button
            type="button"
            aria-label={`Actions for ${node.name}`}
            onClick={(event) => {
              event.stopPropagation();
              onOpenMenu(event, node);
            }}
            className="focus-token absolute right-0 flex h-5 w-5 items-center justify-center rounded-sm text-overlay1 opacity-0 transition-opacity duration-token hover:bg-surface0 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
          >
            <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </span>
      </div>

      {hasChildren && expanded && (
        <div role="group">
          {visibleChildren.map((child) => (
            <DatasetRow
              key={child.fullPath}
              node={child}
              depth={depth + 1}
              query={query}
              onOpenMenu={onOpenMenu}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function DatasetTree() {
  const { tree, isLoading, isPinned, pinNode, unpinNode, mountNode, unmountNode, deleteNode } =
    useDatasetStore();
  const { toast } = useToast();
  const { menu, open: openMenu, close: closeMenu } = useContextMenu<DatasetNode>();

  const [query, setQuery] = useState('');
  const [createTarget, setCreateTarget] = useState<{ parentPath: string } | null>(null);
  const [renameTarget, setRenameTarget] = useState<DatasetNode | null>(null);
  const [moveTarget, setMoveTarget] = useState<DatasetNode | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DatasetNode | null>(null);
  const [unmountTarget, setUnmountTarget] = useState<DatasetNode | null>(null);
  const [iconTarget, setIconTarget] = useState<DatasetNode | null>(null);

  const normalizedQuery = query.trim().toLowerCase();

  const topLevel = useMemo(() => tree?.children ?? [], [tree]);

  // Root-level leaves are the shared global partitions (SFX, TRANSFERT); they get
  // their own section rather than sitting between the year groups.
  const { branches, globals } = useMemo(() => {
    const filtered = normalizedQuery
      ? topLevel.filter((node) => matchesQuery(node, normalizedQuery))
      : topLevel;
    return {
      branches: filtered.filter((node) => node.children.length > 0),
      globals: filtered.filter((node) => node.children.length === 0),
    };
  }, [topLevel, normalizedQuery]);

  const handleMount = useCallback(
    async (node: DatasetNode) => {
      try {
        await mountNode(node.fullPath);
        toast({ title: 'Mounted', description: `${node.name} and everything under it.` });
      } catch (error) {
        toast({
          title: 'Mount failed',
          description: error instanceof Error ? error.message : 'An error occurred',
          variant: 'destructive',
        });
      }
    },
    [mountNode, toast]
  );

  const handleUnmountConfirm = useCallback(async () => {
    if (!unmountTarget) return;
    try {
      await unmountNode(unmountTarget.fullPath);
      toast({ title: 'Unmounted', description: `${unmountTarget.name} and everything under it.` });
      setUnmountTarget(null);
    } catch (error) {
      toast({
        title: 'Unmount failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
      throw error;
    }
  }, [unmountTarget, unmountNode, toast]);

  const handleDeleteConfirm = useCallback(async () => {
    if (!deleteTarget) return;
    try {
      await deleteNode(deleteTarget.fullPath);
      toast({ title: 'Dataset deleted', description: `${deleteTarget.name} has been removed.` });
      setDeleteTarget(null);
    } catch (error) {
      toast({
        title: 'Delete failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
      throw error;
    }
  }, [deleteTarget, deleteNode, toast]);

  const handleTogglePin = useCallback(
    async (node: DatasetNode) => {
      if (isPinned(node.fullPath)) {
        await unpinNode(node.fullPath);
        toast({ title: 'Unpinned', description: `${node.name} removed from the sidebar` });
      } else {
        await pinNode(node.fullPath);
        toast({ title: 'Pinned', description: `${node.name} added to the sidebar` });
      }
    },
    [isPinned, pinNode, unpinNode, toast]
  );

  const hasMoveTargets = useCallback(
    (node: DatasetNode) => moveTargets(tree, node).length > 0,
    [tree]
  );

  const menuItems = useCallback(
    (node: DatasetNode): ContextMenuItem[] => {
      const pinned = isPinned(node.fullPath);
      // Capability-gated, not disabled-with-a-reason: a partition is the floor of
      // the hierarchy, so "create inside it" is not an action that exists.
      const canNest = canHoldDatasets(datasetDepth(node.fullPath));

      return [
        ...(canNest
          ? [
              {
                id: 'new-dataset',
                label: 'New dataset here…',
                icon: Plus,
                onSelect: () => setCreateTarget({ parentPath: node.fullPath }),
              } satisfies ContextMenuItem,
            ]
          : []),
        {
          id: 'pin',
          label: pinned ? 'Unpin' : 'Pin to sidebar',
          icon: pinned ? PinOff : Pin,
          separator: canNest,
          onSelect: () => handleTogglePin(node),
        },
        node.mounted
          ? {
              id: 'unmount',
              label: 'Unmount',
              icon: PowerOff,
              onSelect: () => setUnmountTarget(node),
            }
          : { id: 'mount', label: 'Mount', icon: Power, onSelect: () => handleMount(node) },
        {
          id: 'icon',
          label: 'Change icon…',
          icon: ImagePlus,
          disabled: !node.mounted,
          disabledWhy: 'The dataset must be mounted to write a Finder icon',
          onSelect: () => setIconTarget(node),
        },
        {
          id: 'rename',
          label: 'Rename…',
          icon: Pencil,
          separator: true,
          disabled: node.mounted,
          disabledWhy: 'Unmount the dataset before renaming it',
          onSelect: () => setRenameTarget(node),
        },
        {
          id: 'move',
          label: 'Move to…',
          icon: FolderInput,
          // Disabled-with-a-reason rather than hidden, like Rename: re-parenting
          // is an action every dataset has, it is just gated on being unmounted -
          // and on there being somewhere left to put it.
          disabled: node.mounted || !hasMoveTargets(node),
          disabledWhy: node.mounted
            ? 'Unmount the dataset before moving it'
            : 'There is nowhere else in this pool it can go',
          onSelect: () => setMoveTarget(node),
        },
        {
          id: 'delete',
          label: 'Delete…',
          icon: Trash2,
          danger: true,
          onSelect: () => setDeleteTarget(node),
        },
      ];
    },
    [isPinned, handleTogglePin, handleMount, hasMoveTargets]
  );

  if (isLoading && !tree) {
    return (
      <div className="w-72 shrink-0 space-y-sp-2 border-r border-surface0 bg-mantle p-sp-3">
        <Skeleton className="h-4 w-24 rounded-sm" />
        <Skeleton className="h-7 w-full rounded-sm" />
        <div className="space-y-sp-1 pt-sp-1">
          <Skeleton className="h-[26px] w-full rounded-sm" />
          <Skeleton className="h-[26px] w-full rounded-sm" />
          <Skeleton className="h-[26px] w-full rounded-sm" />
        </div>
      </div>
    );
  }

  const isEmpty = topLevel.length === 0;

  return (
    // The tree column is a `mantle` panel against the `base` content plane -
    // the same relationship a file pane has, so the two views read as one app.
    <div className="flex w-72 shrink-0 flex-col overflow-hidden border-r border-surface0 bg-mantle">
      <div className="space-y-sp-2 border-b border-surface0 px-[10px] py-[7px]">
        <div className="flex items-center justify-between gap-sp-2">
          <div className="min-w-0">
            <h2 className="truncate text-fs-sm font-bold">{tree?.name ?? 'Datasets'}</h2>
            <p className="metric mt-0.5 text-fs-xs text-overlay0">
              {topLevel.length} top-level dataset{topLevel.length === 1 ? '' : 's'}
            </p>
          </div>
          {tree && (
            // The same tinted `accent` treatment as the sidebar's create button
            // and the detail header's, rather than a third filled purple block.
            <Button
              variant="accent"
              size="icon"
              className="h-6 w-6 shrink-0 rounded-sm"
              aria-label="New dataset"
              onClick={() => setCreateTarget({ parentPath: tree.fullPath })}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
            </Button>
          )}
        </div>

        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            type="text"
            placeholder="Search datasets..."
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-7 rounded-md border-surface0 bg-crust pl-7 pr-7 text-fs-sm"
          />
          {query && (
            <Button
              variant="ghost"
              size="icon"
              className="absolute right-1 top-1/2 h-5 w-5 -translate-y-1/2 rounded-sm"
              aria-label="Clear search"
              onClick={() => setQuery('')}
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>

      <div
        className="hide-scrollbar flex-1 overflow-y-auto py-sp-1"
        role="tree"
        aria-label="Datasets"
      >
        {isEmpty ? (
          <div className="flex flex-col items-center justify-center px-sp-3 py-sp-5 text-center">
            <div className="mb-sp-3 flex h-10 w-10 items-center justify-center rounded-md bg-muted">
              <FolderKanban className="h-5 w-5 text-muted-foreground/50" aria-hidden="true" />
            </div>
            <p className="text-fs-sm font-medium">No datasets</p>
            <p className="mt-sp-1 max-w-[200px] text-fs-xs text-muted-foreground">
              Create a year group, a project, or a shared global partition to get started.
            </p>
          </div>
        ) : branches.length === 0 && globals.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-sp-5 text-center">
            <Search className="mb-sp-2 h-6 w-6 text-muted-foreground/40" aria-hidden="true" />
            <p className="text-fs-sm font-medium">No matches</p>
            <p className="mt-sp-1 text-fs-xs text-muted-foreground">Nothing matches "{query}"</p>
          </div>
        ) : (
          <>
            {branches.map((node) => (
              <DatasetRow
                key={node.fullPath}
                node={node}
                depth={1}
                query={normalizedQuery}
                onOpenMenu={openMenu}
              />
            ))}

            {globals.length > 0 && (
              <>
                <p className="section-label px-sp-2 pb-sp-1 pt-sp-3">Global Partitions</p>
                {globals.map((node) => (
                  <DatasetRow
                    key={node.fullPath}
                    node={node}
                    depth={1}
                    query={normalizedQuery}
                    onOpenMenu={openMenu}
                  />
                ))}
              </>
            )}
          </>
        )}
      </div>

      {menu && (
        <ContextMenu anchor={menu.anchor} items={menuItems(menu.target)} onClose={closeMenu} />
      )}

      {createTarget && (
        <CreateDatasetDialog
          open
          onOpenChange={(open) => !open && setCreateTarget(null)}
          defaultParentPath={createTarget.parentPath}
        />
      )}

      {renameTarget && (
        <RenameDatasetDialog
          open
          onOpenChange={(open) => !open && setRenameTarget(null)}
          node={renameTarget}
        />
      )}

      {moveTarget && (
        <MoveDatasetDialog
          open
          onOpenChange={(open) => !open && setMoveTarget(null)}
          node={moveTarget}
        />
      )}

      {iconTarget && (
        <IconPickerDialog
          open
          onOpenChange={(open) => !open && setIconTarget(null)}
          datasetPath={iconTarget.fullPath}
        />
      )}

      <ConfirmDeleteDialog
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        onConfirm={handleDeleteConfirm}
        itemName={deleteTarget?.name || ''}
        itemType="dataset"
      />

      <ConfirmUnmountDialog
        open={!!unmountTarget}
        onOpenChange={(open) => !open && setUnmountTarget(null)}
        onConfirm={handleUnmountConfirm}
        itemName={unmountTarget?.name || ''}
        itemType="dataset"
      />
    </div>
  );
}
