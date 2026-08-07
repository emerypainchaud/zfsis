use std::fs;
use std::path::PathBuf;
use std::process::Command;
use tauri::State;

use crate::commands::zfs::validate_pool_name;
use crate::error::{AppError, Result};
use crate::state::AppState;

const LAUNCH_AGENT_LABEL: &str = "com.avidz.zfs-scrub";
const APP_LAUNCH_AGENT_LABEL: &str = "com.avidz.zfsis";

// Settings keys backing the scrub schedule
pub const KEY_SCHEDULE_ENABLED: &str = "scrub_schedule_enabled";
pub const KEY_SCRUB_DAY: &str = "scrub_day";
pub const KEY_SCRUB_HOUR: &str = "scrub_hour";
/// Pool the schedule applies to. Kept separate from `selected_pool` so that browsing
/// another pool in the UI does not silently retarget the scheduled scrub.
pub const KEY_SCRUB_POOL: &str = "scrub_pool";
/// Slot identifier ("YYYY-MM-DDTHH") of the most recently triggered scheduled scrub,
/// used to make the in-app scheduler fire at most once per scheduled slot.
pub const KEY_LAST_SCHEDULED_SCRUB: &str = "last_scheduled_scrub";

fn get_launch_agent_path() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("~"))
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{LAUNCH_AGENT_LABEL}.plist"))
}

/// Remove any scrub LaunchAgent left over from previous versions.
///
/// The old implementation installed a LaunchAgent that ran `zpool scrub <pool>` as the
/// unprivileged user, which always failed silently. Scheduling now lives in-app (see
/// the scheduler task in `lib.rs`), so the plist is unloaded and deleted on sight.
///
/// Deleting is safe because [`migrate_legacy_scrub_schedule`] runs first, at startup,
/// and has already read whatever the user configured out of it.
fn remove_legacy_launch_agent() {
    let plist_path = get_launch_agent_path();
    if !plist_path.exists() {
        return;
    }

    let _ = unload_agent();

    if let Err(e) = fs::remove_file(&plist_path) {
        log::debug!("Failed to remove legacy scrub LaunchAgent: {e}");
    }
}

/// A weekly scrub as the old LaunchAgent recorded it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacySchedule {
    pub pool: String,
    /// 0 = Sunday, matching both `StartCalendarInterval` and [`KEY_SCRUB_DAY`].
    pub day: u8,
    pub hour: u8,
}

/// Read a schedule out of `com.avidz.zfs-scrub.plist`.
///
/// The pool is the last entry of `ProgramArguments` (`<zpool> scrub <pool>`) and the
/// slot comes from `StartCalendarInterval`. Hand-parsed rather than pulled in with a
/// plist crate: this is one known file, written by one previous version of this app,
/// and it is read exactly once in the life of an install.
pub fn parse_legacy_plist(xml: &str) -> Option<LegacySchedule> {
    let pool = plist_array_strings(xml, "ProgramArguments")
        .last()?
        .trim()
        .to_string();

    if pool.is_empty() || validate_pool_name(&pool).is_err() {
        return None;
    }

    let interval = plist_value_after(xml, "StartCalendarInterval")?;
    let day = plist_integer(interval, "Weekday")?;
    let hour = plist_integer(interval, "Hour")?;

    if day > 6 || hour > 23 {
        return None;
    }

    Some(LegacySchedule { pool, day, hour })
}

/// Everything after `<key>NAME</key>`, which is where that key's value starts.
fn plist_value_after<'a>(xml: &'a str, key: &str) -> Option<&'a str> {
    let marker = format!("<key>{key}</key>");
    let start = xml.find(&marker)? + marker.len();
    Some(&xml[start..])
}

/// The `<string>` entries of the `<array>` belonging to `key`, in order.
fn plist_array_strings(xml: &str, key: &str) -> Vec<String> {
    let Some(value) = plist_value_after(xml, key) else {
        return Vec::new();
    };
    let Some(open) = value.find("<array>") else {
        return Vec::new();
    };
    let rest = &value[open + "<array>".len()..];
    let Some(close) = rest.find("</array>") else {
        return Vec::new();
    };

    tagged_values(&rest[..close], "string")
}

