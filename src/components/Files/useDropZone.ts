import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { readEntryPayload, springLoader } from '@/lib/pigeon/drag';
import {
  dropRefusalMessage,
  hasEntryPayload,
  isRealDragLeave,
  planDrop,
  type DropRefusal,
} from '@/lib/pigeon/fs-drop';

export interface DropZoneOptions {
  /** Queue the move. Only ever called with a plan `planDrop` approved. */
  onMove: (sources: string[], destDir: string) => void;
  /** Spring-load: a folder held under the pointer for 600ms opens. */
  onSpringOpen: (path: string) => void;
  /** A refusal the user cannot see the reason for. Silent ones never reach here. */
  onRefuse: (message: string, reason: DropRefusal) => void;
}

/** The handlers one drop target contributes. Spread onto the element. */
export interface DropHandlers {
  onDragOver: (event: DragEvent) => void;
  onDragEnter?: (event: DragEvent) => void;
  onDragLeave?: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
}

export interface DropZone {
  /** The directory that would receive a drop right now, or null. */
  target: string | null;
  /** Is `path` the one active target? Never true for two elements at once. */
  isTarget: (path: string | null | undefined) => boolean;
  /** A folder row / tile / column cell: drops go INTO it, and it spring-loads. */
  folderProps: (path: string) => DropHandlers;
  /**
   * The background behind a directory's rows. Claims the drop only when no
   * folder above it did — see the note on precedence below.
   */
  backgroundProps: (dir: string | null) => DropHandlers;
  /** Forget the current target: call from `onDragEnd` on every drag source. */
  reset: () => void;
}

/**
 * Dynamic drop targeting for the file views.
 *
 * WHAT THIS REPLACES. The pane used to have exactly one destination — the
 * directory it was showing — so "drop" meant "put it here" and a folder row was
 * scenery. Now every folder is a destination, in all three views, which is the
 * behaviour every file manager has and the one that makes a two-pane move a
 * single gesture instead of navigate-then-drag.
 *
 * PIGEON LINEAGE, HONESTLY. The spring-loaded folder is pigeon's (`drag.js`'s
 * `springLoader`, wired exactly as `FileBrowser.svelte` and `WorkbenchColumns
 * .svelte` wire it: enter/leave on the folder row, cancel on drop). The rest is
 * an ADAPTATION rather than a port: in pigeon a folder row spring-OPENS but is
 * not itself a drop target — the pane is — because a pigeon drop starts a
 * cross-machine transfer whose destination is a whole volume+path chosen by the
 * pane. ZFSIS moves within one machine, so the folder under the pointer is a
 * perfectly good destination and refusing to accept it would be a needless
 * detour through navigation.
 *
 * PRECEDENCE — exactly one target, always. Folder handlers `stopPropagation` on
 * dragover, so while the pointer is over a folder the background never hears the
 * event and cannot light up. A FILE row installs no handlers at all: the event
 * bubbles straight past it to the background, which is the truthful answer —
 * dropping on a file means dropping in the folder that file is in. The target is
 * cleared only when the drag leaves the ROOT of the zone (checked via
 * `relatedTarget`), never on the parent-fires-dragleave-when-you-enter-a-child
 * event that would otherwise make the highlight strobe.
 *
 * The authoritative target is a REF, mirrored into state for rendering: `drop`
 * fires immediately after the last `dragover`, and reading a value React may not
 * have re-rendered yet is how a drop lands in the previous folder.
 */
export function useDropZone({ onMove, onSpringOpen, onRefuse }: DropZoneOptions): DropZone {
  const [target, setTargetState] = useState<string | null>(null);
  const targetRef = useRef<string | null>(null);

  // The handlers are rebuilt on every render but the spring loader is not, so it
  // reads its callbacks through refs — a timer armed 600ms ago must call the
  // CURRENT handler, not the one that was current when the pointer arrived.
  const callbacks = useRef({ onMove, onSpringOpen, onRefuse });
  callbacks.current = { onMove, onSpringOpen, onRefuse };

  const setTarget = useCallback((path: string | null) => {
    if (targetRef.current === path) return;
    targetRef.current = path;
    setTargetState(path);
  }, []);

  const spring = useRef(
    springLoader((path: string) => {
      callbacks.current.onSpringOpen(path);
      // The listing under the pointer is about to be replaced, so the highlight
      // it belonged to is stale; the next dragover re-establishes one.
      targetRef.current = null;
      setTargetState(null);
    })
  ).current;

  const reset = useCallback(() => {
    spring.cancel();
    targetRef.current = null;
    setTargetState(null);
  }, [spring]);

  // A drag that ends anywhere — dropped on another app, cancelled with Escape —
  // still owes this zone a cleared highlight. `dragend` only fires on the drag
  // SOURCE, which may be the other pane, so it is listened for on the window.
  useEffect(() => {
    const onWindowDragEnd = () => reset();
    window.addEventListener('dragend', onWindowDragEnd);
    window.addEventListener('drop', onWindowDragEnd);
    return () => {
      window.removeEventListener('dragend', onWindowDragEnd);
      window.removeEventListener('drop', onWindowDragEnd);
    };
  }, [reset]);

  /** The one place a drop turns into a job. Both target kinds route through it. */
  const commit = useCallback(
    (event: DragEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const dest = targetRef.current;
      reset();

      const payload = readEntryPayload(event as unknown as { dataTransfer: DataTransfer });
      if (!payload) return;

      const plan = planDrop(
        payload.items.map((item) => item.path),
        dest
      );
      if (plan.reason === null) {
        callbacks.current.onMove(plan.sources, plan.dest);
        return;
      }
      const message = dropRefusalMessage(plan.reason);
      if (message) callbacks.current.onRefuse(message, plan.reason);
    },
    [reset]
  );

  const folderProps = useCallback(
    (path: string): DropHandlers => ({
      onDragOver: (event) => {
        if (!hasEntryPayload(event.dataTransfer?.types)) return;
        // preventDefault is what makes this element a drop target at all;
        // stopPropagation is what makes it the ONLY one.
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        setTarget(path);
        spring.enter(path);
      },
      // A row is several elements — glyph, name, chevron — so crossing between
      // them fires `dragleave` on the row itself. Disarming the spring on those
      // would mean a folder held steady under the pointer never opens, which is
      // the entire point of the timer. Same containment check the background
      // uses; see `isRealDragLeave`.
      onDragLeave: (event) => {
        if (!isRealDragLeave(event.currentTarget, event.relatedTarget)) return;
        spring.leave(path);
      },
      onDrop: commit,
    }),
    [commit, setTarget, spring]
  );

  const backgroundProps = useCallback(
    (dir: string | null): DropHandlers => ({
      onDragOver: (event) => {
        if (!dir || !hasEntryPayload(event.dataTransfer?.types)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setTarget(dir);
        // Leaving a folder for its own background must not leave the folder's
        // spring armed — otherwise the listing jumps 600ms after you moved off.
        spring.cancel();
      },
      onDragLeave: (event) => {
        // dragleave fires on a parent when the pointer enters its own child.
        // Only a leave that lands OUTSIDE this element is a real departure.
        if (!isRealDragLeave(event.currentTarget, event.relatedTarget)) return;
        reset();
      },
      onDrop: commit,
    }),
    [commit, reset, setTarget, spring]
  );

  const isTarget = useCallback(
    (path: string | null | undefined) => !!path && targetRef.current === path,
    // `target` is the render-time mirror: without it in the deps the callback
    // identity never changes and rows do not repaint when the target moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [target]
  );

  return { target, isTarget, folderProps, backgroundProps, reset };
}
