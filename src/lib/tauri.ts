import { invoke } from '@tauri-apps/api/core';
import type {
  Pool,
  PoolHealth,
  ScanStatus,
  AppSettings,
  DeviceInfo,
  VdevInfo,
  DatasetNode,
  DirEntry,
  DirPage,
  JobRecord,
  JobProgress,
  CloneCapability,
  ConflictPolicy,
} from './types';

// Runtime type validation helpers
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && !Number.isNaN(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function validatePool(data: unknown): data is Pool {
  if (!isObject(data)) return false;
  return (
    isString(data.name) &&
    isNumber(data.size) &&
    isNumber(data.allocated) &&
    isNumber(data.free) &&
    isString(data.health)
  );
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || value === undefined || typeof value === 'string';
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || value === undefined || isNumber(value);
}

/**
 * Validate a dataset node and, recursively, every descendant.
 *
 * A malformed node anywhere in the tree invalidates the whole tree rather than
 * being silently pruned: a missing subtree would read as "those datasets are
 * gone", which is exactly the wrong thing to tell someone about their storage.
 */
function validateDatasetNode(data: unknown): data is DatasetNode {
  if (!isObject(data)) return false;
  if (
    !isString(data.name) ||
    !isString(data.fullPath) ||
    !isString(data.mountpoint) ||
    !isNumber(data.used) ||
    !isNumber(data.available) ||
    !isBoolean(data.mounted) ||
    !Array.isArray(data.children)
  ) {
    return false;
  }
  return data.children.every(validateDatasetNode);
}

function validateDirEntry(data: unknown): data is DirEntry {
  if (!isObject(data)) return false;
  return (
    isString(data.name) &&
    isNumber(data.size) &&
    isNumber(data.mtimeMs) &&
    isString(data.kind) &&
    isBoolean(data.isDir) &&
    isBoolean(data.isHidden)
  );
}

function validateDirPage(data: unknown): data is DirPage {
  if (!isObject(data)) return false;
  if (!Array.isArray(data.entries) || !isNumber(data.total) || !isBoolean(data.hasMore)) {
    return false;
  }
  return data.entries.every(validateDirEntry);
}

/** Also used on the `file-job-finished` payload, which is a full record. */
export function validateJobRecord(data: unknown): data is JobRecord {
  if (!isObject(data)) return false;
  return (
    isString(data.id) &&
    isString(data.kind) &&
    isString(data.state) &&
    isString(data.phase) &&
    Array.isArray(data.sources) &&
    data.sources.every(isString) &&
    isStringOrNull(data.destDir) &&
    isNumberOrNull(data.totalFiles) &&
    isNumber(data.doneFiles) &&
    isNumberOrNull(data.totalBytes) &&
    isNumber(data.doneBytes) &&
    isNumber(data.renamedCount) &&
    isNumber(data.skippedCount) &&
    isNumber(data.errorCount) &&
    isStringOrNull(data.tier) &&
    Array.isArray(data.errors) &&
    isBoolean(data.sudoUsed) &&
    isStringOrNull(data.currentPath) &&
    // Tolerated as ABSENT: history rows written before the queue existed carry
    // no such field, and the 24h drawer must not reject yesterday.
    (data.queuePosition === undefined || isNumberOrNull(data.queuePosition)) &&
    isString(data.createdAt)
  );
}

/**
 * Validate a `file-job-progress` payload.
 *
 * The denominators (`totalBytes`/`totalFiles`) are deliberately allowed to be
 * null - that is the backend saying "nothing to divide by yet", and the UI has
 * to be able to see the difference between that and zero.
 */
export function validateJobProgress(data: unknown): data is JobProgress {
  if (!isObject(data)) return false;
  return (
    isString(data.jobId) &&
    isString(data.state) &&
    isString(data.phase) &&
    isString(data.progressKind) &&
    isNumber(data.doneBytes) &&
    isNumberOrNull(data.totalBytes) &&
    isNumber(data.doneFiles) &&
    isNumberOrNull(data.totalFiles) &&
    // Tolerated as ABSENT: history rows written before the queue existed carry
    // no such field, and the 24h drawer must not reject yesterday.
    (data.queuePosition === undefined || isNumberOrNull(data.queuePosition)) &&
    isNumber(data.errorCount)
  );
}

function validateCloneCapability(data: unknown): data is CloneCapability {
  if (!isObject(data)) return false;
  return (
    isString(data.pool) &&
    isBoolean(data.supported) &&
    isStringOrNull(data.method) &&
    isString(data.feature) &&
    isString(data.detail)
  );
}

function validateScanStatus(data: unknown): data is ScanStatus {
  if (!isObject(data)) return false;
  return (
    isString(data.scanType) &&
    (data.scanType === 'scrub' || data.scanType === 'resilver') &&
    isBoolean(data.inProgress) &&
    isNumber(data.percentComplete) &&
    (data.timeRemaining === null || isString(data.timeRemaining)) &&
    isNumber(data.errorsFound) &&
    (data.lastCompleted === null || isString(data.lastCompleted))
  );
}

function validateDeviceInfo(data: unknown): data is DeviceInfo {
  if (!isObject(data)) return false;
  return (
    isString(data.name) &&
    isString(data.state) &&
    isNumber(data.readErrors) &&
    isNumber(data.writeErrors) &&
    isNumber(data.checksumErrors)
  );
}

function validateVdevInfo(data: unknown): data is VdevInfo {
  if (!isObject(data)) return false;
  if (
    !isString(data.name) ||
    !isString(data.vdevType) ||
    !isString(data.state) ||
    !isNumber(data.readErrors) ||
    !isNumber(data.writeErrors) ||
    !isNumber(data.checksumErrors) ||
    !Array.isArray(data.devices)
  ) {
    return false;
  }
  // Validate each device in the array
  for (const device of data.devices) {
    if (!validateDeviceInfo(device)) {
      return false;
    }
  }
  return true;
}

function validatePoolHealth(data: unknown): data is PoolHealth {
  if (!isObject(data)) return false;
  // Validate state is a known health status
  const validStates = ['ONLINE', 'DEGRADED', 'FAULTED', 'OFFLINE', 'UNAVAIL', 'REMOVED', 'UNKNOWN'];
  const state = isString(data.state) ? data.state.toUpperCase() : '';
  if (
    !isString(data.state) ||
    !validStates.includes(state) ||
    !(data.scanStatus === null || validateScanStatus(data.scanStatus)) ||
    !isNumber(data.errors) ||
    !isNumber(data.readErrors) ||
    !isNumber(data.writeErrors) ||
    !isNumber(data.checksumErrors) ||
    !isNumber(data.capacityPercent) ||
    !Array.isArray(data.vdevs)
  ) {
    return false;
  }
  // Validate each vdev in the array
  for (const vdev of data.vdevs) {
    if (!validateVdevInfo(vdev)) {
      return false;
    }
  }
  return true;
}

function validateAppSettings(data: unknown): data is AppSettings {
  if (!isObject(data)) return false;
  return (
    (data.selectedPool === null || isString(data.selectedPool)) &&
    isBoolean(data.scrubScheduleEnabled) &&
    isNumber(data.scrubDay) &&
    isNumber(data.scrubHour) &&
    isNumber(data.healthPollInterval) &&
    isBoolean(data.firstLaunchComplete) &&
    isBoolean(data.launchAtStartup) &&
    isBoolean(data.exportPoolOnSleep)
  );
}

function assertValidArray<T>(
  data: unknown[],
  validator: (item: unknown) => item is T,
  typeName: string
): T[] {
  const result: T[] = [];
  for (const item of data) {
    if (!validator(item)) {
      console.warn(`Invalid ${typeName} in array:`, item);
      continue; // Skip invalid items instead of throwing
    }
    result.push(item);
  }
  return result;
}

// Payload structs are serialized as camelCase by the backend (`#[serde(rename_all =
// "camelCase")]`), so no case conversion is needed in either direction. Command
// *arguments* are converted camelCase -> snake_case by Tauri itself.

// ZFS Commands
export async function listPools(): Promise<Pool[]> {
  const result = await invoke<unknown[]>('list_pools');
  return assertValidArray(result, validatePool, 'Pool');
}

/**
 * The whole dataset hierarchy of a pool in one backend call.
 *
 * One `zfs list -r` replaces the old per-project listing, per-project partition
 * count and separate mount-status sweep - it is also where `mounted` comes from,
 * so nothing else needs to ask.
 *
 * @param pool - The pool name
 */
export async function getDatasetTree(pool: string): Promise<DatasetNode> {
  const result = await invoke<unknown>('get_dataset_tree', { pool });
  if (!validateDatasetNode(result)) {
    throw new Error('Invalid dataset tree returned from backend');
  }
  return result;
}

/**
 * Create a dataset anywhere in the hierarchy - year group, project, partition or
 * root-level global partition are all just datasets.
 *
 * @param parentPath - The parent dataset (the pool itself for a top-level one)
 * @param name - The new dataset's name (one path segment)
 */
export async function createDataset(parentPath: string, name: string): Promise<DatasetNode> {
  const result = await invoke<unknown>('create_dataset', { parentPath, name });
  if (!validateDatasetNode(result)) {
    throw new Error('Invalid dataset data returned from backend');
  }
  return result;
}

export async function deleteDataset(datasetPath: string): Promise<void> {
  await invoke('delete_dataset', { datasetPath });
}

export async function renameDataset(datasetPath: string, newName: string): Promise<void> {
  await invoke('rename_dataset', { datasetPath, newName });
}

/**
 * Re-parent a dataset, keeping its name. One `zfs rename`, so the whole subtree
 * moves with it - and, like a rename, the caller must follow up with
 * {@link updateProjectPath} to cascade pins, icons and mount state.
 *
 * @param datasetPath - The dataset to move
 * @param newParentPath - Its new parent (the pool itself for a global partition)
 */
export async function moveDataset(datasetPath: string, newParentPath: string): Promise<void> {
  await invoke('move_dataset', { datasetPath, newParentPath });
}

// Mount/Unmount Commands
export async function mountDataset(datasetPath: string): Promise<void> {
  await invoke('mount_dataset', { datasetPath });
}

export async function unmountDataset(datasetPath: string): Promise<void> {
  await invoke('unmount_dataset', { datasetPath });
}

/** Mount a dataset and every descendant, deepest-parent-first. */
export async function mountRecursive(datasetPath: string): Promise<void> {
  await invoke('mount_recursive', { datasetPath });
}

/** Unmount a dataset and every descendant, deepest-child-first. */
export async function unmountRecursive(datasetPath: string): Promise<void> {
  await invoke('unmount_recursive', { datasetPath });
}

export async function isDatasetMounted(datasetPath: string): Promise<boolean> {
  return invoke<boolean>('is_dataset_mounted', { datasetPath });
}

// Permissions Commands
export async function reapplyPermissions(datasetPath: string): Promise<void> {
  await invoke('reapply_permissions', { datasetPath });
}

/** Re-apply 777 + volume hygiene to a dataset and every mounted descendant. */
export async function reapplyPermissionsRecursive(datasetPath: string): Promise<void> {
  await invoke('reapply_permissions_recursive', { datasetPath });
}

// Health Commands
export async function getPoolStatus(pool: string): Promise<PoolHealth> {
  const result = await invoke<unknown>('get_pool_status', { pool });
  if (!validatePoolHealth(result)) {
    throw new Error('Invalid pool health data returned from backend');
  }
  return result;
}

export async function triggerScrub(pool: string): Promise<void> {
  await invoke('trigger_scrub', { pool });
}

export async function getScrubStatus(pool: string): Promise<ScanStatus | null> {
  const result = await invoke<unknown | null>('get_scrub_status', { pool });
  if (!result) return null;
  if (!validateScanStatus(result)) {
    console.warn('Invalid scan status data returned from backend:', result);
    return null;
  }
  return result;
}

// Keychain Commands
export async function storeCredentials(password: string): Promise<void> {
  await invoke('store_credentials', { password });
}

export async function hasCredentials(): Promise<boolean> {
  return invoke<boolean>('has_credentials');
}

export async function clearCredentials(): Promise<void> {
  await invoke('clear_credentials');
}

export async function validateCredentials(): Promise<boolean> {
  return invoke<boolean>('validate_credentials');
}

// Scheduler Commands
export async function installScrubSchedule(pool: string, day: number, hour: number): Promise<void> {
  await invoke('install_scrub_schedule', { pool, day, hour });
}

export async function uninstallScrubSchedule(): Promise<void> {
  await invoke('uninstall_scrub_schedule');
}

export async function isScheduleInstalled(): Promise<boolean> {
  return invoke<boolean>('is_schedule_installed');
}

// Launch at Startup Commands
export async function enableLaunchAtStartup(): Promise<void> {
  await invoke('enable_launch_at_startup');
}

export async function disableLaunchAtStartup(): Promise<void> {
  await invoke('disable_launch_at_startup');
}

export async function isLaunchAtStartupEnabled(): Promise<boolean> {
  return invoke<boolean>('is_launch_at_startup_enabled');
}

// Settings Commands
export async function getSettings(): Promise<AppSettings> {
  const result = await invoke<unknown>('get_settings');
  if (!validateAppSettings(result)) {
    throw new Error('Invalid settings data returned from backend');
  }
  return result;
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  await invoke('save_settings', { newSettings: settings });
}

// Pinned projects
export async function pinProject(projectPath: string): Promise<void> {
  await invoke('pin_project', { projectPath });
}

export async function unpinProject(projectPath: string): Promise<void> {
  await invoke('unpin_project', { projectPath });
}

export async function getPinnedProjects(): Promise<string[]> {
  return invoke<string[]>('get_pinned_projects');
}

// Project icons - Uploads image, converts to .icns, and applies as Finder folder icon
// Returns base64 PNG of the icon for display in the app

/**
 * Upload an image and set it as the project's folder icon in Finder
 *
 * The folders the icon is written to are derived from ZFS in the backend (the project
 * mountpoint plus its partitions); they are deliberately not passed from here, since
 * the backend applies them with sudo.
 *
 * @param projectPath - The ZFS dataset path (e.g., "pool/project")
 * @param imageBase64 - Base64-encoded image data (PNG or JPEG)
 * @returns Base64-encoded PNG of the processed icon for display
 */
export async function uploadProjectIcon(
  projectPath: string,
  imageBase64: string
): Promise<string> {
  return invoke<string>('upload_project_icon', { projectPath, imageBase64 });
}

/**
 * Get the project icon as base64 PNG for display
 * @param projectPath - The ZFS dataset path
 * @returns Base64-encoded PNG or null if no icon set
 */
export async function getProjectIcon(projectPath: string): Promise<string | null> {
  return invoke<string | null>('get_project_icon', { projectPath });
}

/**
 * Remove the project icon from the database and Finder folders
 * (target folders are derived from ZFS in the backend)
 * @param projectPath - The ZFS dataset path
 */
export async function removeProjectIcon(projectPath: string): Promise<void> {
  await invoke('remove_project_icon', { projectPath });
}

// Project path update (for rename operations)

/**
 * Update project path in database tables after a rename
 * This updates pinned_projects, project_icons, and recent_projects
 * @param oldPath - The old project path (e.g., "pool/oldname")
 * @param newPath - The new project path (e.g., "pool/newname")
 */
export async function updateProjectPath(oldPath: string, newPath: string): Promise<void> {
  await invoke('update_project_path', { oldPath, newPath });
}

// Tray Commands

/**
 * Refresh the system tray menu to reflect current pinned projects and their mount status
 * Call this after pinning/unpinning projects or after mount/unmount operations
 */
export async function refreshTray(): Promise<void> {
  await invoke('refresh_tray');
}

// Pool import commands for auto-import on boot

/**
 * Check if a pool is currently imported (available)
 * @param pool - The pool name to check
 */
export async function isPoolImported(pool: string): Promise<boolean> {
  return invoke<boolean>('is_pool_imported', { pool });
}

/**
 * List pools that are available for import (not currently imported)
 */
export async function listImportablePools(): Promise<string[]> {
  return invoke<string[]>('list_importable_pools');
}

/**
 * Import a ZFS pool
 * @param pool - The pool name to import
 */
export async function importPool(pool: string): Promise<void> {
  await invoke('import_pool', { pool });
}

/**
 * Export a ZFS pool (unmounts all datasets first)
 * @param pool - The pool name to export
 */
export async function exportPool(pool: string): Promise<void> {
  await invoke('export_pool', { pool });
}

// Mount state tracking for auto-restore on boot

/**
 * Set the mount state for a dataset (called after mount/unmount operations)
 * @param datasetPath - The dataset path
 * @param poolName - The pool name the dataset belongs to
 * @param shouldBeMounted - Whether the dataset should be mounted
 */
export async function setMountState(
  datasetPath: string,
  poolName: string,
  shouldBeMounted: boolean
): Promise<void> {
  await invoke('set_mount_state', { datasetPath, poolName, shouldBeMounted });
}

/**
 * Get all mount states for a pool
 * @param poolName - The pool name
 * @returns Array of [datasetPath, shouldBeMounted] tuples
 */
export async function getMountStatesForPool(poolName: string): Promise<Array<[string, boolean]>> {
  return invoke<Array<[string, boolean]>>('get_mount_states_for_pool', { poolName });
}

/**
 * Result of pool state restoration
 */
export interface RestoreResult {
  poolImported: boolean;
  datasetsMounted: number;
  datasetsSkipped: number;
  errors: string[];
}

function validateRestoreResult(data: unknown): data is RestoreResult {
  if (!isObject(data)) return false;
  return (
    isBoolean(data.poolImported) &&
    isNumber(data.datasetsMounted) &&
    isNumber(data.datasetsSkipped) &&
    Array.isArray(data.errors) &&
    data.errors.every((e) => isString(e))
  );
}

/**
 * Restore pool state on startup - imports pool if needed and mounts datasets based on saved state
 * @param poolName - The pool name to restore
 */
export async function restorePoolState(poolName: string): Promise<RestoreResult> {
  const result = await invoke<unknown>('restore_pool_state', { poolName });
  if (!validateRestoreResult(result)) {
    throw new Error('Invalid restore result data returned from backend');
  }
  return result;
}

// Volume hygiene (Spotlight exclusion + Finder trash) and Empty Trash
//
// Like the icon commands, these never take a filesystem path: the backend derives every
// mountpoint it touches from `zfs list`, because it applies them with sudo.

/** Trash held by one mounted dataset. */
export interface TrashEntry {
  datasetPath: string;
  mountpoint: string;
  bytes: number;
}

/** Finder trash across every mounted dataset of a pool. */
export interface TrashUsage {
  totalBytes: number;
  entries: TrashEntry[];
}

/** Event carrying batched job progress. Jobs are identified by `jobId`. */
export const FILE_JOB_PROGRESS_EVENT = 'file-job-progress';

/** Event carrying the full final `JobRecord` of a job that just ended. */
export const FILE_JOB_FINISHED_EVENT = 'file-job-finished';

/** Event carrying the parent directories a job touched, so panes can refresh. */
export const FS_CHANGED_EVENT = 'fs-changed';

/** Job states that mean the job will not report again. */
export const TERMINAL_JOB_STATES = ['completed', 'completedWithErrors', 'failed', 'cancelled'];

function validateTrashEntry(data: unknown): data is TrashEntry {
  if (!isObject(data)) return false;
  return isString(data.datasetPath) && isString(data.mountpoint) && isNumber(data.bytes);
}

function validateTrashUsage(data: unknown): data is TrashUsage {
  if (!isObject(data)) return false;
  if (!isNumber(data.totalBytes) || !Array.isArray(data.entries)) return false;
  return data.entries.every(validateTrashEntry);
}

/** Payload of the `fs-changed` event: the parent directories a job touched. */
export function validateFsChanged(data: unknown): data is { paths: string[] } {
  if (!isObject(data) || !Array.isArray(data.paths)) return false;
  return data.paths.every(isString);
}

/**
 * Re-apply volume hygiene to every mounted dataset of a pool and prune database rows
 * for datasets that no longer exist
 * @param pool - The pool name
 * @returns Number of mountpoints treated
 */
export async function reconcilePoolHygiene(pool: string): Promise<number> {
  const result = await invoke<unknown>('reconcile_pool_hygiene', { pool });
  if (!isNumber(result)) {
    throw new Error('Invalid hygiene result returned from backend');
  }
  return result;
}

/**
 * How much Finder trash every mounted dataset of a pool is holding
 * @param pool - The pool name
 */
export async function getTrashUsage(pool: string): Promise<TrashUsage> {
  const result = await invoke<unknown>('get_trash_usage', { pool });
  if (!validateTrashUsage(result)) {
    throw new Error('Invalid trash usage data returned from backend');
  }
  return result;
}

/**
 * Empty the Finder trash of every mounted dataset of a pool, as a background job
 * @param pool - The pool name
 * @returns The job id, which `file-job-progress` events are tagged with
 */
export async function emptyTrash(pool: string): Promise<string> {
  const result = await invoke<unknown>('empty_trash', { pool });
  if (!isObject(result) || !isString(result.jobId)) {
    throw new Error('Invalid job data returned from backend');
  }
  return result.jobId;
}

// File browser
//
// Unlike the dataset commands, these DO take filesystem paths - but every one of
// them is resolved backend-side against the ZFS mount table before it reaches the
// filesystem, so a path outside a mounted dataset is rejected there, not here.

/**
 * One page of a directory listing, name-sorted.
 *
 * A render directory can hold hundreds of thousands of frames, so listings are
 * paginated; `total` is the real entry count regardless of the page size.
 *
 * @param path - Absolute path inside a mounted dataset
 * @param options - Paging and whether dotfiles are included
 */
export async function listDirectory(
  path: string,
  options: { offset?: number; limit?: number; includeHidden?: boolean } = {}
): Promise<DirPage> {
  const result = await invoke<unknown>('list_directory', {
    path,
    offset: options.offset,
    limit: options.limit,
    includeHidden: options.includeHidden,
  });
  if (!validateDirPage(result)) {
    throw new Error('Invalid directory listing returned from backend');
  }
  return result;
}

/**
 * Create a folder inside an existing, mounted directory
 * @returns The absolute path of the new folder
 */
export async function createDirectory(parentPath: string, name: string): Promise<string> {
  return invoke<string>('create_directory', { parentPath, name });
}

/**
 * Rename a file or folder in place
 * @returns The absolute path it now has
 */
export async function renameEntry(path: string, newName: string): Promise<string> {
  return invoke<string>('rename_entry', { path, newName });
}

/**
 * Whether moves between this pool's datasets can be instant (block cloning).
 *
 * The probe is empirical and cached backend-side; pass `refresh` to force it.
 */
export async function getCloneCapability(
  pool: string,
  refresh: boolean = false
): Promise<CloneCapability> {
  const result = await invoke<unknown>('get_clone_capability', { pool, refresh });
  if (!validateCloneCapability(result)) {
    throw new Error('Invalid clone capability returned from backend');
  }
  return result;
}

/**
 * Queue a move of `sources` into `destDir` as a background job
 * @returns The job id, which `file-job-progress` events are tagged with
 */
export async function enqueueMoveJob(
  sources: string[],
  destDir: string,
  conflictPolicy?: ConflictPolicy
): Promise<string> {
  const result = await invoke<unknown>('enqueue_move_job', { sources, destDir, conflictPolicy });
  if (!isObject(result) || !isString(result.jobId)) {
    throw new Error('Invalid job data returned from backend');
  }
  return result.jobId;
}

/**
 * Queue a permanent delete of `paths` as a background job
 * @returns The job id
 */
export async function enqueueDeleteJob(paths: string[]): Promise<string> {
  const result = await invoke<unknown>('enqueue_delete_job', { paths });
  if (!isObject(result) || !isString(result.jobId)) {
    throw new Error('Invalid job data returned from backend');
  }
  return result.jobId;
}

/**
 * Live jobs plus recent history, newest first
 * @param sinceHours - How far back the history reaches (default 24)
 */
export async function listJobs(sinceHours?: number): Promise<JobRecord[]> {
  const result = await invoke<unknown[]>('list_jobs', { sinceHours });
  return assertValidArray(result, validateJobRecord, 'JobRecord');
}

export async function getJob(jobId: string): Promise<JobRecord> {
  const result = await invoke<unknown>('get_job', { jobId });
  if (!validateJobRecord(result)) {
    throw new Error('Invalid job data returned from backend');
  }
  return result;
}

/**
 * Ask a running job to stop. Cancellation is cooperative: workers check between
 * files and between copy chunks, so nothing is left half-written.
 */
export async function cancelJob(jobId: string): Promise<void> {
  await invoke('cancel_job', { jobId });
}
