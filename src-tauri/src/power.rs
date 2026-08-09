//! Export the managed pool before the Mac sleeps, and bring it back on wake.
//!
//! # Why this exists
//!
//! A USB enclosure that drops off the bus across sleep/wake while its pool is
//! still imported takes the machine down with it: the OpenZFS kext holds vdev
//! references the enclosure can no longer service, and roughly 60 seconds after
//! wake IOKit gives up waiting on the busy device and panics. This is a known
//! openzfsonosx failure class, and the community answer to it has always been
//! "export USB pools before sleep". This module does that automatically, so the
//! answer does not depend on somebody remembering it at 2 AM.
//!
//! # Shape
//!
//! `IORegisterForSystemPower` delivers power notifications to a run loop, so a
//! dedicated thread owns a `CFRunLoop` for the life of the process and blocks in
//! `CFRunLoopRun`. The callback fires on that thread.
//!
//! On `kIOMessageSystemWillSleep` the export runs **synchronously on the callback
//! thread** and then power change is allowed unconditionally. macOS gives a
//! sleep responder roughly 30 seconds before it stops asking nicely; a clean idle
//! export takes about a second, so a single attempt fits with room to spare. We
//! never call `IOCancelPowerChange` - the machine is going to sleep either way,
//! and vetoing sleep to save a pool would be a worse bug than the one being
//! fixed. We race sleep; we do not block it.
//!
//! On `kIOMessageSystemHasPoweredOn` the re-import runs on the async runtime
//! instead: the USB device can take several seconds to re-enumerate, and the
//! callback thread must stay free to service the next notification.
//!
//! # Testing
//!
//! Everything that decides *whether* to act is a pure function at the bottom of
//! this file and is unit tested. The FFI layer itself - registration, the
//! callback, the run loop - is deliberately not tested: it cannot be exercised
//! without actually suspending the machine, and a mock of it would only assert
//! that the mock was written the way the code was written. It is kept as thin as
//! possible for that reason, holding no logic beyond dispatch on message type.

use log::{debug, error, info, warn};
use serde::Serialize;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::{keychain, zfs};
use crate::database::Database;

/// Settings key for the feature switch. Defaults to on - see `Database::migrate_v4`.
pub const KEY_EXPORT_ON_SLEEP: &str = "export_pool_on_sleep";

/// Frontend event emitted once the wake-side handling is done.
pub const EVENT_POWER_WAKE: &str = "power-wake";

/// How long to keep trying to bring the pool back after wake, and how often.
/// A USB enclosure re-enumerating after sleep is usually back within a few
/// seconds; 30 seconds is generous without leaving a task running all afternoon.
const IMPORT_RETRY_WINDOW: Duration = Duration::from_secs(30);
const IMPORT_RETRY_INTERVAL: Duration = Duration::from_secs(3);

// ==================== IOKit / CoreFoundation FFI ====================
//
// Declared by hand rather than pulling in an IOKit crate: this is four functions
// and one constant, and a dependency for that would be a larger surface than the
// thing it wraps.

#[allow(non_camel_case_types)]
type io_connect_t = u32; // mach_port_t
#[allow(non_camel_case_types)]
type io_object_t = u32;
#[allow(non_camel_case_types)]
type io_service_t = u32;
type IONotificationPortRef = *mut c_void;
type CFRunLoopSourceRef = *const c_void;
type CFRunLoopRef = *mut c_void;
type CFRunLoopMode = *const c_void; // CFStringRef

/// `void (*)(void *refcon, io_service_t service, uint32_t messageType, void *messageArgument)`
type IOServiceInterestCallback =
    extern "C" fn(refcon: *mut c_void, service: io_service_t, message_type: u32, message_argument: *mut c_void);

/// `MACH_PORT_NULL` - what `IORegisterForSystemPower` returns on failure.
const MACH_PORT_NULL: io_connect_t = 0;

