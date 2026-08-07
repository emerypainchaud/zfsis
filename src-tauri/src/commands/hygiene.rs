//! Volume hygiene: keep Spotlight off the pool and make Finder's Trash work.
//!
//! macOS treats every ZFS mountpoint as a volume: it indexes it, writes a
//! `.Spotlight-V100` store into it, and - when `.Trashes` is missing or has the wrong
//! mode - silently downgrades "Move to Trash" to "delete immediately". Both are fixed
//! by a handful of files and directories that only root can create on a
//! freshly-mounted dataset.
//!
//! Three rules hold everywhere in this module:
//!
//! - **Mountpoints are always derived from ZFS**, never taken from the webview. Every
//!   privileged path is `<mountpoint>` plus a literal suffix, so a compromised webview
//!   cannot point `rm -rf` at an arbitrary directory. The listing and the vetting both
//!   live in [`crate::fsops::paths::MountTable`], which is the one parser of
//!   `zfs list` in the app.
//! - **One process per action, not per dataset.** A pool with 40 mounted datasets
//!   would otherwise produce a burst of 200 `sudo` processes on every mount.
//! - **The standard pass is the whole treatment.** There is no "light" hygiene and no
//!   separate repair-only step: `.metadata_never_index` alone is demonstrably not
//!   honoured by current macOS (`mdutil` reported "Indexing enabled" after a restart,
//!   and Spotlight had built a `.Spotlight-V100` on every dataset), so `mdutil -i off`
//!   runs on every mount too. The Repair button's distinct value is forcing a re-run
//!   and pruning stale database rows, not doing anything extra to the volume.

use std::collections::HashSet;
use std::path::Path;

use log::{info, warn};
use tauri::State;

use crate::bins::{CHMOD_BIN, CHOWN_BIN, MDUTIL_BIN, MKDIR_BIN, RM_BIN, TOUCH_BIN};
use crate::commands::zfs::{run_sudo_command, validate_pool_name, ZFS_BIN};
use crate::database::Database;
use crate::error::{AppError, Result};
use crate::fsops::paths::MountTable;
use crate::state::AppState;

/// Marker file that tells Spotlight to leave a volume alone entirely.
const NEVER_INDEX_FILE: &str = ".metadata_never_index";
/// The index Spotlight writes before it is told to stop.
const SPOTLIGHT_DIR: &str = ".Spotlight-V100";
/// Finder's per-volume trash directory.
pub const TRASH_DIR: &str = ".Trashes";

/// Only the pool root comes up on its own; every dataset below it waits to be asked.
///
/// Expressed as a ZFS property rather than as app behaviour on purpose: the
/// openzfsonosx boot daemons run `zpool import -a` and mount everything they can
/// before this app is even launched, so any policy that lives only in our mount
/// commands is a policy the machine ignores every morning.
pub(crate) const NOAUTO_PROPERTY: &str = "canmount=noauto";

/// Sticky + write/execute only: what Finder expects on `.Trashes` itself. Without
/// the sticky bit macOS refuses to use the directory at all.
const TRASH_MODE: &str = "1333";
/// The per-uid trash inside it is private to its owner.
const USER_TRASH_MODE: &str = "700";

/// `<mountpoint>/<name>` for every mountpoint - the only way a privileged path is
/// ever built in this module.
pub(crate) fn child_paths(mountpoints: &[String], name: &str) -> Vec<String> {
    mountpoints
        .iter()
        .map(|mountpoint| format!("{mountpoint}/{name}"))
        .collect()
}

/// The effective uid the app runs as - the owner Finder expects on `.Trashes/<uid>`.
pub fn current_uid() -> u32 {
    // SAFETY: geteuid() is always safe; it takes no arguments and cannot fail.
    unsafe { libc::geteuid() }
}

/// One privileged batch: a binary, its flags, and every path it is applied to.
///
/// The pass is built as a list of these before anything is executed, so what a mount
/// actually does to a volume can be asserted in a test instead of inferred from a
/// sequence of `sudo` calls.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HygieneAction {
    pub binary: &'static str,
    pub flags: Vec<String>,
    pub paths: Vec<String>,
    /// A failure here is logged and moved past rather than reported to the caller.
    /// Only for work that legitimately fails on healthy systems - `mdutil` errors on
    /// volumes Spotlight never managed, which is the desired end state anyway.
    pub tolerant: bool,
}

