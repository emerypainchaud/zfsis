export interface Pool {
  name: string;
  size: number;
  allocated: number;
  free: number;
  health: 'ONLINE' | 'DEGRADED' | 'FAULTED' | 'OFFLINE' | 'UNAVAIL' | 'REMOVED' | 'UNKNOWN';
}

export interface Project {
  name: string;
  fullPath: string;
  mountpoint: string;
  used: number;
  available: number;
  partitionCount: number;
}

export interface Partition {
  name: string;
  fullPath: string;
  mountpoint: string;
  used: number;
  available: number;
}

export interface DeviceInfo {
  name: string;
  state: string; // ONLINE, DEGRADED, FAULTED, OFFLINE, UNAVAIL, REMOVED
  readErrors: number;
  writeErrors: number;
  checksumErrors: number;
}

export interface VdevInfo {
  name: string;
  vdevType: string; // mirror, raidz1, raidz2, raidz3, stripe, log, cache, spare
  state: string;
  readErrors: number;
  writeErrors: number;
  checksumErrors: number;
  devices: DeviceInfo[];
}

export interface PoolHealth {
  state: string;
  scanStatus: ScanStatus | null;
  errors: number;
  readErrors: number;
  writeErrors: number;
  checksumErrors: number;
  capacityPercent: number;
  vdevs: VdevInfo[];
}

export interface ScanStatus {
  scanType: 'scrub' | 'resilver';
  inProgress: boolean;
  percentComplete: number;
  timeRemaining: string | null;
  errorsFound: number;
  lastCompleted: string | null;
}

export interface AppSettings {
  selectedPool: string | null;
  scrubScheduleEnabled: boolean;
  scrubDay: number; // 0 = Sunday
  scrubHour: number; // 0-23
  healthPollInterval: number; // seconds
  firstLaunchComplete: boolean;
  launchAtStartup: boolean;
}

export type HealthStatus = 'online' | 'degraded' | 'faulted' | 'offline' | 'unknown';

export function getHealthStatus(state: string): HealthStatus {
  switch (state.toUpperCase()) {
    case 'ONLINE':
      return 'online';
    case 'DEGRADED':
      return 'degraded';
    case 'FAULTED':
      return 'faulted';
    case 'OFFLINE':
    case 'UNAVAIL':
    case 'REMOVED':
      return 'offline';
    default:
      return 'unknown';
  }
}

export function formatBytes(bytes: number): string {
  // Handle zero and invalid values
  if (bytes === 0) return '0 B';
  if (bytes < 0 || !Number.isFinite(bytes)) return '0 B';

  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(
    Math.floor(Math.log(bytes) / Math.log(k)),
    sizes.length - 1
  );

  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

export function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}

/**
 * Parse a ZFS dataset path into pool and project components.
 * Returns null if the path format is invalid.
 * Expected format: "poolname/projectname" or "poolname/projectname/partitionname"
 *
 * @param path - The ZFS dataset path to parse
 * @returns Parsed path components or null if invalid
 */
export function parseDatasetPath(path: string): { pool: string; project: string; partition?: string } | null {
  // Handle null/undefined/empty
  if (!path || typeof path !== 'string') {
    return null;
  }

  // Trim and check for empty string
  const trimmedPath = path.trim();
  if (trimmedPath.length === 0) {
    return null;
  }

  // Split and validate each part
  const parts = trimmedPath.split('/');

  // Must have at least pool and project
  if (parts.length < 2) {
    return null;
  }

  // Validate each part is non-empty after trimming
  for (const part of parts) {
    const trimmedPart = part.trim();
    if (trimmedPart.length === 0) {
      return null;
    }
    // Check for path traversal attempts
    if (trimmedPart === '..' || trimmedPart === '.') {
      return null;
    }
  }

  const pool = parts[0].trim();
  const project = parts[1].trim();
  const partition = parts.length > 2 ? parts.slice(2).map(p => p.trim()).join('/') : undefined;

  return { pool, project, partition };
}
