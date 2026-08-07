//! File browser and file job commands.
//!
//! Every path from the webview passes through [`MountTable::resolve_mounted`] before
//! it reaches the filesystem: inside a ZFS mountpoint, no `..`, and the containing
//! dataset actually mounted. Writing into an unmounted dataset's mountpoint would
//! land in the parent dataset's shadow directory and disappear on the next mount.

use std::path::{Path, PathBuf};

use log::info;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::error::{AppError, Result};
use crate::fsops::movers::{self, ConflictPolicy, LazySudo};
use crate::fsops::paths::{same_dataset, MountTable, ResolvedPath};
use crate::fsops::planner::{self, MoveJobRequest};
use crate::fsops::probe::CloneCapability;
use crate::fsops::FsState;
use crate::jobs::{self, FsChangeCollector, JobKind, JobPhase, JobRecord, JobState};

/// Default page size for [`list_directory`] - a render directory can hold hundreds
/// of thousands of frames, and the webview cannot take them in one payload.
const DEFAULT_LIST_LIMIT: usize = 10_000;

/// How much job history the drawer shows, and how long rows are kept.
const JOB_HISTORY_HOURS: i64 = 24;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub size: u64,
    pub mtime_ms: i64,
    /// `file` | `dir` | `symlink` | `other`
    pub kind: String,
    pub is_dir: bool,
    pub is_hidden: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirPage {
    pub entries: Vec<DirEntry>,
    pub total: usize,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnqueueResult {
    pub job_id: String,
}

/// One page of a directory listing, name-sorted.
#[tauri::command]
pub async fn list_directory(
    fs: State<'_, FsState>,
    path: String,
    offset: Option<usize>,
    limit: Option<usize>,
    include_hidden: Option<bool>,
) -> Result<DirPage> {
    let table = fs.mount_table().await?;
    let resolved = table.resolve_mounted(&path)?;

    let offset = offset.unwrap_or(0);
    let limit = limit.unwrap_or(DEFAULT_LIST_LIMIT);
    let include_hidden = include_hidden.unwrap_or(false);

    tokio::task::spawn_blocking(move || read_directory(&resolved.abs, offset, limit, include_hidden))
        .await
        .map_err(|e| AppError::Io(format!("Directory listing task failed: {e}")))?
}

/// One page of a directory, statting only the rows that are actually returned.
///
/// A render directory holds hundreds of thousands of frames and the pane shows ten
/// thousand of them at a time. `readdir` already carries every name, so the sort and
/// the page slice are done on names alone and `stat` is paid only for the slice -
/// otherwise scrolling a 200k-frame directory cost 200k `stat` calls per page.
fn read_directory(dir: &Path, offset: usize, limit: usize, include_hidden: bool) -> Result<DirPage> {
    let mut names: Vec<String> = Vec::new();

    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();

        if name.starts_with('.') && !include_hidden {
            continue;
        }

        names.push(name);
    }

    names.sort();

    let total = names.len();
    let page_names: Vec<String> = names.into_iter().skip(offset).take(limit).collect();

    // Derived from the slice, not from what survived `stat`: an entry deleted
    // underneath the walk must not make the last page look like there is another one
    let has_more = offset.saturating_add(page_names.len()) < total;

    let entries: Vec<DirEntry> = page_names
        .into_iter()
        .filter_map(|name| describe_entry(&dir.join(&name), name))
        .collect();

    Ok(DirPage {
        entries,
        total,
        has_more,
    })
}

/// One listing row, or `None` when the entry is no longer there.
///
/// A `stat` failing after `readdir` named the entry is a race, not an error: a render
/// directory is written and cleaned while it is being browsed, and one frame deleted
/// underneath the walk used to fail the listing of the other 200,000.
fn describe_entry(path: &Path, name: String) -> Option<DirEntry> {
    // symlink_metadata, never metadata: a broken or looping symlink must still be
    // listable, and a symlinked directory is not browsed as one
    let meta = std::fs::symlink_metadata(path).ok()?;
    let file_type = meta.file_type();

    let kind = if file_type.is_symlink() {
        "symlink"
    } else if file_type.is_dir() {
        "dir"
    } else if file_type.is_file() {
        "file"
    } else {
        "other"
    };

    Some(DirEntry {
        is_hidden: name.starts_with('.'),
        name,
        size: meta.len(),
        mtime_ms: mtime_ms(&meta),
        kind: kind.to_string(),
        is_dir: file_type.is_dir() && !file_type.is_symlink(),
    })
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    use std::os::unix::fs::MetadataExt;
    meta.mtime() * 1000 + meta.mtime_nsec() / 1_000_000
}

