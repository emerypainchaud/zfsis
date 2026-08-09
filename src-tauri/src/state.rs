use log::{debug, info};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::State;

use crate::commands::zfs;
use crate::database::Database;
use crate::error::Result;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub selected_pool: Option<String>,
    pub scrub_schedule_enabled: bool,
    pub scrub_day: u8,      // 0 = Sunday
    pub scrub_hour: u8,     // 0-23
    pub health_poll_interval: u32, // seconds
    pub first_launch_complete: bool,
    pub launch_at_startup: bool,
    /// Export the managed pool before the Mac sleeps - see `crate::power`.
    pub export_pool_on_sleep: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            selected_pool: None,
            // On by default on purpose - see the seeded defaults in
            // `Database::migrate_v1` for why a storage product ships scrubbing
            scrub_schedule_enabled: true,
            scrub_day: 0,  // Sunday
            scrub_hour: 3, // 3 AM
            health_poll_interval: 60,
            first_launch_complete: false,
            launch_at_startup: false,
            // On by default, and for a blunter reason than the scrub schedule: a
            // USB pool left imported across sleep can panic the kernel on wake.
            // The default has to be the one that does not lose somebody's day.
            export_pool_on_sleep: true,
        }
    }
}

pub struct AppState {
    pub db: Arc<Database>,
}

impl AppState {
    /// Create a new AppState with database connection
    /// Returns Result to allow graceful error handling on startup
    pub fn new() -> Result<Self> {
        let db = Database::new()?;
        Ok(Self {
            db: Arc::new(db),
        })
    }
}

impl AppState {
    pub fn load_settings(&self) -> Result<AppSettings> {
        let selected_pool = self.db.get_setting("selected_pool")?
            .filter(|s| !s.is_empty());

        let scrub_schedule_enabled = self.db.get_setting("scrub_schedule_enabled")?
            .map(|s| s == "true")
            .unwrap_or(true);

        let scrub_day = self.db.get_setting("scrub_day")?
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);

        let scrub_hour = self.db.get_setting("scrub_hour")?
            .and_then(|s| s.parse().ok())
            .unwrap_or(3);

        let health_poll_interval = self.db.get_setting("health_poll_interval")?
            .and_then(|s| s.parse().ok())
            .unwrap_or(60);

        let first_launch_complete = self.db.get_setting("first_launch_complete")?
            .map(|s| s == "true")
            .unwrap_or(false);

        let launch_at_startup = self.db.get_setting("launch_at_startup")?
            .map(|s| s == "true")
            .unwrap_or(false);

        // Defaults to true, like the seeded value: a database that predates this
        // setting belongs to a machine that has never had the protection.
        let export_pool_on_sleep = self.db.get_setting(crate::power::KEY_EXPORT_ON_SLEEP)?
            .map(|s| s == "true")
            .unwrap_or(true);

