use log::warn;
use serde::{Deserialize, Serialize};
use std::process::Command;
use std::thread;
use std::time::Duration;
use crate::error::{AppError, Result};

/// ZFS binary path - configurable via environment variable or default location
pub const ZFS_BIN: &str = match option_env!("ZFS_BIN_PATH") {
    Some(path) => path,
    None => "/usr/local/zfs/bin/zfs",
};

/// Zpool binary path - configurable via environment variable or default location
pub const ZPOOL_BIN: &str = match option_env!("ZPOOL_BIN_PATH") {
    Some(path) => path,
    None => "/usr/local/zfs/bin/zpool",
};

/// Maximum retries for transient ZFS command failures
const MAX_RETRIES: u32 = 3;
/// Base delay between retries in milliseconds
const RETRY_DELAY_MS: u64 = 500;

/// Validate a ZFS dataset or pool name
/// Valid names contain only alphanumeric characters, underscores, hyphens, and periods
/// Names cannot start with a hyphen or be empty
pub fn validate_pool_name(name: &str) -> Result<()> {
    validate_dataset_name(name)
}

fn validate_dataset_name(name: &str) -> Result<()> {
    if name.is_empty() {
        return Err(AppError::Io("Dataset name cannot be empty".to_string()));
    }

    if name.starts_with('-') {
        return Err(AppError::Io("Dataset name cannot start with a hyphen".to_string()));
    }

    // Check for invalid characters
    if !name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-' || c == '.') {
        return Err(AppError::Io(
            "Dataset name can only contain letters, numbers, underscores, hyphens, and periods".to_string()
        ));
    }

    // Check for path traversal attempts
    if name.contains("..") {
        return Err(AppError::Io("Dataset name cannot contain '..'".to_string()));
    }

    // Check for shell metacharacters
    if name.contains('$') || name.contains('`') || name.contains('\\') ||
       name.contains(';') || name.contains('&') || name.contains('|') ||
       name.contains('<') || name.contains('>') || name.contains('\'') ||
       name.contains('"') || name.contains('\0') {
        return Err(AppError::Io("Dataset name contains invalid characters".to_string()));
    }

    // Reasonable length limit
    if name.len() > 255 {
        return Err(AppError::Io("Dataset name is too long (max 255 characters)".to_string()));
    }

    Ok(())
}

/// Validate a full dataset path (pool/project or pool/project/partition)
fn validate_dataset_path(path: &str) -> Result<()> {
    if path.is_empty() {
        return Err(AppError::Io("Dataset path cannot be empty".to_string()));
    }

    for part in path.split('/') {
        validate_dataset_name(part)?;
    }

    Ok(())
}

