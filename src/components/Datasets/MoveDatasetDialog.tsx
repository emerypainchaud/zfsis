import { useEffect, useMemo, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AlertTriangle, FolderInput, Loader2 } from 'lucide-react';
import { useDatasetStore } from '@/stores/datasetStore';
import { useToast } from '@/hooks/use-toast';
import {
  datasetBreadcrumb,
  deriveNodeRole,
  moveTargets,
  nodeRoleLabel,
  type DatasetLocation,
  type DatasetNode,
} from '@/lib/types';

interface MoveDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  node: DatasetNode;
}

/** How a destination reads in the picker. The pool root says so out loud. */
function locationLabel(location: DatasetLocation): string {
  return location.depth === 0 ? `${location.name} (pool root)` : location.breadcrumb;
}

/**
 * Re-parent a dataset: same name, new place in the hierarchy.
 *
 * The sibling of {@link RenameDatasetDialog} - one `zfs rename` under the hood,
 * with the same unmounted-only policy - except that what changes is the parent
 * rather than the leaf. The destinations come from {@link moveTargets}, which
 * already drops the node's own subtree, the parent it is already in, and any
 * parent its descendants would not fit under, so the picker cannot offer a move
 * the backend would refuse.
 */
export function MoveDatasetDialog({ open, onOpenChange, node }: MoveDatasetDialogProps) {
  const { tree, moveNode } = useDatasetStore();
  const { toast } = useToast();

  const [parentPath, setParentPath] = useState('');
  const [isMoving, setIsMoving] = useState(false);

  const targets = useMemo(() => moveTargets(tree, node), [tree, node]);
  const fallbackPath = targets[0]?.path ?? '';

  // Reset on each open: the dialog is kept mounted by some callers, and a
  // destination left over from the previous move is a real hazard here.
  useEffect(() => {
    if (!open) return;
    setParentPath(fallbackPath);
    setIsMoving(false);
  }, [open, fallbackPath]);

  const destination = targets.find((target) => target.path === parentPath) ?? null;
  const newPath = destination ? `${destination.path}/${node.name}` : '';
  // What it becomes where it lands, by the same derivation the rest of the app
  // uses - a childless partition moved onto the pool root reads back as a global
  // partition, and that is precisely the point of allowing the move.
  const newRole = destination ? deriveNodeRole(node, destination.depth + 1) : null;

  const canSubmit = !!destination && !node.mounted && !isMoving;

  const handleMove = async () => {
    if (!canSubmit || !destination) return;

    setIsMoving(true);
    try {
      await moveNode(node.fullPath, destination.path);
      toast({
        title: 'Dataset moved',
        description: `${node.name} now lives at ${newPath}`,
      });
      onOpenChange(false);
    } catch (error) {
      toast({
        title: 'Move failed',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
      setIsMoving(false);
    }
  };

  const descendants = countDescendants(node);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Move dataset</DialogTitle>
          <DialogDescription>
            Pick a new parent. The name stays the same - only where it sits changes.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-sp-4 py-sp-4">
          {/* What is being moved, said once and plainly: the tree row that
              opened this dialog is behind a modal by now. */}
          <div className="rounded-[10px] border border-surface0 bg-mantle p-sp-3">
            <p className="text-fs-sm font-medium">{node.name}</p>
            <p className="metric mt-0.5 truncate text-fs-xs text-overlay0">
              {datasetBreadcrumb(node.fullPath) || node.fullPath}
            </p>
          </div>

          {node.mounted && (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>
                The dataset must be unmounted before it can be moved.
              </AlertDescription>
            </Alert>
          )}

          {targets.length === 0 ? (
            <Alert>
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>
                There is nowhere else in this pool {node.name} can go - every other parent
                would either be inside it or leave its nested datasets too deep.
              </AlertDescription>
            </Alert>
          ) : (
            <div>
              <Label htmlFor="move-destination">Destination</Label>
              <Select value={parentPath} onValueChange={setParentPath} disabled={node.mounted}>
                <SelectTrigger id="move-destination" className="mt-2">
                  <SelectValue placeholder="Choose a destination" />
                </SelectTrigger>
                <SelectContent>
                  {targets.map((target) => (
                    <SelectItem
                      key={target.path}
                      value={target.path}
                      // Indent by depth so the picker reads as the tree it is,
                      // on top of the check indicator's own 28px gutter.
                      style={{ paddingLeft: 28 + target.depth * 14 }}
                    >
                      {locationLabel(target)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              {/* The exact path that will exist, so "where" is never a guess. */}
              <p className="metric mt-2 truncate text-fs-xs text-overlay0" title={newPath}>
                {destination?.path ?? ''}/
                <span className="text-primary">{node.name}</span>
              </p>

              {newRole && (
                <div className="mt-2 flex flex-wrap items-center gap-sp-2 text-fs-xs text-muted-foreground">
                  <span>Becomes:</span>
                  <span className="chip tint-primary">{nodeRoleLabel(newRole)}</span>
                </div>
              )}
            </div>
          )}

          {descendants > 0 && (
            <Alert>
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>
                {descendants} nested dataset{descendants === 1 ? '' : 's'} move
                {descendants === 1 ? 's' : ''} with it. Pins, icons and saved mount state follow
                automatically; anything outside this app that refers to the old path will not.
              </AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isMoving}>
            Cancel
          </Button>
          <Button onClick={handleMove} disabled={!canSubmit}>
            {isMoving ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                Moving...
              </>
            ) : (
              <>
                <FolderInput className="h-4 w-4 mr-2" aria-hidden="true" />
                Move
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function countDescendants(node: DatasetNode): number {
  return (node.children ?? []).reduce((total, child) => total + 1 + countDescendants(child), 0);
}
