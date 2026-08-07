import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronRight, Hourglass, Loader2, TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useJobStore, selectStripRows, selectStripSummary, stripDetail } from '@/stores/jobStore';

/** How often the strip re-evaluates retention and the ETA. */
const TICK_MS = 1000;

/**
 * The 25px ambient job strip.
 *
 * Renders **nothing** when there is nothing to say - an always-present empty
 * strip trains people to stop looking at it. Its meter and its text both come
 * from `stripSummary`, which averages only the rows that carry a real
 * measurement, so the aggregate cannot be more confident than its parts.
 */
export function JobsStrip() {
  const jobs = useJobStore((state) => state.jobs);
  const live = useJobStore((state) => state.live);
  const setDrawerOpen = useJobStore((state) => state.setDrawerOpen);

  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const rows = selectStripRows({ jobs, live }, now);
  // Idle means zero footprint, not an empty band. This early return is the
  // strip's whole contract - do not replace it with a "No jobs" placeholder.
  if (rows.length === 0) return null;

  const summary = selectStripSummary({ jobs, live }, now);
  // The leading job's own phase - what the strip adds beyond the counts. With a
  // queue this can also be "waiting", which is the honest thing to say when the
  // only live rows are ones that have not started.
  const detail = stripDetail(rows);

  return (
    // Pigeon's `.jstrip`, to the pixel: 25px border-box on the crust plane,
    // 0.66rem type, a bold count, a truncating phase detail, then the meter
    // pinned right. Everything about it is sized so it reads as a LINE at the
    // foot of the frame, not as a band that has taken a slice of the pane.
    <button
      type="button"
      onClick={() => setDrawerOpen(true)}
      aria-label={`${summary.text} — open the jobs panel`}
      title="Jobs — click for the full panel"
      className="focus-token group flex h-[25px] w-full shrink-0 items-center gap-sp-2 border-t border-surface0 bg-crust px-[10px] text-left text-[0.66rem] text-overlay1 transition-colors duration-token hover:bg-[color-mix(in_srgb,hsl(var(--foreground))_4%,hsl(var(--crust)))] hover:text-foreground"
    >
      {/* The state glyph. Hue is the state: live, needs-you, failed, done. */}
      <span
        className={cn(
          'inline-flex shrink-0',
          summary.running > 0
            ? 'text-info'
            : summary.queued > 0
              ? 'text-overlay1'
              : summary.failed > 0
                ? 'text-destructive'
                : 'text-success'
        )}
        aria-hidden="true"
      >
        {summary.running > 0 ? (
          <Loader2 className="h-[11px] w-[11px] animate-spin" strokeWidth={2} />
        ) : summary.queued > 0 ? (
          // Waiting is not working: an hourglass, and deliberately not a spinner.
          <Hourglass className="h-[11px] w-[11px]" strokeWidth={2} />
        ) : summary.failed > 0 ? (
          <TriangleAlert className="h-[11px] w-[11px]" strokeWidth={2} />
        ) : (
          <CheckCircle2 className="h-[11px] w-[11px]" strokeWidth={2} />
        )}
      </span>

      <span className="shrink-0 whitespace-nowrap font-bold tracking-[0.02em] text-subtext0">
        {summary.text}
      </span>

      {detail && <span className="min-w-0 truncate text-overlay0">{detail}</span>}

      <span className="min-w-[6px] flex-1" />

      {/* 110×3px exactly — a meter, not a progress bar. It is ambient: you
          should be able to read it out of the corner of your eye and never
          have to look directly at it. */}
      {summary.meter === 'determinate' && (
        <>
          <span className="h-[3px] w-[110px] shrink-0 overflow-hidden rounded-[2px] bg-surface0">
            <span
              className="block h-full rounded-[2px] bg-info transition-[width] [transition-duration:250ms] ease-linear"
              style={{ width: `${summary.pct ?? 0}%` }}
            />
          </span>
          <span className="metric min-w-[26px] shrink-0 text-right text-overlay0">
            {Math.round(summary.pct ?? 0)}%
          </span>
        </>
      )}
      {summary.meter === 'indeterminate' && (
        // Running, but nothing to divide by: a sweep, never a fabricated width.
        <span className="h-[3px] w-[110px] shrink-0 overflow-hidden rounded-[2px] bg-surface0">
          <span className="transfer-sweep block h-full w-[35%] rounded-[2px] bg-info" />
        </span>
      )}

      <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
    </button>
  );
}