impl HygieneAction {
    fn new(binary: &'static str, flags: &[&str], paths: Vec<String>) -> Self {
        Self {
            binary,
            flags: flags.iter().map(|f| (*f).to_string()).collect(),
            paths,
            tolerant: false,
        }
    }

    fn tolerant(mut self) -> Self {
        self.tolerant = true;
        self
    }
}

/// Everything one hygiene pass will do, in order - pure, so it can be asserted.
///
/// `stale_indexes` is passed in rather than probed here because deciding which
/// `.Spotlight-V100` directories exist is the one part that has to touch the disk.
pub(crate) fn plan_hygiene_actions(
    mountpoints: &[String],
    uid: u32,
    stale_indexes: &[String],
) -> Vec<HygieneAction> {
    if mountpoints.is_empty() {
        return Vec::new();
    }

    let mountpoints = mountpoints.to_vec();
    let mut actions = Vec::new();

    // 1. Stop indexing that is already running. This goes first so the store removed
    // in step 3 is not immediately rebuilt behind us, and it is here rather than
    // behind the Repair button because the marker file in step 2 is NOT enough on
    // current macOS - measured, not assumed.
    actions.push(HygieneAction::new(MDUTIL_BIN, &["-i", "off"], mountpoints.clone()).tolerant());

    // 2. Tell Spotlight to skip the volume from now on
    actions.push(HygieneAction::new(
        TOUCH_BIN,
        &[],
        child_paths(&mountpoints, NEVER_INDEX_FILE),
    ));

    // 3. Remove an index it already built (only where one exists)
    if !stale_indexes.is_empty() {
        actions.push(HygieneAction::new(RM_BIN, &["-rf"], stale_indexes.to_vec()));
    }

    // 4. Finder's trash: `.Trashes` sticky, `.Trashes/<uid>` private and user-owned.
    // Without both, Finder falls back to "delete immediately" with no warning.
    let trashes = child_paths(&mountpoints, TRASH_DIR);
    let user_trashes = child_paths(&mountpoints, &format!("{TRASH_DIR}/{uid}"));

    actions.push(HygieneAction::new(MKDIR_BIN, &["-p"], user_trashes.clone()));
    actions.push(HygieneAction::new(CHMOD_BIN, &[TRASH_MODE], trashes));
    actions.push(HygieneAction::new(
        CHMOD_BIN,
        &[USER_TRASH_MODE],
        user_trashes.clone(),
    ));
    actions.push(HygieneAction::new(
        CHOWN_BIN,
        &[&uid.to_string()],
        user_trashes,
    ));

    actions
}

/// Make every given mountpoint Spotlight-free and Trash-capable.
///
/// One `sudo` process per action across all mountpoints. Failures of individual
/// actions are collected rather than aborting the rest: a pool where one dataset
/// refuses `chmod` should still get the other fixes.
pub fn ensure_mountpoint_hygiene(password: &str, mountpoints: &[String], uid: u32) -> Result<()> {
    // Vetted again here even though `MountTable` already vetted what it produced: this
    // is the last line before `rm -rf`, and one caller (`create_dataset`) still has a
    // mountpoint straight out of `zfs get`. Then narrowed to existing directories -
    // `touch`ing inside a mountpoint that is not there would fail the whole batch for
    // every other dataset.
    let mountpoints: Vec<String> = crate::fsops::paths::usable_mountpoints(mountpoints)
        .into_iter()
        .filter(|mountpoint| Path::new(mountpoint).is_dir())
        .collect();

    if mountpoints.is_empty() {
        return Ok(());
    }

    let stale_indexes: Vec<String> = child_paths(&mountpoints, SPOTLIGHT_DIR)
        .into_iter()
        .filter(|path| Path::new(path).exists())
        .collect();

    let mut failures: Vec<String> = Vec::new();

    for action in plan_hygiene_actions(&mountpoints, uid, &stale_indexes) {
        run_action(password, &action, &mut failures);
    }

    if failures.is_empty() {
        Ok(())
    } else {
        Err(AppError::Io(failures.join("; ")))
    }
}

