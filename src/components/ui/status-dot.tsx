import { cn } from '@/lib/utils';
import type { HealthStatus } from '@/lib/types';

/**
 * The smallest possible statement of a state: a coloured dot.
 *
 * Used wherever the state is already named beside it (a pool name, a dataset
 * row) so the dot only has to carry the *hue*, not the word. It is
 * `aria-hidden` for exactly that reason - the accessible name lives on the
 * label next to it, and a screen reader announcing "green circle" adds nothing.
 */
const DOT_TINT: Record<HealthStatus, string> = {
  online: 'bg-success',
  degraded: 'bg-warning',
  faulted: 'bg-destructive',
  offline: 'bg-muted-foreground',
  unknown: 'bg-muted-foreground',
};

export function StatusDot({
  status,
  /** Pulse is reserved for "live and healthy" - it must not become decoration. */
  pulse = false,
  className,
}: {
  status: HealthStatus;
  pulse?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn('relative inline-flex h-2 w-2 shrink-0 rounded-pill', DOT_TINT[status], className)}
      aria-hidden="true"
    >
      {pulse && (
        <span
          className={cn('absolute inset-0 animate-ping rounded-pill opacity-50', DOT_TINT[status])}
        />
      )}
    </span>
  );
}
