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

/**
 * Validate a ZFS dataset name (project or partition)
 * Must match the Rust validation in zfs.rs
 * - Only alphanumeric, underscore, hyphen, and period allowed
 * - Cannot start with a hyphen
 * - Cannot contain '..'
 * - Max length 255 characters
 */
export function validateDatasetName(name: string): { valid: boolean; error?: string } {
  if (!name || name.length === 0) {
    return { valid: false, error: 'Name cannot be empty' };
  }

  if (name.startsWith('-')) {
    return { valid: false, error: 'Name cannot start with a hyphen' };
  }

  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) {
    return { valid: false, error: 'Name can only contain letters, numbers, underscores, hyphens, and periods' };
  }

  if (name.includes('..')) {
    return { valid: false, error: 'Name cannot contain ".."' };
  }

  if (name.length > 255) {
    return { valid: false, error: 'Name is too long (max 255 characters)' };
  }

  return { valid: true };
}
