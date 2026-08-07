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
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Loader2, Zap } from 'lucide-react';
import { formatBytes, type CloneCapability, type ConflictPolicy } from '@/lib/types';

export interface PendingTransfer {
  sources: string[];
  destDir: string;
  /** Total size of the sources, when it is known cheaply (from the pane rows). */
  bytes: number;
  /** Whether every source already lives in the destination's dataset. */
  sameDataset: boolean;
}

interface TransferConfirmDialogProps {
  transfer: PendingTransfer | null;
  capability: CloneCapability | null;
  onCancel: () => void;
  onConfirm: (policy: ConflictPolicy) => Promise<void>;
}

const POLICY_LABEL: Record<ConflictPolicy, string> = {
  renameSuffix: 'Keep both (rename the incoming file)',
  skip: 'Skip files that already exist',
  overwrite: 'Replace files that already exist',
  fail: 'Stop on the first conflict',
};

/**
 * Confirm a move, and say honestly what it is going to cost.
 *
 * The tier line is the whole point: a same-dataset move is a rename, a
 * cross-dataset move on a block-cloning pool is instant, and everything else
 * copies every byte. Getting this wrong in the optimistic direction is what
 * makes someone start a "quick" move of 40 TB before going home.
 */
export function TransferConfirmDialog({
  transfer,
  capability,
  onCancel,
  onConfirm,
}: TransferConfirmDialogProps) {
  const [policy, setPolicy] = useState<ConflictPolicy>('renameSuffix');
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    if (transfer) {
      setPolicy('renameSuffix');
      setIsBusy(false);
    }
  }, [transfer]);

  if (!transfer) return null;

  const instant = transfer.sameDataset || capability?.supported === true;
  // Copy is the NORMAL mechanics of a cross-dataset move on macOS (the kernel
  // forbids cross-mount clones), so it is described as what happens, never as a
  // refusal or degradation. Instant is the pleasant exception, not the baseline.
  const tierText = transfer.sameDataset
    ? 'Instant move (same dataset - a rename)'
    : capability?.supported
      ? 'Instant move (block clone)'
      : transfer.bytes > 0
        ? `${formatBytes(transfer.bytes)} copied, then the source is removed`
        : 'Copied, then the source is removed';

  const handleConfirm = async () => {
    setIsBusy(true);
    try {
      await onConfirm(policy);
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            Move {transfer.sources.length} item{transfer.sources.length === 1 ? '' : 's'}?
          </DialogTitle>
          <DialogDescription className="break-all">Into {transfer.destDir}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div
            className={
              instant
                ? 'chip tint-success w-full justify-start gap-sp-2 rounded-md px-sp-3 py-1.5 text-fs-sm'
                : 'flex w-full items-center gap-sp-2 rounded-md border bg-muted px-sp-3 py-1.5 text-fs-sm'
            }
          >
            <Zap className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{tierText}</span>
          </div>

          <div className="space-y-2">
            <Label htmlFor="conflict-policy">If a file already exists</Label>
            <Select value={policy} onValueChange={(value) => setPolicy(value as ConflictPolicy)}>
              <SelectTrigger id="conflict-policy">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(POLICY_LABEL) as ConflictPolicy[]).map((key) => (
                  <SelectItem key={key} value={key}>
                    {POLICY_LABEL[key]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Every rename and every skip is counted and shown in the job summary.
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onCancel} disabled={isBusy}>
            Cancel
          </Button>
          <Button onClick={handleConfirm} disabled={isBusy}>
            {isBusy ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                Starting…
              </>
            ) : (
              'Move'
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