/// Run one privileged batch over every path at once, recording (never raising) a
/// failure.
fn run_action(password: &str, action: &HygieneAction, failures: &mut Vec<String>) {
    if action.paths.is_empty() {
        return;
    }

    let mut args: Vec<&str> = action.flags.iter().map(String::as_str).collect();
    args.extend(action.paths.iter().map(String::as_str));

    if let Err(e) = run_sudo_command(password, action.binary, &args) {
        let message = format!(
            "{} failed on {} path(s): {e}",
            action.binary,
            action.paths.len()
        );
        if action.tolerant {
            warn!("{message}");
        } else {
            failures.push(message);
        }
    }
}

/// Hygiene for the hook sites (create/mount/restore): logged, never fatal.
///
/// A dataset that mounted correctly must not be reported as a failure because
/// Spotlight housekeeping did not go through.
pub fn ensure_hygiene_best_effort(password: &str, mountpoints: &[String]) {
    if mountpoints.is_empty() {
        return;
    }

    if let Err(e) = ensure_mountpoint_hygiene(password, mountpoints, current_uid()) {
        warn!("Volume hygiene incomplete: {e}");
    }
}

/// Re-apply hygiene to every mounted dataset of a pool, hold every child dataset to
/// `canmount=noauto`, and drop database rows for datasets that no longer exist.
///
/// The Settings "Repair volume hygiene" button. The hygiene pass itself is the same
/// one every mount runs - the button's own value is forcing it on demand plus the two
/// pool-wide jobs that have no business on a mount path: the `canmount` migration and
/// the stale-row prune. Returns the number of mountpoints that were treated.
#[tauri::command]
pub async fn reconcile_pool_hygiene(state: State<'_, AppState>, pool: String) -> Result<u32> {
    use crate::commands::keychain::get_password;

    validate_pool_name(&pool)?;

    // One listing serves all three steps: the mountpoints to treat, the child datasets
    // to migrate, and the set of datasets that still exist
    let table = MountTable::load_for(&pool, true)?;
    let mountpoints = table.mounted_mountpoints();

    let password = get_password()?;

    // Held, not returned: a dataset that refused one `chmod` must not cost the pool its
    // `canmount` migration and its stale-row cleanup. The error is surfaced at the end.
    let hygiene = ensure_mountpoint_hygiene(&password, &mountpoints, current_uid());

    enforce_noauto_children(&password, &pool, table.dataset_names());

    let existing: HashSet<String> = table.dataset_names().iter().cloned().collect();
    match prune_stale_rows(&state.db, &pool, &existing) {
        Ok(0) => {}
        Ok(pruned) => info!("Pruned {pruned} stale database row(s) for pool {pool}"),
        Err(e) => warn!("Could not prune stale rows for pool {pool}: {e}"),
    }

    hygiene?;

    info!(
        "Reconciled hygiene for {} mountpoint(s) in pool {pool}",
        mountpoints.len()
    );

    Ok(mountpoints.len() as u32)
}

/// The datasets a `canmount=noauto` migration applies to: every child of the pool,
/// never the pool root.
///
/// Only the pool root is allowed to come up by itself. Everything below it - year
/// groups, projects, partitions - is mounted by explicit user action, so an import or
/// a reboot yields `/Volumes/<pool>` and nothing else. The root keeps `canmount=on`
/// because it is the anchor the rest hang off; setting it to `noauto` too would leave
/// an imported pool with no mountpoint at all.
pub(crate) fn noauto_migration_targets(pool: &str, datasets: &[String]) -> Vec<String> {
    let mut targets: Vec<String> = datasets
        .iter()
        .filter(|dataset| *dataset != pool && belongs_to_pool(pool, dataset))
        .cloned()
        .collect();

    targets.sort();
    targets.dedup();
    targets
}

