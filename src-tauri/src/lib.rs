use chrono::{Datelike, Local, Timelike};
use log::{debug, error, info, warn};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIconBuilder,
    Emitter, Manager, Runtime,
};
use tracing_subscriber::{fmt, prelude::*, EnvFilter};

mod bins;
mod commands;
mod database;
mod error;
mod fsops;
mod icons;
mod jobs;
mod power;
mod state;

use commands::{files, health, hygiene, keychain, scheduler, trash, zfs};
use fsops::FsState;
use state::AppState;

/// Get pool health status for tray menu display
fn get_tray_health_text<R: Runtime>(app: &tauri::AppHandle<R>) -> String {
    // Get selected pool from settings
    let pool_name = if let Some(state) = app.try_state::<AppState>() {
        state.db.get_setting("selected_pool").ok().flatten()
    } else {
        None
    };

    match pool_name {
        Some(pool) if !pool.is_empty() => {
            // Get actual pool health
            match health::get_pool_status(pool.clone()) {
                Ok(status) => {
                    let state_icon = match status.state.as_str() {
                        "ONLINE" => "●",
                        "DEGRADED" => "⚠",
                        "FAULTED" | "UNAVAIL" => "✖",
                        _ => "○",
                    };
                    format!("Pool: {state_icon} {}", status.state)
                }
                Err(e) => {
                    debug!("Failed to get pool status for {pool}: {e:?}");
                    format!("Pool: {pool} (unavailable)")
                }
            }
        }
        _ => "Pool: Not configured".to_string(),
    }
}

/// Initialize logging with configurable level and format.
///
/// Configuration via environment variables:
/// - `RUST_LOG`: Log level filter (e.g., "debug", "info", "warn", "error", "zfsis=debug")
/// - `ZFSIS_LOG_JSON`: Set to "1" or "true" for structured JSON output
///
/// Defaults:
/// - Release builds: "info"
/// - Debug builds: "debug"
fn init_logging() {
    // Determine default log level based on build profile
    let default_level = if cfg!(debug_assertions) {
        "debug"
    } else {
        "info"
    };

    // Build filter from RUST_LOG env var or use default
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new(default_level));

    // Check if JSON output is requested
    let use_json = std::env::var("ZFSIS_LOG_JSON")
        .map(|v| v == "1" || v.to_lowercase() == "true")
        .unwrap_or(false);

    if use_json {
        // Structured JSON logging for production/log aggregation
        tracing_subscriber::registry()
            .with(filter)
            .with(fmt::layer().json().with_target(true).with_file(true).with_line_number(true))
            .init();
    } else {
        // Human-readable console output for development
        tracing_subscriber::registry()
            .with(filter)
            .with(fmt::layer().with_target(true).with_thread_ids(false).compact())
            .init();
    }

    // Bridge log crate to tracing for compatibility with existing log! macros
    tracing_log::LogTracer::init().ok();
}

/// Verify that required ZFS binaries exist on the system
fn verify_zfs_binaries() -> Result<(), String> {
    let zfs_path = Path::new(zfs::ZFS_BIN);
    let zpool_path = Path::new(zfs::ZPOOL_BIN);

    if !zfs_path.exists() {
        return Err(format!(
            "ZFS binary not found at: {}\n\nPlease install OpenZFS for macOS or set ZFS_BIN_PATH environment variable.",
            zfs::ZFS_BIN
        ));
    }

    if !zpool_path.exists() {
        return Err(format!(
            "zpool binary not found at: {}\n\nPlease install OpenZFS for macOS or set ZPOOL_BIN_PATH environment variable.",
            zfs::ZPOOL_BIN
        ));
    }

    Ok(())
}

// Global tray icon reference for rebuilding menu
static TRAY_ID: &str = "main-tray";

