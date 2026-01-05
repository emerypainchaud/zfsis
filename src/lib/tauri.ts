import { invoke } from '@tauri-apps/api/core';
import type { Pool, Project, Partition, PoolHealth, ScanStatus, AppSettings, DeviceInfo, VdevInfo } from './types';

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

function validateProject(data: unknown): data is Project {
  if (!isObject(data)) return false;
  return (
    isString(data.name) &&
    isString(data.fullPath) &&
    isString(data.mountpoint) &&
    isNumber(data.used) &&
    isNumber(data.available) &&
    isNumber(data.partitionCount)
  );
}

function validatePartition(data: unknown): data is Partition {
  if (!isObject(data)) return false;
  return (
    isString(data.name) &&
    isString(data.fullPath) &&
    isString(data.mountpoint) &&
    isNumber(data.used) &&
    isNumber(data.available)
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
    isBoolean(data.launchAtStartup)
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

// Helper to convert snake_case to camelCase
function toCamelCase<T>(obj: unknown): T {
  if (Array.isArray(obj)) {
    return obj.map((item) => toCamelCase(item)) as T;
  }
  if (obj !== null && typeof obj === 'object') {
    return Object.keys(obj).reduce((acc, key) => {
      const camelKey = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
      (acc as Record<string, unknown>)[camelKey] = toCamelCase((obj as Record<string, unknown>)[key]);
      return acc;
    }, {} as Record<string, unknown>) as T;
  }
  return obj as T;
}

// Helper to convert camelCase to snake_case
function toSnakeCase<T>(obj: unknown): T {
  if (Array.isArray(obj)) {
    return obj.map((item) => toSnakeCase(item)) as T;
  }
  if (obj !== null && typeof obj === 'object') {
    return Object.keys(obj).reduce((acc, key) => {
      const snakeKey = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
      (acc as Record<string, unknown>)[snakeKey] = toSnakeCase((obj as Record<string, unknown>)[key]);
      return acc;
    }, {} as Record<string, unknown>) as T;
  }
  return obj as T;
}

// ZFS Commands
export async function listPools(): Promise<Pool[]> {
  const result = await invoke<unknown[]>('list_pools');
  const converted = toCamelCase<unknown[]>(result);
  return assertValidArray(converted, validatePool, 'Pool');
}

export async function listProjects(pool: string): Promise<Project[]> {
  const result = await invoke<unknown[]>('list_projects', { pool });
  const converted = toCamelCase<unknown[]>(result);
  return assertValidArray(converted, validateProject, 'Project');
}

export async function listPartitions(projectPath: string): Promise<Partition[]> {
  const result = await invoke<unknown[]>('list_partitions', { projectPath });
  const converted = toCamelCase<unknown[]>(result);
  return assertValidArray(converted, validatePartition, 'Partition');
}

export async function createProject(pool: string, name: string): Promise<Project> {
  const result = await invoke<unknown>('create_project', { pool, name });
  const converted = toCamelCase<unknown>(result);
  if (!validateProject(converted)) {
    throw new Error('Invalid project data returned from backend');
  }
  return converted;
}

export async function createPartition(projectPath: string, name: string): Promise<Partition> {
  const result = await invoke<unknown>('create_partition', { projectPath, name });
  const converted = toCamelCase<unknown>(result);
  if (!validatePartition(converted)) {
    throw new Error('Invalid partition data returned from backend');
  }
  return converted;
}

export async function deleteDataset(datasetPath: string): Promise<void> {
  await invoke('delete_dataset', { datasetPath });
}

export async function renameDataset(datasetPath: string, newName: string): Promise<void> {
  await invoke('rename_dataset', { datasetPath, newName });
}

// Mount/Unmount Commands
export async function mountDataset(datasetPath: string): Promise<void> {
  await invoke('mount_dataset', { datasetPath });
}

export async function unmountDataset(datasetPath: string): Promise<void> {
  await invoke('unmount_dataset', { datasetPath });
}

export async function mountProjectRecursive(pool: string, project: string): Promise<void> {
  await invoke('mount_project_recursive', { pool, project });
}

export async function unmountProjectRecursive(pool: string, project: string): Promise<void> {
  await invoke('unmount_project_recursive', { pool, project });
}

export async function isDatasetMounted(datasetPath: string): Promise<boolean> {
  return invoke<boolean>('is_dataset_mounted', { datasetPath });
}

// Permissions Commands
export async function reapplyPermissions(datasetPath: string): Promise<void> {
  await invoke('reapply_permissions', { datasetPath });
}

export async function reapplyPermissionsRecursive(pool: string, project: string): Promise<void> {
  await invoke('reapply_permissions_recursive', { pool, project });
}

// Health Commands
export async function getPoolStatus(pool: string): Promise<PoolHealth> {
  const result = await invoke<unknown>('get_pool_status', { pool });
  const converted = toCamelCase<unknown>(result);
  if (!validatePoolHealth(converted)) {
    throw new Error('Invalid pool health data returned from backend');
  }
  return converted;
}

export async function triggerScrub(pool: string): Promise<void> {
  await invoke('trigger_scrub', { pool });
}

export async function getScrubStatus(pool: string): Promise<ScanStatus | null> {
  const result = await invoke<unknown | null>('get_scrub_status', { pool });
  if (!result) return null;
  const converted = toCamelCase<unknown>(result);
  if (!validateScanStatus(converted)) {
    console.warn('Invalid scan status data returned from backend:', converted);
    return null;
  }
  return converted;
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
  const converted = toCamelCase<unknown>(result);
  if (!validateAppSettings(converted)) {
    throw new Error('Invalid settings data returned from backend');
  }
  return converted;
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  const snakeSettings = toSnakeCase(settings);
  await invoke('save_settings', { newSettings: snakeSettings });
}

// Database history commands
export async function addRecentProject(poolName: string, projectName: string): Promise<void> {
  await invoke('add_recent_project', { poolName, projectName });
}

export async function getRecentProjects(limit: number = 10): Promise<Array<[string, string]>> {
  return invoke<Array<[string, string]>>('get_recent_projects', { limit });
}

export async function logMountAction(datasetPath: string, action: 'mount' | 'unmount'): Promise<void> {
  await invoke('log_mount_action', { datasetPath, action });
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

export async function isProjectPinned(projectPath: string): Promise<boolean> {
  return invoke<boolean>('is_project_pinned', { projectPath });
}

// Project icons - Uploads image, converts to .icns, and applies as Finder folder icon
// Returns base64 PNG of the icon for display in the app

/**
 * Upload an image and set it as the project's folder icon in Finder
 * @param projectPath - The ZFS dataset path (e.g., "pool/project")
 * @param folderMountpoints - Array of folder paths where the icon should be applied (project + partitions)
 * @param imageBase64 - Base64-encoded image data (PNG or JPEG)
 * @returns Base64-encoded PNG of the processed icon for display
 */
export async function uploadProjectIcon(
  projectPath: string,
  folderMountpoints: string[],
  imageBase64: string
): Promise<string> {
  return invoke<string>('upload_project_icon', { projectPath, folderMountpoints, imageBase64 });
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
 * Get the file path to the .icns icon file
 * @param projectPath - The ZFS dataset path
 * @returns Path to .icns file or null if no icon set
 */
export async function getProjectIconPath(projectPath: string): Promise<string | null> {
  return invoke<string | null>('get_project_icon_path', { projectPath });
}

/**
 * Get all project icons (projectPath -> iconFilePath)
 */
export async function getAllProjectIcons(): Promise<Map<string, string>> {
  const result = await invoke<Array<[string, string]>>('get_all_project_icons');
  const map = new Map<string, string>();
  for (const [path, iconPath] of result) {
    map.set(path, iconPath);
  }
  return map;
}

/**
 * Remove the project icon from the database and Finder folders
 * @param projectPath - The ZFS dataset path
 * @param folderMountpoints - Array of folder paths to remove the icon from (project + partitions)
 */
export async function removeProjectIcon(projectPath: string, folderMountpoints: string[]): Promise<void> {
  await invoke('remove_project_icon', { projectPath, folderMountpoints });
}

/**
 * Reapply the stored icon to the Finder folders (useful after remounting)
 * @param projectPath - The ZFS dataset path
 * @param folderMountpoints - Array of folder paths to apply the icon to (project + partitions)
 */
export async function reapplyFolderIcon(projectPath: string, folderMountpoints: string[]): Promise<void> {
  await invoke('reapply_folder_icon', { projectPath, folderMountpoints });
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
  const converted = toCamelCase<unknown>(result);
  if (!validateRestoreResult(converted)) {
    throw new Error('Invalid restore result data returned from backend');
  }
  return converted;
}