/// `zfs set canmount=noauto` over every child dataset of the pool, in one call.
///
/// `zfs set` takes a list of datasets, so this stays one `sudo` process however many
/// projects a pool holds. Tolerant: this is a migration for datasets created before
/// the policy existed, and a pool where one dataset refuses it is not a failed repair.
fn enforce_noauto_children(password: &str, pool: &str, datasets: &[String]) {
    let targets = noauto_migration_targets(pool, datasets);
    if targets.is_empty() {
        return;
    }

    let mut args: Vec<&str> = vec!["set", NOAUTO_PROPERTY];
    args.extend(targets.iter().map(String::as_str));

    match run_sudo_command(password, ZFS_BIN, &args) {
        Ok(_) => info!(
            "Held {} child dataset(s) of {pool} to {NOAUTO_PROPERTY}",
            targets.len()
        ),
        Err(e) => warn!("Could not apply {NOAUTO_PROPERTY} to every child of {pool}: {e}"),
    }
}

/// Does `path` name the pool itself or one of its datasets?
pub(crate) fn belongs_to_pool(pool: &str, path: &str) -> bool {
    path == pool || (path.len() > pool.len() && path.starts_with(pool) && path.as_bytes()[pool.len()] == b'/')
}

/// Paths in `rows` that belong to `pool` but are missing from `existing`.
pub(crate) fn stale_paths<'a>(
    pool: &str,
    existing: &HashSet<String>,
    rows: impl IntoIterator<Item = &'a String>,
) -> Vec<String> {
    rows.into_iter()
        .filter(|path| belongs_to_pool(pool, path) && !existing.contains(*path))
        .cloned()
        .collect()
}

