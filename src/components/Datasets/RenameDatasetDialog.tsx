import { useEffect, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AlertTriangle, ArrowRight, Loader2, Pencil } from 'lucide-react';
import { useDatasetStore } from '@/stores/datasetStore';
import { useToast } from '@/hooks/use-toast';
import { validateDatasetName } from '@/lib/utils';
import { datasetBreadcrumb, type DatasetNode } from '@/lib/types';

interface RenameDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  node: DatasetNode;
}

/**
 * Rename any dataset, at any depth.
 *
 * The two-step confirm is kept from the project-only version: a rename moves
 * every descendant's path with it, and the store's cascade repoints pins, icons
 * and mount state - worth showing before, not explaining after.
 */
export function RenameDatasetDialog({ open, onOpenChange, node }: RenameDatasetDialogProps) {
  const [newName, setNewName] = useState(node.name);
  const [isRenaming, setIsRenaming] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const { renameNode } = useDatasetStore();
  const { toast } = useToast();

  useEffect(() => {
    if (open) {
      setNewName(node.name);
      setIsRenaming(false);
      setShowConfirm(false);
    }
  }, [open, node.name]);

  // Validated on the trimmed value, and the trimmed value is what is sent: the
  // dialog now checks only what is universally true (see `validateDatasetName`)
  // and lets the pool's own error be the authority for the rest, so it must not
  // be the thing that introduces a stray space into the name.
  const trimmed = newName.trim();
  const isValid =
    trimmed.length > 0 && trimmed !== node.name && validateDatasetName(trimmed).valid;
  const descendants = countDescendants(node);

  const handleRename = async () => {
    if (!isValid || node.mounted) return;

    setIsRenaming(true);
    try {
      await renameNode(node.fullPath, trimmed);
      toast({
        title: 'Dataset renamed',
        description: `"${node.name}" is now "${trimmed}"`,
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{showConfirm ? 'Confirm rename' : 'Rename dataset'}</DialogTitle>
          <DialogDescription>
            {showConfirm
              ? 'Check the new name before it is applied.'
              : `Enter a new name for ${datasetBreadcrumb(node.fullPath) || node.name}`}
          </DialogDescription>
        </DialogHeader>

        {!showConfirm ? (
          <div className="space-y-4 py-4">
            {node.mounted && (
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertDescription>
                  The dataset must be unmounted before it can be renamed.
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-2">
              <Label htmlFor="new-dataset-name">New name</Label>
              <Input
                id="new-dataset-name"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="Enter new name"
                disabled={node.mounted || isRenaming}
                autoFocus
              />
              {/* What the dialog itself enforces, and nothing more: the pool is
                  the authority on the rest and says so in its own words when it
                  refuses. A hint that lists rules this dialog does not check is
                  how the two drifted apart in the first place. */}
              <p className="text-xs text-muted-foreground">
                Letters, numbers, hyphens, underscores and periods. No slashes, and it cannot
                start with a hyphen.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-4 py-4">
            <div className="p-4 rounded-lg bg-secondary/50 space-y-3">
              <div className="flex items-center gap-3 justify-center">
                <div className="px-3 py-2 rounded-md bg-background border font-mono text-sm">
                  {node.name}
                </div>
                <ArrowRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                <div className="px-3 py-2 rounded-md bg-primary/10 border border-primary/20 font-mono text-sm text-primary font-medium">
                  {trimmed}
                </div>
              </div>
            </div>

            <Alert>
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>
                {descendants > 0 ? (
                  <>
                    The paths of {descendants} nested dataset{descendants === 1 ? '' : 's'} change
                    with it. Pins, icons and saved mount state follow automatically; anything
                    outside this app that refers to the old path will not.
                  </>
                ) : (
                  <>
                    Anything outside this app that refers to the old path will not follow the
                    rename.
                  </>
                )}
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
              <Button onClick={() => setShowConfirm(true)} disabled={!isValid || node.mounted}>
                <Pencil className="h-4 w-4 mr-2" aria-hidden="true" />
                Continue
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => setShowConfirm(false)} disabled={isRenaming}>
                Back
              </Button>
              <Button onClick={handleRename} disabled={isRenaming}>
                {isRenaming ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                    Renaming...
                  </>
                ) : (
                  'Confirm rename'
                )}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function countDescendants(node: DatasetNode): number {
  return node.children.reduce((total, child) => total + 1 + countDescendants(child), 0);
}
