import { useEffect } from 'react';
import { FilePane } from '@/components/Files/FilePane';
import { useFileBrowserStore } from '@/stores/fileBrowserStore';
import { useToast } from '@/hooks/use-toast';
import type { DatasetNode } from '@/lib/types';

interface DatasetFileBrowserProps {
  /** The leaf whose files these are. Must be mounted. */
  node: DatasetNode;
  /** Jump to the two-pane Data Mover rooted at this dataset. */
  onOpenInFiles: () => void;
}

/**
 * The dataset detail's inline file browser.
 *
 * A partition IS its files, so its detail page shows them rather than a card
 * that offers to show them somewhere else. This is the same {@link FilePane} the
 * Data Mover draws, driven from the store's third pane slot (`embedded`) - so
 * the listing, the sorting, the sequence collapsing, the row context menu and
 * the `fs-changed` refresh are literally the same code, not a second copy of it.
 *
 * Moves are deliberately not wired: a move needs a destination, and the honest
 * place to pick one is the two-pane view "Open in Data Mover" jumps to.
 */
export function DatasetFileBrowser({ node, onOpenInFiles }: DatasetFileBrowserProps) {
  const setRoot = useFileBrowserStore((store) => store.setRoot);
  const { toast } = useToast();

  // Re-root on the dataset's identity, not on the node object: the tree is
  // refetched on every mutation, so a fresh-but-equal node must not restart the
  // listing (and throw away the folder the user had navigated into).
  useEffect(() => {
    setRoot('embedded', node);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.fullPath, node.mountpoint, setRoot]);

  return (
    // No fixed height: the detail page is a flex column and this section is the
    // one that grows, so the browser is as tall as the window allows rather than
    // ending mid-page with dead space under it.
    <div className="flex min-h-0 flex-1 flex-col">
      <FilePane
        pane="embedded"
        embedded
        otherPath={null}
        otherLabel=""
        onOpenInFiles={onOpenInFiles}
        onRequestMove={() =>
          toast({
            title: 'Moves live in the Data Mover',
            description: 'Open in Data Mover to pick a destination in the second pane.',
          })
        }
      />
    </div>
  );
}
