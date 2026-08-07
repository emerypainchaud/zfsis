import { useState, useEffect, type CSSProperties, type ReactNode } from 'react';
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
import { AlertTriangle, Loader2 } from 'lucide-react';

interface ConfirmDeleteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
  itemName: string;
  /** What is being deleted, for the copy: `dataset`, `folder`, `2 items`, ... */
  itemType?: string;
  /**
   * Word the user has to type to arm the action. Defaults to the item name, which is
   * what a dataset delete asks for; a pool-wide action (emptying the trash) asks for a
   * fixed word instead, since it has no single name to repeat.
   */
  confirmWord?: string;
  title?: string;
  description?: string;
  /** Replaces the default destructive warning. */
  warning?: ReactNode;
  /** Extra content above the type-to-confirm field (e.g. a size breakdown). */
  details?: ReactNode;
  confirmLabel?: string;
  busyLabel?: string;
}

export function ConfirmDeleteDialog({
  open,
  onOpenChange,
  onConfirm,
  itemName,
  itemType = 'dataset',
  confirmWord,
  title,
  description,
  warning,
  details,
  confirmLabel,
  busyLabel,
}: ConfirmDeleteDialogProps) {
  const [confirmText, setConfirmText] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);

  const requiredText = confirmWord ?? itemName;
  const isConfirmed = confirmText === requiredText;

  useEffect(() => {
    if (!open) {
      setConfirmText('');
      setIsDeleting(false);
    }
  }, [open]);

  const handleConfirm = async () => {
    if (!isConfirmed) return;
    setIsDeleting(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch {
      setIsDeleting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* The 3px lid along the dialog's top edge goes red: pigeon's
          `.modal.accent-red`, which announces the class of action before
          anyone has read the title. */}
      <DialogContent style={{ '--modal-accent': 'hsl(var(--destructive))' } as CSSProperties}>
        <DialogHeader>
          <DialogTitle className="text-destructive">{title ?? `Delete ${itemType}?`}</DialogTitle>
          <DialogDescription>
            {description ??
              `This action cannot be undone. This will permanently delete the ${itemType} and all its data.`}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-sp-3">
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertDescription>
              {warning ?? (
                <>Everything nested under it is deleted too, and none of it is recoverable.</>
              )}
            </AlertDescription>
          </Alert>

          {details}

          {/* Type-to-acknowledge — pigeon's `.ack-row`: the label and the
              field share a recessed surface0 well, so the gesture reads as one
              object rather than as a stray text box at the foot of the dialog.
              The required word is a `<code>` chip on the `base` plane in the
              same monospace face as the field, so a lookalike character (l/1,
              O/0) is visibly the same glyph in both places - the check is
              exact-match, so the user must be able to *see* what exact means. */}
          <div className="flex flex-col gap-sp-1 rounded-sm bg-surface0 px-sp-3 py-sp-2">
            <Label htmlFor="confirm-name" className="text-fs-sm font-normal text-subtext0">
              Type{' '}
              <code className="rounded-[4px] bg-base px-1.5 py-px font-mono text-[0.85em] font-semibold text-foreground">
                {requiredText}
              </code>{' '}
              to confirm
            </Label>
            <Input
              id="confirm-name"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder={requiredText}
              className="h-8 rounded-sm border-surface2 bg-base font-mono text-fs-sm"
              autoComplete="off"
              autoFocus
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isDeleting}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={handleConfirm}
            disabled={!isConfirmed || isDeleting}
          >
            {isDeleting ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                {busyLabel ?? 'Deleting...'}
              </>
            ) : (
              confirmLabel ?? 'Delete'
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