        Ok(AppSettings {
            selected_pool,
            scrub_schedule_enabled,
            scrub_day,
            scrub_hour,
            health_poll_interval,
            first_launch_complete,
            launch_at_startup,
            export_pool_on_sleep,
        })
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<()> {
        self.db.set_setting("selected_pool", settings.selected_pool.as_deref().unwrap_or(""))?;
        self.db.set_setting("scrub_schedule_enabled", &settings.scrub_schedule_enabled.to_string())?;
        self.db.set_setting("scrub_day", &settings.scrub_day.to_string())?;
        self.db.set_setting("scrub_hour", &settings.scrub_hour.to_string())?;
        self.db.set_setting("health_poll_interval", &settings.health_poll_interval.to_string())?;
        self.db.set_setting("first_launch_complete", &settings.first_launch_complete.to_string())?;
        self.db.set_setting("launch_at_startup", &settings.launch_at_startup.to_string())?;
        self.db.set_setting(crate::power::KEY_EXPORT_ON_SLEEP, &settings.export_pool_on_sleep.to_string())?;
        Ok(())
    }
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Result<AppSettings> {
    state.load_settings()
}

#[tauri::command]
pub fn save_settings(state: State<'_, AppState>, new_settings: AppSettings) -> Result<()> {
    state.save_settings(&new_settings)
}

// Pinned projects commands
#[tauri::command]
pub fn pin_project(state: State<'_, AppState>, project_path: String) -> Result<()> {
    state.db.pin_project(&project_path)
}

#[tauri::command]
pub fn unpin_project(state: State<'_, AppState>, project_path: String) -> Result<()> {
    state.db.unpin_project(&project_path)
}

#[tauri::command]
pub fn get_pinned_projects(state: State<'_, AppState>) -> Result<Vec<String>> {
    let pinned = state.db.get_pinned_projects()?;

    // Validate each pinned project still exists and remove stale ones
    let mut valid_projects = Vec::new();
    for project_path in pinned {
        if zfs::dataset_exists(&project_path) {
            valid_projects.push(project_path);
        } else {
            // Project no longer exists - remove from pinned and icons
            if let Err(e) = state.db.unpin_project(&project_path) {
                debug!("Failed to unpin stale project {project_path}: {e}");
            }
            if let Err(e) = state.db.remove_project_icon(&project_path) {
                debug!("Failed to remove icon for stale project {project_path}: {e}");
            }
            info!("Removed stale pinned project: {project_path}");
        }
    }

    Ok(valid_projects)
}

// Project icons commands - handles image upload, conversion to .icns, and Finder folder icons
//
// Note: the folder mountpoints these commands write to (with sudo) are always derived
// from ZFS in the backend, never accepted from the frontend. Taking paths from the
// frontend would let a compromised webview point privileged file operations at
// arbitrary locations on disk.
#[tauri::command]
pub fn upload_project_icon(
    state: State<'_, AppState>,
    project_path: String,
    image_base64: String,
) -> Result<String> {
    use crate::icons;

    // Derive the target folders from ZFS (validates project_path as a side effect)
    let folder_mountpoints = zfs::get_project_mountpoints(&project_path)?;

    // Generate unique name from project path
    let safe_name = project_path.replace("/", "_").replace(" ", "_");

    // Create .icns file from base64 image
    let icns_path = icons::create_icns_from_base64(&image_base64, &safe_name)?;
    let icns_path_str = icns_path.to_string_lossy().to_string();

    // Apply icon to all folders (project folder + partition folders)
    for mountpoint in &folder_mountpoints {
        debug!("Setting icon for: {mountpoint}");
        icons::set_folder_icon(mountpoint, &icns_path_str)?;
    }

    // Save to database
    state.db.set_project_icon(&project_path, &icns_path_str)?;

    // Return the icon as base64 PNG for display
    icons::get_icon_as_base64(&icns_path_str)
}

#[tauri::command]
pub fn get_project_icon(state: State<'_, AppState>, project_path: String) -> Result<Option<String>> {
    use crate::icons;

    if let Some(icon_path) = state.db.get_project_icon(&project_path)? {
        // Return icon as base64 PNG for display
        match icons::get_icon_as_base64(&icon_path) {
            Ok(base64) => Ok(Some(base64)),
            Err(_) => Ok(None), // Icon file may have been deleted
        }
    } else {
        Ok(None)
    }
}

#[tauri::command]
pub fn remove_project_icon(
    state: State<'_, AppState>,
    project_path: String,
) -> Result<()> {
    use crate::icons;

    // Get existing icon path
    if let Some(icon_path) = state.db.get_project_icon(&project_path)? {
        // Derive the target folders from ZFS (validates project_path as a side effect)
        let folder_mountpoints = zfs::get_project_mountpoints(&project_path)?;

        // Remove icon from all folders (project + partitions)
        for mountpoint in &folder_mountpoints {
            icons::remove_folder_icon(mountpoint)?;
        }

        // Delete the icon file
        icons::delete_icon(&icon_path)?;
    }

    // Remove from database
    state.db.remove_project_icon(&project_path)
}

/// Update a dataset path in the database after a rename or re-parent
///
/// Cascades to descendants across pinned_projects, project_icons,
/// dataset_mount_state and recent_datasets.
#[tauri::command]
pub fn update_project_path(state: State<'_, AppState>, old_path: String, new_path: String) -> Result<()> {
    state.db.update_dataset_path(&old_path, &new_path)
}

// Mount state tracking commands for auto-restore on boot

/// Set the mount state for a dataset (called after mount/unmount operations)
#[tauri::command]
pub fn set_mount_state(
    state: State<'_, AppState>,
    dataset_path: String,
    pool_name: String,
    should_be_mounted: bool,
) -> Result<()> {
    state.db.set_mount_state(&dataset_path, &pool_name, should_be_mounted)
}

/// Get all mount states for a pool (for startup restore)
#[tauri::command]
pub fn get_mount_states_for_pool(state: State<'_, AppState>, pool_name: String) -> Result<Vec<(String, bool)>> {
    state.db.get_mount_states_for_pool(&pool_name)
}

/// Restore mount states for a pool based on saved preferences
/// This imports the pool if needed and mounts/unmounts datasets according to saved state
#[tauri::command]
pub async fn restore_pool_state(state: State<'_, AppState>, pool_name: String) -> Result<RestoreResult> {
    restore_pool_state_for(&state.db, &pool_name).await
}

/// The body of [`restore_pool_state`], reachable without a Tauri `State` handle.
///
/// The wake path in `crate::power` runs the same restore from a spawned task
/// that has an `Arc<Database>` and no command invocation to borrow state from,
/// and a pool coming back after sleep has to be brought up exactly the way a
/// pool coming back after boot is - same pool root, same saved mount states,
/// same hygiene pass. Two implementations of that would drift.
pub async fn restore_pool_state_for(db: &Database, pool_name: &str) -> Result<RestoreResult> {
    use crate::commands::keychain::get_password;

    info!("Starting pool state restoration for: {pool_name}");

    let mut result = RestoreResult {
        pool_imported: false,
        datasets_mounted: 0,
        datasets_skipped: 0,
        errors: Vec::new(),
    };

    // Check if pool is already imported
    let is_imported = zfs::is_pool_imported(pool_name.to_string())?;

    if !is_imported {
        info!("Pool {pool_name} not imported, attempting import...");

        // Try to import the pool
        match zfs::import_pool(pool_name.to_string()).await {
            Ok(()) => {
                info!("Successfully imported pool: {pool_name}");
                result.pool_imported = true;
            }
            Err(e) => {
                let err_msg = format!("Failed to import pool {pool_name}: {e}");
                info!("{err_msg}");
                result.errors.push(err_msg);
                return Ok(result);
            }
        }
    } else {
        info!("Pool {pool_name} already imported");
    }

    // Get saved mount states
    let mount_states = db.get_mount_states_for_pool(pool_name)?;

    // No early return here: even with nothing to remount, the hygiene pass below
    // must still run (a freshly created pool has no saved states but needs
    // .metadata_never_index/.Trashes on every mountpoint).
    if mount_states.is_empty() {
        info!("No saved mount states for pool {pool_name}");
    }

    // Get password for mount operations
    let password = match get_password() {
        Ok(p) => p,
        Err(e) => {
            let err_msg = format!("Failed to get credentials for mount operations: {e}");
            info!("{err_msg}");
            result.errors.push(err_msg);
            return Ok(result);
        }
    };

    // The pool root comes up first and always. It is the only dataset allowed to
    // mount by itself (everything below it is `canmount=noauto`), and it is the anchor
    // `/Volumes/<pool>` that the saved mounts below hang off - a project cannot be
    // mounted into a directory that is not there. `zfs mount` on an already-mounted
    // dataset is a no-op with a non-zero exit, so a failure here is only worth a log.
    if let Err(e) = zfs::run_sudo_command(&password, zfs::ZFS_BIN, &["mount", pool_name]) {
        debug!("Pool root {pool_name} was not mounted by this pass: {e}");
    }

    // Restore mount states
    for (dataset_path, should_be_mounted) in mount_states {
        // Check if dataset still exists
        if !zfs::dataset_exists(&dataset_path) {
            debug!("Dataset no longer exists, removing from state: {dataset_path}");
            let _ = db.remove_mount_state(&dataset_path);
            result.datasets_skipped += 1;
            continue;
        }

        // Check current mount status
        let is_mounted = zfs::is_dataset_mounted(dataset_path.clone()).unwrap_or(false);

        if should_be_mounted && !is_mounted {
            // Need to mount
            debug!("Mounting dataset: {dataset_path}");
            match zfs::run_sudo_command(&password, zfs::ZFS_BIN, &["mount", &dataset_path]) {
                Ok(_) => result.datasets_mounted += 1,
                Err(e) => {
                    let err_msg = format!("Failed to mount {dataset_path}: {e}");
                    debug!("{err_msg}");
                    result.errors.push(err_msg);
                }
            }
        } else if !should_be_mounted && is_mounted {
            // Need to unmount (user had it unmounted before reboot)
            debug!("Dataset {dataset_path} should be unmounted, leaving as-is for now");
            result.datasets_skipped += 1;
        } else {
            result.datasets_skipped += 1;
        }
    }

    // One hygiene pass for the whole pool once the mount loop is done: a boot restore
    // brings up every dataset at once, and per-dataset passes would mean a burst of
    // sudo processes at the worst possible moment.
    match crate::fsops::paths::MountTable::load_for(pool_name, true) {
        Ok(table) => crate::commands::hygiene::ensure_hygiene_best_effort(
            &password,
            &table.mounted_mountpoints(),
        ),
        Err(e) => debug!("Could not list mountpoints of {pool_name} for hygiene: {e}"),
    }

    info!(
        "Pool restore complete: imported={}, mounted={}, skipped={}, errors={}",
        result.pool_imported,
        result.datasets_mounted,
        result.datasets_skipped,
        result.errors.len()
    );

    Ok(result)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    pub pool_imported: bool,
    pub datasets_mounted: u32,
    pub datasets_skipped: u32,
    pub errors: Vec<String>,
}
