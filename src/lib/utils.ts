import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * Creates a debounced function that delays invoking func until after wait milliseconds
 * have elapsed since the last time the debounced function was invoked.
 */
export function debounce<T extends (...args: Parameters<T>) => ReturnType<T>>(
  func: T,
  wait: number
): (...args: Parameters<T>) => void {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  return (...args: Parameters<T>) => {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
    timeoutId = setTimeout(() => {
      func(...args);
      timeoutId = null;
    }, wait);
  };
}

/**
 * Creates a throttled function that only invokes func at most once per wait period.
 */
export function throttle<T extends (...args: Parameters<T>) => ReturnType<T>>(
  func: T,
  wait: number
): (...args: Parameters<T>) => void {
  let lastCall = 0;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  return (...args: Parameters<T>) => {
    const now = Date.now();
    const remaining = wait - (now - lastCall);

    if (remaining <= 0) {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      lastCall = now;
      func(...args);
    } else if (!timeoutId) {
      timeoutId = setTimeout(() => {
        lastCall = Date.now();
        timeoutId = null;
        func(...args);
      }, remaining);
    }
  };
}

/**
 * Simple cache for async function results with TTL
 */
export class AsyncCache<T> {
  private cache: Map<string, { value: T; expires: number }> = new Map();
  private ttlMs: number;

  constructor(ttlMs: number = 5000) {
    this.ttlMs = ttlMs;
  }

  async get(key: string, fetcher: () => Promise<T>): Promise<T> {
    const cached = this.cache.get(key);
    const now = Date.now();

    if (cached && cached.expires > now) {
      return cached.value;
    }

    const value = await fetcher();
    this.cache.set(key, { value, expires: now + this.ttlMs });
    return value;
  }

  invalidate(key: string): void {
    this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
  }
}

/** The backend's own ceiling for one dataset name segment. */
export const MAX_DATASET_NAME_LENGTH = 255;

/**
 * Cheap, universal checks on a dataset name, for the CREATE and RENAME dialogs.
 *
 * Deliberately not a copy of the backend's rule, and this is the same bargain
 * `PromptDialog` already makes for file names: "Name validation is deliberately
 * NOT duplicated here … a second copy of those rules in the webview is a copy
 * that drifts." It had drifted. The frontend enforced an ASCII-only character
 * class (`/^[a-zA-Z0-9_.-]+$/`) while the backend tests `char::is_alphanumeric`,
 * which is Unicode-aware — so `CAFÉ_2026`, `Ökonomie` and `納品` were all names
 * ZFS and the backend accept, refused by a dialog that would not even let the
 * button be pressed. There is no error message to read in that state and nothing
 * to appeal to; the name is simply unavailable, for no reason the app gives.
 *
 * So what stays here is only what is true everywhere and costs nothing:
 *
 *   • a name must exist
 *   • no `/` — that is the dataset path separator, not a character in a name
 *   • no leading `-` — every ZFS command would read it as a flag
 *   • a length bound
 *
 * Everything else — shell metacharacters, `..`, spaces, whatever ZFS itself
 * refuses — is checked by the backend on every call and comes back as a message
 * the dialogs already surface as a toast. One authority, and it is the one that
 * actually performs the operation.
 */
export function validateDatasetName(name: string): { valid: boolean; error?: string } {
  if (!name || name.length === 0) {
    return { valid: false, error: 'Name cannot be empty' };
  }

  if (name.includes('/')) {
    return { valid: false, error: 'Name cannot contain "/"' };
  }

  if (name.startsWith('-')) {
    return { valid: false, error: 'Name cannot start with a hyphen' };
  }

  if (name.length > MAX_DATASET_NAME_LENGTH) {
    return {
      valid: false,
      error: `Name is too long (max ${MAX_DATASET_NAME_LENGTH} characters)`,
    };
  }

  return { valid: true };
}
