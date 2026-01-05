import { useState, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { FolderOpen, Plus, HardDrive } from 'lucide-react';
import { useProjectStore } from '@/stores/projectStore';
import { CreatePartitionDialog } from '@/components/Partitions/CreatePartitionDialog';
import { RenameDialog } from '@/components/Projects/RenameDialog';
import { ConfirmDeleteDialog } from '@/components/ui/confirm-delete-dialog';
import { ConfirmUnmountDialog } from '@/components/ui/confirm-unmount-dialog';
import { ProjectDetailHeader } from './ProjectDetailHeader';
import { PartitionCard } from './PartitionCard';
import { useToast } from '@/hooks/use-toast';
import { parseDatasetPath } from '@/lib/types';
import * as api from '@/lib/tauri';

type TargetItem = { type: 'project' | 'partition'; path: string; name: string };

export function ProjectDetail() {
  const [showCreatePartition, setShowCreatePartition] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<TargetItem | null>(null);
  const [unmountTarget, setUnmountTarget] = useState<TargetItem | null>(null);
  const [renameTarget, setRenameTarget] = useState<TargetItem | null>(null);
  const [isLoading, setIsLoading] = useState<string | null>(null);
  const { toast } = useToast();

  const {
    selectedProject,
    partitions,
    deleteProject,
    deletePartition,
    loadPartitions,
    isPinned,
    pinProject,
    unpinProject,
    getProjectIcon,
    isMounted
  } = useProjectStore();

  const projectMounted = selectedProject ? isMounted(selectedProject.fullPath) : false;

  if (!selectedProject) {
    return (
      <div className="flex-1 flex items-center justify-center bg-background/50">
        <div className="text-center">
          <div className="w-16 h-16 rounded-2xl bg-muted/50 flex items-center justify-center mx-auto mb-4">
            <FolderOpen className="h-8 w-8 text-muted-foreground/40" />
          </div>
          <p className="text-sm text-muted-foreground">Select a project to view details</p>
        </div>
      </div>
    );
  }

  const pinned = isPinned(selectedProject.fullPath);
  const icon = getProjectIcon(selectedProject.fullPath);

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return;
    try {
      if (deleteTarget.type === 'project') {
        await deleteProject(deleteTarget.path);
        toast({ title: 'Project deleted', description: `${deleteTarget.name} has been removed.` });
      } else {
        await deletePartition(deleteTarget.path);
        toast({ title: 'Partition deleted', description: `${deleteTarget.name} has been removed.` });
      }
      setDeleteTarget(null);
    } catch (error) {
      toast({
        title: 'Delete failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
      throw error;
    }
  }, [deleteTarget, deleteProject, deletePartition, toast]);

  const copyPath = useCallback((path: string) => {
    navigator.clipboard.writeText(path);
    toast({ title: 'Copied', description: 'Path copied to clipboard' });
  }, [toast]);

  const handleMountProject = useCallback(async () => {
    if (!selectedProject) return;
    const parsed = parseDatasetPath(selectedProject.fullPath);
    if (!parsed) {
      toast({ title: 'Mount failed', description: 'Invalid project path format', variant: 'destructive' });
      return;
    }
    setIsLoading('mount-project');
    try {
      await api.mountProjectRecursive(parsed.pool, parsed.project);
      // Track mount state for project and all partitions
      await api.setMountState(selectedProject.fullPath, parsed.pool, true);
      for (const partition of partitions) {
        await api.setMountState(partition.fullPath, parsed.pool, true);
      }
      toast({ title: 'Project mounted', description: `${selectedProject.name} and all partitions mounted.` });
      loadPartitions(selectedProject.fullPath);
    } catch (error) {
      toast({
        title: 'Mount failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
    } finally {
      setIsLoading(null);
    }
  }, [selectedProject, partitions, toast, loadPartitions]);

  const handleUnmountProject = useCallback(async () => {
    if (!selectedProject) return;
    const parsed = parseDatasetPath(selectedProject.fullPath);
    if (!parsed) {
      toast({ title: 'Unmount failed', description: 'Invalid project path format', variant: 'destructive' });
      return;
    }
    try {
      await api.unmountProjectRecursive(parsed.pool, parsed.project);
      // Track unmount state for project and all partitions
      await api.setMountState(selectedProject.fullPath, parsed.pool, false);
      for (const partition of partitions) {
        await api.setMountState(partition.fullPath, parsed.pool, false);
      }
      toast({ title: 'Project unmounted', description: `${selectedProject.name} and all partitions unmounted.` });
      loadPartitions(selectedProject.fullPath);
      setUnmountTarget(null);
    } catch (error) {
      toast({
        title: 'Unmount failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
      throw error;
    }
  }, [selectedProject, partitions, toast, loadPartitions]);

  const handleReapplyProjectPermissions = useCallback(async () => {
    if (!selectedProject) return;
    const parsed = parseDatasetPath(selectedProject.fullPath);
    if (!parsed) {
      toast({ title: 'Permissions failed', description: 'Invalid project path format', variant: 'destructive' });
      return;
    }
    setIsLoading('permissions-project');
    try {
      await api.reapplyPermissionsRecursive(parsed.pool, parsed.project);
      toast({ title: 'Permissions updated', description: `Permissions set to 777 for ${selectedProject.name} and all partitions.` });
    } catch (error) {
      toast({
        title: 'Permissions failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
    } finally {
      setIsLoading(null);
    }
  }, [selectedProject, toast]);

  const handleTogglePin = useCallback(async () => {
    if (!selectedProject) return;
    if (pinned) {
      await unpinProject(selectedProject.fullPath);
      toast({ title: 'Unpinned', description: `${selectedProject.name} removed from sidebar` });
    } else {
      await pinProject(selectedProject.fullPath);
      toast({ title: 'Pinned', description: `${selectedProject.name} added to sidebar` });
    }
  }, [selectedProject, pinned, unpinProject, pinProject, toast]);

  const handleMountPartition = useCallback(async (partitionPath: string, partitionName: string) => {
    if (!selectedProject) return;
    const parsed = parseDatasetPath(selectedProject.fullPath);
    if (!parsed) return;
    setIsLoading(`mount-${partitionPath}`);
    try {
      await api.mountDataset(partitionPath);
      // Track mount state for this partition
      await api.setMountState(partitionPath, parsed.pool, true);
      toast({ title: 'Partition mounted', description: `${partitionName} mounted.` });
      loadPartitions(selectedProject.fullPath);
    } catch (error) {
      toast({
        title: 'Mount failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
    } finally {
      setIsLoading(null);
    }
  }, [selectedProject, toast, loadPartitions]);

  const handleUnmountPartition = useCallback(async () => {
    if (!unmountTarget || unmountTarget.type !== 'partition' || !selectedProject) return;
    const parsed = parseDatasetPath(selectedProject.fullPath);
    if (!parsed) return;
    try {
      await api.unmountDataset(unmountTarget.path);
      // Track unmount state for this partition
      await api.setMountState(unmountTarget.path, parsed.pool, false);
      toast({ title: 'Partition unmounted', description: `${unmountTarget.name} unmounted.` });
      loadPartitions(selectedProject.fullPath);
      setUnmountTarget(null);
    } catch (error) {
      toast({
        title: 'Unmount failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
      throw error;
    }
  }, [unmountTarget, selectedProject, toast, loadPartitions]);

  const handleUnmount = useCallback(async () => {
    if (!unmountTarget) return;
    if (unmountTarget.type === 'project') {
      await handleUnmountProject();
    } else {
      await handleUnmountPartition();
    }
  }, [unmountTarget, handleUnmountProject, handleUnmountPartition]);

  const handleReapplyPartitionPermissions = useCallback(async (partitionPath: string, partitionName: string) => {
    setIsLoading(`permissions-${partitionPath}`);
    try {
      await api.reapplyPermissions(partitionPath);
      toast({ title: 'Permissions updated', description: `Permissions set to 777 for ${partitionName}.` });
    } catch (error) {
      toast({
        title: 'Permissions failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
    } finally {
      setIsLoading(null);
    }
  }, [toast]);

  return (
    <div className="flex-1 bg-background/50 overflow-y-auto hide-scrollbar">
      <ProjectDetailHeader
        project={selectedProject}
        icon={icon ?? null}
        pinned={pinned}
        projectMounted={projectMounted}
        isLoading={isLoading !== null}
        onCopyPath={copyPath}
        onMountAll={handleMountProject}
        onUnmountAll={() => setUnmountTarget({
          type: 'project',
          path: selectedProject.fullPath,
          name: selectedProject.name
        })}
        onRename={() => setRenameTarget({
          type: 'project',
          path: selectedProject.fullPath,
          name: selectedProject.name
        })}
        onReapplyPermissions={handleReapplyProjectPermissions}
        onTogglePin={handleTogglePin}
        onDelete={() => setDeleteTarget({
          type: 'project',
          path: selectedProject.fullPath,
          name: selectedProject.name
        })}
        onNewPartition={() => setShowCreatePartition(true)}
      />

      {/* Partitions */}
      <div className="p-6">
        <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider mb-4">Partitions</h2>

        {partitions.length === 0 ? (
          <div className="rounded-2xl border-2 border-dashed bg-card/50 py-12 text-center">
            <div className="w-14 h-14 rounded-2xl bg-muted/50 flex items-center justify-center mx-auto mb-4">
              <HardDrive className="h-7 w-7 text-muted-foreground/40" />
            </div>
            <p className="font-medium text-sm">No partitions yet</p>
            <p className="text-xs text-muted-foreground mt-1.5 max-w-[240px] mx-auto">
              Create partitions to organize your media into separate storage areas
            </p>
            <Button
              size="sm"
              className="mt-4 rounded-lg"
              onClick={() => setShowCreatePartition(true)}
            >
              <Plus className="h-4 w-4 mr-1.5" />
              Create Partition
            </Button>
          </div>
        ) : (
          <div className="space-y-2">
            {partitions.map((partition) => (
              <PartitionCard
                key={partition.fullPath}
                partition={partition}
                isLoading={isLoading !== null}
                projectMounted={projectMounted}
                onCopyPath={copyPath}
                onMount={handleMountPartition}
                onUnmount={(path, name) => setUnmountTarget({ type: 'partition', path, name })}
                onRename={(path, name) => setRenameTarget({ type: 'partition', path, name })}
                onReapplyPermissions={handleReapplyPartitionPermissions}
                onDelete={(path, name) => setDeleteTarget({ type: 'partition', path, name })}
              />
            ))}
          </div>
        )}
      </div>

      <CreatePartitionDialog
        open={showCreatePartition}
        onOpenChange={setShowCreatePartition}
      />

      <ConfirmDeleteDialog
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        onConfirm={handleDelete}
        itemName={deleteTarget?.name || ''}
        itemType={deleteTarget?.type || 'project'}
      />

      <ConfirmUnmountDialog
        open={!!unmountTarget}
        onOpenChange={(open) => !open && setUnmountTarget(null)}
        onConfirm={handleUnmount}
        itemName={unmountTarget?.name || ''}
        itemType={unmountTarget?.type || 'project'}
      />

      {renameTarget && (
        <RenameDialog
          open={!!renameTarget}
          onOpenChange={(open) => !open && setRenameTarget(null)}
          itemPath={renameTarget.path}
          currentName={renameTarget.name}
          itemType={renameTarget.type}
          projectPath={renameTarget.type === 'partition' ? selectedProject.fullPath : undefined}
          isMounted={projectMounted}
        />
      )}
    </div>
  );
}