fn create_tray_menu<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<Menu<R>> {
    let show = MenuItem::with_id(app, "show", "Open Manager", true, None::<&str>)?;
    let separator1 = PredefinedMenuItem::separator(app)?;

    // Get pinned projects and their mount status
    let pinned_projects = get_pinned_projects_with_status(app);

    // Build menu items
    let mut menu_items: Vec<&dyn tauri::menu::IsMenuItem<R>> = vec![&show, &separator1];

    // Create project submenus
    let mut project_submenus: Vec<Submenu<R>> = Vec::new();

    for (project_path, project_name, is_mounted) in &pinned_projects {
        let mount_label = if *is_mounted { "Unmount" } else { "Mount" };
        let status_icon = if *is_mounted { "●" } else { "○" };
        let submenu_label = format!("{status_icon} {project_name}");

        // Create mount/unmount action for this project
        let action_id = if *is_mounted {
            format!("unmount:{project_path}")
        } else {
            format!("mount:{project_path}")
        };

        let action_item = MenuItem::with_id(app, &action_id, mount_label, true, None::<&str>)?;

        let submenu = Submenu::with_items(app, &submenu_label, true, &[&action_item])?;
        project_submenus.push(submenu);
    }

    // Add project submenus to menu items
    for submenu in &project_submenus {
        menu_items.push(submenu);
    }

    // Add separator and remaining items if there are pinned projects
    if !pinned_projects.is_empty() {
        // Build full menu with projects using a separate function to handle lifetimes
        return build_full_menu_with_projects(app, pinned_projects);
    }

    // No pinned projects - simple menu
    let health_text = get_tray_health_text(app);
    let health = MenuItem::with_id(app, "health", &health_text, false, None::<&str>)?;
    let separator2 = PredefinedMenuItem::separator(app)?;
    let scrub = MenuItem::with_id(app, "scrub", "Start Scrub", true, None::<&str>)?;
    let separator3 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    Menu::with_items(app, &[&show, &separator1, &health, &separator2, &scrub, &separator3, &quit])
}

fn build_full_menu_with_projects<R: Runtime>(
    app: &tauri::AppHandle<R>,
    pinned_projects: Vec<(String, String, bool)>,
) -> tauri::Result<Menu<R>> {
    let menu = Menu::new(app)?;

    // Open Manager
    let show = MenuItem::with_id(app, "show", "Open Manager", true, None::<&str>)?;
    menu.append(&show)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;

    // Pinned Projects section
    if !pinned_projects.is_empty() {
        let header = MenuItem::with_id(app, "pinned_header", "Pinned Projects", false, None::<&str>)?;
        menu.append(&header)?;

        for (project_path, project_name, is_mounted) in &pinned_projects {
            let status_icon = if *is_mounted { "●" } else { "○" };
            let mount_label = if *is_mounted { "Unmount" } else { "Mount" };
            let submenu_label = format!("{status_icon} {project_name}");

            let action_id = if *is_mounted {
                format!("unmount:{project_path}")
            } else {
                format!("mount:{project_path}")
            };

            let action_item = MenuItem::with_id(app, &action_id, mount_label, true, None::<&str>)?;
            let submenu = Submenu::with_items(app, &submenu_label, true, &[&action_item])?;
            menu.append(&submenu)?;
        }

        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }

    // Health status
    let health_text = get_tray_health_text(app);
    let health = MenuItem::with_id(app, "health", &health_text, false, None::<&str>)?;
    menu.append(&health)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;

    // Scrub
    let scrub = MenuItem::with_id(app, "scrub", "Start Scrub", true, None::<&str>)?;
    menu.append(&scrub)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;

    // Quit
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    menu.append(&quit)?;

    Ok(menu)
}

fn get_pinned_projects_with_status<R: Runtime>(app: &tauri::AppHandle<R>) -> Vec<(String, String, bool)> {
    let mut result = Vec::new();

    // Get AppState from Tauri
    let Some(state) = app.try_state::<AppState>() else {
        return result;
    };

    let Ok(pinned_paths) = state.db.get_pinned_projects() else {
        return result;
    };

    if pinned_paths.is_empty() {
        return result;
    }

    // One `zfs list` for every dataset instead of two processes per pinned project.
    // A tray rebuild happens on every mount/unmount and right after wake, so the old
    // per-project spawning produced a burst of ZFS processes each time.
    let mount_states = match list_all_mount_states() {
        Some(states) => states,
        None => {
            debug!("Tray: could not list datasets, leaving pinned projects as-is");
            return result;
        }
    };

    for project_path in pinned_paths {
        // A pinned path missing from the listing no longer exists
        let Some(is_mounted) = mount_states.get(&project_path) else {
            // Project no longer exists - remove from pinned and icons
            if let Err(e) = state.db.unpin_project(&project_path) {
                debug!("Tray cleanup: failed to unpin stale project {project_path}: {e}");
            }
            if let Err(e) = state.db.remove_project_icon(&project_path) {
                debug!("Tray cleanup: failed to remove icon for stale project {project_path}: {e}");
            }
            info!("Tray cleanup: removed stale pinned project: {project_path}");
            continue;
        };

        let label = tray_breadcrumb_label(&project_path);
        result.push((project_path, label, *is_mounted));
    }

    result
}

