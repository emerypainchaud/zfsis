import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ENTRY_MIME, startEntryDrag, readEntryPayload, springLoader, type DragEntry, type DragEventLike } from '../drag'

// pigeon shipped drag.js WITHOUT a test sibling. These are new, and they pin the
// two things the ZFSIS port changed (the MIME string and the host-less payload)
// plus the spring-loaded-folder timer, which is pure.
//
// The count GHOST is deliberately not asserted: it needs a real `document`, and
// it is wrapped in try/catch precisely because it is garnish — in a DOM-less
// test run it silently no-ops and the drag still carries its payload (asserted
// by the multi-select case below).

/** A minimal DataTransfer: enough for setData/getData round-tripping. */
function fakeDragEvent(): DragEventLike & { data: Record<string, string>; dragImage: unknown } {
    const data: Record<string, string> = {}
    const ev = {
        data,
        dragImage: null as unknown,
        dataTransfer: {
            effectAllowed: '',
            setData: (fmt: string, v: string) => { data[fmt] = v },
            getData: (fmt: string) => data[fmt] ?? '',
            setDragImage: (img: Element) => { ev.dragImage = img },
        },
    }
    return ev
}

const entry = (path: string, extra: Partial<DragEntry> = {}): DragEntry =>
    ({ path, name: path.split('/').pop()!, isDir: false, size: 10, ...extra })

describe('ENTRY_MIME', () => {
    it('is the ZFSIS vendor type, not pigeon\'s', () => {
        expect(ENTRY_MIME).toBe('application/x-zfsis-entry')
    })
})

describe('startEntryDrag — single row', () => {
    it('writes ONE item under the entry MIME', () => {
        const e = fakeDragEvent()
        startEntryDrag(e, { entry: entry('/pool/proj/a.mov') })
        const p = readEntryPayload(e)
        expect(p!.items).toEqual([{ path: '/pool/proj/a.mov', name: 'a.mov', isDir: false, size: 10 }])
    })

    it('carries NO host / volPath — ZFSIS is one machine and paths are absolute', () => {
        const e = fakeDragEvent()
        startEntryDrag(e, { entry: entry('/pool/proj/a.mov') })
        const raw = JSON.parse(e.data[ENTRY_MIME])
        expect(Object.keys(raw)).toEqual(['items'])
    })

    it('normalizes missing isDir/size rather than emitting undefined', () => {
        const e = fakeDragEvent()
        startEntryDrag(e, { entry: { path: '/p/d', name: 'd' } })
        expect(readEntryPayload(e)!.items[0]).toEqual({ path: '/p/d', name: 'd', isDir: false, size: 0 })
    })

    it('sets effectAllowed so the drop target sees a valid drag', () => {
        const e = fakeDragEvent()
        startEntryDrag(e, { entry: entry('/p/a.mov') })
        expect(e.dataTransfer!.effectAllowed).toBe('copy')
    })
})

describe('startEntryDrag — multi-selection', () => {
    const a = entry('/p/a.mov'), b = entry('/p/b.mov', { size: 5 }), c = entry('/p/c.mov')
    const selection = new Map([[a.path, a], [b.path, b]])

    it('dragging a row INSIDE the selection drags the WHOLE selection', () => {
        const e = fakeDragEvent()
        startEntryDrag(e, { entry: a, selected: selection })
        expect(readEntryPayload(e)!.items.map(i => i.path)).toEqual(['/p/a.mov', '/p/b.mov'])
    })

    it('dragging a row OUTSIDE the selection drags only that row', () => {
        const e = fakeDragEvent()
        startEntryDrag(e, { entry: c, selected: selection })
        expect(readEntryPayload(e)!.items.map(i => i.path)).toEqual(['/p/c.mov'])
    })

    it('a single-item selection is not a multi-drag', () => {
        const e = fakeDragEvent()
        startEntryDrag(e, { entry: a, selected: new Map([[a.path, a]]) })
        expect(readEntryPayload(e)!.items).toHaveLength(1)
    })

    it('no selection at all still drags the row', () => {
        const e = fakeDragEvent()
        startEntryDrag(e, { entry: a, selected: null })
        expect(readEntryPayload(e)!.items).toHaveLength(1)
    })
})

describe('readEntryPayload', () => {
    it('returns null for a foreign drag (no payload under our MIME)', () => {
        expect(readEntryPayload(fakeDragEvent())).toBeNull()
    })

    it('returns null for malformed JSON', () => {
        const e = fakeDragEvent()
        e.data[ENTRY_MIME] = '{not json'
        expect(readEntryPayload(e)).toBeNull()
    })

    it('returns null for a well-formed but EMPTY item list', () => {
        const e = fakeDragEvent()
        e.data[ENTRY_MIME] = JSON.stringify({ items: [] })
        expect(readEntryPayload(e)).toBeNull()
    })

    it('returns null when items is not an array', () => {
        const e = fakeDragEvent()
        e.data[ENTRY_MIME] = JSON.stringify({ items: 'nope' })
        expect(readEntryPayload(e)).toBeNull()
    })
})

describe('springLoader — hovering a folder mid-drag opens it (D1d-6)', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('opens ONCE after a sustained hover', () => {
        const opened: string[] = []
        const s = springLoader(k => opened.push(k))
        s.enter('/p/dir')
        expect(opened).toEqual([])          // not yet — the delay is the whole point
        vi.advanceTimersByTime(600)
        expect(opened).toEqual(['/p/dir'])
    })

    it('does NOT open when the pointer leaves first', () => {
        const opened: string[] = []
        const s = springLoader(k => opened.push(k))
        s.enter('/p/dir')
        vi.advanceTimersByTime(300)
        s.leave('/p/dir')
        vi.advanceTimersByTime(1000)
        expect(opened).toEqual([])
    })

    it('re-entering the SAME row does not restart the timer', () => {
        const opened: string[] = []
        const s = springLoader(k => opened.push(k))
        s.enter('/p/dir')
        vi.advanceTimersByTime(400)
        s.enter('/p/dir')                   // dragover re-fires constantly
        vi.advanceTimersByTime(200)
        expect(opened).toEqual(['/p/dir'])  // 600ms from the FIRST enter
    })

    it('moving to a different row restarts the countdown for that row', () => {
        const opened: string[] = []
        const s = springLoader(k => opened.push(k))
        s.enter('/p/one')
        vi.advanceTimersByTime(500)
        s.enter('/p/two')
        vi.advanceTimersByTime(500)
        expect(opened).toEqual([])           // neither has held long enough
        vi.advanceTimersByTime(100)
        expect(opened).toEqual(['/p/two'])
    })

    it('a stale leave (for a row we already moved off) is ignored', () => {
        const opened: string[] = []
        const s = springLoader(k => opened.push(k))
        s.enter('/p/one')
        s.enter('/p/two')
        s.leave('/p/one')                    // dragleave arrives after the new dragenter
        vi.advanceTimersByTime(600)
        expect(opened).toEqual(['/p/two'])
    })

    it('cancel (drop / dragend) kills a pending open', () => {
        const opened: string[] = []
        const s = springLoader(k => opened.push(k))
        s.enter('/p/dir')
        s.cancel()
        vi.advanceTimersByTime(2000)
        expect(opened).toEqual([])
    })

    it('honors a custom delay', () => {
        const opened: string[] = []
        const s = springLoader(k => opened.push(k), 100)
        s.enter('/p/dir')
        vi.advanceTimersByTime(100)
        expect(opened).toEqual(['/p/dir'])
    })
})
