use lazy_static::lazy_static;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::process::Command;

use crate::commands::zfs::{run_zpool_command, validate_pool_name, ZPOOL_BIN};
use crate::error::{AppError, Result};

// Pre-compiled regex patterns for performance
lazy_static! {
    static ref PERCENT_RE: Regex = Regex::new(r"(\d+\.?\d*)%").unwrap();
    static ref TIME_REMAINING_RE: Regex = Regex::new(r"(\d+h\d+m|\d+ days? \d+:\d+:\d+)\s+to go").unwrap();
    static ref ERRORS_REPAIRED_RE: Regex = Regex::new(r"repaired (\d+)").unwrap();
    static ref COMPLETION_DATE_RE: Regex = Regex::new(r"on\s+(\w+ \w+ \d+ \d+:\d+:\d+ \d+)").unwrap();
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceInfo {
    pub name: String,
    pub state: String, // ONLINE, DEGRADED, FAULTED, OFFLINE, UNAVAIL, REMOVED
    pub read_errors: u64,
    pub write_errors: u64,
    pub checksum_errors: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VdevInfo {
    pub name: String,
    pub vdev_type: String, // mirror, raidz1, raidz2, raidz3, stripe, log, cache, spare
    pub state: String,
    pub read_errors: u64,
    pub write_errors: u64,
    pub checksum_errors: u64,
    pub devices: Vec<DeviceInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PoolHealth {
    pub state: String,
    pub scan_status: Option<ScanStatus>,
    pub errors: u64,
    pub read_errors: u64,
    pub write_errors: u64,
    pub checksum_errors: u64,
    pub capacity_percent: f64,
    pub vdevs: Vec<VdevInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanStatus {
    pub scan_type: String, // "scrub" or "resilver"
    pub in_progress: bool,
    pub percent_complete: f64,
    pub time_remaining: Option<String>,
    pub errors_found: u64,
    pub last_completed: Option<String>,
}

#[tauri::command]
pub fn get_pool_status(pool: String) -> Result<PoolHealth> {
    // Validate pool name to prevent command injection
    validate_pool_name(&pool)?;

    let status_output = run_zpool_command(&["status", "-p", &pool])?;
    let list_output = run_zpool_command(&["list", "-H", "-o", "cap", &pool])?;

    // Parse pool state
    let state = parse_pool_state(&status_output);

    // Parse scan status
    let scan_status = parse_scan_status(&status_output);

    // Parse error counts
    let (read_errors, write_errors, checksum_errors) = parse_error_counts(&status_output);

    // Parse capacity
    let capacity_percent = parse_capacity(&list_output);

    // Parse device topology
    let vdevs = parse_device_topology(&status_output);

    Ok(PoolHealth {
        state,
        scan_status,
        errors: read_errors + write_errors + checksum_errors,
        read_errors,
        write_errors,
        checksum_errors,
        capacity_percent,
        vdevs,
    })
}

fn parse_pool_state(output: &str) -> String {
    for line in output.lines() {
        let line = line.trim();
        if line.starts_with("state:") {
            return line
                .strip_prefix("state:")
                .unwrap_or("UNKNOWN")
                .trim()
                .to_string();
        }
    }
    "UNKNOWN".to_string()
}

fn parse_scan_status(output: &str) -> Option<ScanStatus> {
    let mut in_scan_section = false;
    let mut scan_lines: Vec<&str> = Vec::new();

    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("scan:") {
            in_scan_section = true;
            scan_lines.push(trimmed);
        } else if in_scan_section {
            if trimmed.is_empty() || trimmed.starts_with("config:") {
                break;
            }
            scan_lines.push(trimmed);
        }
    }

    if scan_lines.is_empty() {
        return None;
    }

    let scan_text = scan_lines.join(" ");

    // Check if scrub is in progress
    if scan_text.contains("scrub in progress") {
        let percent = extract_percent(&scan_text).unwrap_or(0.0);
        let time_remaining = extract_time_remaining(&scan_text);

        return Some(ScanStatus {
            scan_type: "scrub".to_string(),
            in_progress: true,
            percent_complete: percent,
            time_remaining,
            errors_found: 0,
            last_completed: None,
        });
    }

    // Check if resilver is in progress
    if scan_text.contains("resilver in progress") {
        let percent = extract_percent(&scan_text).unwrap_or(0.0);
        let time_remaining = extract_time_remaining(&scan_text);

        return Some(ScanStatus {
            scan_type: "resilver".to_string(),
            in_progress: true,
            percent_complete: percent,
            time_remaining,
            errors_found: 0,
            last_completed: None,
        });
    }

    // Check for completed scrub
    if scan_text.contains("scrub repaired") || scan_text.contains("scrub canceled") {
        let errors = extract_errors_repaired(&scan_text).unwrap_or(0);

        return Some(ScanStatus {
            scan_type: "scrub".to_string(),
            in_progress: false,
            percent_complete: 100.0,
            time_remaining: None,
            errors_found: errors,
            last_completed: extract_completion_date(&scan_text),
        });
    }

    None
}

fn extract_percent(text: &str) -> Option<f64> {
    PERCENT_RE.captures(text)?
        .get(1)?
        .as_str()
        .parse::<f64>()
        .ok()
}

fn extract_time_remaining(text: &str) -> Option<String> {
    // Look for patterns like "0h12m to go" or "1 days 02:30:00 to go"
    TIME_REMAINING_RE.captures(text)?
        .get(1)
        .map(|m| m.as_str().to_string())
}

fn extract_errors_repaired(text: &str) -> Option<u64> {
    ERRORS_REPAIRED_RE.captures(text)?
        .get(1)?
        .as_str()
        .parse::<u64>()
        .ok()
}

fn extract_completion_date(text: &str) -> Option<String> {
    // Look for date patterns
    COMPLETION_DATE_RE.captures(text)?
        .get(1)
        .map(|m| m.as_str().to_string())
}

fn parse_error_counts(output: &str) -> (u64, u64, u64) {
    let mut total_read = 0u64;
    let mut total_write = 0u64;
    let mut total_cksum = 0u64;

    // Skip header lines and parse device lines
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();

        // Device lines typically have: NAME STATE READ WRITE CKSUM
        if parts.len() >= 5 {
            // Check if this looks like a device line (STATE is usually ONLINE/DEGRADED/etc)
            let state = parts.get(1).unwrap_or(&"");
            if ["ONLINE", "DEGRADED", "FAULTED", "OFFLINE", "UNAVAIL", "REMOVED"]
                .contains(state)
            {
                if let Ok(read) = parts.get(2).unwrap_or(&"0").parse::<u64>() {
                    total_read += read;
                }
                if let Ok(write) = parts.get(3).unwrap_or(&"0").parse::<u64>() {
                    total_write += write;
                }
                if let Ok(cksum) = parts.get(4).unwrap_or(&"0").parse::<u64>() {
                    total_cksum += cksum;
                }
            }
        }
    }

    (total_read, total_write, total_cksum)
}

fn parse_capacity(output: &str) -> f64 {
    let cap_str = output.trim().trim_end_matches('%');
    cap_str.parse::<f64>().unwrap_or(0.0)
}

/// Parse the device topology from zpool status output.
/// Returns a list of VdevInfo representing the pool structure.
fn parse_device_topology(output: &str) -> Vec<VdevInfo> {
    let mut vdevs = Vec::new();
    let mut in_config_section = false;
    let mut current_section = "data"; // data, logs, cache, spares
    let mut current_vdev: Option<VdevInfo> = None;

    for line in output.lines() {
        // Detect config section start
        if line.trim().starts_with("NAME") && line.contains("STATE") {
            in_config_section = true;
            continue;
        }

        // Detect end of config section
        if in_config_section && line.trim().starts_with("errors:") {
            // Save any pending vdev
            if let Some(vdev) = current_vdev.take() {
                vdevs.push(vdev);
            }
            break;
        }

        if !in_config_section {
            continue;
        }

        // Skip empty lines
        if line.trim().is_empty() {
            continue;
        }

        // Count leading whitespace to determine hierarchy
        let leading_spaces = line.len() - line.trim_start().len();
        let parts: Vec<&str> = line.split_whitespace().collect();

        if parts.is_empty() {
            continue;
        }

        let name = parts[0];

        // Check for special section headers (logs, cache, spares)
        if ["logs", "cache", "spares"].contains(&name) {
            // Save any pending vdev before switching sections
            if let Some(vdev) = current_vdev.take() {
                vdevs.push(vdev);
            }
            current_section = name;
            continue;
        }

        // Parse state and error counts if available
        let state = parts.get(1).unwrap_or(&"UNKNOWN").to_string();
        let read_errors = parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(0);
        let write_errors = parts.get(3).and_then(|s| s.parse().ok()).unwrap_or(0);
        let checksum_errors = parts.get(4).and_then(|s| s.parse().ok()).unwrap_or(0);

        // Determine if this is the pool line, a vdev, or a device based on indentation
        // Pool name: minimal indentation (typically 1 tab = 8 chars or ~1-2 spaces)
        // Vdev: moderate indentation (~2-4 spaces or 2 tabs)
        // Device: more indentation (~4-8 spaces or 3+ tabs)

        // Skip the pool name line (first data line, minimal indent)
        if leading_spaces <= 2 && !is_vdev_name(name) {
            continue;
        }

        // Determine vdev type from name
        let vdev_type = detect_vdev_type(name);

        // Check if this is a vdev or a device
        if is_vdev_name(name) || (leading_spaces <= 4 && vdev_type != "device") {
            // This is a vdev - save previous and start new
            if let Some(vdev) = current_vdev.take() {
                vdevs.push(vdev);
            }

            current_vdev = Some(VdevInfo {
                name: name.to_string(),
                vdev_type: match current_section {
                    "logs" => "log".to_string(),
                    "cache" => "cache".to_string(),
                    "spares" => "spare".to_string(),
                    _ => vdev_type.to_string(),
                },
                state,
                read_errors,
                write_errors,
                checksum_errors,
                devices: Vec::new(),
            });
        } else {
            // This is a device under a vdev
            let device = DeviceInfo {
                name: name.to_string(),
                state,
                read_errors,
                write_errors,
                checksum_errors,
            };

            if let Some(ref mut vdev) = current_vdev {
                vdev.devices.push(device);
            } else {
                // Device without a parent vdev - create a stripe vdev for it
                let section_type = match current_section {
                    "logs" => "log",
                    "cache" => "cache",
                    "spares" => "spare",
                    _ => "stripe",
                };
                current_vdev = Some(VdevInfo {
                    name: name.to_string(),
                    vdev_type: section_type.to_string(),
                    state: device.state.clone(),
                    read_errors: device.read_errors,
                    write_errors: device.write_errors,
                    checksum_errors: device.checksum_errors,
                    devices: vec![device],
                });
            }
        }
    }

    // Don't forget the last vdev
    if let Some(vdev) = current_vdev {
        vdevs.push(vdev);
    }

    vdevs
}

/// Check if a name looks like a vdev (mirror-X, raidz-X, etc.)
fn is_vdev_name(name: &str) -> bool {
    name.starts_with("mirror-")
        || name.starts_with("raidz")
        || name.starts_with("draid")
        || name.starts_with("spare-")
}

/// Detect vdev type from its name
fn detect_vdev_type(name: &str) -> &'static str {
    if name.starts_with("mirror-") {
        "mirror"
    } else if name.starts_with("raidz3") {
        "raidz3"
    } else if name.starts_with("raidz2") {
        "raidz2"
    } else if name.starts_with("raidz1") || name.starts_with("raidz-") {
        "raidz1"
    } else if name.starts_with("draid") {
        "draid"
    } else if name.starts_with("spare-") {
        "spare"
    } else {
        "device"
    }
}

#[tauri::command]
pub async fn trigger_scrub(pool: String) -> Result<()> {
    use crate::commands::keychain::get_password;
    use std::io::Write;
    use std::process::Stdio;

    // Validate pool name to prevent command injection
    validate_pool_name(&pool)?;

    let password = get_password()?;

    let mut child = Command::new("/usr/bin/sudo")
        .args(["-S", ZPOOL_BIN, "scrub", &pool])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| AppError::ZfsCommand(e.to_string()))?;

    if let Some(mut stdin) = child.stdin.take() {
        if let Err(e) = writeln!(stdin, "{}", &*password) {
            // Kill the child process to prevent zombie processes
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::ZfsCommand(format!("Failed to write to stdin: {e}")));
        }
    }

    let output = child
        .wait_with_output()
        .map_err(|e| AppError::ZfsCommand(e.to_string()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        // Ignore "already in progress" error
        if !stderr.contains("already in progress") {
            return Err(AppError::ZfsCommand(stderr.to_string()));
        }
    }

    Ok(())
}

#[tauri::command]
pub fn get_scrub_status(pool: String) -> Result<Option<ScanStatus>> {
    // Validate pool name to prevent command injection
    validate_pool_name(&pool)?;

    let status_output = run_zpool_command(&["status", "-p", &pool])?;
    Ok(parse_scan_status(&status_output))
}
