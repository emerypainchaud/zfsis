// Ported from pigeon (internal, gitlab.pitchblackcompany.com/operations/infrastructure/pigeon) core/ui/src/lib/util/datetime.js — internal-use license.
//
// Goal #276: file-browser timestamp formatting.
//
// formatDateTime replaces the old date-only `toLocaleDateString('en-CA')` —
// operators asked for time-of-day (Goal #230's easy half; the Created/btime
// column remains #230's own scope). Fixed month names keep the column width
// stable (tabular layout) regardless of locale.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** A value `new Date()` accepts: an ISO string, an epoch-ms number, or a Date. */
export type DateInput = string | number | Date | null | undefined

// "Jul 4, 14:32" (browser-local time). '' / invalid → '—'.
export function formatDateTime(dateStr: DateInput): string {
    if (!dateStr) return '—'
    const d = new Date(dateStr)
    if (isNaN(d.getTime())) return '—'
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${hh}:${mm}`
}

// Coarse relative age for tooltips: "just now" / "3h ago" / "5d ago" /
// "2mo ago" / "1y ago". `now` injectable for tests.
export function relativeAge(dateStr: DateInput, now: number = Date.now()): string {
    if (!dateStr) return ''
    const t = new Date(dateStr).getTime()
    if (isNaN(t)) return ''
    const h = Math.floor((now - t) / 3600000)
    if (h < 1) return 'just now'
    if (h < 24) return `${h}h ago`
    const days = Math.floor(h / 24)
    if (days < 30) return `${days}d ago`
    const months = Math.floor(days / 30)
    if (months < 12) return `${months}mo ago`
    return `${Math.floor(days / 365)}y ago`
}