// Values confirmed against the macOS SDK's <IOKit/IOMessage.h>, where each is
// `iokit_common_msg(n)` = `sys_iokit | sub_iokit_common | n` = `0xE0000000 | n`.
//
/// `kIOMessageCanSystemSleep` - a *request* that may be vetoed. We never veto.
const K_IO_MESSAGE_CAN_SYSTEM_SLEEP: u32 = 0xE000_0270;
/// `kIOMessageSystemWillSleep` - sleep is committed; this is where the work goes.
const K_IO_MESSAGE_SYSTEM_WILL_SLEEP: u32 = 0xE000_0280;
/// `kIOMessageSystemHasPoweredOn` - the machine is awake again.
const K_IO_MESSAGE_SYSTEM_HAS_POWERED_ON: u32 = 0xE000_0300;

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IORegisterForSystemPower(
        refcon: *mut c_void,
        the_port_ref: *mut IONotificationPortRef,
        callback: IOServiceInterestCallback,
        notifier: *mut io_object_t,
    ) -> io_connect_t;

    fn IODeregisterForSystemPower(notifier: *mut io_object_t) -> i32;

    fn IOAllowPowerChange(kernel_port: io_connect_t, notification_id: libc::c_long) -> i32;

    fn IONotificationPortGetRunLoopSource(notify: IONotificationPortRef) -> CFRunLoopSourceRef;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFRunLoopCommonModes: CFRunLoopMode;

    fn CFRunLoopGetCurrent() -> CFRunLoopRef;
    fn CFRunLoopAddSource(rl: CFRunLoopRef, source: CFRunLoopSourceRef, mode: CFRunLoopMode);
    fn CFRunLoopRun();
}

// ==================== Watcher ====================

/// Everything the callback needs, reachable from a `*mut c_void` refcon.
///
/// Deliberately leaked: the run loop it serves never exits before the process
/// does, so there is no point at which freeing this would be correct, and a
/// callback firing against freed memory during shutdown would be a crash in the
/// one code path whose entire job is preventing crashes.
struct PowerContext {
    /// The connection returned by registration, needed to allow power changes.
    root_port: AtomicU32,
    db: Arc<Database>,
    app: AppHandle,
    /// Whether the last sleep actually exported the pool, i.e. whether wake owes
    /// the user an import.
    exported_on_sleep: AtomicBool,
    /// Whether the last sleep *wanted* to export and could not. Surfaced on wake:
    /// the pool rode through sleep imported, which is exactly the situation that
    /// panics, so it is worth telling somebody about.
    export_failed: AtomicBool,
}

/// Payload of [`EVENT_POWER_WAKE`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WakeEvent {
    pool: String,
    /// The pool is imported again and its saved mount state has been restored.
    reimported: bool,
    /// The pre-sleep export did not happen; the pool slept imported.
    export_failed: bool,
    error: Option<String>,
}

/// Start the sleep/wake watcher on its own thread.
///
/// Failure to register is logged and otherwise ignored: losing auto-export is a
/// missing safety net, not a reason to refuse to run the app.
pub fn spawn_power_watcher(app: AppHandle, db: Arc<Database>) {
    let spawned = std::thread::Builder::new()
        .name("zfsis-power".to_string())
        .spawn(move || run_power_run_loop(app, db));

    if let Err(e) = spawned {
        error!("Could not start the sleep/wake watcher thread: {e} - auto-export on sleep is off");
    }
}

/// Own a `CFRunLoop` for the life of the process and pump power notifications
/// into [`power_callback`]. Never returns under normal operation.
fn run_power_run_loop(app: AppHandle, db: Arc<Database>) {
    let ctx = Box::into_raw(Box::new(PowerContext {
        root_port: AtomicU32::new(MACH_PORT_NULL),
        db,
        app,
        exported_on_sleep: AtomicBool::new(false),
        export_failed: AtomicBool::new(false),
    }));

    // SAFETY: `ctx` is a valid, uniquely-owned allocation that outlives the run
    // loop (it is never freed). `notify_port` and `notifier` are live locals for
    // the duration of the call, and the run loop source belongs to the port,
    // which is likewise never released.
    unsafe {
        let mut notify_port: IONotificationPortRef = std::ptr::null_mut();
        let mut notifier: io_object_t = 0;

        let root_port = IORegisterForSystemPower(
            ctx as *mut c_void,
            &mut notify_port,
            power_callback,
            &mut notifier,
        );

        if root_port == MACH_PORT_NULL || notify_port.is_null() {
            error!("IORegisterForSystemPower failed - auto-export on sleep is off");
            drop(Box::from_raw(ctx));
            return;
        }

        (*ctx).root_port.store(root_port, Ordering::SeqCst);

        let source = IONotificationPortGetRunLoopSource(notify_port);
        CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);

        info!("Registered for macOS sleep/wake notifications (auto-export on sleep armed)");

        CFRunLoopRun();

        // Only reachable if something stops the run loop from outside, which
        // nothing does. Kept so the teardown call is not dead code the day it is.
        warn!("Sleep/wake run loop exited - auto-export on sleep is no longer active");
        IODeregisterForSystemPower(&mut notifier);
    }
}

