import { KeyRound, TriangleAlert, Unplug, type LucideIcon } from 'lucide-react';
import { getHealthStatus, type HealthStatus, type PoolHealth } from '@/lib/types';

/**
 * THE RULE, and it is the whole point of this file:
 *
 *   **At most one system condition is on screen at a time, and it is never
 *   dismissible.**
 *
 * Conditions stack into a wall the moment each gets its own surface; a wall is
 * read once and then permanently ignored, which is worse than having none at
 * all. So this module resolves every persistent system condition down to the
 * single highest-priority one, and the sidebar's foot renders that, or nothing.
 *
 * It is not dismissible because it does not describe an *event* - it describes
 * the system's current state, and it self-clears the moment that state is fixed.
 * A dismiss control would let someone hide a degraded pool.
 *
 * Transient things - "scrub started", "3 files moved", "rename failed" - are
 * events, not states. They belong in the toast stack, which is dismissible and
 * disappears on its own. Nothing transient may be added here.
 *
 * The full-width banner this file used to render is GONE (it took a whole row
 * of the window to say one sentence). The resolution is unchanged; only the
 * surface moved, into the sidebar foot beside the pool it is usually about.
 */

/** A resolved system condition, or `null` when everything is fine. */
export interface SystemState {
  key: 'no-credentials' | 'pool-degraded' | 'pool-not-imported';
  /** Which tint class carries the impact class. */
  tint: 'destructive' | 'warning' | 'info';
  icon: LucideIcon;
  title: string;
  message: string;
  /**
   * The sidebar-foot line: two or three words, because that is all a 200px rail
   * has room for. The `title`/`message` pair still carries the full sentence
   * into the tooltip, so nothing is lost by shortening what is always visible.
   */
  short: string;
  /** The dot hue that goes with this condition. */
  dot: HealthStatus;
  /**
   * What the condition is ABOUT, when the surface showing it cannot know. An
   * un-imported pool is the case that needs it: the pool store has no entry for
   * a pool that isn't imported, so the sidebar would otherwise have to head the
   * line "No pool" while the line under it says "Not imported".
   */
  subject?: string;
  /** Secondary fact, when there is one worth showing. */
  detail?: string;
}

export interface SystemStateInput {
  /** `null` while the keychain has not been queried yet - unknown is not "missing". */
  hasCredentials: boolean | null;
  /** The pool the user selected in settings, if any. */
  selectedPoolName: string | null | undefined;
  /** Whether that pool is present in the imported-pool list. */
  poolImported: boolean;
  health: PoolHealth | null;
}

/**
 * Resolve the one condition worth a banner.
 *
 * Priority is by *what the user can do about it, soonest*: without credentials
 * nothing else in the app works, so it outranks a degraded pool; a degraded pool
 * outranks an un-imported one because a degraded pool is losing redundancy right
 * now, whereas an un-imported pool is merely idle.
 */
export function resolveSystemState(input: SystemStateInput): SystemState | null {
  const { hasCredentials, selectedPoolName, poolImported, health } = input;

  // `null` means "not checked yet". Only an explicit `false` is a problem.
  if (hasCredentials === false) {
    return {
      key: 'no-credentials',
      tint: 'destructive',
      icon: KeyRound,
      title: 'No credentials stored',
      message: 'Mount, create and delete need an administrator password. Add one in Settings.',
      short: 'No credentials',
      dot: 'faulted',
    };
  }

  if (health) {
    const status = getHealthStatus(health.state);
    if (status === 'faulted' || status === 'degraded') {
      return {
        key: 'pool-degraded',
        tint: status === 'faulted' ? 'destructive' : 'warning',
        icon: TriangleAlert,
        title: status === 'faulted' ? 'Pool faulted' : 'Pool degraded',
        message:
          status === 'faulted'
            ? 'The pool cannot serve data. Check the devices in Pool Health.'
            : 'The pool is running without full redundancy. Check the devices in Pool Health.',
        short: status === 'faulted' ? 'Faulted' : 'Degraded',
        dot: status,
        detail: health.errors > 0 ? `${health.errors} errors` : undefined,
      };
    }
  }

  if (selectedPoolName && !poolImported) {
    return {
      key: 'pool-not-imported',
      tint: 'info',
      icon: Unplug,
      title: 'Pool not imported',
      message: `${selectedPoolName} is not currently imported, so its datasets are unavailable.`,
      short: 'Not imported',
      dot: 'offline',
      subject: selectedPoolName,
    };
  }

  return null;
}
