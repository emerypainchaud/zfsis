import { describe, it, expect } from 'vitest'
import { ENTRY_MIME } from '../drag'
import {
    dropDestination,
    dropRefusalMessage,
    hasEntryPayload,
    isInside,
    isRealDragLeave,
    parentDir,
    planDrop,
} from '../fs-drop'

// A real drag cannot be synthesised from a headless run — the browser owns the
// gesture — so these tests ARE the coverage for dynamic drop targeting. Each
// block names the behaviour it fails against, because "the module is new so of
// course it passes" is worthless:
//
//   * parentDir('/top')        → a naive slice() yields '' and a top-level file
//                                never matches its own directory, so the
//                                same-dir no-op stops firing at the root.
//   * isInside prefix          → a prefix-only check refuses `/vol/plates` →
//                                `/vol/plates_old`, a legal sibling move.
//   * planDrop order           → filtering the same-dir sources FIRST lets a
//                                mixed drag smuggle a folder into its own
//                                subtree.
//   * planDrop per-source      → the pre-existing pane drop used `every`, so a
//                                drag mixing "already here" with "not here"
//                                did nothing at all.
//   * dropDestination          → without a stated precedence, a row and the
//                                background both light up and the files land in
//                                whichever handler ran last.

describe('parentDir', () => {
    it('takes the directory off a path', () => {
        expect(parentDir('/Volumes/ZFSIS/2026/TCOTS/plate.exr')).toBe('/Volumes/ZFSIS/2026/TCOTS')
    })
    it('returns the root for a top-level entry, never an empty string', () => {
        expect(parentDir('/tank')).toBe('/')
    })
    it('treats a bare name as living at the root rather than in ""', () => {
        expect(parentDir('tank')).toBe('/')
    })
})

describe('isInside', () => {
    it('is true for a real descendant', () => {
        expect(isInside('/vol/plates', '/vol/plates/sh0010')).toBe(true)
        expect(isInside('/vol/plates', '/vol/plates/sh0010/deep/deeper')).toBe(true)
    })
    it('is false for the path itself — "inside" is strict', () => {
        expect(isInside('/vol/plates', '/vol/plates')).toBe(false)
    })
    it('is false for a SIBLING that merely shares a prefix', () => {
        expect(isInside('/vol/plates', '/vol/plates_old')).toBe(false)
        expect(isInside('/vol/plates', '/vol/platesX/a')).toBe(false)
    })
    it('is false for an ancestor', () => {
        expect(isInside('/vol/plates/sh0010', '/vol/plates')).toBe(false)
    })
    it('handles a trailing separator on the ancestor', () => {
        expect(isInside('/vol/plates/', '/vol/plates/sh0010')).toBe(true)
    })
    it('is false for empty input rather than matching everything', () => {
        expect(isInside('', '/vol/a')).toBe(false)
        expect(isInside('/vol/a', '')).toBe(false)
    })
})

describe('hasEntryPayload', () => {
    it('recognises our own drag from the types list', () => {
        expect(hasEntryPayload([ENTRY_MIME])).toBe(true)
        expect(hasEntryPayload(['text/plain', ENTRY_MIME])).toBe(true)
    })
    it('ignores a foreign drag — a desktop file or a text selection', () => {
        expect(hasEntryPayload(['Files'])).toBe(false)
        expect(hasEntryPayload(['text/plain', 'text/uri-list'])).toBe(false)
    })
    it('survives a missing dataTransfer without throwing', () => {
        expect(hasEntryPayload(null)).toBe(false)
        expect(hasEntryPayload(undefined)).toBe(false)
        expect(hasEntryPayload([])).toBe(false)
    })
    it('reads a DOMStringList-shaped value (array-like, no .includes)', () => {
        const list = { length: 1, 0: ENTRY_MIME } as unknown as readonly string[]
        expect(hasEntryPayload(list)).toBe(true)
    })
})

describe('dropDestination — exactly one active target', () => {
    it('a hovered folder wins over the background it is drawn on', () => {
        expect(dropDestination('/vol/a/sub', '/vol/a')).toBe('/vol/a/sub')
    })
    it('falls back to the background when no row is hovered', () => {
        expect(dropDestination(null, '/vol/a')).toBe('/vol/a')
    })
    it('is null when there is nothing to drop onto at all', () => {
        expect(dropDestination(null, null)).toBeNull()
        expect(dropDestination('', '')).toBeNull()
    })
})

