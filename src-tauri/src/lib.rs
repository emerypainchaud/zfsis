use log::{debug, error, info, warn};
use std::path::Path;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIconBuilder,
    Emitter, Manager, Runtime,
};
use tracing_subscriber::{fmt, prelude::*, EnvFilter};

mod commands;
mod database;
mod error;
mod icons;
mod state;

use commands::{health, keychain, scheduler, zfs};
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
    if let Some(state) = app.try_state::<AppState>() {
        // Get pinned projects from database
        if let Ok(pinned_paths) = state.db.get_pinned_projects() {
            for project_path in pinned_paths {
                // Check if project still exists
                if !zfs::dataset_exists(&project_path) {
                    // Project no longer exists - remove from pinned and icons
                    if let Err(e) = state.db.unpin_project(&project_path) {
                        debug!("Tray cleanup: failed to unpin stale project {project_path}: {e}");
                    }
                    if let Err(e) = state.db.remove_project_icon(&project_path) {
                        debug!("Tray cleanup: failed to remove icon for stale project {project_path}: {e}");
                    }
                    info!("Tray cleanup: removed stale pinned project: {project_path}");
                    continue;
                }

                // Extract project name from path (e.g., "poolname/projectname" -> "projectname")
                let project_name = project_path
                    .rsplit('/')
                    .next()
                    .unwrap_or(&project_path)
                    .to_string();

                // Check mount status
                let is_mounted = check_project_mounted(&project_path);

                result.push((project_path, project_name, is_mounted));
            }
        }
    }

    result
}

fn check_project_mounted(project_path: &str) -> bool {
    // Run zfs get mounted command
    let output = std::process::Command::new(zfs::ZFS_BIN)
        .args(["get", "-H", "-o", "value", "mounted", project_path])
        .output();

    match output {
        Ok(output) => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            stdout.trim().to_lowercase() == "yes"
        }
        Err(_) => false,
    }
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
        // Extract pool and project from path (e.g., "poolname/projectname")
        let parts: Vec<&str> = project_path.splitn(2, '/').collect();
        if parts.len() != 2 {
            error!("Invalid project path for mount action: {project_path}");
            notify_mount_error(&app, &project_path, "Invalid project path");
            return;
        }

        let pool = parts[0].to_string();
        let project = parts[1].to_string();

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

        let result = if mount {
            zfs::mount_project_recursive(pool, project).await
        } else {
            zfs::unmount_project_recursive(pool, project).await
        };

        match result {
            Ok(()) => {
                info!("Successfully {action}ed {project_path}");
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

fn notify_mount_error<R: Runtime>(app: &tauri::AppHandle<R>, project: &str, message: &str) {
    // Emit error event to frontend if window is visible
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("tray-mount-error", serde_json::json!({
            "project": project,
            "error": message
        }));
    }
}

fn refresh_tray_menu<R: Runtime>(app: &tauri::AppHandle<R>) {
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

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .manage(app_state)
        .setup(|app| {
            // Set up tray with full menu
            setup_tray(app.handle())?;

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
            zfs::list_projects,
            zfs::list_partitions,
            zfs::create_project,
            zfs::create_partition,
            zfs::delete_dataset,
            zfs::rename_dataset,
            zfs::get_dataset_info,
            zfs::mount_dataset,
            zfs::unmount_dataset,
            zfs::mount_project_recursive,
            zfs::unmount_project_recursive,
            zfs::reapply_permissions,
            zfs::reapply_permissions_recursive,
            zfs::is_dataset_mounted,
            // Pool import commands
            zfs::is_pool_imported,
            zfs::list_importable_pools,
            zfs::import_pool,
            zfs::export_pool,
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
            state::add_recent_project,
            state::get_recent_projects,
            state::log_mount_action,
            // Mount state tracking
            state::set_mount_state,
            state::get_mount_states_for_pool,
            state::restore_pool_state,
            // Pinned projects
            state::pin_project,
            state::unpin_project,
            state::get_pinned_projects,
            state::is_project_pinned,
            // Project icons (image upload, .icns conversion, Finder folder icons)
            state::upload_project_icon,
            state::get_project_icon,
            state::get_project_icon_path,
            state::get_all_project_icons,
            state::remove_project_icon,
            state::reapply_folder_icon,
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