/// Tray label for a pinned dataset: the path below the pool, as a breadcrumb.
///
/// Pinned datasets can sit at any depth now, and the last segment alone is
/// ambiguous (every project has an `HR_media`). The list stays flat - nesting the
/// hierarchy into submenus would bury a mount action several levels deep.
fn tray_breadcrumb_label(dataset_path: &str) -> String {
    let mut segments = dataset_path.split('/');
    // Drop the pool name; it is the same for every pinned item
    segments.next();

    let label = segments.collect::<Vec<&str>>().join(" › ");
    if label.is_empty() {
        // A pinned pool root has nothing below it to show
        dataset_path.to_string()
    } else {
        label
    }
}

/// List every dataset and its mount status in a single `zfs` invocation.
/// Returns `None` if the listing failed (e.g. no pool imported).
fn list_all_mount_states() -> Option<std::collections::HashMap<String, bool>> {
    let output = std::process::Command::new(zfs::ZFS_BIN)
        .args(["list", "-H", "-o", "name,mounted"])
        .output()
        .ok()?;

    if !output.status.success() {
        return None;
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut states = std::collections::HashMap::new();

    for line in stdout.lines() {
        let mut parts = line.split('\t');
        let (Some(name), Some(mounted)) = (parts.next(), parts.next()) else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        states.insert(name.to_string(), mounted.trim().eq_ignore_ascii_case("yes"));
    }

    Some(states)
}

/// How often the in-app scrub scheduler wakes to compare the clock to the schedule.
const SCRUB_SCHEDULER_TICK: Duration = Duration::from_secs(300);

/// Spawn the background task that runs scheduled scrubs.
///
/// Earlier versions installed a LaunchAgent that ran `zpool scrub <pool>` as the
/// unprivileged user, so the weekly scrub always failed silently. ZFSIS is a menu-bar
/// app with launch-at-startup and holds the keychain credentials needed for `sudo`,
/// so the schedule is evaluated in-process instead.
fn spawn_scrub_scheduler(db: Arc<database::Database>) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(SCRUB_SCHEDULER_TICK).await;

            let Some((pool, slot)) = due_scheduled_scrub(&db) else {
                continue;
            };

            info!("Starting scheduled scrub for pool {pool} (slot {slot})");

            // Record the slot before starting: a failing scrub must not be retried on
            // every tick for the rest of the scheduled hour.
            if let Err(e) = db.set_setting(scheduler::KEY_LAST_SCHEDULED_SCRUB, &slot) {
                warn!("Failed to record scheduled scrub slot: {e}");
            }

            if let Err(e) = health::trigger_scrub(pool.clone()).await {
                warn!("Scheduled scrub for pool {pool} failed: {e}");
            }
        }
    });
}

