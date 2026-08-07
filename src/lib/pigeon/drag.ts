// Ported from pigeon (internal, gitlab.pitchblackcompany.com/operations/infrastructure/pigeon) core/ui/src/lib/util/drag.js — internal-use license.
//
// Workbench drag grammar — goal #329 (spec-05 §D3, D1d-6/7/8).
//
// ONE payload shape for every drag source (list rows, columns rows):
//   application/x-zfsis-entry = {items: [{path, name, isDir, size}]}
// Dragging a row that is part of a multi-selection drags the WHOLE selection,
// with a count-badge drag ghost ("3 items · 1.2 TB"). Cross-window drops ride
// the same payload (HTML5 DnD carries it across same-origin windows).
//
// ZFSIS ADAPTATION: pigeon's payload also carried `{host, volPath}` because a
// drag could cross machines and volumes. ZFSIS is one machine and paths are
// absolute, so those two fields are gone and `path` is the whole address.
import { formatBytes } from '@/lib/types'

export const ENTRY_MIME = 'application/x-zfsis-entry'

/** One dragged filesystem entry. `path` is absolute (single-machine). */
export interface DragEntry {
    path: string
    name: string
    isDir?: boolean
    size?: number
}

/** The wire shape carried in `ENTRY_MIME`. */
export interface EntryPayload {
    items: Array<{ path: string; name: string; isDir: boolean; size: number }>
}

/** The subset of a DragEvent this module touches (so callers can fake it). */
export interface DragEventLike {
    dataTransfer: {
        setData(format: string, data: string): void
        getData(format: string): string
        setDragImage?(image: Element, x: number, y: number): void
        effectAllowed?: string
    } | null
}

export interface StartEntryDragOptions {
    /** the entry the pointer went down on */
    entry: DragEntry
    /** the pane's `Map<path, entry>` — when `entry` is in it, the whole selection travels */
    selected?: Map<string, DragEntry> | null
}

// Begin an entry drag. `entry` = {path, name, isDir, size} (absolute path);
// `selected` = the pane's Map<path, entry>; when the dragged entry is
// IN a multi-selection, the whole selection travels.
export function startEntryDrag(e: DragEventLike, { entry, selected }: StartEntryDragOptions): void {
    if (!e?.dataTransfer) return
    const multi = !!selected?.has(entry.path) && selected.size > 1
    const items = multi
        ? [...selected!.values()].map(x => ({ path: x.path, name: x.name, isDir: !!x.isDir, size: x.size || 0 }))
        : [{ path: entry.path, name: entry.name, isDir: !!entry.isDir, size: entry.size || 0 }]
    const payload: EntryPayload = { items }
    e.dataTransfer.setData(ENTRY_MIME, JSON.stringify(payload))
    e.dataTransfer.effectAllowed = 'copy'
    if (items.length > 1) setCountGhost(e, items)
}

// Multi-select drag ghost: an offscreen badge element used as the drag image
// ("N items · X GB"), removed on the next frame (the browser snapshots it).
function setCountGhost(e: DragEventLike, items: EntryPayload['items']): void {
    try {
        const bytes = items.reduce((a, x) => a + (x.size || 0), 0)
        const el = document.createElement('div')
        el.textContent = `${items.length} items${bytes ? ` · ${formatBytes(bytes)}` : ''}`
        el.style.cssText = 'position:fixed;top:-100px;left:-100px;padding:6px 12px;'
            + 'background:hsl(var(--primary));color:hsl(var(--primary-foreground));font:600 12px sans-serif;'
            + 'border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.4);'
        document.body.appendChild(el)
        e.dataTransfer!.setDragImage?.(el, 12, 12)
        requestAnimationFrame(() => el.remove())
    } catch { /* ghost is garnish — the drag still works */ }
}

export function readEntryPayload(e: DragEventLike): EntryPayload | null {
    try {
        const p = JSON.parse(e.dataTransfer!.getData(ENTRY_MIME)) as EntryPayload | null
        if (!p || !Array.isArray(p.items) || !p.items.length) return null
        return p
    } catch {
        return null
    }
}

export interface SpringLoader {
    /** call on dragenter with a stable key for the hovered folder */
    enter(k: string): void
    /** call on dragleave with the same key */
    leave(k: string): void
    /** call on drop / dragend */
    cancel(): void
}

// Spring-loaded folders (D1d-6): hovering a folder ~600ms mid-drag opens it.
// Returns {enter, leave, cancel} handlers a row wires to dragenter/dragleave;
// `open` fires once per sustained hover.
export function springLoader(open: (k: string) => void, delay = 600): SpringLoader {
    let timer: ReturnType<typeof setTimeout> | null = null
    let key: string | null = null
    return {
        enter(k: string) {
            if (key === k) return
            if (timer) clearTimeout(timer)
            key = k
            timer = setTimeout(() => { timer = null; open(k) }, delay)
        },
        leave(k: string) {
            if (key !== k) return
            if (timer) clearTimeout(timer)
            timer = null
            key = null
        },
        cancel() {
            if (timer) clearTimeout(timer)
            timer = null
            key = null
        },
    }
}
