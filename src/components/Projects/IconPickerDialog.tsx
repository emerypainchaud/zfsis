import { useState, useRef } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useProjectStore } from '@/stores/projectStore';
import { useToast } from '@/hooks/use-toast';
import { Upload, Trash2, FolderOpen, Loader2, AlertTriangle } from 'lucide-react';

interface IconPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectPath: string;
  folderMountpoint: string;
}

export function IconPickerDialog({ open, onOpenChange, projectPath, folderMountpoint }: IconPickerDialogProps) {
  const { getProjectIcon, uploadProjectIcon, removeProjectIcon, hasIcon, isMounted } = useProjectStore();
  const { toast } = useToast();
  const mounted = isMounted(projectPath);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [isUploading, setIsUploading] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const currentIcon = getProjectIcon(projectPath);
  const hasExistingIcon = hasIcon(projectPath);

  const handleFileSelect = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    // Validate file type
    if (!file.type.startsWith('image/')) {
      toast({
        title: 'Invalid file type',
        description: 'Please select a PNG or JPEG image',
        variant: 'destructive'
      });
      return;
    }

    // Validate file size (max 10MB)
    if (file.size > 10 * 1024 * 1024) {
      toast({
        title: 'File too large',
        description: 'Please select an image under 10MB',
        variant: 'destructive'
      });
      return;
    }

    // Read file as base64
    const reader = new FileReader();
    reader.onload = async (e) => {
      const base64 = e.target?.result as string;
      // Remove the data:image/...;base64, prefix
      const base64Data = base64.split(',')[1];

      // Show preview
      setPreviewUrl(base64);

      // Upload to backend
      setIsUploading(true);
      try {
        await uploadProjectIcon(projectPath, folderMountpoint, base64Data);
        toast({
          title: 'Icon set',
          description: 'Project icon has been applied to the folder'
        });
        onOpenChange(false);
      } catch (error) {
        toast({
          title: 'Failed to set icon',
          description: error instanceof Error ? error.message : 'An error occurred',
          variant: 'destructive'
        });
      } finally {
        setIsUploading(false);
        setPreviewUrl(null);
      }
    };
    reader.readAsDataURL(file);

    // Reset file input
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleRemove = async () => {
    setIsUploading(true);
    try {
      await removeProjectIcon(projectPath, folderMountpoint);
      toast({
        title: 'Icon removed',
        description: 'Project icon has been removed from the folder'
      });
      onOpenChange(false);
    } catch (error) {
      toast({
        title: 'Failed to remove icon',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive'
      });
    } finally {
      setIsUploading(false);
    }
  };

  const displayIcon = previewUrl || (currentIcon ? `data:image/png;base64,${currentIcon}` : null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Set Project Icon</DialogTitle>
          <DialogDescription>
            Upload an image to use as the folder icon in Finder
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Mount Warning */}
          {!mounted && (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>
                Project must be mounted to change the icon. Mount the project first.
              </AlertDescription>
            </Alert>
          )}

          {/* Preview */}
          <div className="flex justify-center py-4">
            <div className="w-24 h-24 rounded-lg bg-secondary flex items-center justify-center overflow-hidden">
              {displayIcon ? (
                <img
                  src={displayIcon}
                  alt="Project icon"
                  className="w-full h-full object-cover"
                />
              ) : (
                <FolderOpen className="h-12 w-12 text-muted-foreground" />
              )}
            </div>
          </div>

          {/* Upload Button */}
          <div className="flex flex-col gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/jpg"
              onChange={handleFileSelect}
              className="hidden"
              disabled={!mounted}
            />

            <Button
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploading || !mounted}
              className="w-full"
            >
              {isUploading ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Processing...
                </>
              ) : (
                <>
                  <Upload className="h-4 w-4 mr-2" />
                  {hasExistingIcon ? 'Change Icon' : 'Upload Image'}
                </>
              )}
            </Button>

            <p className="text-xs text-muted-foreground text-center">
              PNG or JPEG, max 10MB. Will be converted to macOS icon format.
            </p>
          </div>

          {/* Actions */}
          <div className="flex justify-between pt-2 border-t">
            {hasExistingIcon ? (
              <Button
                variant="destructive"
                onClick={handleRemove}
                disabled={isUploading || !mounted}
              >
                <Trash2 className="h-4 w-4 mr-2" />
                Remove Icon
              </Button>
            ) : (
              <div />
            )}
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