/// The IOKit interest callback. Runs on the watcher thread's run loop.
extern "C" fn power_callback(
    refcon: *mut c_void,
    _service: io_service_t,
    message_type: u32,
    message_argument: *mut c_void,
) {
    if refcon.is_null() {
        return;
    }
    // SAFETY: `refcon` is the leaked `PowerContext` handed to
    // `IORegisterForSystemPower`; it is valid for the life of the process, and
    // every field is either atomic or immutable-and-Sync.
    let ctx = unsafe { &*(refcon as *const PowerContext) };

    let notification_id = message_argument as libc::c_long;
    let root_port = ctx.root_port.load(Ordering::SeqCst);

    match message_type {
        K_IO_MESSAGE_CAN_SYSTEM_SLEEP => {
            // An idle-sleep request we could veto. We do not: the work belongs on
            // WillSleep, which always follows, and a veto here would silently keep
            // a laptop awake in somebody's bag.
            allow_power_change(root_port, notification_id);
        }
        K_IO_MESSAGE_SYSTEM_WILL_SLEEP => {
            handle_will_sleep(ctx);
            // Unconditional, and last: whatever the export did, sleep proceeds.
            allow_power_change(root_port, notification_id);
        }
        K_IO_MESSAGE_SYSTEM_HAS_POWERED_ON => {
            handle_has_powered_on(ctx);
        }
        _ => {}
    }
}

fn allow_power_change(root_port: io_connect_t, notification_id: libc::c_long) {
    if root_port == MACH_PORT_NULL {
        return;
    }
    // SAFETY: `root_port` is the connection returned by a successful
    // registration, and `notification_id` is the token IOKit just handed us.
    let result = unsafe { IOAllowPowerChange(root_port, notification_id) };
    if result != 0 {
        // Non-fatal: macOS falls back to its own timeout and sleeps anyway.
        debug!("IOAllowPowerChange returned {result:#x}");
    }
}

/// The sleep side. Blocking, single attempt, and always returns.
fn handle_will_sleep(ctx: &PowerContext) {
    ctx.export_failed.store(false, Ordering::SeqCst);
    ctx.exported_on_sleep.store(false, Ordering::SeqCst);

    let enabled = setting_is_true(&ctx.db, KEY_EXPORT_ON_SLEEP, true);
    let selected = ctx.db.get_setting("selected_pool").ok().flatten();

    let decision = sleep_decision(
        enabled,
        selected.as_deref(),
        |pool| zfs::is_pool_imported(pool.to_string()).unwrap_or(false),
        || keychain::has_credentials().unwrap_or(false),
    );

    let pool = match decision {
        SleepDecision::Export(pool) => pool,
        SleepDecision::SkipDisabled => {
            debug!("Sleeping with the pool imported: auto-export is turned off");
            return;
        }
        SleepDecision::SkipNoPool => {
            debug!("Sleep: no pool is managed, nothing to export");
            return;
        }
        SleepDecision::SkipNotImported => {
            debug!("Sleep: the managed pool is not imported, nothing to export");
            return;
        }
        SleepDecision::SkipNoCredentials => {
            // One warning, not a dialog: there is no user in front of the screen
            // at the moment the lid closes.
            warn!("Sleep: no stored credentials, cannot export the pool before sleep");
            ctx.export_failed.store(true, Ordering::SeqCst);
            return;
        }
    };

    let password = match keychain::get_password() {
        Ok(p) => p,
        Err(e) => {
            warn!("Sleep: could not read credentials to export {pool}: {e}");
            ctx.export_failed.store(true, Ordering::SeqCst);
            return;
        }
    };

    info!("Exporting pool {pool} before sleep");

    // No retries: the whole budget is one Apple-granted sleep window, and a
    // backoff loop would spend it sleeping rather than exporting. A pool that is
    // busy now will still be busy in 500ms.
    match zfs::run_sudo_command_with_retry(&password, zfs::ZPOOL_BIN, &["export", &pool], 0) {
        Ok(_) => {
            info!("Exported pool {pool} before sleep; it will be re-imported on wake");
            ctx.exported_on_sleep.store(true, Ordering::SeqCst);
        }
        Err(e) => {
            warn!("Could not export pool {pool} before sleep: {e} - sleeping with it imported");
            ctx.export_failed.store(true, Ordering::SeqCst);
        }
    }
}

