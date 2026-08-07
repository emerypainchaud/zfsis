import { useEffect, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Loader2 } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';

interface PromptDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  label: string;
  confirmLabel: string;
  initialValue?: string;
  /** Rejections keep the dialog open and surface as a toast. */
  onSubmit: (value: string) => Promise<void>;
}

/**
 * One-field prompt for the file browser's New folder and Rename.
 *
 * Name validation is deliberately NOT duplicated here: the backend rejects
 * separators, traversal, null bytes and over-long names on every call, and a
 * second copy of those rules in the webview is a copy that drifts.
 */
export function PromptDialog({
  open,
  onOpenChange,
  title,
  label,
  confirmLabel,
  initialValue = '',
  onSubmit,
}: PromptDialogProps) {
  const [value, setValue] = useState(initialValue);
  const [isBusy, setIsBusy] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    if (open) {
      setValue(initialValue);
      setIsBusy(false);
    }
  }, [open, initialValue]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = value.trim();
    if (!name) return;

    setIsBusy(true);
    try {
      await onSubmit(name);
      onOpenChange(false);
    } catch (error) {
      toast({
        title: `${confirmLabel} failed`,
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
      setIsBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>

          <div className="py-4 space-y-2">
            <Label htmlFor="prompt-value">{label}</Label>
            <Input
              id="prompt-value"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              autoFocus
              disabled={isBusy}
            />
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={isBusy || !value.trim()}>
              {isBusy ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                  Working…
                </>
              ) : (
                confirmLabel
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
