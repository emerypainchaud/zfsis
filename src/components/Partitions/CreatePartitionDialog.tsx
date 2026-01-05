import { useState } from 'react';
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
import { AlertTriangle } from 'lucide-react';
import { useProjectStore } from '@/stores/projectStore';
import { useToast } from '@/hooks/use-toast';
import { validateDatasetName } from '@/lib/utils';

interface CreatePartitionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CreatePartitionDialog({ open, onOpenChange }: CreatePartitionDialogProps) {
  const [name, setName] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { toast } = useToast();

  const { selectedProject, createPartition, isMounted } = useProjectStore();
  const projectMounted = selectedProject ? isMounted(selectedProject.fullPath) : false;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!selectedProject || !name.trim()) return;

    // Validate name using shared validation that matches Rust backend
    const validation = validateDatasetName(name);
    if (!validation.valid) {
      toast({
        title: 'Invalid name',
        description: validation.error,
        variant: 'destructive'
      });
      return;
    }

    setIsSubmitting(true);

    try {
      await createPartition(selectedProject.fullPath, name);
      toast({ title: 'Partition created', description: `${name} is ready to use.` });
      setName('');
      onOpenChange(false);
    } catch (error) {
      toast({
        title: 'Failed to create partition',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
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
            <DialogTitle>Create New Partition</DialogTitle>
            <DialogDescription>
              Create a new partition (sub-dataset) in {selectedProject?.name || 'the project'}.
            </DialogDescription>
          </DialogHeader>

          <div className="py-4 space-y-4">
            {!projectMounted && (
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertDescription>
                  Project must be mounted before creating partitions. Mount the project first.
                </AlertDescription>
              </Alert>
            )}

            <div>
              <Label htmlFor="partition-name">Partition Name</Label>
              <Input
                id="partition-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Media_Bin_01"
                className="mt-2"
                autoFocus
                disabled={!projectMounted}
              />
              <p className="text-xs text-muted-foreground mt-2">
                Use letters, numbers, underscores, hyphens, and periods only.
              </p>
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={isSubmitting || !name.trim() || !projectMounted}>
              {isSubmitting ? 'Creating...' : 'Create Partition'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
