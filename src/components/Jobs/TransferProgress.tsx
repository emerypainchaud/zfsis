import { cn } from '@/lib/utils';
import { formatBytes } from '@/lib/types';
import { DETERMINATE, type Progress } from '@/lib/pigeon/jobs-progress';

interface TransferProgressProps {
  /** The mode + pct decided by `pigeon/jobs-progress.ts`. Never computed here. */
  progress: Progress;
  bytes?: number;
  bytesTotal?: number;
  filesDone?: number;
  filesTotal?: number;
  /** Epoch ms, for the ETA. Omit it and no ETA is shown. */
  startedAt?: number;
  /** One-line variant for the ambient strip. */
  compact?: boolean;
  className?: string;
}

/**
 * The transfer meter.
 *
 * There are exactly three renderings and the mode picks between them:
 * a determinate gradient bar (something real was divided), an indeterminate
 * sweep (running, nothing to divide by), or no bar at all (`needs-you`, and the
 * terminal states). A percentage is only ever printed when `progress.pct` is
 * non-null - this component never derives one.
 */
export function TransferProgress({
  progress,
  bytes = 0,
  bytesTotal = 0,
  filesDone = 0,
  filesTotal = 0,
  startedAt,
  compact = false,
  className,
}: TransferProgressProps) {
  const determinate = DETERMINATE.has(progress.mode) && progress.pct !== null;
  const indeterminate = progress.mode === 'indeterminate';
  const eta = determinate ? estimateEta(bytes, bytesTotal, startedAt) : null;

  // Terminal states and `needs-you` get NO bar at all - pigeon draws a lane
  // only while there is something in flight. A grey trough labelled "Failed"
  // is a progress bar making a claim about progress that did not happen.
  if (!determinate && !indeterminate) return null;

  return (
    <div className={cn('min-w-0', className)}>
      {/* Pigeon's `.progress-container`: an 18px pill (14px compact) with the
          readout laid OVER the bar rather than under it — percentage left,
          bytes and ETA right, both in white with a 1px shadow so they stay
          legible whether the fill has reached them or not. */}
      <div
        className={cn(
          'relative w-full overflow-hidden bg-surface0',
          compact ? 'h-3.5 rounded-[7px]' : 'h-[18px] rounded-[9px]'
        )}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        // An indeterminate bar reports no value at all rather than 0, which a
        // screen reader would otherwise read out as "0 percent complete".
        aria-valuenow={determinate ? Math.round(progress.pct as number) : undefined}
        aria-valuetext={determinate ? undefined : progressLabel(progress)}
      >
        {determinate && (
          <div
            className="h-full min-w-[2%] rounded-[inherit] bg-primary/75 transition-[width] duration-500 ease-out"
            style={{ width: `${progress.pct}%` }}
          />
        )}
        {indeterminate && (
          // A travelling band, never a filling one: a bar that fills without a
          // measurement is the exact lie the progress model forbids.
          <div className="transfer-sweep absolute inset-y-0 left-0 w-[35%] rounded-[inherit] bg-gradient-to-r from-transparent via-primary to-transparent" />
        )}

        <span
          className={cn(
            'metric absolute left-0 top-0 font-bold text-white [text-shadow:0_1px_2px_rgba(0,0,0,0.5)]',
            compact ? 'pl-1.5 text-[0.55rem] leading-[14px]' : 'pl-2 text-[0.65rem] leading-[18px]'
          )}
        >
          {determinate ? `${Math.round(progress.pct as number)}%` : progressLabel(progress)}
        </span>

        {!compact && (
          <span className="metric absolute right-0 top-0 pr-2 text-[0.6rem] leading-[18px] text-white [text-shadow:0_1px_2px_rgba(0,0,0,0.5)]">
            {measurementText(progress, bytes, bytesTotal, filesDone, filesTotal)}
            {eta ? ` · ${eta}` : ''}
          </span>
        )}
      </div>
    </div>
  );
}

/** The numbers behind the bar, in the unit the bar is actually measuring. */
function measurementText(
  progress: Progress,
  bytes: number,
  bytesTotal: number,
  filesDone: number,
  filesTotal: number
): string {
  if (progress.mode === 'bytes' && bytesTotal > 0) {
    return `${formatBytes(bytes)} of ${formatBytes(bytesTotal)}`;
  }
  if (progress.mode === 'files' && filesTotal > 0) {
    return `${filesDone} of ${filesTotal} files`;
  }
  if (progress.mode === 'indeterminate') {
    // No denominator: state the raw counter, never a ratio.
    return bytes > 0 ? `${formatBytes(bytes)} so far` : `${filesDone} files so far`;
  }
  return progressLabel(progress);
}

function progressLabel(progress: Progress): string {
  switch (progress.mode) {
    case 'done':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'needs-you':
      return 'Waiting for you';
    default:
      return 'Working';
  }
}

/** Coarse ETA from the average rate so far. `null` until it means anything. */
function estimateEta(bytes: number, bytesTotal: number, startedAt?: number): string | null {
  if (!startedAt || bytesTotal <= 0 || bytes <= 0) return null;

  const elapsedMs = Date.now() - startedAt;
  // Under two seconds the average rate is dominated by startup cost and the
  // estimate swings wildly; better to show nothing than a number that halves.
  if (elapsedMs < 2000) return null;

  const remaining = bytesTotal - bytes;
  if (remaining <= 0) return null;

  const seconds = Math.round(remaining / (bytes / (elapsedMs / 1000)));
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 360) / 10}h`;
}