/// Create a folder inside an existing, mounted directory.
#[tauri::command]
pub async fn create_directory(
    app: tauri::AppHandle,
    fs: State<'_, FsState>,
    parent_path: String,
    name: String,
) -> Result<String> {
    validate_entry_name(&name)?;

    let table = fs.mount_table().await?;
    let parent = table.resolve_mounted(&parent_path)?;
    let target = parent.abs.join(&name);

    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(AppError::Conflict(format!("{name} already exists")));
    }

    std::fs::create_dir(&target)?;
    notify_fs_changed(&app, &[target.clone()]);

    Ok(target.to_string_lossy().to_string())
}

/// Rename a file or folder in place.
#[tauri::command]
pub async fn rename_entry(
    app: tauri::AppHandle,
    fs: State<'_, FsState>,
    path: String,
    new_name: String,
) -> Result<String> {
    validate_entry_name(&new_name)?;

    let table = fs.mount_table().await?;
    let resolved = table.resolve_mounted(&path)?;

    if resolved.is_dataset_root(&table) {
        return Err(AppError::Conflict(
            "This folder is a dataset mountpoint - rename the dataset instead".to_string(),
        ));
    }

    let parent = resolved
        .abs
        .parent()
        .ok_or_else(|| AppError::Io("Path has no parent directory".to_string()))?;
    let target = parent.join(&new_name);

    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(AppError::Conflict(format!("{new_name} already exists")));
    }

    // Exclusive: the existence check above is a courtesy for the error message, not a
    // guarantee - another pane (or another app) can create the name in between
    match movers::rename_path(&resolved.abs, &target, true) {
        Ok(()) => {}
        // The kernel refused because the name is taken, which is the caller's answer,
        // not something privileges would change
        Err(e) if e.raw_os_error() == Some(libc::EEXIST) => {
            return Err(AppError::Conflict(format!("{new_name} already exists")))
        }
        // Anything else goes through the one escalation rule: `sudo` is tried only for
        // want of permission (foreign-owned entries are readable but not renamable by
        // this user), and `mv -n` returning false means the name was taken after all
        Err(e) => {
            let sudo = LazySudo::new();
            if !sudo.or_escalate(Err(e), |sudo| sudo.rename(&resolved.abs, &target, true))? {
                return Err(AppError::Conflict(format!("{new_name} already exists")));
            }
        }
    }

    notify_fs_changed(&app, &[resolved.abs.clone(), target.clone()]);

    Ok(target.to_string_lossy().to_string())
}

/// Whether moves out of this pool's datasets can be instant.
#[tauri::command]
pub async fn get_clone_capability(
    fs: State<'_, FsState>,
    pool: String,
    refresh: Option<bool>,
) -> Result<CloneCapability> {
    fs.clone_capability(&pool, refresh.unwrap_or(false)).await
}

#[tauri::command]
pub async fn enqueue_move_job(
    app: tauri::AppHandle,
    fs: State<'_, FsState>,
    sources: Vec<String>,
    dest_dir: String,
    conflict_policy: Option<ConflictPolicy>,
) -> Result<EnqueueResult> {
    let table = fs.mount_table().await?;
    let dest = table.resolve_mounted(&dest_dir)?;

    if !dest.abs.is_dir() {
        return Err(AppError::Io(format!(
            "Destination is not a folder: {}",
            dest.abs.display()
        )));
    }

    let resolved_sources = resolve_sources(&table, &sources, Some(&dest))?;

    // Same dataset for every source means tier 0 carries the whole job
    let all_same_dataset = resolved_sources
        .iter()
        .all(|source| same_dataset(source, &dest));

    // A probe is only worth running when something will actually cross datasets
    let clone_method = if all_same_dataset {
        None
    } else {
        fs.clone_capability(&dest.pool, false)
            .await
            .map(|capability| capability.method)
            .unwrap_or(None)
    };

    let record = JobRecord::new(
        JobKind::Move,
        resolved_sources
            .iter()
            .map(|source| source.abs.to_string_lossy().to_string())
            .collect(),
        Some(dest.abs.to_string_lossy().to_string()),
    );

    let request = MoveJobRequest {
        sources: resolved_sources.into_iter().map(|s| s.abs).collect(),
        dest_dir: dest.abs,
        policy: conflict_policy.unwrap_or_default(),
        clone_method,
        same_dataset: all_same_dataset,
    };

    let job_id = fs.enqueue(&app, record, "move", move |app, db, handle| {
        Box::pin(planner::run_move_job(app, db, handle, request))
    })?;

    Ok(EnqueueResult { job_id })
}