/// Determine whether a scheduled scrub is due right now.
///
/// Returns the target pool and the slot identifier of the current scheduled hour, or
/// `None` if the schedule is disabled, does not match the current local time, has
/// already been run for this slot, or has no imported pool to run against.
fn due_scheduled_scrub(db: &database::Database) -> Option<(String, String)> {
    let enabled = db
        .get_setting(scheduler::KEY_SCHEDULE_ENABLED)
        .ok()
        .flatten()
        .is_some_and(|v| v == "true");

    if !enabled {
        return None;
    }

    // Defaults mirror AppSettings::default() (Sunday at 3 AM)
    let day = db
        .get_setting(scheduler::KEY_SCRUB_DAY)
        .ok()
        .flatten()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let hour = db
        .get_setting(scheduler::KEY_SCRUB_HOUR)
        .ok()
        .flatten()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(3);

    let now = Local::now();
    if now.weekday().num_days_from_sunday() != day || now.hour() != hour {
        return None;
    }

    // One scrub per scheduled slot, even though we tick several times per hour
    let slot = now.format("%Y-%m-%dT%H").to_string();
    if db
        .get_setting(scheduler::KEY_LAST_SCHEDULED_SCRUB)
        .ok()
        .flatten()
        .as_deref()
        == Some(slot.as_str())
    {
        return None;
    }

    // The pool is checked last, inside the scheduled hour, so an unusable schedule
    // costs one warning a week rather than one every tick.
    let configured = db.get_setting(scheduler::KEY_SCRUB_POOL).ok().flatten();
    let selected = db.get_setting("selected_pool").ok().flatten();

    let Some(pool) = scheduled_scrub_pool(configured.clone(), selected, |pool| {
        zfs::is_pool_imported(pool.to_string()).unwrap_or(false)
    }) else {
        warn!(
            "Scheduled scrub skipped: no imported pool to scrub (configured: {})",
            configured.as_deref().unwrap_or("none")
        );
        // Burn the slot so the warning is weekly, not every five minutes for an hour
        if let Err(e) = db.set_setting(scheduler::KEY_LAST_SCHEDULED_SCRUB, &slot) {
            warn!("Failed to record skipped scrub slot: {e}");
        }
        return None;
    };

    Some((pool, slot))
}

/// The pool a scheduled scrub should actually run against.
///
/// The configured pool wins, but only while it is imported: a pool that was exported
/// or renamed months ago would otherwise fail the scrub every single week, forever,
/// with nobody watching. `is_imported` is a parameter so the decision can be tested
/// without a pool.
fn scheduled_scrub_pool(
    configured: Option<String>,
    selected: Option<String>,
    is_imported: impl Fn(&str) -> bool,
) -> Option<String> {
    [configured, selected]
        .into_iter()
        .flatten()
        .find(|pool| !pool.is_empty() && is_imported(pool))
}

fn setup_tray<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<()> {
    info!("Setting up tray icon...");

    // Create full menu with pinned projects and health status
    let menu = create_tray_menu(app)?;
    info!("Tray menu created with pinned projects and health status");

    // Load icon from embedded bytes
    let icon_bytes = include_bytes!("../icons/tray-icon@2x.png");
    info!("Tray icon bytes length: {}", icon_bytes.len());
    let icon = tauri::image::Image::from_bytes(icon_bytes)
        .expect("Failed to load tray icon");

    info!("Building tray...");

    // Build tray with all settings
    let tray = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("ZFSIS Storage Manager")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| {
            let event_id = event.id.as_ref();

            // Handle mount/unmount actions
            if event_id.starts_with("mount:") {
                let project_path = event_id.strip_prefix("mount:").unwrap_or("");
                if !project_path.is_empty() {
                    handle_mount_action(app.clone(), project_path.to_string(), true);
                }
                return;
            }

            if event_id.starts_with("unmount:") {
                let project_path = event_id.strip_prefix("unmount:").unwrap_or("");
                if !project_path.is_empty() {
                    handle_mount_action(app.clone(), project_path.to_string(), false);
                }
                return;
            }

            // Handle standard menu items
            match event_id {
                "show" => {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
                "scrub" => {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.emit("trigger-scrub", ());
                    }
                }
                "quit" => {
                    app.exit(0);
                }
                _ => {}
            }
        })
        .build(app)?;

    // Set template mode for proper macOS menu bar styling
    tray.set_icon_as_template(true)?;

    info!("Tray icon created successfully with id: {}", tray.id().0);
    Ok(())
}

