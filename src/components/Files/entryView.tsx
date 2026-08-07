import {
  FileArchive,
  FileAudio,
  FileCode,
  FileText,
  FileVideo,
  Folder,
  Image,
  Layers,
  Link2,
  File as FileIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { DirEntry } from '@/lib/types';
import { fileKind } from '@/lib/pigeon/file-kind';
import { isRunRow, type DisplayRow, type SeqEntry } from '@/lib/pigeon/sequence';
import type { EntryInfo } from '@/lib/pigeon/selection';
import type { PaneSort } from '@/stores/fileBrowserStore';

/**
 * The vocabulary the three views share.
 *
 * Pigeon ratifies this as a rule and says so at the top of `WorkbenchColumns
 * .svelte`: *"THE VISUAL VOCABULARY IS VIEW-INDEPENDENT … this view renders the
 * SAME language as the list view in column geometry; a view mode may change
 * layout, never meaning."* It backs the rule with a shared `typeGlyph` snippet
 * rather than three copies of the same icon chain, "instead of trusting three
 * copies of a 20-branch if-chain to stay in step".
 *
 * This module is that snippet, plus the two other things all three views must
 * agree on: which real files a display row stands for, and what order rows come
 * in. Geometry is the only thing a view is allowed to own.
 */

/** A row's real filesystem entries, as `[path, info]` pairs. */
export type Pairs = Array<[string, EntryInfo]>;

const KIND_ICON = {
  image: Image,
  video: FileVideo,
  audio: FileAudio,
  archive: FileArchive,
  code: FileCode,
  doc: FileText,
  file: FileIcon,
} as const;

/** Append `name` to `dir`, tolerating a dir that already ends in a separator. */
export function join(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

/** A stable key for a display row: a run's key, else the filename. */
export function rowKey(row: DisplayRow): string {
  return isRunRow(row) ? row.key : String(row.name);
}

/**
 * The real `[path, info]` pairs one display row stands for.
 *
 * A collapsed run is ONE row standing for every frame in it, so this is where
 * "select the run" becomes "select 150 files" — and where a drag of a run
 * becomes a drag of the whole underlying file set, which is the only reading
 * that makes a sequence move as a sequence.
 */
export function rowPairs(dir: string, row: DisplayRow): Pairs {
  const entries = isRunRow(row) ? row.frames : [row as SeqEntry];
  return entries.map((entry) => {
    const path = join(dir, String(entry.name));
    return [
      path,
      { path, name: String(entry.name), isDir: !!entry.isDir, size: Number(entry.size ?? 0) },
    ] as [string, EntryInfo];
  });
}

/**
 * The listing order, before collapsing.
 *
 * Folders always lead, in both directions — a listing where directories scatter
 * through the files is unusable for navigation.
 */
export function sortRows(entries: SeqEntry[], sort: PaneSort): SeqEntry[] {
  const sign = sort.dir === 'asc' ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (!!a.isDir !== !!b.isDir) return a.isDir ? -1 : 1;
    if (sort.key === 'size') return sign * ((a.size ?? 0) - (b.size ?? 0));
    if (sort.key === 'mtime') return sign * (Number(a.modTime ?? 0) - Number(b.modTime ?? 0));
    return sign * String(a.name).localeCompare(String(b.name));
  });
}

/**
 * The typed glyph for one display row — the same ink in all three views, only
 * the pixel size differs (pigeon's `typeGlyph(entry, kind, unsafe, size)`).
 */
export function EntryIcon({ row, className }: { row: DisplayRow; className?: string }) {
  const entry = row as DirEntry & SeqEntry;
  const isDir = !!entry.isDir;
  const Icon = isRunRow(row)
    ? Layers
    : isDir
      ? Folder
      : entry.kind === 'symlink'
        ? Link2
        : KIND_ICON[fileKind(String(entry.name))];

  return (
    <Icon
      className={cn(
        // A run's LABEL still ends in `.exr`, so it would otherwise take the
        // image hue and read as a single frame; the run tint out-ranks the kind
        // tint for the same reason pigeon's `.mrow.mrun .mic` does.
        isRunRow(row) ? 'text-primary' : isDir ? 'text-info' : 'text-overlay1',
        className
      )}
      aria-hidden="true"
    />
  );
}
