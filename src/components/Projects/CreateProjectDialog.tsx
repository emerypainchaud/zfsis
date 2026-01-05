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
import { useProjectStore } from '@/stores/projectStore';
import { usePoolStore } from '@/stores/poolStore';
import { useToast } from '@/hooks/use-toast';
import { validateDatasetName } from '@/lib/utils';

interface CreateProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CreateProjectDialog({ open, onOpenChange }: CreateProjectDialogProps) {
  const [name, setName] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { toast } = useToast();

  const { createProject, selectProject } = useProjectStore();
  const { selectedPool } = usePoolStore();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!selectedPool || !name.trim()) return;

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
      const project = await createProject(selectedPool.name, name);
      selectProject(project);
      toast({ title: 'Project created', description: `${name} is ready to use.` });
      setName('');
      onOpenChange(false);
    } catch (error) {
      toast({
        title: 'Failed to create project',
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
            <DialogTitle>Create New Project</DialogTitle>
            <DialogDescription>
              Create a new Avid project dataset in {selectedPool?.name || 'the pool'}.
            </DialogDescription>
          </DialogHeader>

          <div className="py-4">
            <Label htmlFor="name">Project Name</Label>
            <Input
              id="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="MyProject"
              className="mt-2"
              autoFocus
            />
            <p className="text-xs text-muted-foreground mt-2">
              Use letters, numbers, underscores, hyphens, and periods only.
            </p>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={isSubmitting || !name.trim()}>
              {isSubmitting ? 'Creating...' : 'Create Project'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