fn handle_mount_action<R: Runtime>(app: tauri::AppHandle<R>, project_path: String, mount: bool) {
    let action = if mount { "mount" } else { "unmount" };
    info!("Tray action: {action} requested for {project_path}");

    // Spawn async task to handle mount/unmount
    tauri::async_runtime::spawn(async move {
        // Check if credentials are available before attempting mount/unmount
        if !keychain::has_credentials().unwrap_or(false) {
            warn!("No credentials stored - cannot {action} {project_path}");
            notify_mount_error(&app, &project_path, "No admin credentials stored. Open the app to set up.");
            // Show the main window to prompt for credentials
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
            return;
        }

        // Pinned datasets can sit at any depth, so the full path goes straight to the
        // path-generic commands (which validate it) instead of being split into
        // pool + project first.
        let result = if mount {
            zfs::mount_recursive(project_path.clone()).await
        } else {
            zfs::unmount_recursive(project_path.clone()).await
        };

        match result {
            Ok(()) => {
                info!("Successfully {action}ed {project_path}");
                persist_tray_mount_state(&app, &project_path, mount);
            }
            Err(e) => {
                error!("Failed to {action} {project_path}: {e:?}");
                notify_mount_error(&app, &project_path, &format!("{action} failed: {e}"));
            }
        }

        // Refresh the tray menu after mount/unmount
        refresh_tray_menu(&app);

        // Notify the frontend to refresh
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.emit("tray-mount-changed", &project_path);
        }
    });
}

/// Record what the tray just did in `dataset_mount_state`.
///
/// The UI path writes these rows through `state::set_mount_state` after every
/// mount/unmount; the tray did not, so `restore_pool_state` reversed tray actions on
/// the next launch - unmount a project from the menu bar, reboot, and it is mounted
/// again because the database still remembers it as mounted.
fn persist_tray_mount_state<R: Runtime>(
    app: &tauri::AppHandle<R>,
    project_path: &str,
    mounted: bool,
) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };

    // The same single `zfs list` the tray menu already leans on, rather than one
    // process per dataset in the subtree
    let datasets: Vec<String> = list_all_mount_states()
        .map(|states| states.into_keys().collect())
        .unwrap_or_default();

    for (dataset, pool, mounted) in tray_mount_state_rows(&datasets, project_path, mounted) {
        if let Err(e) = state.db.set_mount_state(&dataset, &pool, mounted) {
            warn!("Could not record mount state for {dataset}: {e}");
        }
    }
}

/// The `dataset_mount_state` rows a tray mount/unmount implies: the dataset itself
/// plus every dataset below it, since `mount_recursive`/`unmount_recursive` moved the
/// whole subtree.
///
/// The dataset itself is always included, even when the listing did not name it -
/// a failed `zfs list` must not silently turn the action into a no-op that the next
/// restore reverses.
fn tray_mount_state_rows(
    datasets: &[String],
    project_path: &str,
    mounted: bool,
) -> Vec<(String, String, bool)> {
    let pool = project_path
        .split('/')
        .next()
        .unwrap_or(project_path)
        .to_string();

    // Whole segments only: `tank/PROJECT_OLD` is not below `tank/PROJECT`
    let prefix = format!("{project_path}/");
    let mut rows: Vec<(String, String, bool)> = datasets
        .iter()
        .filter(|dataset| *dataset == project_path || dataset.starts_with(&prefix))
        .map(|dataset| (dataset.clone(), pool.clone(), mounted))
        .collect();

    if !rows.iter().any(|(dataset, _, _)| dataset == project_path) {
        rows.push((project_path.to_string(), pool.clone(), mounted));
    }

    rows.sort();
    rows
}

fn notify_mount_error<R: Runtime>(app: &tauri::AppHandle<R>, project: &str, message: &str) {
    // Emit error event to frontend if window is visible
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("tray-mount-error", serde_json::json!({
            "project": project,
            "error": message
        }));
    }
}

pub(crate) fn refresh_tray_menu<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        match create_tray_menu(app) {
            Ok(new_menu) => {
                if let Err(e) = tray.set_menu(Some(new_menu)) {
                    error!("Failed to set tray menu: {e:?}");
                }
            }
            Err(e) => {
                error!("Failed to create tray menu: {e:?}");
            }
        }
    } else {
        debug!("Tray icon not found when refreshing menu");
    }
}

