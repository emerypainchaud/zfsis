import { useRef, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useDatasetStore } from '@/stores/datasetStore';
import { useToast } from '@/hooks/use-toast';
import { AlertTriangle, FolderOpen, Loader2, Trash2, Upload } from 'lucide-react';

interface IconPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Any dataset path - icons are not a project-only feature. */
  datasetPath: string;
}

/** Refuse anything the backend would only reject after a base64 round trip. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export function IconPickerDialog({ open, onOpenChange, datasetPath }: IconPickerDialogProps) {
  const { getIcon, uploadIcon, removeIcon, hasIcon, isMounted } = useDatasetStore();
  const { toast } = useToast();
  const mounted = isMounted(datasetPath);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [isUploading, setIsUploading] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const currentIcon = getIcon(datasetPath);
  const hasExistingIcon = hasIcon(datasetPath);

  const handleFileSelect = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      toast({
        title: 'Invalid file type',
        description: 'Please select a PNG or JPEG image',
        variant: 'destructive',
      });
      return;
    }

    if (file.size > MAX_IMAGE_BYTES) {
      toast({
        title: 'File too large',
        description: 'Please select an image under 10MB',
        variant: 'destructive',
      });
      return;
    }

    const reader = new FileReader();
    reader.onload = async (loaded) => {
      const dataUrl = loaded.target?.result as string;
      const base64Data = dataUrl.split(',')[1];

      setPreviewUrl(dataUrl);
      setIsUploading(true);
      try {
        await uploadIcon(datasetPath, base64Data);
        toast({ title: 'Icon set', description: 'Applied to the folder in Finder' });
        onOpenChange(false);
      } catch (error) {
        toast({
          title: 'Failed to set icon',
          description: error instanceof Error ? error.message : 'An error occurred',
          variant: 'destructive',
        });
      } finally {
        setIsUploading(false);
        setPreviewUrl(null);
      }
    };
    reader.readAsDataURL(file);

    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleRemove = async () => {
    setIsUploading(true);
    try {
      await removeIcon(datasetPath);
      toast({ title: 'Icon removed', description: 'Removed from the folder in Finder' });
      onOpenChange(false);
    } catch (error) {
      toast({
        title: 'Failed to remove icon',
        description: error instanceof Error ? error.message : 'An error occurred',
        variant: 'destructive',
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
          <DialogTitle>Set folder icon</DialogTitle>
          <DialogDescription>
            Upload an image to use as this dataset's folder icon in Finder
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {!mounted && (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>
                The dataset must be mounted to change its icon - the icon is written to the folder
                itself, which does not exist while it is unmounted.
              </AlertDescription>
            </Alert>
          )}

          <div className="flex justify-center py-4">
            <div className="w-24 h-24 rounded-lg bg-secondary flex items-center justify-center overflow-hidden">
              {displayIcon ? (
                <img src={displayIcon} alt="Folder icon" className="w-full h-full object-cover" />
              ) : (
                <FolderOpen className="h-12 w-12 text-muted-foreground" aria-hidden="true" />
              )}
            </div>
          </div>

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
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                  Processing...
                </>
              ) : (
                <>
                  <Upload className="h-4 w-4 mr-2" aria-hidden="true" />
                  {hasExistingIcon ? 'Change icon' : 'Upload image'}
                </>
              )}
            </Button>

            <p className="text-xs text-muted-foreground text-center">
              PNG or JPEG, max 10MB. Converted to macOS icon format.
            </p>
          </div>

          <div className="flex justify-between pt-2 border-t">
            {hasExistingIcon ? (
              <Button variant="destructive" onClick={handleRemove} disabled={isUploading || !mounted}>
                <Trash2 className="h-4 w-4 mr-2" aria-hidden="true" />
                Remove icon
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
