import { useState, useEffect } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AlertTriangle, Loader2, Pencil, ArrowRight } from 'lucide-react';
import { useProjectStore } from '@/stores/projectStore';
import { useToast } from '@/hooks/use-toast';
import * as api from '@/lib/tauri';
import { validateDatasetName } from '@/lib/utils';

interface RenameDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  itemPath: string;
  currentName: string;
  itemType: 'project' | 'partition';
  projectPath?: string; // Only needed for partitions
  isMounted: boolean;
}

export function RenameDialog({
  open,
  onOpenChange,
  itemPath,
  currentName,
  itemType,
  projectPath,
  isMounted,
}: RenameDialogProps) {
  const [newName, setNewName] = useState(currentName);
  const [isRenaming, setIsRenaming] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const { loadPartitions, loadProjects, selectProject, loadAllMountStatus } = useProjectStore();
  const { toast } = useToast();

  useEffect(() => {
    if (open) {
      setNewName(currentName);
      setIsRenaming(false);
      setShowConfirm(false);
    }
  }, [open, currentName]);

  const isValid = newName.trim().length > 0 && newName !== currentName && validateDatasetName(newName).valid;

  const handleProceed = () => {
    if (!isValid || isMounted) return;
    setShowConfirm(true);
  };

  const handleRename = async () => {
    if (!isValid || isMounted) return;

    setIsRenaming(true);
    try {
      await api.renameDataset(itemPath, newName);

      if (itemType === 'project') {
        // Update database tables with new project path
        const poolName = itemPath.split('/')[0];
        const newPath = `${poolName}/${newName}`;
        await api.updateProjectPath(itemPath, newPath);
        // Refresh tray menu with updated project name
        await api.refreshTray();
        // Reload projects list
        await loadProjects(poolName);
        // Refresh mount status with new paths
        await loadAllMountStatus();
        // Clear selection since the project path changed
        selectProject(null);
      } else if (projectPath) {
        await loadPartitions(projectPath);
        // Refresh mount status after partition rename
        await loadAllMountStatus();
      }

      toast({
        title: `${itemType === 'project' ? 'Project' : 'Partition'} renamed`,
        description: `"${currentName}" has been renamed to "${newName}"`,
      });

      onOpenChange(false);
    } catch (error) {
      toast({
        title: 'Rename failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
      setIsRenaming(false);
    }
  };

  const handleBack = () => {
    setShowConfirm(false);
  };

  const itemLabel = itemType === 'project' ? 'Project' : 'Partition';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{showConfirm ? 'Confirm Rename' : `Rename ${itemLabel}`}</DialogTitle>
          <DialogDescription>
            {showConfirm
              ? `Are you sure you want to rename this ${itemType}?`
              : `Enter a new name for "${currentName}"`}
          </DialogDescription>
        </DialogHeader>

        {!showConfirm ? (
          // Step 1: Enter new name
          <div className="space-y-4 py-4">
            {isMounted && (
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertDescription>
                  The {itemType} must be unmounted to rename it.
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-2">
              <Label htmlFor="new-name">New Name</Label>
              <Input
                id="new-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Enter new name"
                disabled={isMounted || isRenaming}
                autoFocus
              />
              <p className="text-xs text-muted-foreground">
                Only letters, numbers, hyphens, underscores, and periods allowed.
              </p>
            </div>
          </div>
        ) : (
          // Step 2: Confirm the rename
          <div className="space-y-4 py-4">
            <div className="p-4 rounded-lg bg-secondary/50 space-y-3">
              <p className="text-sm text-muted-foreground">This {itemType} will be renamed:</p>
              <div className="flex items-center gap-3 justify-center">
                <div className="px-3 py-2 rounded-md bg-background border font-mono text-sm">
                  {currentName}
                </div>
                <ArrowRight className="h-4 w-4 text-muted-foreground" />
                <div className="px-3 py-2 rounded-md bg-primary/10 border border-primary/20 font-mono text-sm text-primary font-medium">
                  {newName}
                </div>
              </div>
            </div>

            <Alert>
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>
                {itemType === 'project'
                  ? 'This will also update the paths for all partitions within this project.'
                  : 'Make sure no applications are referencing this partition by its current name.'}
              </AlertDescription>
            </Alert>
          </div>
        )}

        <DialogFooter>
          {!showConfirm ? (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button
                onClick={handleProceed}
                disabled={!isValid || isMounted}
              >
                <Pencil className="h-4 w-4 mr-2" />
                Continue
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={handleBack} disabled={isRenaming}>
                Back
              </Button>
              <Button
                onClick={handleRename}
                disabled={isRenaming}
              >
                {isRenaming ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    Renaming...
                  </>
                ) : (
                  'Confirm Rename'
                )}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