// Command to refresh tray menu from frontend
#[tauri::command]
fn refresh_tray(app: tauri::AppHandle) {
    refresh_tray_menu(&app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_logging();

    // Verify ZFS binaries exist before starting
    if let Err(e) = verify_zfs_binaries() {
        error!("ZFS binaries not found: {e}");
        #[cfg(target_os = "macos")]
        {
            use std::process::Command;
            let _ = Command::new("osascript")
                .args([
                    "-e",
                    &format!(
                        "display dialog \"{}\" buttons {{\"OK\"}} with icon stop",
                        e.replace('"', "\\\"").replace('\n', "\\n")
                    ),
                ])
                .output();
        }
        std::process::exit(1);
    }

    // Initialize app state with proper error handling
    let app_state = match AppState::new() {
        Ok(state) => state,
        Err(e) => {
            error!("Failed to initialize application state: {e}");
            // Show a native dialog before exiting
            #[cfg(target_os = "macos")]
            {
                use std::process::Command;
                let _ = Command::new("osascript")
                    .args([
                        "-e",
                        &format!(
                            "display dialog \"Failed to initialize ZFSIS database:\\n{}\" buttons {{\"OK\"}} with icon stop",
                            e.to_string().replace('"', "\\\"")
                        ),
                    ])
                    .output();
            }
            std::process::exit(1);
        }
    };

    // File commands share the database with the rest of the app, plus their own
    // mount-table cache, clone-capability cache and job registry
    let fs_state = FsState::new(app_state.db.clone());

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .manage(app_state)
        .manage(fs_state)
        .setup(|app| {
            // Set up tray with full menu
            setup_tray(app.handle())?;

            // Take over whatever the old scrub LaunchAgent was configured to do, then
            // get rid of it. Runs before anything reads the schedule.
            scheduler::migrate_legacy_scrub_schedule(&app.state::<AppState>().db);

            // Start the in-app scrub scheduler (replaces the old scrub LaunchAgent)
            spawn_scrub_scheduler(app.state::<AppState>().db.clone());

            // Watch for sleep/wake so a USB pool is exported before the enclosure
            // can drop off the bus underneath an imported pool and panic the
            // kernel on wake. Needs the managed state, so it goes after it.
            power::spawn_power_watcher(
                app.handle().clone(),
                app.state::<AppState>().db.clone(),
            );

            // Jobs that were running when the app stopped can never resume - mark them
            // failed and trim the 24h history before the UI asks for it
            files::reconcile_jobs_on_startup(&app.state::<AppState>().db);

            // Show window on first launch for setup
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Hide window instead of closing - minimize to tray
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            // ZFS commands
            zfs::list_pools,
            zfs::get_dataset_tree,
            zfs::create_dataset,
            zfs::delete_dataset,
            zfs::rename_dataset,
            zfs::move_dataset,
            zfs::get_dataset_info,
            zfs::mount_dataset,
            zfs::unmount_dataset,
            zfs::mount_recursive,
            zfs::unmount_recursive,
            zfs::reapply_permissions,
            zfs::reapply_permissions_recursive,
            zfs::is_dataset_mounted,
            // Pool import commands
            zfs::is_pool_imported,
            zfs::list_importable_pools,
            zfs::import_pool,
            zfs::export_pool,
            // File browser + file jobs
            files::list_directory,
            files::create_directory,
            files::rename_entry,
            files::get_clone_capability,
            files::enqueue_move_job,
            files::enqueue_delete_job,
            files::list_jobs,
            files::get_job,
            files::cancel_job,
            // Volume hygiene (Spotlight exclusion + Finder trash) and Empty Trash
            hygiene::reconcile_pool_hygiene,
            trash::get_trash_usage,
            trash::empty_trash,
            // Health commands
            health::get_pool_status,
            health::trigger_scrub,
            health::get_scrub_status,
            // Keychain commands
            keychain::store_credentials,
            keychain::has_credentials,
            keychain::clear_credentials,
            keychain::validate_credentials,
            // Scheduler commands
            scheduler::install_scrub_schedule,
            scheduler::uninstall_scrub_schedule,
            scheduler::is_schedule_installed,
            scheduler::enable_launch_at_startup,
            scheduler::disable_launch_at_startup,
            scheduler::is_launch_at_startup_enabled,
            // State commands
            state::get_settings,
            state::save_settings,
            // Mount state tracking
            state::set_mount_state,
            state::get_mount_states_for_pool,
            state::restore_pool_state,
            // Pinned projects
            state::pin_project,
            state::unpin_project,
            state::get_pinned_projects,
            // Project icons (image upload, .icns conversion, Finder folder icons)
            state::upload_project_icon,
            state::get_project_icon,
            state::remove_project_icon,
            state::update_project_path,
            // Tray commands
            refresh_tray,
        ])
        .run(tauri::generate_context!())
        .unwrap_or_else(|e| {
            error!("Error while running Tauri application: {e}");
            #[cfg(target_os = "macos")]
            {
                use std::process::Command;
                let _ = Command::new("osascript")
                    .args([
                        "-e",
                        &format!(
                            "display dialog \"ZFSIS failed to start:\\n{}\" buttons {{\"OK\"}} with icon stop",
                            e.to_string().replace('"', "\\\"")
                        ),
                    ])
                    .output();
            }
            std::process::exit(1);
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_tray_breadcrumb_label() {
        assert_eq!(tray_breadcrumb_label("tank/PROJECT"), "PROJECT");
        assert_eq!(
            tray_breadcrumb_label("tank/2025/HEATED_RIVALRY"),
            "2025 › HEATED_RIVALRY"
        );
        assert_eq!(
            tray_breadcrumb_label("tank/2025/HEATED_RIVALRY/HR_media"),
            "2025 › HEATED_RIVALRY › HR_media"
        );
        // A pinned pool root has nothing below it to show
        assert_eq!(tray_breadcrumb_label("tank"), "tank");
    }

    /// Regression: the tray wrote no mount state at all, so `restore_pool_state`
    /// remounted on the next launch everything the user had just unmounted from the
    /// menu bar (and vice versa).
    #[test]
    fn test_tray_mount_state_rows_cover_the_whole_subtree() {
        let datasets = vec![
            "tank".to_string(),
            "tank/2026".to_string(),
            "tank/2026/TCOTS".to_string(),
            "tank/2026/TCOTS/TCOTS_media".to_string(),
            "tank/2026/TCOTS/TCOTS_render".to_string(),
            // Shares a prefix but is not below it
            "tank/2026/TCOTS_OLD".to_string(),
            "other/PROJECT".to_string(),
        ];

        assert_eq!(
            tray_mount_state_rows(&datasets, "tank/2026/TCOTS", false),
            vec![
                ("tank/2026/TCOTS".to_string(), "tank".to_string(), false),
                (
                    "tank/2026/TCOTS/TCOTS_media".to_string(),
                    "tank".to_string(),
                    false
                ),
                (
                    "tank/2026/TCOTS/TCOTS_render".to_string(),
                    "tank".to_string(),
                    false
                ),
            ]
        );

        // Mount records the same subtree the other way round
        assert!(tray_mount_state_rows(&datasets, "tank/2026/TCOTS", true)
            .iter()
            .all(|(_, _, mounted)| *mounted));

        // A listing that failed still records the dataset the user acted on
        assert_eq!(
            tray_mount_state_rows(&[], "tank/2026/TCOTS", true),
            vec![("tank/2026/TCOTS".to_string(), "tank".to_string(), true)]
        );
    }

    /// Regression: the scheduled scrub took the stored pool on faith. A pool that had
    /// been exported or renamed meant `zpool scrub` failing every week forever, with
    /// nothing but a log line nobody reads.
    #[test]
    fn test_scheduled_scrub_pool_requires_an_imported_pool() {
        let imported = |pool: &str| pool == "tank";

        // The configured pool wins while it is there
        assert_eq!(
            scheduled_scrub_pool(Some("tank".into()), Some("archive".into()), imported),
            Some("tank".to_string())
        );

        // Stale configured pool falls back to the selected one
        assert_eq!(
            scheduled_scrub_pool(Some("gone".into()), Some("tank".into()), imported),
            Some("tank".to_string())
        );

        // Empty is the same as unset (uninstall writes "" into scrub_pool)
        assert_eq!(
            scheduled_scrub_pool(Some(String::new()), Some("tank".into()), imported),
            Some("tank".to_string())
        );

        // Nothing imported: skip rather than fail weekly
        assert_eq!(
            scheduled_scrub_pool(Some("gone".into()), Some("also-gone".into()), imported),
            None
        );
        assert_eq!(scheduled_scrub_pool(None, None, imported), None);
    }
}