#[tauri::command]
pub async fn enqueue_delete_job(
    app: tauri::AppHandle,
    fs: State<'_, FsState>,
    paths: Vec<String>,
) -> Result<EnqueueResult> {
    let table = fs.mount_table().await?;
    let resolved = resolve_sources(&table, &paths, None)?;

    let record = JobRecord::new(
        JobKind::Delete,
        resolved
            .iter()
            .map(|path| path.abs.to_string_lossy().to_string())
            .collect(),
        None,
    );

    let targets: Vec<PathBuf> = resolved.into_iter().map(|path| path.abs).collect();
    let job_id = fs.enqueue(&app, record, "delete", move |app, db, handle| {
        Box::pin(planner::run_delete_job(app, db, handle, targets))
    })?;

    Ok(EnqueueResult { job_id })
}

/// Live jobs plus the last 24h of history, newest first.
#[tauri::command]
pub async fn list_jobs(fs: State<'_, FsState>, since_hours: Option<i64>) -> Result<Vec<JobRecord>> {
    let since_hours = since_hours.unwrap_or(JOB_HISTORY_HOURS);

    // Trim history on read: no background timer needed for a 24h window
    fs.db.purge_old_file_jobs(JOB_HISTORY_HOURS)?;
    fs.jobs.prune_finished()?;

    let mut records = fs.db.list_file_jobs(since_hours)?;

    // The in-memory record of a running job is always fresher than the last
    // persisted snapshot
    for live in fs.jobs.records()? {
        match records.iter_mut().find(|record| record.id == live.id) {
            Some(existing) => *existing = live,
            None => records.push(live),
        }
    }

    records.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(records)
}

#[tauri::command]
pub async fn get_job(fs: State<'_, FsState>, job_id: String) -> Result<JobRecord> {
    if let Some(handle) = fs.jobs.get(&job_id)? {
        return handle.snapshot();
    }

    fs.db
        .get_file_job(&job_id)?
        .ok_or(AppError::JobNotFound(job_id))
}

/// Ask a job to stop.
///
/// For the job holding the slot this is cooperative: workers check the flag
/// between files and between copy chunks, so nothing is left half-written. For a
/// job still WAITING it is a removal - there is no worker to notice a flag, so
/// the record is finalized here and the rest of the line moves up.
#[tauri::command]
pub async fn cancel_job(
    app: tauri::AppHandle,
    fs: State<'_, FsState>,
    job_id: String,
) -> Result<()> {
    if let Some(handle) = fs.jobs.get(&job_id)? {
        // The flag goes up first either way: if the job wins the race and starts
        // between these two lines, it starts already cancelled.
        handle.request_cancel();

        if fs.queue.cancel_queued(&job_id) {
            let (_, record) = handle.update(|record| {
                record.state = JobState::Cancelled;
                record.phase = JobPhase::Done;
                record.queue_position = None;
                record.finished_at = Some(crate::jobs::now_iso());
            })?;

            fs.db.finish_file_job(&record)?;
            let ctx = fs.queue_ctx(&app);
            jobs::emit_job_ended(&ctx.app, &record);
            ctx.publish_positions();
            info!("Removed queued job {job_id} from the queue");
        }

        return Ok(());
    }

    match fs.db.get_file_job(&job_id)? {
        Some(record) if record.state.is_terminal() => Err(AppError::Conflict(format!(
            "Job already finished ({:?})",
            record.state
        ))),
        Some(_) => Err(AppError::JobNotFound(job_id)),
        None => Err(AppError::JobNotFound(job_id)),
    }
}