/// The wake side. Hands the actual work to the async runtime and returns at once
/// so the run loop is free for the next notification.
fn handle_has_powered_on(ctx: &PowerContext) {
    let exported = ctx.exported_on_sleep.swap(false, Ordering::SeqCst);
    let export_failed = ctx.export_failed.swap(false, Ordering::SeqCst);

    let Some(pool) = wake_target_pool(
        exported,
        export_failed,
        ctx.db.get_setting("selected_pool").ok().flatten().as_deref(),
    ) else {
        debug!("Wake: nothing to restore");
        return;
    };

    let db = ctx.db.clone();
    let app = ctx.app.clone();

    tauri::async_runtime::spawn(async move {
        let mut event = WakeEvent {
            pool: pool.clone(),
            reimported: false,
            export_failed,
            error: None,
        };

        if exported {
            match reimport_after_wake(&db, &pool).await {
                Ok(()) => event.reimported = true,
                Err(e) => {
                    warn!("Wake: could not bring pool {pool} back: {e}");
                    event.error = Some(e);
                }
            }
        }

        // The tray menu shows per-project mount state, which the restore just changed
        crate::refresh_tray_menu(&app);

        if let Some(window) = app.get_webview_window("main") {
            let _ = window.emit(EVENT_POWER_WAKE, &event);
        }
    });
}

/// Wait for the pool's devices to come back, import it, and restore the mount
/// state the user had before sleep.
async fn reimport_after_wake(db: &Database, pool: &str) -> Result<(), String> {
    let attempts = import_attempts(IMPORT_RETRY_WINDOW, IMPORT_RETRY_INTERVAL);
    info!("Wake: bringing pool {pool} back (up to {attempts} attempts)");

    let mut last_error = String::from("pool did not reappear");
    let mut imported = false;

    for attempt in 1..=attempts {
        // The interval comes first on purpose: a USB enclosure is never back on
        // the bus in the same instant the display lights up, and a first attempt
        // at t=0 is a guaranteed failure that only pollutes the log.
        tokio::time::sleep(IMPORT_RETRY_INTERVAL).await;

        if zfs::is_pool_imported(pool.to_string()).unwrap_or(false) {
            imported = true;
            break;
        }

        match zfs::import_pool(pool.to_string()).await {
            Ok(()) => {
                info!("Wake: imported pool {pool} on attempt {attempt}");
                imported = true;
                break;
            }
            Err(e) => {
                last_error = e.to_string();
                debug!("Wake: import attempt {attempt}/{attempts} for {pool} failed: {last_error}");
            }
        }
    }

    if !imported {
        return Err(last_error);
    }

    // Same restore the boot path runs: pool root, then the saved per-dataset
    // mount states, then one volume-hygiene pass.
    let result = crate::state::restore_pool_state_for(db, pool)
        .await
        .map_err(|e| e.to_string())?;

    info!(
        "Wake restore of {pool} complete: mounted={}, skipped={}, errors={}",
        result.datasets_mounted,
        result.datasets_skipped,
        result.errors.len()
    );

    Ok(())
}

/// Read a boolean setting, falling back to `default` when it is unset or unparseable.
fn setting_is_true(db: &Database, key: &str, default: bool) -> bool {
    db.get_setting(key)
        .ok()
        .flatten()
        .map(|v| v == "true")
        .unwrap_or(default)
}

// ==================== Decision logic (pure) ====================

/// What the sleep hook should do, and why it should not.
///
/// The "why not" variants are separate so the log line can say something true:
/// "no pool configured" and "export is turned off" are very different states to
/// find yourself in when a machine has just panicked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SleepDecision {
    /// Export this pool.
    Export(String),
    /// The user turned the feature off.
    SkipDisabled,
    /// No pool is being managed.
    SkipNoPool,
    /// The managed pool is not imported, so there is nothing holding the device.
    SkipNotImported,
    /// A pool is imported but we have no way to run `zpool export`.
    SkipNoCredentials,
}