describe('planDrop — guards', () => {
    it('lets an ordinary move through with every source intact', () => {
        const plan = planDrop(['/vol/a/one.exr', '/vol/a/two.exr'], '/vol/b')
        expect(plan).toEqual({
            dest: '/vol/b',
            sources: ['/vol/a/one.exr', '/vol/a/two.exr'],
            reason: null,
        })
    })

    it('refuses a drop onto the dragged folder itself', () => {
        const plan = planDrop(['/vol/a/plates'], '/vol/a/plates')
        expect(plan.reason).toBe('into-self')
        expect(plan.sources).toEqual([])
    })

    it('refuses a folder into its own subtree, however deep', () => {
        expect(planDrop(['/vol/a'], '/vol/a/b/c').reason).toBe('into-descendant')
    })

    it('checks the subtree guard BEFORE filtering same-dir no-ops', () => {
        // The mixed drag: `plates` would be moved into its own child, while
        // `note.txt` already lives in the destination. Filter first and only the
        // harmless half remains to be inspected — and the folder goes through.
        const plan = planDrop(['/vol/a/plates', '/vol/a/plates/sh0010/note.txt'], '/vol/a/plates/sh0010')
        expect(plan.reason).toBe('into-descendant')
        expect(plan.sources).toEqual([])
    })

    it('is a SILENT no-op when everything already lives in the destination', () => {
        const plan = planDrop(['/vol/a/one.exr', '/vol/a/two.exr'], '/vol/a')
        expect(plan.reason).toBe('same-dir')
        expect(plan.sources).toEqual([])
        expect(dropRefusalMessage(plan.reason)).toBeNull()
    })

    it('moves the half of a mixed drag that is not already there', () => {
        const plan = planDrop(['/vol/a/one.exr', '/vol/b/two.exr'], '/vol/a')
        expect(plan.reason).toBeNull()
        expect(plan.sources).toEqual(['/vol/b/two.exr'])
    })

    it('is empty rather than throwing when there is no destination or no payload', () => {
        expect(planDrop([], '/vol/a').reason).toBe('empty')
        expect(planDrop(['/vol/a/x'], null).reason).toBe('empty')
        expect(planDrop(['/vol/a/x'], '').reason).toBe('empty')
    })

    it('allows a sibling whose name is a prefix of the destination', () => {
        // The guard that would wrongly fire here is the missing-separator one.
        expect(planDrop(['/vol/plates'], '/vol/plates_old').reason).toBeNull()
    })

    it('allows moving INTO a folder that sits beside the dragged one', () => {
        expect(planDrop(['/vol/a/sh0010'], '/vol/a/sh0020')).toEqual({
            dest: '/vol/a/sh0020',
            sources: ['/vol/a/sh0010'],
            reason: null,
        })
    })
})

describe('dropRefusalMessage', () => {
    it('explains only the refusals the user cannot see the reason for', () => {
        expect(dropRefusalMessage('into-self')).toMatch(/itself/)
        expect(dropRefusalMessage('into-descendant')).toMatch(/subfolder/)
    })
    it('says nothing about a drop that was simply where the files already were', () => {
        expect(dropRefusalMessage('same-dir')).toBeNull()
        expect(dropRefusalMessage('empty')).toBeNull()
        expect(dropRefusalMessage(null)).toBeNull()
    })
})

describe('isRealDragLeave', () => {
    // The bug: a folder row is a glyph, a name and a chevron, so simply moving
    // the pointer across the row fires `dragleave` on the row itself. The
    // folder handler cancelled its 600ms spring-load timer on every one of
    // them, so a folder held steady under the pointer never sprang open — the
    // one gesture the timer exists for. The background handler already had this
    // check; both now share it.
    const child = { id: 'child' }
    const row = { contains: (node: unknown) => node === child }

    it('is not a departure when the pointer crossed into the element\'s own child', () => {
        expect(isRealDragLeave(row, child)).toBe(false)
    })

    it('IS a departure when the pointer landed on something outside', () => {
        expect(isRealDragLeave(row, { id: 'sibling' })).toBe(true)
    })

    it('IS a departure when there is no related target at all', () => {
        // Leaving the window entirely, or onto a non-node: nothing can be
        // contained by anything, so the highlight and the timer must clear.
        expect(isRealDragLeave(row, null)).toBe(true)
        expect(isRealDragLeave(row, undefined)).toBe(true)
    })

    it('is a departure when the element itself is gone', () => {
        expect(isRealDragLeave(null, child)).toBe(true)
    })
})