/// Drop `project_icons` / `dataset_mount_state` rows whose dataset is gone.
///
/// Datasets renamed or destroyed with the `zfs` CLI leave rows behind that no UI can
/// ever clean up; only rows of the pool that was just listed are touched, so a pool
/// that happens to be exported keeps its rows.
pub(crate) fn prune_stale_rows(
    db: &Database,
    pool: &str,
    existing: &HashSet<String>,
) -> Result<u32> {
    let icon_paths: Vec<String> = db
        .get_all_project_icons()?
        .into_iter()
        .map(|(path, _)| path)
        .collect();

    let mount_state_paths: Vec<String> = db
        .get_mount_states_for_pool(pool)?
        .into_iter()
        .map(|(path, _)| path)
        .collect();

    let mut pruned = 0;

    for path in stale_paths(pool, existing, &icon_paths) {
        db.remove_project_icon(&path)?;
        pruned += 1;
    }

    for path in stale_paths(pool, existing, &mount_state_paths) {
        db.remove_mount_state(&path)?;
        pruned += 1;
    }

    Ok(pruned)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `zfs list -H -o name,mountpoint,mounted -r tank` for a pool with an unmounted
    /// dataset and one that has no filesystem path at all.
    const LISTING: &str = "\
tank\t/Volumes/tank\tyes
tank/2025\t/Volumes/tank/2025\tyes
tank/2025/HEATED_RIVALRY\t/Volumes/tank/2025/HEATED_RIVALRY\tyes
tank/SFX\t/Volumes/tank/SFX\tno
tank/legacy\tnone\tno
tank/TRANSFERT\t-\tno
";

    fn existing(paths: &[&str]) -> HashSet<String> {
        paths.iter().map(|p| p.to_string()).collect()
    }

    /// The listing is now parsed once, by `MountTable` - this pins that the hygiene
    /// pass still sees exactly the mountpoints it used to see through its own parser.
    #[test]
    fn test_mounted_mountpoints_exclude_unmounted_and_pathless_datasets() {
        let table = MountTable::parse(LISTING);
        assert_eq!(
            table.mounted_mountpoints(),
            vec![
                "/Volumes/tank",
                "/Volumes/tank/2025",
                "/Volumes/tank/2025/HEATED_RIVALRY",
            ]
        );

        // A dataset with no filesystem path has no mountpoint but has not stopped
        // existing: the stale-row prune must still be able to see it
        assert!(table
            .dataset_names()
            .contains(&"tank/TRANSFERT".to_string()));
        assert!(table.dataset_names().contains(&"tank/legacy".to_string()));
    }

    #[test]
    fn test_child_paths_appends_a_literal_suffix() {
        let mountpoints = vec!["/Volumes/tank".to_string(), "/Volumes/tank/SFX".to_string()];
        assert_eq!(
            child_paths(&mountpoints, TRASH_DIR),
            vec!["/Volumes/tank/.Trashes", "/Volumes/tank/SFX/.Trashes"]
        );
        assert_eq!(
            child_paths(&mountpoints, &format!("{TRASH_DIR}/501")),
            vec![
                "/Volumes/tank/.Trashes/501",
                "/Volumes/tank/SFX/.Trashes/501"
            ]
        );
    }

    /// The whole point of item 10: `mdutil -i off` is part of the pass every mount
    /// runs, not something that only happens when someone presses Repair.
    ///
    /// `.metadata_never_index` alone was measured NOT to be honoured - `mdutil`
    /// reported "Indexing enabled" after a restart and Spotlight had built a
    /// `.Spotlight-V100` on every dataset - so if this assertion ever goes back to
    /// failing, the pool is being indexed again.
    #[test]
    fn test_the_standard_pass_turns_indexing_off_before_anything_else() {
        let mountpoints = vec![
            "/Volumes/tank".to_string(),
            "/Volumes/tank/2025".to_string(),
        ];
        let actions = plan_hygiene_actions(&mountpoints, 501, &[]);

        let first = &actions[0];
        assert_eq!(first.binary, MDUTIL_BIN);
        assert_eq!(first.flags, vec!["-i", "off"]);
        assert_eq!(first.paths, mountpoints);
        // mdutil errors on volumes Spotlight never managed - the end state we want
        assert!(first.tolerant);

        // ...and it goes first, so the store removed below is not rebuilt behind us
        let marker = actions
            .iter()
            .position(|a| a.binary == TOUCH_BIN)
            .expect("marker file action");
        assert!(marker > 0);
    }

    /// One process per action across every mountpoint, and the full treatment in one
    /// pass: nothing is left for a second, manual step.
    #[test]
    fn test_the_standard_pass_covers_every_fix_in_one_batch_each() {
        let mountpoints = vec![
            "/Volumes/tank".to_string(),
            "/Volumes/tank/2025".to_string(),
        ];
        let stale = vec!["/Volumes/tank/.Spotlight-V100".to_string()];
        let actions = plan_hygiene_actions(&mountpoints, 501, &stale);

        let planned: Vec<(&str, Vec<&str>)> = actions
            .iter()
            .map(|a| (a.binary, a.flags.iter().map(String::as_str).collect()))
            .collect();

        assert_eq!(
            planned,
            vec![
                (MDUTIL_BIN, vec!["-i", "off"]),
                (TOUCH_BIN, vec![]),
                (RM_BIN, vec!["-rf"]),
                (MKDIR_BIN, vec!["-p"]),
                (CHMOD_BIN, vec![TRASH_MODE]),
                (CHMOD_BIN, vec![USER_TRASH_MODE]),
                (CHOWN_BIN, vec!["501"]),
            ]
        );

        // Every path action names both mountpoints, so 40 datasets is still 7 processes
        for action in &actions {
            assert!(!action.paths.is_empty(), "{} got no paths", action.binary);
        }
        assert_eq!(
            actions[1].paths,
            vec![
                "/Volumes/tank/.metadata_never_index",
                "/Volumes/tank/2025/.metadata_never_index",
            ]
        );
        // The index removal only names the ones that actually exist
        assert_eq!(actions[2].paths, stale);
    }

    #[test]
    fn test_no_mountpoints_plans_no_privileged_work_at_all() {
        assert!(plan_hygiene_actions(&[], 501, &[]).is_empty());
        // Not even the tolerant mdutil call, which would otherwise run with no volumes
        assert!(plan_hygiene_actions(&[], 501, &["/Volumes/x".to_string()]).is_empty());
    }

    /// The pool root keeps `canmount=on` - it is the anchor `/Volumes/<pool>` hangs
    /// off, and a `noauto` root would leave an imported pool with no mountpoint.
    #[test]
    fn test_noauto_migration_covers_every_child_but_never_the_pool_root() {
        let datasets = vec![
            "tank".to_string(),
            "tank/2025".to_string(),
            "tank/2025/HEATED_RIVALRY".to_string(),
            "tank/2025/HEATED_RIVALRY/HR_media".to_string(),
            // Another pool listed by accident is not this pool's business
            "tankard".to_string(),
            "other/PROJECT".to_string(),
        ];

        assert_eq!(
            noauto_migration_targets("tank", &datasets),
            vec![
                "tank/2025",
                "tank/2025/HEATED_RIVALRY",
                "tank/2025/HEATED_RIVALRY/HR_media",
            ]
        );

        // A pool with nothing below it needs no migration and no process
        assert!(noauto_migration_targets("tank", &["tank".to_string()]).is_empty());
    }

    #[test]
    fn test_belongs_to_pool_is_not_a_prefix_match() {
        assert!(belongs_to_pool("tank", "tank"));
        assert!(belongs_to_pool("tank", "tank/2025/HEATED_RIVALRY"));
        assert!(!belongs_to_pool("tank", "tankard"));
        assert!(!belongs_to_pool("tank", "tankard/PROJECT"));
        assert!(!belongs_to_pool("tank", "other/tank"));
    }

    #[test]
    fn test_stale_paths_only_reports_missing_rows_of_this_pool() {
        let rows = vec![
            "tank".to_string(),
            "tank/2025".to_string(),
            "tank/GONE".to_string(),
            "other/GONE".to_string(),
        ];

        let stale = stale_paths("tank", &existing(&["tank", "tank/2025"]), &rows);
        assert_eq!(stale, vec!["tank/GONE"]);
    }

    #[test]
    fn test_prune_stale_rows_against_a_real_database() {
        let db = Database::new_in_memory().unwrap();

        db.set_project_icon("tank/2025/HEATED_RIVALRY", "/icons/hr.icns")
            .unwrap();
        db.set_project_icon("tank/RENAMED_AWAY", "/icons/old.icns")
            .unwrap();
        db.set_project_icon("other/PROJECT", "/icons/other.icns")
            .unwrap();
        db.set_mount_state("tank/2025", "tank", true).unwrap();
        db.set_mount_state("tank/DESTROYED", "tank", true).unwrap();
        db.set_mount_state("other/PROJECT", "other", true).unwrap();

        let existing = existing(&["tank", "tank/2025", "tank/2025/HEATED_RIVALRY"]);
        let pruned = prune_stale_rows(&db, "tank", &existing).unwrap();
        assert_eq!(pruned, 2);

        let icons: Vec<String> = db
            .get_all_project_icons()
            .unwrap()
            .into_iter()
            .map(|(path, _)| path)
            .collect();
        assert!(icons.contains(&"tank/2025/HEATED_RIVALRY".to_string()));
        assert!(!icons.contains(&"tank/RENAMED_AWAY".to_string()));
        // Another pool's rows are never touched by a reconcile of this one
        assert!(icons.contains(&"other/PROJECT".to_string()));

        let states: Vec<String> = db
            .get_mount_states_for_pool("tank")
            .unwrap()
            .into_iter()
            .map(|(path, _)| path)
            .collect();
        assert_eq!(states, vec!["tank/2025"]);
        assert_eq!(db.get_mount_states_for_pool("other").unwrap().len(), 1);

        // Nothing left to prune the second time round
        assert_eq!(prune_stale_rows(&db, "tank", &existing).unwrap(), 0);
    }

    /// The `sudo` boundary vets its input again rather than trusting the caller:
    /// `create_dataset` still hands it a mountpoint straight out of `zfs get`.
    #[test]
    fn test_ensure_hygiene_is_a_noop_without_usable_mountpoints() {
        // No sudo call can happen for any of these, so this is safe to run in CI
        assert!(ensure_mountpoint_hygiene("", &[], 501).is_ok());
        assert!(ensure_mountpoint_hygiene("", &["-".to_string(), "none".to_string()], 501).is_ok());
        assert!(ensure_mountpoint_hygiene("", &["/".to_string()], 501).is_ok());
        assert!(ensure_mountpoint_hygiene("", &["/Volumes/tank/../etc".to_string()], 501).is_ok());
    }
}
