import { describe, it, expect } from 'vitest'
import { formatDateTime, relativeAge } from '../datetime'

describe('formatDateTime', () => {
    it('renders month day and time-of-day', () => {
        // local-time components — build the input from a local Date so the
        // assertion is timezone-independent
        const d = new Date(2026, 6, 4, 14, 32) // Jul 4 2026 14:32 local
        expect(formatDateTime(d.toISOString())).toBe('Jul 4, 14:32')
    })

    it('zero-pads hours and minutes', () => {
        const d = new Date(2026, 0, 9, 8, 5)
        expect(formatDateTime(d.toISOString())).toBe('Jan 9, 08:05')
    })

    it('degrades to em-dash on missing/invalid input', () => {
        expect(formatDateTime('')).toBe('—')
        expect(formatDateTime(null)).toBe('—')
        expect(formatDateTime('not-a-date')).toBe('—')
    })
})

describe('relativeAge', () => {
    const now = new Date(2026, 6, 6, 12, 0).getTime()

    it('buckets by hour / day / month / year', () => {
        expect(relativeAge(new Date(2026, 6, 6, 11, 40).toISOString(), now)).toBe('just now')
        expect(relativeAge(new Date(2026, 6, 6, 9, 0).toISOString(), now)).toBe('3h ago')
        expect(relativeAge(new Date(2026, 6, 1, 12, 0).toISOString(), now)).toBe('5d ago')
        expect(relativeAge(new Date(2026, 4, 1, 12, 0).toISOString(), now)).toBe('2mo ago')
        expect(relativeAge(new Date(2024, 6, 1, 12, 0).toISOString(), now)).toBe('2y ago')
    })

    it('degrades to empty on missing/invalid input', () => {
        expect(relativeAge('', now)).toBe('')
        expect(relativeAge('garbage', now)).toBe('')
    })
})
