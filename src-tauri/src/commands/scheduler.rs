use std::fs;
use std::path::PathBuf;
use std::process::Command;

use crate::commands::zfs::{validate_pool_name, ZPOOL_BIN};
use crate::error::{AppError, Result};

const LAUNCH_AGENT_LABEL: &str = "com.avidz.zfs-scrub";
const APP_LAUNCH_AGENT_LABEL: &str = "com.avidz.zfsis";

fn get_launch_agent_path() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("~"))
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{LAUNCH_AGENT_LABEL}.plist"))
}

fn get_log_dir() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("~"))
        .join("Library")
        .join("Logs")
        .join("AvidZFS")
}

fn generate_plist(pool: &str, day: u8, hour: u8) -> String {
    let log_dir = get_log_dir();
    let stdout_log = log_dir.join("scrub.log");
    let stderr_log = log_dir.join("scrub-error.log");

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{label}</string>

    <key>ProgramArguments</key>
    <array>
        <string>{zpool_bin}</string>
        <string>scrub</string>
        <string>{pool}</string>
    </array>

    <key>StartCalendarInterval</key>
    <dict>
        <key>Weekday</key>
        <integer>{day}</integer>
        <key>Hour</key>
        <integer>{hour}</integer>
        <key>Minute</key>
        <integer>0</integer>
    </dict>

    <key>StandardOutPath</key>
    <string>{stdout}</string>

    <key>StandardErrorPath</key>
    <string>{stderr}</string>

    <key>RunAtLoad</key>
    <false/>

    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
</dict>
</plist>"#,
        label = LAUNCH_AGENT_LABEL,
        zpool_bin = ZPOOL_BIN,
        pool = pool,
        day = day,
        hour = hour,
        stdout = stdout_log.display(),
        stderr = stderr_log.display(),
    )
}

#[tauri::command]
pub fn install_scrub_schedule(pool: String, day: u8, hour: u8) -> Result<()> {
    // Validate pool name to prevent malformed plist or command injection
    validate_pool_name(&pool)?;

    // Validate day and hour ranges
    if day > 6 {
        return Err(AppError::Scheduler("Day must be 0-6 (Sunday-Saturday)".to_string()));
    }
    if hour > 23 {
        return Err(AppError::Scheduler("Hour must be 0-23".to_string()));
    }

    let plist_path = get_launch_agent_path();
    let log_dir = get_log_dir();

    // Create log directory if it doesn't exist
    fs::create_dir_all(&log_dir)?;

    // Unload existing agent if present
    let _ = unload_agent();

    // Generate and write the plist
    let plist_content = generate_plist(&pool, day, hour);
    fs::write(&plist_path, plist_content)?;

    // Load the agent
    load_agent()?;

    Ok(())
}

#[tauri::command]
pub fn uninstall_scrub_schedule() -> Result<()> {
    let plist_path = get_launch_agent_path();

    // Unload the agent
    let _ = unload_agent();

    // Remove the plist file
    if plist_path.exists() {
        fs::remove_file(&plist_path)?;
    }

    Ok(())
}

#[tauri::command]
pub fn is_schedule_installed() -> Result<bool> {
    let plist_path = get_launch_agent_path();
    Ok(plist_path.exists())
}

fn load_agent() -> Result<()> {
    let plist_path = get_launch_agent_path();

    let output = Command::new("/bin/launchctl")
        .args(["load", plist_path.to_str().unwrap_or("")])
        .output()
        .map_err(|e| AppError::Scheduler(e.to_string()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        // Ignore "already loaded" errors
        if !stderr.contains("already loaded") && !stderr.contains("Load failed: 37") {
            return Err(AppError::Scheduler(stderr.to_string()));
        }
    }

    Ok(())
}

fn unload_agent() -> Result<()> {
    let plist_path = get_launch_agent_path();

    if !plist_path.exists() {
        return Ok(());
    }

    let output = Command::new("/bin/launchctl")
        .args(["unload", plist_path.to_str().unwrap_or("")])
        .output()
        .map_err(|e| AppError::Scheduler(e.to_string()))?;

    // Ignore errors - agent might not be loaded
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        log::debug!("launchctl unload warning: {stderr}");
    }

    Ok(())
}

// App Launch at Startup functions

fn get_app_launch_agent_path() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("~"))
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{APP_LAUNCH_AGENT_LABEL}.plist"))
}

fn get_app_path() -> Option<PathBuf> {
    // Get the current executable path
    std::env::current_exe().ok().and_then(|exe_path| {
        // Navigate up to find the .app bundle
        // Typical structure: ZFS Manager.app/Contents/MacOS/zfsis
        let mut path = exe_path;
        for _ in 0..3 {
            path = path.parent()?.to_path_buf();
        }
        if path.extension().is_some_and(|ext| ext == "app") {
            Some(path)
        } else {
            None
        }
    })
}

fn generate_app_plist(app_path: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{APP_LAUNCH_AGENT_LABEL}</string>

    <key>ProgramArguments</key>
    <array>
        <string>/usr/bin/open</string>
        <string>-a</string>
        <string>{app_path}</string>
    </array>

    <key>RunAtLoad</key>
    <true/>

    <key>LaunchOnlyOnce</key>
    <true/>
</dict>
</plist>"#,
    )
}

#[tauri::command]
pub fn enable_launch_at_startup() -> Result<()> {
    let app_path = get_app_path()
        .ok_or_else(|| AppError::Scheduler("Could not determine app path".to_string()))?;

    let plist_path = get_app_launch_agent_path();

    // Ensure LaunchAgents directory exists
    if let Some(parent) = plist_path.parent() {
        fs::create_dir_all(parent)?;
    }

    // Unload existing agent if present
    let _ = unload_app_agent();

    // Generate and write the plist
    let plist_content = generate_app_plist(&app_path.to_string_lossy());
    fs::write(&plist_path, plist_content)?;

    // Load the agent
    load_app_agent()?;

    Ok(())
}

#[tauri::command]
pub fn disable_launch_at_startup() -> Result<()> {
    let plist_path = get_app_launch_agent_path();

    // Unload the agent
    let _ = unload_app_agent();

    // Remove the plist file
    if plist_path.exists() {
        fs::remove_file(&plist_path)?;
    }

    Ok(())
}

#[tauri::command]
pub fn is_launch_at_startup_enabled() -> Result<bool> {
    let plist_path = get_app_launch_agent_path();
    Ok(plist_path.exists())
}

fn load_app_agent() -> Result<()> {
    let plist_path = get_app_launch_agent_path();

    let output = Command::new("/bin/launchctl")
        .args(["load", plist_path.to_str().unwrap_or("")])
        .output()
        .map_err(|e| AppError::Scheduler(e.to_string()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        // Ignore "already loaded" errors
        if !stderr.contains("already loaded") && !stderr.contains("Load failed: 37") {
            return Err(AppError::Scheduler(stderr.to_string()));
        }
    }

    Ok(())
}

fn unload_app_agent() -> Result<()> {
    let plist_path = get_app_launch_agent_path();

    if !plist_path.exists() {
        return Ok(());
    }

    let output = Command::new("/bin/launchctl")
        .args(["unload", plist_path.to_str().unwrap_or("")])
        .output()
        .map_err(|e| AppError::Scheduler(e.to_string()))?;

    // Ignore errors - agent might not be loaded
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        log::debug!("launchctl unload app agent warning: {stderr}");
    }

    Ok(())
}