/// Decide whether to export before sleep.
///
/// `is_imported` and `has_credentials` are closures rather than booleans so the
/// checks stay in this order and stay lazy: `zpool list` spawns a process and
/// the keychain read can prompt, and neither is worth doing on every idle sleep
/// of a machine where the feature is off or no pool is configured.
pub fn sleep_decision(
    enabled: bool,
    selected_pool: Option<&str>,
    is_imported: impl FnOnce(&str) -> bool,
    has_credentials: impl FnOnce() -> bool,
) -> SleepDecision {
    if !enabled {
        return SleepDecision::SkipDisabled;
    }

    // `selected_pool` is stored as "" when unset, not removed
    let Some(pool) = selected_pool.map(str::trim).filter(|p| !p.is_empty()) else {
        return SleepDecision::SkipNoPool;
    };

    if !is_imported(pool) {
        return SleepDecision::SkipNotImported;
    }

    if !has_credentials() {
        return SleepDecision::SkipNoCredentials;
    }

    SleepDecision::Export(pool.to_string())
}

/// The pool the wake hook has something to say about, if any.
///
/// Two reasons to act: we exported and owe an import, or we failed to export and
/// owe the user a warning that the pool rode through sleep imported. A sleep
/// that legitimately did nothing (feature off, nothing imported) is silent.
pub fn wake_target_pool(
    exported_on_sleep: bool,
    export_failed: bool,
    selected_pool: Option<&str>,
) -> Option<String> {
    if !exported_on_sleep && !export_failed {
        return None;
    }
    selected_pool
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string)
}

/// How many import attempts fit in `window` at one every `interval`.
///
/// Always at least one: a misconfigured window must not turn the wake path into
/// a no-op that leaves the pool exported with no explanation.
pub fn import_attempts(window: Duration, interval: Duration) -> u32 {
    let interval_ms = interval.as_millis().max(1);
    let attempts = window.as_millis() / interval_ms;
    attempts.clamp(1, u32::MAX as u128) as u32
}

// ==================== Tests ====================
//
// The FFI above is untested by design - see the module docs. What follows is
// everything that decides whether the FFI gets used.

#[cfg(test)]
mod tests {
    use super::*;

    /// The message constants are the whole contract with IOKit: get one wrong and
    /// the app silently never exports, which is indistinguishable from working
    /// until the machine panics. Values are `iokit_common_msg(n)`, i.e.
    /// `sys_iokit | sub_iokit_common | n` where `sys_iokit` is `err_system(0x38)`
    /// = `0x38 << 26` = `0xE0000000` and `sub_iokit_common` is 0.
    #[test]
    fn test_iokit_message_constants_match_the_sdk_headers() {
        let iokit_common_msg = |n: u32| 0xE000_0000_u32 | n;

        assert_eq!(K_IO_MESSAGE_CAN_SYSTEM_SLEEP, iokit_common_msg(0x270));
        assert_eq!(K_IO_MESSAGE_SYSTEM_WILL_SLEEP, iokit_common_msg(0x280));
        assert_eq!(K_IO_MESSAGE_SYSTEM_HAS_POWERED_ON, iokit_common_msg(0x300));
    }

    #[test]
    fn test_sleep_decision_exports_an_imported_managed_pool() {
        assert_eq!(
            sleep_decision(true, Some("tank"), |_| true, || true),
            SleepDecision::Export("tank".to_string())
        );
    }

    #[test]
    fn test_sleep_decision_respects_the_feature_switch() {
        assert_eq!(
            sleep_decision(false, Some("tank"), |_| true, || true),
            SleepDecision::SkipDisabled
        );
    }

    /// `selected_pool` is written as an empty string when unset rather than being
    /// deleted, so "" has to read as "no pool" - otherwise every sleep would try
    /// to export a pool named "".
    #[test]
    fn test_sleep_decision_treats_unset_and_empty_pool_alike() {
        assert_eq!(
            sleep_decision(true, None, |_| true, || true),
            SleepDecision::SkipNoPool
        );
        assert_eq!(
            sleep_decision(true, Some(""), |_| true, || true),
            SleepDecision::SkipNoPool
        );
        assert_eq!(
            sleep_decision(true, Some("   "), |_| true, || true),
            SleepDecision::SkipNoPool
        );
    }