/// Resolve and vet every source of a job.
///
/// When `dest` is given the destination must not sit inside any source (that would
/// move a folder into itself) and every path must live in the same pool. Sources
/// already sitting in the destination are dropped rather than moved: their source and
/// destination path are the same file, and "moving" one used to mean renaming it to
/// `plate-1.exr` under the rename-suffix policy.
fn resolve_sources(
    table: &MountTable,
    sources: &[String],
    dest: Option<&ResolvedPath>,
) -> Result<Vec<ResolvedPath>> {
    if sources.is_empty() {
        return Err(AppError::Io("No sources given".to_string()));
    }

    let mut resolved = Vec::with_capacity(sources.len());
    let mut already_there = 0usize;

    for source in sources {
        let path = table.resolve_mounted(source)?;

        if std::fs::symlink_metadata(&path.abs).is_err() {
            return Err(AppError::Io(format!("Not found: {}", path.abs.display())));
        }

        if path.is_dataset_root(table) {
            return Err(AppError::Conflict(format!(
                "{} is a dataset mountpoint - use the dataset commands for it",
                path.abs.display()
            )));
        }

        if let Some(dest) = dest {
            if dest.pool != path.pool {
                return Err(AppError::Conflict(format!(
                    "Cross-pool moves are not supported ({} -> {})",
                    path.pool, dest.pool
                )));
            }

            if dest.abs == path.abs || dest.abs.starts_with(&path.abs) {
                return Err(AppError::Conflict(format!(
                    "Cannot move {} into itself",
                    path.abs.display()
                )));
            }

            // Dropped on the folder it already lives in. Common with a multi-select
            // drag where only some of the selection is going anywhere.
            if path.abs.parent() == Some(dest.abs.as_path()) {
                info!(
                    "Skipping {}: already in {}",
                    path.abs.display(),
                    dest.abs.display()
                );
                already_there += 1;
                continue;
            }
        }

        resolved.push(path);
    }

    if resolved.is_empty() && already_there > 0 {
        return Err(AppError::Conflict(
            "Everything selected is already in this folder".to_string(),
        ));
    }

    Ok(resolved)
}

/// A file name, not a path: no separators, no traversal, no null bytes.
fn validate_entry_name(name: &str) -> Result<()> {
    if name.is_empty() || name == "." || name == ".." {
        return Err(AppError::Io("Invalid name".to_string()));
    }

    if name.contains('/') || name.contains('\0') {
        return Err(AppError::Io(
            "Name cannot contain '/' or null bytes".to_string(),
        ));
    }

    if name.len() > 255 {
        return Err(AppError::Io("Name is too long (max 255 bytes)".to_string()));
    }

    Ok(())
}

fn notify_fs_changed(app: &tauri::AppHandle, paths: &[PathBuf]) {
    let collector = FsChangeCollector::new(app.clone());
    for path in paths {
        collector.note(path);
    }
    collector.flush(true);
}

