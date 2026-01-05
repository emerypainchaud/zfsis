use log::{debug, info};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::State;

use crate::commands::zfs;
use crate::database::Database;
use crate::error::Result;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    pub selected_pool: Option<String>,
    pub scrub_schedule_enabled: bool,
    pub scrub_day: u8,      // 0 = Sunday
    pub scrub_hour: u8,     // 0-23
    pub health_poll_interval: u32, // seconds
    pub first_launch_complete: bool,
    pub launch_at_startup: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            selected_pool: None,
            scrub_schedule_enabled: true,
            scrub_day: 0,  // Sunday
            scrub_hour: 3, // 3 AM
            health_poll_interval: 60,
            first_launch_complete: false,
            launch_at_startup: false,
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

        Ok(AppSettings {
            selected_pool,
            scrub_schedule_enabled,
            scrub_day,
            scrub_hour,
            health_poll_interval,
            first_launch_complete,
            launch_at_startup,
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

// Additional database commands for recent projects and history

#[tauri::command]
pub fn add_recent_project(state: State<'_, AppState>, pool_name: String, project_name: String) -> Result<()> {
    state.db.add_recent_project(&pool_name, &project_name)
}

#[tauri::command]
pub fn get_recent_projects(state: State<'_, AppState>, limit: i32) -> Result<Vec<(String, String)>> {
    state.db.get_recent_projects(limit)
}

#[tauri::command]
pub fn log_mount_action(state: State<'_, AppState>, dataset_path: String, action: String) -> Result<()> {
    state.db.log_mount_action(&dataset_path, &action)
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

#[tauri::command]
pub fn is_project_pinned(state: State<'_, AppState>, project_path: String) -> Result<bool> {
    state.db.is_project_pinned(&project_path)
}

// Project icons commands - handles image upload, conversion to .icns, and Finder folder icons
#[tauri::command]
pub fn upload_project_icon(
    state: State<'_, AppState>,
    project_path: String,
    folder_mountpoints: Vec<String>,
    image_base64: String,
) -> Result<String> {
    use crate::icons;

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
pub fn get_project_icon_path(state: State<'_, AppState>, project_path: String) -> Result<Option<String>> {
    state.db.get_project_icon(&project_path)
}

#[tauri::command]
pub fn get_all_project_icons(state: State<'_, AppState>) -> Result<Vec<(String, String)>> {
    state.db.get_all_project_icons()
}

#[tauri::command]
pub fn remove_project_icon(
    state: State<'_, AppState>,
    project_path: String,
    folder_mountpoints: Vec<String>,
) -> Result<()> {
    use crate::icons;

    // Get existing icon path
    if let Some(icon_path) = state.db.get_project_icon(&project_path)? {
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

#[tauri::command]
pub fn reapply_folder_icon(state: State<'_, AppState>, project_path: String, folder_mountpoints: Vec<String>) -> Result<()> {
    use crate::icons;

    if let Some(icon_path) = state.db.get_project_icon(&project_path)? {
        for mountpoint in &folder_mountpoints {
            icons::set_folder_icon(mountpoint, &icon_path)?;
        }
    }
    Ok(())
}

/// Update project path in database tables after a rename
/// This updates pinned_projects, project_icons, and recent_projects
#[tauri::command]
pub fn update_project_path(state: State<'_, AppState>, old_path: String, new_path: String) -> Result<()> {
    state.db.update_project_path(&old_path, &new_path)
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
    use crate::commands::keychain::get_password;

    info!("Starting pool state restoration for: {pool_name}");

    let mut result = RestoreResult {
        pool_imported: false,
        datasets_mounted: 0,
        datasets_skipped: 0,
        errors: Vec::new(),
    };

    // Check if pool is already imported
    let is_imported = zfs::is_pool_imported(pool_name.clone())?;

    if !is_imported {
        info!("Pool {pool_name} not imported, attempting import...");

        // Try to import the pool
        match zfs::import_pool(pool_name.clone()).await {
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
    let mount_states = state.db.get_mount_states_for_pool(&pool_name)?;

    if mount_states.is_empty() {
        info!("No saved mount states for pool {pool_name}");
        return Ok(result);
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

    // Restore mount states
    for (dataset_path, should_be_mounted) in mount_states {
        // Check if dataset still exists
        if !zfs::dataset_exists(&dataset_path) {
            debug!("Dataset no longer exists, removing from state: {dataset_path}");
            let _ = state.db.remove_mount_state(&dataset_path);
            result.datasets_skipped += 1;
            continue;
        }

        // Check current mount status
        let is_mounted = zfs::is_dataset_mounted(dataset_path.clone()).unwrap_or(false);

        if should_be_mounted && !is_mounted {
            // Need to mount
            debug!("Mounting dataset: {dataset_path}");
            match mount_dataset_internal(&password, &dataset_path) {
                Ok(()) => result.datasets_mounted += 1,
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

    info!(
        "Pool restore complete: imported={}, mounted={}, skipped={}, errors={}",
        result.pool_imported,
        result.datasets_mounted,
        result.datasets_skipped,
        result.errors.len()
    );

    Ok(result)
}

/// Internal helper to mount a dataset with sudo
fn mount_dataset_internal(password: &str, dataset_path: &str) -> Result<()> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let mut child = Command::new("/usr/bin/sudo")
        .arg("-S")
        .arg(zfs::ZFS_BIN)
        .args(["mount", dataset_path])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| crate::error::AppError::ZfsCommand(e.to_string()))?;

    if let Some(mut stdin) = child.stdin.take() {
        writeln!(stdin, "{password}")
            .map_err(|e| crate::error::AppError::ZfsCommand(format!("Failed to write to stdin: {e}")))?;
    }

    let output = child
        .wait_with_output()
        .map_err(|e| crate::error::AppError::ZfsCommand(e.to_string()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(crate::error::AppError::ZfsCommand(stderr.to_string()));
    }

    Ok(())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct RestoreResult {
    pub pool_imported: bool,
    pub datasets_mounted: u32,
    pub datasets_skipped: u32,
    pub errors: Vec<String>,
}