/// The `<integer>` value following `<key>NAME</key>`.
fn plist_integer(xml: &str, key: &str) -> Option<u8> {
    let value = plist_value_after(xml, key)?;
    tagged_values(value, "integer")
        .first()
        .and_then(|raw| raw.trim().parse().ok())
}

fn tagged_values(xml: &str, tag: &str) -> Vec<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut values = Vec::new();
    let mut rest = xml;

    while let Some(start) = rest.find(&open) {
        rest = &rest[start + open.len()..];
        let Some(end) = rest.find(&close) else {
            break;
        };
        values.push(rest[..end].to_string());
        rest = &rest[end + close.len()..];
    }

    values
}

/// Import a schedule left behind by the old LaunchAgent, then get rid of the agent.
///
/// Called once at startup, before anything reads the schedule. Two things must not
/// happen: losing a schedule the user set up in an older version (so the plist is
/// parsed, not just deleted), and leaving the broken launchd job loaded (so it is
/// unloaded and removed even when it cannot be parsed).
///
/// An in-app schedule that has already been configured wins - [`KEY_SCRUB_POOL`] only
/// ever exists because [`install_scrub_schedule`] wrote it.
pub fn migrate_legacy_scrub_schedule(db: &crate::database::Database) {
    let plist_path = get_launch_agent_path();
    if !plist_path.exists() {
        return;
    }

    let configured = db
        .get_setting(KEY_SCRUB_POOL)
        .ok()
        .flatten()
        .is_some_and(|pool| !pool.is_empty());

    if configured {
        log::info!("Legacy scrub LaunchAgent found, but an in-app schedule already exists");
    } else {
        match fs::read_to_string(&plist_path)
            .ok()
            .as_deref()
            .and_then(parse_legacy_plist)
        {
            Some(schedule) => match import_legacy_schedule(db, &schedule) {
                Ok(()) => log::info!(
                    "Imported legacy scrub schedule: pool {}, day {}, hour {}",
                    schedule.pool,
                    schedule.day,
                    schedule.hour
                ),
                Err(e) => log::warn!("Could not import legacy scrub schedule: {e}"),
            },
            None => log::warn!(
                "Legacy scrub LaunchAgent could not be parsed; removing it and keeping \
                 the current in-app schedule"
            ),
        }
    }

    remove_legacy_launch_agent();
}

fn import_legacy_schedule(db: &crate::database::Database, schedule: &LegacySchedule) -> Result<()> {
    db.set_setting(KEY_SCRUB_POOL, &schedule.pool)?;
    db.set_setting(KEY_SCRUB_DAY, &schedule.day.to_string())?;
    db.set_setting(KEY_SCRUB_HOUR, &schedule.hour.to_string())?;
    db.set_setting(KEY_SCHEDULE_ENABLED, "true")?;
    Ok(())
}

#[tauri::command]
pub fn install_scrub_schedule(state: State<'_, AppState>, pool: String, day: u8, hour: u8) -> Result<()> {
    // Validate pool name to prevent command injection
    validate_pool_name(&pool)?;

    // Validate day and hour ranges
    if day > 6 {
        return Err(AppError::Scheduler("Day must be 0-6 (Sunday-Saturday)".to_string()));
    }
    if hour > 23 {
        return Err(AppError::Scheduler("Hour must be 0-23".to_string()));
    }

    // Clean up the (broken) LaunchAgent from older versions
    remove_legacy_launch_agent();

    // Persist the schedule - the in-app scheduler task picks it up from here
    state.db.set_setting(KEY_SCRUB_POOL, &pool)?;
    state.db.set_setting(KEY_SCRUB_DAY, &day.to_string())?;
    state.db.set_setting(KEY_SCRUB_HOUR, &hour.to_string())?;
    state.db.set_setting(KEY_SCHEDULE_ENABLED, "true")?;

    Ok(())
}

#[tauri::command]
pub fn uninstall_scrub_schedule(state: State<'_, AppState>) -> Result<()> {
    // Clean up the (broken) LaunchAgent from older versions
    remove_legacy_launch_agent();

    state.db.set_setting(KEY_SCHEDULE_ENABLED, "false")?;
    // The target pool goes with it: leaving it behind means a schedule re-enabled
    // months later silently scrubs whatever pool was configured back then.
    state.db.set_setting(KEY_SCRUB_POOL, "")?;

    Ok(())
}