/// Startup housekeeping: fail jobs orphaned by a crash and trim old history.
pub fn reconcile_jobs_on_startup(db: &crate::database::Database) {
    match db.mark_orphaned_jobs_failed() {
        Ok(0) => {}
        Ok(count) => info!("Marked {count} interrupted file job(s) as failed"),
        Err(e) => log::warn!("Could not reconcile interrupted file jobs: {e}"),
    }

    match db.purge_old_file_jobs(JOB_HISTORY_HOURS) {
        Ok(0) => {}
        Ok(count) => info!("Purged {count} file job history row(s)"),
        Err(e) => log::warn!("Could not purge file job history: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Temp directory that cleans itself up, standing in for a mounted pool.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!("zfsis-{tag}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        /// A one-dataset mount table with this directory as the pool mountpoint.
        fn table(&self) -> MountTable {
            MountTable::parse(&format!("tank\t{}\tyes\n", self.0.display()))
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn test_validate_entry_name_rejects_paths_and_traversal() {
        assert!(validate_entry_name("plate.exr").is_ok());
        assert!(validate_entry_name("").is_err());
        assert!(validate_entry_name(".").is_err());
        assert!(validate_entry_name("..").is_err());
        assert!(validate_entry_name("a/b").is_err());
        assert!(validate_entry_name("../escape").is_err());
        assert!(validate_entry_name("nul\0name").is_err());
        assert!(validate_entry_name(&"x".repeat(256)).is_err());
    }

    #[test]
    fn test_state_is_terminal_guards_cancel() {
        assert!(JobState::Completed.is_terminal());
        assert!(!JobState::Running.is_terminal());
    }

    #[test]
    fn test_read_directory_sorts_paginates_and_flags_hidden() {
        let dir = std::env::temp_dir().join(format!("zfsis-list-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("b.exr"), b"bb").unwrap();
        std::fs::write(dir.join("a.exr"), b"a").unwrap();
        std::fs::write(dir.join(".hidden"), b"h").unwrap();

        let page = read_directory(&dir, 0, 10, false).unwrap();
        let names: Vec<&str> = page.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["a.exr", "b.exr", "sub"]);
        assert_eq!(page.total, 3);
        assert!(!page.has_more);
        assert!(page.entries[2].is_dir);
        assert_eq!(page.entries[0].size, 1);

        let with_hidden = read_directory(&dir, 0, 10, true).unwrap();
        assert_eq!(with_hidden.total, 4);
        assert!(with_hidden.entries[0].is_hidden);

        let first_page = read_directory(&dir, 0, 2, false).unwrap();
        assert!(first_page.has_more);
        assert_eq!(first_page.entries.len(), 2);

        let last_page = read_directory(&dir, 2, 2, false).unwrap();
        assert!(!last_page.has_more);
        assert_eq!(last_page.entries.len(), 1);

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The page slice is decided on names alone, before anything is statted: `total`
    /// counts the whole directory, `has_more` follows the slice bounds rather than how
    /// many rows survived `stat`, and an offset past the end is an empty last page.
    #[test]
    fn test_read_directory_pages_by_slice_not_by_what_survives_stat() {
        let dir = TempDir::new("page-slice");
        for name in ["a", "b", "c", "d", "e"] {
            std::fs::write(dir.path().join(format!("{name}.exr")), b"x").unwrap();
        }

        // A middle page names exactly its slice of the sorted whole
        let middle = read_directory(dir.path(), 1, 2, false).unwrap();
        let names: Vec<&str> = middle.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["b.exr", "c.exr"]);
        assert_eq!(middle.total, 5);
        assert!(middle.has_more);

        // The page that ends exactly on the last entry is the last page
        let exact = read_directory(dir.path(), 3, 2, false).unwrap();
        assert_eq!(exact.entries.len(), 2);
        assert!(!exact.has_more);

        // Past the end: empty, and nothing more to fetch
        let past = read_directory(dir.path(), 10, 2, false).unwrap();
        assert!(past.entries.is_empty());
        assert_eq!(past.total, 5);
        assert!(!past.has_more);

        // And the slice keeps following the directory as it shrinks
        std::fs::remove_file(dir.path().join("e.exr")).unwrap();
        let last = read_directory(dir.path(), 3, 2, false).unwrap();
        assert_eq!(last.total, 4);
        assert_eq!(last.entries.len(), 1);
        assert!(!last.has_more);
    }

    /// Regression: `stat` failing after `readdir` used to fail the whole listing, so a
    /// single frame deleted underneath the walk emptied the pane.
    #[test]
    fn test_describe_entry_skips_an_entry_that_vanished() {
        let dir = TempDir::new("describe");
        let gone = dir.path().join("deleted-while-listing.exr");
        assert!(describe_entry(&gone, "deleted-while-listing.exr".to_string()).is_none());

        // A broken symlink is still a real entry and must survive the same path
        let broken = dir.path().join("broken.exr");
        std::os::unix::fs::symlink(&gone, &broken).unwrap();
        let described = describe_entry(&broken, "broken.exr".to_string()).unwrap();
        assert_eq!(described.kind, "symlink");
        assert!(!described.is_dir);
        assert!(!described.is_hidden);

        // And the listing that contains one keeps going
        let keeper = dir.path().join("keeper.exr");
        std::fs::write(&keeper, b"data").unwrap();
        let page = read_directory(dir.path(), 0, 10, false).unwrap();
        assert_eq!(page.total, 2);
    }

    /// Regression: dropping a file on the folder it already sits in planned a move
    /// from a path onto itself, which the rename-suffix policy turned into
    /// `plate-1.exr` - and the source unlink afterwards was a delete.
    #[test]
    fn test_resolve_sources_skips_sources_already_in_the_destination() {
        let dir = TempDir::new("resolve-sources");
        let table = dir.table();
        let dest_dir = dir.path().join("edit");
        std::fs::create_dir_all(&dest_dir).unwrap();
        std::fs::create_dir_all(dir.path().join("plates")).unwrap();
        std::fs::write(dest_dir.join("a.mov"), b"a").unwrap();
        std::fs::write(dir.path().join("plates/b.mov"), b"b").unwrap();

        let dest = table.resolve_mounted(&dest_dir.to_string_lossy()).unwrap();
        let sources = vec![
            dest_dir.join("a.mov").to_string_lossy().to_string(),
            dir.path().join("plates/b.mov").to_string_lossy().to_string(),
        ];

        let resolved = resolve_sources(&table, &sources, Some(&dest)).unwrap();
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].abs, dir.path().join("plates/b.mov"));

        // Nothing left to do is worth saying out loud rather than enqueuing a no-op
        assert!(matches!(
            resolve_sources(&table, &sources[..1], Some(&dest)),
            Err(AppError::Conflict(_))
        ));

        // A delete job has no destination, so nothing is skipped
        assert_eq!(resolve_sources(&table, &sources, None).unwrap().len(), 2);
    }
}