/// Check if a ZFS dataset exists
/// This is a public utility function used by multiple modules
pub fn dataset_exists(dataset_path: &str) -> bool {
    let output = Command::new(ZFS_BIN)
        .args(["list", "-H", "-o", "name", dataset_path])
        .output();

    match output {
        Ok(output) => output.status.success() && !output.stdout.is_empty(),
        Err(_) => false,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pool {
    pub name: String,
    pub size: u64,
    pub allocated: u64,
    pub free: u64,
    pub health: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Dataset {
    pub name: String,
    pub full_path: String,
    pub mountpoint: String,
    pub used: u64,
    pub available: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub name: String,
    pub full_path: String,
    pub mountpoint: String,
    pub used: u64,
    pub available: u64,
    pub partition_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Partition {
    pub name: String,
    pub full_path: String,
    pub mountpoint: String,
    pub used: u64,
    pub available: u64,
}

/// Parse a ZFS size string (e.g., "1G", "512M", "100K") to bytes
pub(crate) fn parse_size(s: &str) -> u64 {
    let s = s.trim();
    if s == "-" || s.is_empty() {
        return 0;
    }

    let multiplier = match s.chars().last() {
        Some('K') => 1024u64,
        Some('M') => 1024u64 * 1024,
        Some('G') => 1024u64 * 1024 * 1024,
        Some('T') => 1024u64 * 1024 * 1024 * 1024,
        Some('P') => 1024u64 * 1024 * 1024 * 1024 * 1024,
        _ => 1,
    };

    let num_str: String = s.chars().take_while(|c| c.is_numeric() || *c == '.').collect();
    let num: f64 = num_str.parse().unwrap_or(0.0);

    (num * multiplier as f64) as u64
}

fn run_zfs_command(args: &[&str]) -> Result<String> {
    let output = Command::new(ZFS_BIN)
        .args(args)
        .output()
        .map_err(|e| AppError::ZfsCommand(e.to_string()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::ZfsCommand(stderr.to_string()));
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub fn run_zpool_command(args: &[&str]) -> Result<String> {
    let output = Command::new(ZPOOL_BIN)
        .args(args)
        .output()
        .map_err(|e| AppError::ZfsCommand(e.to_string()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::ZfsCommand(stderr.to_string()));
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// Check if an error is transient and worth retrying
pub(crate) fn is_transient_error(stderr: &str) -> bool {
    stderr.contains("device busy") ||
    stderr.contains("dataset is busy") ||
    stderr.contains("temporarily unavailable") ||
    stderr.contains("Resource temporarily unavailable") ||
    stderr.contains("try again")
}

fn run_sudo_command(password: &str, cmd: &str, args: &[&str]) -> Result<String> {
    run_sudo_command_with_retry(password, cmd, args, MAX_RETRIES)
}

fn run_sudo_command_with_retry(password: &str, cmd: &str, args: &[&str], max_retries: u32) -> Result<String> {
    use std::io::Write;
    use std::process::Stdio;

    let mut last_error: Option<AppError> = None;

    for attempt in 0..=max_retries {
        if attempt > 0 {
            // Exponential backoff: 500ms, 1000ms, 2000ms
            let delay = RETRY_DELAY_MS * (1 << (attempt - 1));
            thread::sleep(Duration::from_millis(delay));
        }

        let mut child = match Command::new("/usr/bin/sudo")
            .arg("-S")
            .arg(cmd)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                last_error = Some(AppError::ZfsCommand(e.to_string()));
                continue;
            }
        };

        if let Some(mut stdin) = child.stdin.take() {
            if let Err(e) = writeln!(stdin, "{password}") {
                // Kill the child process to prevent zombie processes
                let _ = child.kill();
                let _ = child.wait();
                last_error = Some(AppError::ZfsCommand(format!("Failed to write to stdin: {e}")));
                continue;
            }
        }

        let output = match child.wait_with_output() {
            Ok(o) => o,
            Err(e) => {
                last_error = Some(AppError::ZfsCommand(e.to_string()));
                continue;
            }
        };

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.contains("incorrect password") || stderr.contains("Sorry") {
                return Err(AppError::InvalidCredentials);
            }

            // Check if this is a transient error worth retrying
            if is_transient_error(&stderr) && attempt < max_retries {
                last_error = Some(AppError::ZfsCommand(stderr.to_string()));
                continue;
            }

            return Err(AppError::ZfsCommand(stderr.to_string()));
        }

        return Ok(String::from_utf8_lossy(&output.stdout).to_string());
    }

    Err(last_error.unwrap_or_else(|| AppError::ZfsCommand("Command failed after retries".to_string())))
}

#[tauri::command]
pub fn list_pools() -> Result<Vec<Pool>> {
    let output = run_zpool_command(&["list", "-H", "-o", "name,size,alloc,free,health"])?;

    let pools: Vec<Pool> = output
        .lines()
        .filter(|line| !line.is_empty())
        .map(|line| {
            let parts: Vec<&str> = line.split('\t').collect();
            Pool {
                name: parts.first().unwrap_or(&"").to_string(),
                size: parse_size(parts.get(1).unwrap_or(&"0")),
                allocated: parse_size(parts.get(2).unwrap_or(&"0")),
                free: parse_size(parts.get(3).unwrap_or(&"0")),
                health: parts.get(4).unwrap_or(&"UNKNOWN").to_string(),
            }
        })
        .collect();

    Ok(pools)
}

#[tauri::command]
pub fn list_projects(pool: String) -> Result<Vec<Project>> {
    // List datasets one level deep under the pool
    let output = run_zfs_command(&[
        "list",
        "-H",
        "-o",
        "name,used,avail,mountpoint",
        "-r",
        "-d",
        "1",
        &pool,
    ])?;

    let mut projects: Vec<Project> = Vec::new();

    for line in output.lines() {
        if line.is_empty() {
            continue;
        }

        let parts: Vec<&str> = line.split('\t').collect();
        let full_path = parts.first().unwrap_or(&"").to_string();

        // Skip the pool itself
        if full_path == pool {
            continue;
        }

        let name = full_path
            .strip_prefix(&format!("{pool}/"))
            .unwrap_or(&full_path)
            .to_string();

        // Count partitions (sub-datasets)
        let partition_count = count_partitions(&full_path).unwrap_or(0);

        projects.push(Project {
            name,
            full_path: full_path.clone(),
            mountpoint: parts.get(3).unwrap_or(&"").to_string(),
            used: parse_size(parts.get(1).unwrap_or(&"0")),
            available: parse_size(parts.get(2).unwrap_or(&"0")),
            partition_count,
        });
    }

    Ok(projects)
}

fn count_partitions(project_path: &str) -> Result<usize> {
    let output = run_zfs_command(&["list", "-H", "-o", "name", "-r", "-d", "1", project_path])?;

    // Subtract 1 to exclude the project itself
    let count = output.lines().filter(|l| !l.is_empty()).count();
    Ok(if count > 0 { count - 1 } else { 0 })
}

#[tauri::command]
pub fn list_partitions(project_path: String) -> Result<Vec<Partition>> {
    let output = run_zfs_command(&[
        "list",
        "-H",
        "-o",
        "name,used,avail,mountpoint",
        "-r",
        "-d",
        "1",
        &project_path,
    ])?;

    let mut partitions: Vec<Partition> = Vec::new();

    for line in output.lines() {
        if line.is_empty() {
            continue;
        }

        let parts: Vec<&str> = line.split('\t').collect();
        let full_path = parts.first().unwrap_or(&"").to_string();

        // Skip the project itself
        if full_path == project_path {
            continue;
        }

        let name = full_path
            .rsplit('/')
            .next()
            .unwrap_or(&full_path)
            .to_string();

        partitions.push(Partition {
            name,
            full_path: full_path.clone(),
            mountpoint: parts.get(3).unwrap_or(&"").to_string(),
            used: parse_size(parts.get(1).unwrap_or(&"0")),
            available: parse_size(parts.get(2).unwrap_or(&"0")),
        });
    }

    Ok(partitions)
}

#[tauri::command]
pub async fn create_project(pool: String, name: String) -> Result<Project> {
    use crate::commands::keychain::get_password;

    // Validate inputs
    validate_dataset_name(&pool)?;
    validate_dataset_name(&name)?;

    let password = get_password()?;
    let dataset_path = format!("{pool}/{name}");

    // Create the dataset
    run_sudo_command(&password, ZFS_BIN, &["create", &dataset_path])?;

    // Get the mountpoint
    let mountpoint_output = run_zfs_command(&["get", "-H", "-o", "value", "mountpoint", &dataset_path])?;
    let mountpoint = mountpoint_output.trim().to_string();

    // Set permissions to 777 (rwx for all users)
    // This is intentional for Avid/media workflows where multiple users and applications
    // need full read/write access to project files. ZFS datasets are typically mounted
    // with root ownership, so this ensures the current user can access the content.
    run_sudo_command(&password, "/bin/chmod", &["777", &mountpoint])?;

    Ok(Project {
        name,
        full_path: dataset_path,
        mountpoint,
        used: 0,
        available: 0,
        partition_count: 0,
    })
}

#[tauri::command]
pub async fn create_partition(project_path: String, name: String) -> Result<Partition> {
    use crate::commands::keychain::get_password;

    // Validate inputs
    validate_dataset_path(&project_path)?;
    validate_dataset_name(&name)?;

    let password = get_password()?;
    let dataset_path = format!("{project_path}/{name}");

    // Create the dataset
    run_sudo_command(&password, ZFS_BIN, &["create", &dataset_path])?;

    // Get the mountpoint
    let mountpoint_output = run_zfs_command(&["get", "-H", "-o", "value", "mountpoint", &dataset_path])?;
    let mountpoint = mountpoint_output.trim().to_string();

    // Set permissions to 777 (rwx for all users)
    // This is intentional for Avid/media workflows where multiple users and applications
    // need full read/write access to project files. ZFS datasets are typically mounted
    // with root ownership, so this ensures the current user can access the content.
    run_sudo_command(&password, "/bin/chmod", &["777", &mountpoint])?;

    Ok(Partition {
        name,
        full_path: dataset_path,
        mountpoint,
        used: 0,
        available: 0,
    })
}

#[tauri::command]
pub async fn delete_dataset(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate input
    validate_dataset_path(&dataset_path)?;

    let password = get_password()?;

    // Destroy the dataset recursively
    run_sudo_command(
        &password,
        ZFS_BIN,
        &["destroy", "-r", &dataset_path],
    )?;

    Ok(())
}

#[tauri::command]
pub async fn rename_dataset(dataset_path: String, new_name: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate inputs
    validate_dataset_path(&dataset_path)?;
    validate_dataset_name(&new_name)?;

    let password = get_password()?;

    // Build the new full path: take parent path and append new name
    let parent_path = dataset_path.rsplit_once('/')
        .map(|(parent, _)| parent)
        .ok_or_else(|| AppError::Io("Invalid dataset path".to_string()))?;

    let new_path = format!("{parent_path}/{new_name}");

    // Rename the dataset using zfs rename
    run_sudo_command(
        &password,
        ZFS_BIN,
        &["rename", &dataset_path, &new_path],
    )?;

    Ok(())
}

#[tauri::command]
pub fn get_dataset_info(dataset_path: String) -> Result<Dataset> {
    // Validate input
    validate_dataset_path(&dataset_path)?;

    let output = run_zfs_command(&[
        "list",
        "-H",
        "-o",
        "name,used,avail,mountpoint",
        &dataset_path,
    ])?;

    let line = output.lines().next().ok_or_else(|| {
        AppError::DatasetNotFound(dataset_path.clone())
    })?;

    let parts: Vec<&str> = line.split('\t').collect();
    let full_path = parts.first().unwrap_or(&"").to_string();
    let name = full_path.rsplit('/').next().unwrap_or(&full_path).to_string();

    Ok(Dataset {
        name,
        full_path,
        mountpoint: parts.get(3).unwrap_or(&"").to_string(),
        used: parse_size(parts.get(1).unwrap_or(&"0")),
        available: parse_size(parts.get(2).unwrap_or(&"0")),
    })
}

#[tauri::command]
pub async fn mount_dataset(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate input
    validate_dataset_path(&dataset_path)?;

    let password = get_password()?;

    run_sudo_command(
        &password,
        ZFS_BIN,
        &["mount", &dataset_path],
    )?;

    Ok(())
}

#[tauri::command]
pub async fn unmount_dataset(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate input
    validate_dataset_path(&dataset_path)?;

    let password = get_password()?;

    run_sudo_command(
        &password,
        ZFS_BIN,
        &["unmount", &dataset_path],
    )?;

    Ok(())
}

#[tauri::command]
pub async fn mount_project_recursive(pool: String, project: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate inputs
    validate_dataset_name(&pool)?;
    validate_dataset_name(&project)?;

    let password = get_password()?;
    let project_path = format!("{pool}/{project}");

    // Mount all datasets under this project
    let output = run_zfs_command(&["list", "-H", "-r", "-o", "name", &project_path])?;

    let mut failed_datasets: Vec<String> = Vec::new();
    for line in output.lines() {
        let dataset = line.trim();
        if !dataset.is_empty() {
            if let Err(e) = run_sudo_command(
                &password,
                ZFS_BIN,
                &["mount", dataset],
            ) {
                // Log the error but continue with other datasets
                warn!("Failed to mount {dataset}: {e}");
                failed_datasets.push(dataset.to_string());
            }
        }
    }

    // Report partial failures
    if !failed_datasets.is_empty() {
        return Err(AppError::ZfsCommand(format!(
            "Failed to mount {} dataset(s): {}",
            failed_datasets.len(),
            failed_datasets.join(", ")
        )));
    }

    Ok(())
}

#[tauri::command]
pub async fn unmount_project_recursive(pool: String, project: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate inputs
    validate_dataset_name(&pool)?;
    validate_dataset_name(&project)?;

    let password = get_password()?;
    let project_path = format!("{pool}/{project}");

    // Unmount all datasets under this project (in reverse order - children first)
    let output = run_zfs_command(&["list", "-H", "-r", "-o", "name", &project_path])?;

    let datasets: Vec<&str> = output.lines().collect();
    let mut failed_datasets: Vec<String> = Vec::new();
    for dataset in datasets.iter().rev() {
        let dataset = dataset.trim();
        if !dataset.is_empty() {
            if let Err(e) = run_sudo_command(
                &password,
                ZFS_BIN,
                &["unmount", dataset],
            ) {
                // Log the error but continue with other datasets
                warn!("Failed to unmount {dataset}: {e}");
                failed_datasets.push(dataset.to_string());
            }
        }
    }

    // Report partial failures
    if !failed_datasets.is_empty() {
        return Err(AppError::ZfsCommand(format!(
            "Failed to unmount {} dataset(s): {}",
            failed_datasets.len(),
            failed_datasets.join(", ")
        )));
    }

    Ok(())
}

#[tauri::command]
pub async fn reapply_permissions(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate input
    validate_dataset_path(&dataset_path)?;

    let password = get_password()?;

    // Get mountpoint
    let mountpoint_output = run_zfs_command(&["get", "-H", "-o", "value", "mountpoint", &dataset_path])?;
    let mountpoint = mountpoint_output.trim();

    if mountpoint.is_empty() || mountpoint == "-" || mountpoint == "none" {
        return Err(AppError::ZfsCommand("Dataset is not mounted".to_string()));
    }

    // Set permissions to 777 (rwx for all users)
    // This is intentional for Avid/media workflows where multiple users and applications
    // need full read/write access to project files. ZFS datasets are typically mounted
    // with root ownership, so this ensures the current user can access the content.
    run_sudo_command(&password, "/bin/chmod", &["777", mountpoint])?;

    Ok(())
}

#[tauri::command]
pub async fn reapply_permissions_recursive(pool: String, project: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate inputs
    validate_dataset_name(&pool)?;
    validate_dataset_name(&project)?;

    let password = get_password()?;
    let project_path = format!("{pool}/{project}");

    // Get all datasets under this project
    let output = run_zfs_command(&["list", "-H", "-r", "-o", "name,mountpoint", &project_path])?;

    // Set permissions to 777 (rwx for all users) on each dataset
    // This is intentional for Avid/media workflows where multiple users and applications
    // need full read/write access to project files. ZFS datasets are typically mounted
    // with root ownership, so this ensures the current user can access the content.
    let mut failed_paths: Vec<String> = Vec::new();
    for line in output.lines() {
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() >= 2 {
            let mountpoint = parts[1].trim();
            if !mountpoint.is_empty() && mountpoint != "-" && mountpoint != "none" {
                if let Err(e) = run_sudo_command(&password, "/bin/chmod", &["777", mountpoint]) {
                    warn!("Failed to set permissions on {mountpoint}: {e}");
                    failed_paths.push(mountpoint.to_string());
                }
            }
        }
    }

    // Report partial failures
    if !failed_paths.is_empty() {
        return Err(AppError::ZfsCommand(format!(
            "Failed to set permissions on {} path(s): {}",
            failed_paths.len(),
            failed_paths.join(", ")
        )));
    }

    Ok(())
}

#[tauri::command]
pub fn is_dataset_mounted(dataset_path: String) -> Result<bool> {
    // Validate input
    validate_dataset_path(&dataset_path)?;

    let output = run_zfs_command(&["get", "-H", "-o", "value", "mounted", &dataset_path])?;
    Ok(output.trim().to_lowercase() == "yes")
}

// Pool import commands for auto-import on boot

/// Check if a pool is currently imported (available)
#[tauri::command]
pub fn is_pool_imported(pool: String) -> Result<bool> {
    validate_pool_name(&pool)?;

    let output = std::process::Command::new(ZPOOL_BIN)
        .args(["list", "-H", "-o", "name", &pool])
        .output()
        .map_err(|e| AppError::ZfsCommand(e.to_string()))?;

    Ok(output.status.success())
}

/// List pools that are available for import (not currently imported)
#[tauri::command]
pub fn list_importable_pools() -> Result<Vec<String>> {
    use crate::commands::keychain::get_password;

    let password = get_password()?;

    // Run zpool import to list importable pools
    // The output format is:
    //   pool: <poolname>
    //     id: <id>
    //     state: <state>
    //     ...
    let output = run_sudo_command(&password, ZPOOL_BIN, &["import"])?;

    let mut pools = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("pool:") {
            if let Some(pool_name) = trimmed.strip_prefix("pool:") {
                let name = pool_name.trim().to_string();
                if !name.is_empty() {
                    pools.push(name);
                }
            }
        }
    }

    Ok(pools)
}

/// Import a ZFS pool
#[tauri::command]
pub async fn import_pool(pool: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    validate_pool_name(&pool)?;

    let password = get_password()?;

    // Import the pool
    // -f: Force import (useful if pool was previously in use)
    // -N: Don't mount any filesystems (we'll mount them manually based on saved state)
    run_sudo_command(&password, ZPOOL_BIN, &["import", "-N", &pool])?;

    Ok(())
}

/// Export a ZFS pool (unmounts all datasets first)
#[tauri::command]
pub async fn export_pool(pool: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    validate_pool_name(&pool)?;

    let password = get_password()?;

    // Export the pool (this unmounts all filesystems)
    run_sudo_command(&password, ZPOOL_BIN, &["export", &pool])?;

    Ok(())
}

// ==================== Unit Tests ====================

#[cfg(test)]
mod tests {
    use super::*;

    // ==================== Input Validation Tests ====================

    #[test]
    fn test_validate_pool_name_valid() {
        assert!(validate_pool_name("tank").is_ok());
        assert!(validate_pool_name("my_pool").is_ok());
        assert!(validate_pool_name("pool-1").is_ok());
        assert!(validate_pool_name("pool.backup").is_ok());
        assert!(validate_pool_name("Pool123").is_ok());
    }

    #[test]
    fn test_validate_pool_name_empty() {
        let result = validate_pool_name("");
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("empty"));
    }

    #[test]
    fn test_validate_pool_name_starts_with_hyphen() {
        let result = validate_pool_name("-pool");
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("hyphen"));
    }

    #[test]
    fn test_validate_pool_name_invalid_chars() {
        // Test shell metacharacters are rejected (command injection prevention)
        assert!(validate_pool_name("pool;rm").is_err());
        assert!(validate_pool_name("pool&").is_err());
        assert!(validate_pool_name("pool|cat").is_err());
        assert!(validate_pool_name("pool$HOME").is_err());
        assert!(validate_pool_name("pool`id`").is_err());
        assert!(validate_pool_name("pool\\n").is_err());
        assert!(validate_pool_name("pool'test").is_err());
        assert!(validate_pool_name("pool\"test").is_err());
        assert!(validate_pool_name("pool<>").is_err());
    }

    #[test]
    fn test_validate_pool_name_path_traversal() {
        // Pool names can't contain '/', so this is rejected for invalid chars
        // The ".." check is more relevant for dataset paths
        let result = validate_pool_name("pool/../etc");
        assert!(result.is_err());
        // Just verify it's rejected (the specific error varies based on which check fails first)
    }

    #[test]
    fn test_validate_dataset_name_path_traversal() {
        // Direct test of ".." detection in dataset names
        let result = validate_dataset_name("pool..backup");
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains(".."));
    }

    #[test]
    fn test_validate_pool_name_null_byte() {
        let result = validate_pool_name("pool\0name");
        assert!(result.is_err());
    }

    #[test]
    fn test_validate_pool_name_too_long() {
        let long_name = "a".repeat(256);
        let result = validate_pool_name(&long_name);
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("too long"));
    }

    #[test]
    fn test_validate_pool_name_max_length() {
        let max_name = "a".repeat(255);
        assert!(validate_pool_name(&max_name).is_ok());
    }

    // ==================== Size Parsing Tests ====================

    #[test]
    fn test_parse_size_bytes() {
        assert_eq!(parse_size("1024"), 1024);
        assert_eq!(parse_size("0"), 0);
        assert_eq!(parse_size("999"), 999);
    }

    #[test]
    fn test_parse_size_kilobytes() {
        assert_eq!(parse_size("1K"), 1024);
        assert_eq!(parse_size("2.5K"), 2560);
        assert_eq!(parse_size("100K"), 102400);
    }

    #[test]
    fn test_parse_size_megabytes() {
        assert_eq!(parse_size("1M"), 1024 * 1024);
        assert_eq!(parse_size("512M"), 512 * 1024 * 1024);
    }

    #[test]
    fn test_parse_size_gigabytes() {
        assert_eq!(parse_size("1G"), 1024 * 1024 * 1024);
        assert_eq!(parse_size("2G"), 2 * 1024 * 1024 * 1024);
    }

    #[test]
    fn test_parse_size_terabytes() {
        assert_eq!(parse_size("1T"), 1024u64 * 1024 * 1024 * 1024);
    }

    #[test]
    fn test_parse_size_petabytes() {
        assert_eq!(parse_size("1P"), 1024u64 * 1024 * 1024 * 1024 * 1024);
    }

    #[test]
    fn test_parse_size_dash() {
        assert_eq!(parse_size("-"), 0);
    }

    #[test]
    fn test_parse_size_empty() {
        assert_eq!(parse_size(""), 0);
    }

    #[test]
    fn test_parse_size_whitespace() {
        assert_eq!(parse_size("  1G  "), 1024 * 1024 * 1024);
    }

    #[test]
    fn test_parse_size_decimal() {
        assert_eq!(parse_size("1.5G"), (1.5 * 1024.0 * 1024.0 * 1024.0) as u64);
    }

    // ==================== Transient Error Detection Tests ====================

    #[test]
    fn test_is_transient_error_busy() {
        assert!(is_transient_error("device busy"));
        assert!(is_transient_error("dataset is busy"));
        assert!(is_transient_error("Resource temporarily unavailable"));
        assert!(is_transient_error("temporarily unavailable"));
        assert!(is_transient_error("try again later"));
    }

    #[test]
    fn test_is_transient_error_permanent() {
        assert!(!is_transient_error("dataset does not exist"));
        assert!(!is_transient_error("permission denied"));
        assert!(!is_transient_error("invalid argument"));
        assert!(!is_transient_error(""));
    }

    // ==================== ZFS Binary Path Tests ====================

    #[test]
    fn test_zfs_binary_paths_defined() {
        assert!(!ZFS_BIN.is_empty());
        assert!(!ZPOOL_BIN.is_empty());
    }

    #[test]
    fn test_zfs_binary_paths_absolute() {
        assert!(ZFS_BIN.starts_with('/'));
        assert!(ZPOOL_BIN.starts_with('/'));
    }

    // ==================== Dataset Path Validation Tests ====================

    #[test]
    fn test_validate_dataset_path_valid() {
        assert!(validate_dataset_path("tank/project").is_ok());
        assert!(validate_dataset_path("pool/proj/part").is_ok());
        assert!(validate_dataset_path("my_pool/my_project").is_ok());
    }

    #[test]
    fn test_validate_dataset_path_empty() {
        assert!(validate_dataset_path("").is_err());
    }

    #[test]
    fn test_validate_dataset_path_empty_component() {
        assert!(validate_dataset_path("tank//project").is_err());
        assert!(validate_dataset_path("/tank/project").is_err());
        assert!(validate_dataset_path("tank/project/").is_err());
    }

    // ==================== Integration Tests (require ZFS) ====================

    #[test]
    #[ignore] // Requires ZFS to be installed
    fn test_dataset_exists_nonexistent() {
        assert!(!dataset_exists("nonexistent_pool_12345/fake_dataset"));
    }

    #[test]
    #[ignore] // Requires ZFS pool to exist
    fn test_list_pools_returns_vec() {
        let result = list_pools();
        assert!(result.is_ok(), "list_pools should not fail on a ZFS system");
    }
}
