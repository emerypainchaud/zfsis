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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AlertTriangle } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useDatasetStore } from '@/stores/datasetStore';
import { useToast } from '@/hooks/use-toast';
import { validateDatasetName } from '@/lib/utils';
import { datasetLocations, nodeRoleLabel, type DatasetLocation, type NodeRole } from '@/lib/types';

/**
 * The one create dialog for every level of the hierarchy.
 *
 * A year group, a project, a partition and a root-level global partition are the
 * same `zfs create`; what differs is *where* it lands, so the dialog asks that
 * question explicitly instead of inheriting an implicit parent from whichever
 * button was pressed. The valid parents come from {@link datasetLocations}, which
 * already excludes partitions and anything at the floor of the hierarchy - so the
 * picker cannot offer a location the backend would refuse.
 */
interface CreateDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Location to preselect - the context the dialog was opened from. Falls back
   * to the pool root when it is missing or no longer a valid parent.
   */
  defaultParentPath?: string;
  /**
   * At the pool root only, which of the two root-level wordings to start on.
   * Ignored elsewhere: every other depth has exactly one answer.
   */
  defaultRootKind?: 'group' | 'globalPartition';
}

const COPY: Record<NodeRole, { label: string; placeholder: string; hint: string }> = {
  group: {
    label: 'Group name',
    placeholder: '2026',
    hint: 'A group is a plain dataset used to organise projects, typically by year.',
  },
  project: {
    label: 'Project name',
    placeholder: 'HEATED_RIVALRY',
    hint: 'A project holds partitions - the storage areas an editor mounts.',
  },
  partition: {
    label: 'Partition name',
    placeholder: 'HR_media',
    hint: 'A partition is a separate storage area inside a project. It is the deepest level - partitions do not nest.',
  },
  globalPartition: {
    label: 'Name',
    placeholder: 'SFX',
    hint: 'A global partition sits at the root of the pool and is shared across projects.',
  },
};

/** How a location reads in the picker. The pool root says so out loud. */
function locationLabel(location: DatasetLocation): string {
  return location.depth === 0 ? `${location.name} (pool root)` : location.breadcrumb;
}

export function CreateDatasetDialog({
  open,
  onOpenChange,
  defaultParentPath,
  defaultRootKind = 'group',
}: CreateDatasetDialogProps) {
  const { tree, createDataset, selectNode } = useDatasetStore();
  const { toast } = useToast();

  const [name, setName] = useState('');
  const [parentPath, setParentPath] = useState('');
  const [rootKind, setRootKind] = useState<'group' | 'globalPartition'>(defaultRootKind);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const locations = useMemo(() => datasetLocations(tree), [tree]);
  const fallbackPath = locations[0]?.path ?? '';

  // Reset on each open rather than on mount: the dialog is kept mounted by some
  // callers, and a stale name from the previous creation is a real hazard here.
  useEffect(() => {
    if (!open) return;
    const preselect = locations.find((l) => l.path === defaultParentPath);
    setParentPath(preselect?.path ?? fallbackPath);
    setRootKind(defaultRootKind);
    setName('');
    setIsSubmitting(false);
  }, [open, defaultParentPath, defaultRootKind, locations, fallbackPath]);

  const location = locations.find((l) => l.path === parentPath) ?? locations[0];

  // Only the root is ambiguous - a root-level dataset becomes a year group or a
  // shared global partition purely by how it is used, and both are one command.
  const atRoot = location?.depth === 0;
  const role: NodeRole = atRoot ? rootKind : (location?.childRole ?? 'partition');
  const copy = COPY[role];

  const trimmed = name.trim();
  const validation = trimmed ? validateDatasetName(trimmed) : null;
  const nameError = validation && !validation.valid ? validation.error : null;
  const parentMounted = location?.mounted ?? false;
  const canSubmit = !!location && !!trimmed && !nameError && parentMounted && !isSubmitting;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit || !location) return;

    setIsSubmitting(true);
    try {
      const node = await createDataset(location.path, trimmed);
      selectNode(node.fullPath);
      toast({
        title: `${nodeRoleLabel(role)} created`,
        description: `${trimmed} is ready to use.`,
      });
      onOpenChange(false);
    } catch (error) {
      toast({
        title: 'Could not create the dataset',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>New Dataset</DialogTitle>
            <DialogDescription>
              Pick where it goes - the level follows from the location.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-sp-4 py-sp-4">
            <div>
              <Label htmlFor="dataset-location">Location</Label>
              <Select value={parentPath} onValueChange={setParentPath}>
                <SelectTrigger id="dataset-location" className="mt-2">
                  <SelectValue placeholder="Choose a location" />
                </SelectTrigger>
                <SelectContent>
                  {locations.map((candidate) => (
                    <SelectItem
                      key={candidate.path}
                      value={candidate.path}
                      // Indent by depth so the picker reads as the tree it is,
                      // on top of the check indicator's own 28px gutter.
                      style={{ paddingLeft: 28 + candidate.depth * 14 }}
                    >
                      {locationLabel(candidate)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              {/* What the chosen location makes. At the root the two wordings
                  are a real choice; everywhere else it is simply reported. */}
              <div className="mt-2 flex flex-wrap items-center gap-sp-2 text-fs-xs text-muted-foreground">
                <span>Creating:</span>
                {atRoot ? (
                  <>
                    <button
                      type="button"
                      className={cn('chip-select !py-0.5 !text-fs-xs', rootKind === 'group' && 'selected')}
                      aria-pressed={rootKind === 'group'}
                      onClick={() => setRootKind('group')}
                    >
                      Year group
                    </button>
                    <button
                      type="button"
                      className={cn(
                        'chip-select !py-0.5 !text-fs-xs',
                        rootKind === 'globalPartition' && 'selected'
                      )}
                      aria-pressed={rootKind === 'globalPartition'}
                      onClick={() => setRootKind('globalPartition')}
                    >
                      Global partition
                    </button>
                  </>
                ) : (
                  <span className="chip tint-primary">{nodeRoleLabel(role)}</span>
                )}
              </div>
            </div>

            {!parentMounted && (
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertDescription>
                  {location?.name ?? 'The parent dataset'} must be mounted first - a dataset created
                  under an unmounted parent has nowhere to put its files.
                </AlertDescription>
              </Alert>
            )}

            <div>
              <Label htmlFor="dataset-name">{copy.label}</Label>
              <Input
                id="dataset-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={copy.placeholder}
                className="mt-2"
                autoFocus
                disabled={!parentMounted}
                aria-invalid={!!nameError}
                aria-describedby="dataset-preview"
              />

              {/* The exact path that will exist, so "where" is never a guess. */}
              <p
                id="dataset-preview"
                className="metric mt-2 truncate text-fs-xs text-overlay0"
                title={`${location?.path ?? ''}/${trimmed || copy.placeholder}`}
              >
                {location?.path ?? ''}/
                <span className={cn(trimmed ? 'text-primary' : 'text-overlay0')}>
                  {trimmed || copy.placeholder}
                </span>
              </p>

              {nameError ? (
                <p className="mt-2 text-fs-xs text-destructive">{nameError}</p>
              ) : (
                <p className="mt-2 text-fs-xs text-muted-foreground">{copy.hint}</p>
              )}
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {isSubmitting ? 'Creating...' : 'Create'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