    /// The panic this whole module exists to prevent needs an *imported* pool. A
    /// pool that is already exported is the state we are trying to reach.
    #[test]
    fn test_sleep_decision_skips_a_pool_that_is_not_imported() {
        assert_eq!(
            sleep_decision(true, Some("tank"), |_| false, || true),
            SleepDecision::SkipNotImported
        );
    }

    #[test]
    fn test_sleep_decision_reports_missing_credentials_separately() {
        assert_eq!(
            sleep_decision(true, Some("tank"), |_| true, || false),
            SleepDecision::SkipNoCredentials
        );
    }

    /// Both probes spawn processes; neither should run when the answer is already
    /// known. An idle Mac fires CanSystemSleep/WillSleep pairs all day.
    #[test]
    fn test_sleep_decision_does_not_probe_when_it_does_not_have_to() {
        let panic_if_called = |_: &str| panic!("is_imported must not run when disabled or unconfigured");
        let creds_panic = || panic!("has_credentials must not run before the pool is known to be imported");

        assert_eq!(
            sleep_decision(false, Some("tank"), panic_if_called, creds_panic),
            SleepDecision::SkipDisabled
        );
        assert_eq!(
            sleep_decision(true, None, panic_if_called, creds_panic),
            SleepDecision::SkipNoPool
        );
        // Not imported: the keychain is never touched
        assert_eq!(
            sleep_decision(true, Some("tank"), |_| false, creds_panic),
            SleepDecision::SkipNotImported
        );
    }

    /// The pool name the export runs against is the trimmed one, not whatever
    /// stray whitespace the setting happened to carry.
    #[test]
    fn test_sleep_decision_trims_the_pool_name() {
        assert_eq!(
            sleep_decision(true, Some(" tank "), |pool| pool == "tank", || true),
            SleepDecision::Export("tank".to_string())
        );
    }

    #[test]
    fn test_wake_target_pool_acts_after_an_export() {
        assert_eq!(
            wake_target_pool(true, false, Some("tank")),
            Some("tank".to_string())
        );
    }

    /// A failed export still has something to say on wake: the pool slept
    /// imported, which is precisely the situation that panics the machine.
    #[test]
    fn test_wake_target_pool_still_reports_a_failed_export() {
        assert_eq!(
            wake_target_pool(false, true, Some("tank")),
            Some("tank".to_string())
        );
    }

    /// A sleep that did nothing wakes to nothing: no import, no toast. Waking a
    /// laptop that never had the drive attached must be silent.
    #[test]
    fn test_wake_target_pool_is_silent_after_an_uneventful_sleep() {
        assert_eq!(wake_target_pool(false, false, Some("tank")), None);
    }

    /// The pool was deselected while the machine slept - there is nothing to
    /// name in a toast and nothing to import.
    #[test]
    fn test_wake_target_pool_needs_a_pool_to_talk_about() {
        assert_eq!(wake_target_pool(true, false, None), None);
        assert_eq!(wake_target_pool(true, false, Some("")), None);
    }

    #[test]
    fn test_import_attempts_covers_the_retry_window() {
        assert_eq!(
            import_attempts(Duration::from_secs(30), Duration::from_secs(3)),
            10
        );
        assert_eq!(
            import_attempts(Duration::from_secs(10), Duration::from_secs(3)),
            3
        );
    }

    /// Never zero: a window shorter than one interval must still try once, or the
    /// pool stays exported after wake with nothing in the log to say why.
    #[test]
    fn test_import_attempts_never_gives_up_before_trying() {
        assert_eq!(
            import_attempts(Duration::from_secs(1), Duration::from_secs(3)),
            1
        );
        assert_eq!(import_attempts(Duration::ZERO, Duration::from_secs(3)), 1);
        // A zero interval is treated as 1ms rather than dividing by zero
        assert_eq!(import_attempts(Duration::from_secs(30), Duration::ZERO), 30_000);
    }

    /// The shipped configuration has to actually retry - a constant edited to
    /// something silly should fail here rather than in a panic report.
    #[test]
    fn test_shipped_retry_window_is_sane() {
        let attempts = import_attempts(IMPORT_RETRY_WINDOW, IMPORT_RETRY_INTERVAL);
        assert!(
            (5..=20).contains(&attempts),
            "expected a handful of retries, got {attempts}"
        );
    }
}
