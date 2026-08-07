use lazy_static::lazy_static;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::commands::zfs::{run_sudo_command, run_zpool_command, validate_pool_name, ZPOOL_BIN};
use crate::error::{AppError, Result};

// Pre-compiled regex patterns for performance
lazy_static! {
    static ref PERCENT_RE: Regex = Regex::new(r"(\d+\.?\d*)%").unwrap();
    static ref TIME_REMAINING_RE: Regex = Regex::new(r"(\d+h\d+m|\d+ days? \d+:\d+:\d+)\s+to go").unwrap();
    static ref ERRORS_REPAIRED_RE: Regex = Regex::new(r"repaired (\d+)").unwrap();
    static ref COMPLETION_DATE_RE: Regex = Regex::new(r"on\s+(\w+ \w+ \d+ \d+:\d+:\d+ \d+)").unwrap();
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub name: String,
    pub state: String, // ONLINE, DEGRADED, FAULTED, OFFLINE, UNAVAIL, REMOVED
    pub read_errors: u64,
    pub write_errors: u64,
    pub checksum_errors: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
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
#[serde(rename_all = "camelCase")]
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
#[serde(rename_all = "camelCase")]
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

/// Sum READ/WRITE/CKSUM error counts across the pool's leaf devices.
///
/// `zpool status` repeats the same errors at every level of the config section
/// (pool row, vdev row, leaf device rows), so naively summing all rows counts each
/// error roughly three times. Counting only leaf devices gives the true total.
fn parse_error_counts(output: &str) -> (u64, u64, u64) {
    let mut total_read = 0u64;
    let mut total_write = 0u64;
    let mut total_cksum = 0u64;

    // Reuse the topology parser, which already classifies pool/vdev/leaf rows
    for vdev in parse_device_topology(output) {
        if vdev.devices.is_empty() {
            // A vdev with no children is itself a leaf (e.g. a single-disk stripe,
            // log, cache or spare device)
            total_read += vdev.read_errors;
            total_write += vdev.write_errors;
            total_cksum += vdev.checksum_errors;
        } else {
            for device in &vdev.devices {
                total_read += device.read_errors;
                total_write += device.write_errors;
                total_cksum += device.checksum_errors;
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

    // Validate pool name to prevent command injection
    validate_pool_name(&pool)?;

    let password = get_password()?;

    match run_sudo_command(&password, ZPOOL_BIN, &["scrub", &pool]) {
        Ok(_) => Ok(()),
        // Ignore "already in progress" error
        Err(AppError::ZfsCommand(stderr)) if stderr.contains("already in progress") => Ok(()),
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub fn get_scrub_status(pool: String) -> Result<Option<ScanStatus>> {
    // Validate pool name to prevent command injection
    validate_pool_name(&pool)?;

    let status_output = run_zpool_command(&["status", "-p", &pool])?;
    Ok(parse_scan_status(&status_output))
}

// ==================== Unit Tests ====================

#[cfg(test)]
mod tests {
    use super::*;

    /// Multi-level `zpool status` output: the pool row and the vdev rows repeat the
    /// error counts of their children, so only leaf devices may be summed.
    const MULTI_LEVEL_STATUS: &str = concat!(
        "  pool: tank\n",
        " state: DEGRADED\n",
        "status: One or more devices has experienced an unrecoverable error.\n",
        "  scan: scrub repaired 0 in 0h12m with 0 errors on Sun Aug  3 03:12:01 2025\n",
        "config:\n",
        "\n",
        "\tNAME         STATE     READ WRITE CKSUM\n",
        "\ttank         DEGRADED     6     4     2\n",
        "\t  mirror-0   DEGRADED     6     4     2\n",
        "\t    disk0    ONLINE       2     1     0\n",
        "\t    disk1    DEGRADED     4     3     2\n",
        "\t  mirror-1   ONLINE       0     0     0\n",
        "\t    disk2    ONLINE       0     0     0\n",
        "\t    disk3    ONLINE       0     0     0\n",
        "\n",
        "errors: No known data errors\n",
    );

    /// Single stripe device: the pool row mirrors the device row.
    const SINGLE_DEVICE_STATUS: &str = concat!(
        "  pool: tank\n",
        " state: ONLINE\n",
        "  scan: none requested\n",
        "config:\n",
        "\n",
        "\tNAME      STATE     READ WRITE CKSUM\n",
        "\ttank      ONLINE       3     0     1\n",
        "\t  disk0   ONLINE       3     0     1\n",
        "\n",
        "errors: No known data errors\n",
    );

    /// raidz pool with log and cache sections, which must not be counted twice either.
    const RAIDZ_WITH_AUX_STATUS: &str = concat!(
        "  pool: tank\n",
        " state: ONLINE\n",
        "  scan: none requested\n",
        "config:\n",
        "\n",
        "\tNAME          STATE     READ WRITE CKSUM\n",
        "\ttank          ONLINE       5     0     3\n",
        "\t  raidz2-0    ONLINE       5     0     3\n",
        "\t    disk0     ONLINE       5     0     0\n",
        "\t    disk1     ONLINE       0     0     3\n",
        "\t    disk2     ONLINE       0     0     0\n",
        "\t    disk3     ONLINE       0     0     0\n",
        "\tlogs\n",
        "\t  logdisk0    ONLINE       0     0     0\n",
        "\tcache\n",
        "\t  cachedisk0  ONLINE       1     0     0\n",
        "\n",
        "errors: No known data errors\n",
    );

    #[test]
    fn test_parse_error_counts_no_triple_counting() {
        // Leaf devices only: read 2+4, write 1+3, cksum 0+2.
        // Summing every row would yield (18, 12, 6) - three times too many.
        assert_eq!(parse_error_counts(MULTI_LEVEL_STATUS), (6, 4, 2));
    }

    #[test]
    fn test_parse_error_counts_single_device_not_doubled() {
        assert_eq!(parse_error_counts(SINGLE_DEVICE_STATUS), (3, 0, 1));
    }

    #[test]
    fn test_parse_error_counts_raidz_with_log_and_cache() {
        // raidz leaves: read 5, cksum 3; cache device contributes 1 read
        assert_eq!(parse_error_counts(RAIDZ_WITH_AUX_STATUS), (6, 0, 3));
    }

    #[test]
    fn test_parse_error_counts_clean_pool() {
        let clean = concat!(
            "  pool: tank\n",
            " state: ONLINE\n",
            "  scan: none requested\n",
            "config:\n",
            "\n",
            "\tNAME         STATE     READ WRITE CKSUM\n",
            "\ttank         ONLINE       0     0     0\n",
            "\t  mirror-0   ONLINE       0     0     0\n",
            "\t    disk0    ONLINE       0     0     0\n",
            "\t    disk1    ONLINE       0     0     0\n",
            "\n",
            "errors: No known data errors\n",
        );
        assert_eq!(parse_error_counts(clean), (0, 0, 0));
    }

    #[test]
    fn test_parse_error_counts_empty_output() {
        assert_eq!(parse_error_counts(""), (0, 0, 0));
    }

    #[test]
    fn test_parse_device_topology_multi_level() {
        let vdevs = parse_device_topology(MULTI_LEVEL_STATUS);
        assert_eq!(vdevs.len(), 2);
        assert_eq!(vdevs[0].name, "mirror-0");
        assert_eq!(vdevs[0].vdev_type, "mirror");
        assert_eq!(vdevs[0].devices.len(), 2);
        assert_eq!(vdevs[0].devices[1].name, "disk1");
        assert_eq!(vdevs[0].devices[1].checksum_errors, 2);
        assert_eq!(vdevs[1].name, "mirror-1");
        assert_eq!(vdevs[1].devices.len(), 2);
    }

    #[test]
    fn test_parse_pool_state() {
        assert_eq!(parse_pool_state(MULTI_LEVEL_STATUS), "DEGRADED");
        assert_eq!(parse_pool_state(SINGLE_DEVICE_STATUS), "ONLINE");
        assert_eq!(parse_pool_state(""), "UNKNOWN");
    }

    #[test]
    fn test_parse_capacity_handles_percent_and_plain() {
        // `zpool list -H -o cap` returns "47%", the parseable (-p) form returns "47"
        assert_eq!(parse_capacity("47%\n"), 47.0);
        assert_eq!(parse_capacity("47\n"), 47.0);
        assert_eq!(parse_capacity("-"), 0.0);
    }

    #[test]
    fn test_is_vdev_name() {
        assert!(is_vdev_name("mirror-0"));
        assert!(is_vdev_name("raidz2-0"));
        assert!(is_vdev_name("draid1-0"));
        assert!(is_vdev_name("spare-0"));
        assert!(!is_vdev_name("disk0"));
        assert!(!is_vdev_name("tank"));
    }
}
