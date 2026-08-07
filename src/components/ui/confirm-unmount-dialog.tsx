import { useState, useEffect, type CSSProperties } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AlertTriangle, Loader2, PowerOff } from 'lucide-react';

interface ConfirmUnmountDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
  itemName: string;
  /** What is being unmounted, for the copy. */
  itemType?: string;
}

export function ConfirmUnmountDialog({
  open,
  onOpenChange,
  onConfirm,
  itemName,
  itemType = 'dataset',
}: ConfirmUnmountDialogProps) {
  const [isUnmounting, setIsUnmounting] = useState(false);

  useEffect(() => {
    if (!open) {
      setIsUnmounting(false);
    }
  }, [open]);

  const handleConfirm = async () => {
    setIsUnmounting(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch {
      setIsUnmounting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Amber lid — pigeon's `.modal.accent-amber`: disruptive, reversible. */}
      <DialogContent style={{ '--modal-accent': 'hsl(var(--warning))' } as CSSProperties}>
        <DialogHeader>
          <DialogTitle>Unmount {itemType}?</DialogTitle>
          <DialogDescription>
            Are you sure you want to unmount "{itemName}"?
          </DialogDescription>
        </DialogHeader>

        <div className="py-4">
          <Alert>
            <AlertTriangle className="h-4 w-4" />
            <AlertDescription>
              <strong>Before unmounting:</strong>
              <ul className="list-disc list-inside mt-2 space-y-1">
                <li>Close any applications using files from this {itemType}</li>
                <li>Save all open projects in Avid Media Composer</li>
                <li>Ensure no files are being copied or processed</li>
              </ul>
              <p className="mt-2 font-medium">
                Every dataset nested under it is unmounted as well.
              </p>
            </AlertDescription>
          </Alert>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isUnmounting}>
            Cancel
          </Button>
          <Button
            variant="default"
            onClick={handleConfirm}
            disabled={isUnmounting}
          >
            {isUnmounting ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                Unmounting...
              </>
            ) : (
              <>
                <PowerOff className="h-4 w-4 mr-2" />
                Unmount
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
