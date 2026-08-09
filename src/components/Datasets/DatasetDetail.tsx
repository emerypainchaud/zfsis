import { Suspense, lazy, useCallback, useMemo, useState } from 'react';
import { ConfirmDeleteDialog } from '@/components/ui/confirm-delete-dialog';
import { ConfirmUnmountDialog } from '@/components/ui/confirm-unmount-dialog';
import { FolderOpen } from 'lucide-react';
import { useDatasetStore } from '@/stores/datasetStore';
import { useToast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import {
  childRoleAtDepth,
  datasetDepth,
  deriveNodeRole,
  formatBytes,
  moveTargets,
  type DatasetNode,
  type NodeRole,
} from '@/lib/types';
import * as api from '@/lib/tauri';
import { DatasetDetailHeader } from './DatasetDetailHeader';
import { ChildDatasetCard } from './ChildDatasetCard';
import { CreateDatasetDialog } from './CreateDatasetDialog';
import { MoveDatasetDialog } from './MoveDatasetDialog';
import { RenameDatasetDialog } from './RenameDatasetDialog';
import { IconPickerDialog } from './IconPickerDialog';

// Lazy so the whole file-pane machinery stays in the Files chunk: it is only
// needed once a LEAF is selected, and the tree/detail shell must paint first.
const DatasetFileBrowser = lazy(() =>
  import('./DatasetFileBrowser').then((module) => ({ default: module.DatasetFileBrowser }))
);

interface DatasetDetailProps {
  /** Open the Data Mover rooted at this dataset. */
  onBrowseFiles: (node: DatasetNode) => void;
}

/**
 * Heading over the list of children. Only ever read for a node that HAS
 * children, so the two leaf-only roles are unreachable filler.
 */
const CHILD_SECTION: Record<NodeRole, string> = {
  group: 'Projects',
  project: 'Partitions',
  partition: 'Datasets',
  globalPartition: 'Datasets',
};

export function DatasetDetail({ onBrowseFiles }: DatasetDetailProps) {
  const {
    tree,
    getSelectedNode,
    selectNode,
    getIcon,
    isPinned,
    pinNode,
    unpinNode,
    mountNode,
    unmountNode,
    deleteNode,
  } = useDatasetStore();
  const { toast } = useToast();

  const [busy, setBusy] = useState<string | null>(null);
  const [createParent, setCreateParent] = useState<{ path: string } | null>(null);
  const [renameTarget, setRenameTarget] = useState<DatasetNode | null>(null);
  const [moveTarget, setMoveTarget] = useState<DatasetNode | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DatasetNode | null>(null);
  const [unmountTarget, setUnmountTarget] = useState<DatasetNode | null>(null);
  const [iconTarget, setIconTarget] = useState<DatasetNode | null>(null);

  const node = getSelectedNode();

  // Before the early return below: hooks cannot hide behind a conditional.
  const canMove = useMemo(() => (node ? moveTargets(tree, node).length > 0 : false), [tree, node]);

  const copyPath = useCallback(
    (path: string) => {
      navigator.clipboard.writeText(path);
      toast({ title: 'Copied', description: 'Path copied to clipboard' });
    },
    [toast]
  );

  const handleMount = useCallback(
    async (target: DatasetNode) => {
      setBusy(`mount-${target.fullPath}`);
      try {
        await mountNode(target.fullPath);
        toast({ title: 'Mounted', description: `${target.name} and everything under it.` });
      } catch (error) {
        toast({
          title: 'Mount failed',
          description: error instanceof Error ? error.message : 'An error occurred',
          variant: 'destructive',
        });
      } finally {
        setBusy(null);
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

  const handleReapplyPermissions = useCallback(
    async (target: DatasetNode) => {
      setBusy(`permissions-${target.fullPath}`);
      try {
        // Recursive even on a leaf: the command also restores the Spotlight and
        // Trash markers, which a leaf needs just as much as a project does.
        await api.reapplyPermissionsRecursive(target.fullPath);
        toast({
          title: 'Permissions updated',
          description: `777 and volume hygiene reapplied to ${target.name}.`,
        });
      } catch (error) {
        toast({
          title: 'Permissions failed',
          description: error instanceof Error ? error.message : 'An error occurred',
          variant: 'destructive',
        });
      } finally {
        setBusy(null);
      }
    },
    [toast]
  );

  const handleTogglePin = useCallback(async () => {
    if (!node) return;
    if (isPinned(node.fullPath)) {
      await unpinNode(node.fullPath);
      toast({ title: 'Unpinned', description: `${node.name} removed from the sidebar` });
    } else {
      await pinNode(node.fullPath);
      toast({ title: 'Pinned', description: `${node.name} added to the sidebar` });
    }
  }, [node, isPinned, pinNode, unpinNode, toast]);

  if (!node) {
    return (
      <div className="flex flex-1 items-center justify-center bg-base">
        <div className="text-center">
          <div className="mx-auto mb-sp-3 flex h-12 w-12 items-center justify-center rounded-md bg-mantle">
            <FolderOpen className="h-6 w-6 text-surface1" aria-hidden="true" />
          </div>
          <p className="text-fs-sm text-overlay0">Select a dataset to view details</p>
        </div>
      </div>
    );
  }

  const depth = datasetDepth(node.fullPath);
  const role = deriveNodeRole(node, depth);
  const isLeaf = node.children.length === 0;
  // The hierarchy is pool -> group -> project -> partition, and a partition is
  // the floor of it. Gate on DEPTH, not on leaf-ness: a group or a project the
  // user just made is empty too, and it still has to offer what it exists for.
  // `null` past the floor, which removes the create affordance entirely.
  const childRole = childRoleAtDepth(depth);

  return (
    // A full-height flex column, not a scrolling block: the header is fixed and
    // the section under it OWNS the rest of the window. That is what lets the
    // embedded browser fill the page instead of stopping halfway down it - the
    // `min-h-0` chain from here to the pane's scroller is the whole mechanism.
    <div className="flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden bg-base">
      <DatasetDetailHeader
        node={node}
        role={role}
        icon={getIcon(node.fullPath) ?? null}
        pinned={isPinned(node.fullPath)}
        isLoading={busy !== null}
        onCopyPath={copyPath}
        onMount={() => handleMount(node)}
        onUnmount={() => setUnmountTarget(node)}
        onRename={() => setRenameTarget(node)}
        onMove={() => setMoveTarget(node)}
        canMove={canMove}
        onReapplyPermissions={() => handleReapplyPermissions(node)}
        onTogglePin={handleTogglePin}
        onChangeIcon={() => setIconTarget(node)}
        onDelete={() => setDeleteTarget(node)}
        childRole={childRole}
        onCreateChild={() => setCreateParent({ path: node.fullPath })}
      />

      <div
        className={cn(
          'flex min-h-0 flex-1 flex-col p-sp-4',
          // A mounted leaf IS its files: the browser takes the remaining height
          // and does its own scrolling inside. Everything else is a document,
          // so the section scrolls as one.
          !(isLeaf && node.mounted) && 'hide-scrollbar overflow-y-auto'
        )}
      >
        {isLeaf ? (
          // A leaf IS its files, so the detail page shows them instead of a card
          // that offers to show them elsewhere. Keyed on the path so switching
          // datasets remounts rather than re-rooting a pane mid-navigation.
          node.mounted ? (
            <Suspense
              fallback={
                <div className="min-h-0 flex-1 rounded-lg border border-surface0 bg-mantle" />
              }
            >
              <DatasetFileBrowser
                key={node.fullPath}
                node={node}
                onOpenInFiles={() => onBrowseFiles(node)}
              />
            </Suspense>
          ) : (
            <div className="rounded-[10px] border border-surface0 bg-mantle p-sp-3">
              <p className="text-fs-sm font-medium">Not mounted</p>
              <p className="metric mt-0.5 text-fs-xs text-muted-foreground">
                {formatBytes(node.used)} used · {formatBytes(node.available)} available
              </p>
              <p className="mt-sp-2 text-fs-xs text-muted-foreground">
                This dataset is not mounted, so its folder does not exist yet. Mount it to browse or
                write files.
              </p>
            </div>
          )
        ) : (
          <>
            <h2 className="section-label mb-sp-2">{CHILD_SECTION[role]}</h2>
            <div className="space-y-sp-1">
              {node.children.map((child) => (
                <ChildDatasetCard
                  key={child.fullPath}
                  node={child}
                  depth={depth + 1}
                  isLoading={busy !== null}
                  onOpen={(target) => selectNode(target.fullPath)}
                  onCopyPath={copyPath}
                  onMount={handleMount}
                  onUnmount={setUnmountTarget}
                  onRename={setRenameTarget}
                  onReapplyPermissions={handleReapplyPermissions}
                  onDelete={setDeleteTarget}
                  onBrowseFiles={onBrowseFiles}
                />
              ))}
            </div>
          </>
        )}

        {/* No "add a nested dataset" invitation under a leaf: a partition is the
            floor of the hierarchy, and the old hedge invited exactly the nesting
            the layout forbids. Creating under a container that happens to be
            empty is the header's `New <role>` button, which is depth-gated. */}
      </div>

      {createParent && (
        <CreateDatasetDialog
          open
          onOpenChange={(open) => !open && setCreateParent(null)}
          defaultParentPath={createParent.path}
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