#[tauri::command]
pub fn is_schedule_installed(state: State<'_, AppState>) -> Result<bool> {
    // Seeded with the rest of the defaults (see `Database::migrate_v1`), so this key
    // always exists and always answers first. There used to be a fall-through to "a
    // leftover plist means the user had a schedule" here, which was dead code and
    // would in any case now be wrong: `migrate_legacy_scrub_schedule` imports the
    // plist into this very key at startup and then deletes it.
    Ok(state
        .db
        .get_setting(KEY_SCHEDULE_ENABLED)?
        .is_some_and(|value| value == "true"))
}

fn unload_agent() -> Result<()> {
    let plist_path = get_launch_agent_path();

    if !plist_path.exists() {
        return Ok(());
    }

    let output = Command::new(crate::bins::LAUNCHCTL_BIN)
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

    let output = Command::new(crate::bins::LAUNCHCTL_BIN)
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

    let output = Command::new(crate::bins::LAUNCHCTL_BIN)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Database;

    /// The plist the pre-0.0.1 `install_scrub_schedule` wrote, verbatim: Tuesday
    /// (Weekday 2) at 02:00 on pool `tank`.
    const LEGACY_PLIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.avidz.zfs-scrub</string>

    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/zfs/bin/zpool</string>
        <string>scrub</string>
        <string>tank</string>
    </array>

    <key>StartCalendarInterval</key>
    <dict>
        <key>Weekday</key>
        <integer>2</integer>
        <key>Hour</key>
        <integer>2</integer>
        <key>Minute</key>
        <integer>0</integer>
    </dict>

    <key>StandardOutPath</key>
    <string>/Users/someone/Library/Logs/AvidZFS/scrub.log</string>

    <key>StandardErrorPath</key>
    <string>/Users/someone/Library/Logs/AvidZFS/scrub-error.log</string>

    <key>RunAtLoad</key>
    <false/>

    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
</dict>
</plist>"#;

    #[test]
    fn test_parse_legacy_plist_reads_the_pool_and_the_slot() {
        assert_eq!(
            parse_legacy_plist(LEGACY_PLIST),
            Some(LegacySchedule {
                pool: "tank".to_string(),
                day: 2,
                hour: 2,
            })
        );
    }

    #[test]
    fn test_parse_legacy_plist_rejects_what_it_cannot_trust() {
        // No schedule at all
        assert!(parse_legacy_plist("<plist></plist>").is_none());

        // A pool name that would be an injection risk if it reached a command line
        let hostile = LEGACY_PLIST.replace(
            "<string>tank</string>",
            "<string>tank; rm -rf /</string>",
        );
        assert!(parse_legacy_plist(&hostile).is_none());

        // Out-of-range weekday: a slot the in-app scheduler could never fire on
        let bad_day = LEGACY_PLIST.replace("<integer>2</integer>", "<integer>9</integer>");
        assert!(parse_legacy_plist(&bad_day).is_none());

        // Present but empty ProgramArguments
        let empty = LEGACY_PLIST.replace("<string>tank</string>", "<string></string>");
        assert!(parse_legacy_plist(&empty).is_none());
    }

    #[test]
    fn test_importing_a_legacy_schedule_keeps_every_field() {
        let db = Database::new_in_memory().unwrap();
        let schedule = parse_legacy_plist(LEGACY_PLIST).unwrap();
        // Seeded defaults are Sunday at 3 AM: nothing the fixture says
        db.set_setting(KEY_SCHEDULE_ENABLED, "false").unwrap();

        import_legacy_schedule(&db, &schedule).unwrap();

        assert_eq!(db.get_setting(KEY_SCRUB_POOL).unwrap().as_deref(), Some("tank"));
        assert_eq!(db.get_setting(KEY_SCRUB_DAY).unwrap().as_deref(), Some("2"));
        assert_eq!(db.get_setting(KEY_SCRUB_HOUR).unwrap().as_deref(), Some("2"));
        assert_eq!(
            db.get_setting(KEY_SCHEDULE_ENABLED).unwrap().as_deref(),
            Some("true")
        );
    }
}
