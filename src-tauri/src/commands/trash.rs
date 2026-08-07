//! Finder trash for a pool: how much it holds, and emptying it as a job.
//!
//! Every `.Trashes` on the pool is one directory per mounted dataset, so a render
//! project's trash can hold terabytes spread over dozens of volumes - measuring it
//! and removing it are both slow enough to need the job infrastructure rather than a
//! blocking command.
//!
//! `sudo` is unavoidable on both sides: `.Trashes/<uid>` is mode 700, so trash left
//! by another user is neither readable nor removable by this one. The paths handed to
//! `du` and `rm -rf` are always `<mountpoint>` (from `zfs list`) plus the literal
//! `.Trashes` suffix - never anything the webview supplied.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use log::{info, warn};
use serde::{Deserialize, Serialize};
use tauri::State;
use zeroize::Zeroizing;

use crate::bins::{DU_BIN, RM_BIN};
use crate::commands::files::EnqueueResult;
use crate::commands::hygiene::{self, TRASH_DIR};
use crate::commands::zfs::{run_sudo_command, validate_pool_name};
use crate::database::Database;
use crate::error::{AppError, Result};
use crate::fsops::paths::MountTable;
use crate::fsops::planner::JobReporter;
use crate::fsops::FsState;
use crate::jobs::{JobHandle, JobKind, JobPhase, JobRecord, JobState};



#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashEntry {
    pub dataset_path: String,
    pub mountpoint: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashUsage {
    pub total_bytes: u64,
    pub entries: Vec<TrashEntry>,
}

/// `<mountpoint>/.Trashes` - the only shape a privileged trash path ever takes.
fn trash_path(mountpoint: &str) -> String {
    format!("{mountpoint}/{TRASH_DIR}")
}

/// How much every mounted dataset of a pool is holding in Finder's trash.
///
/// Datasets with no `.Trashes` at all are left out rather than reported as zero: they
/// have nothing to empty, and listing them would make the confirm dialog unreadable
/// on a pool with fifty datasets.
#[tauri::command]
pub async fn get_trash_usage(pool: String) -> Result<TrashUsage> {
    use crate::commands::keychain::get_password;

    validate_pool_name(&pool)?;
    let password = get_password()?;

    tokio::task::spawn_blocking(move || scan_trash(&password, &pool))
        .await
        .map_err(|e| AppError::Io(format!("Trash scan task failed: {e}")))?
}

fn scan_trash(password: &str, pool: &str) -> Result<TrashUsage> {
    let table = MountTable::load_for(pool, true)?;

    // (dataset, mountpoint) for every mounted dataset that actually has a trash
    let mut candidates: Vec<(String, String)> = Vec::new();
    for entry in table.datasets() {
        if !entry.mounted {
            continue;
        }
        let Some(mountpoint) = entry.usable_mountpoint() else {
            continue;
        };
        if Path::new(&trash_path(mountpoint)).is_dir() {
            candidates.push((entry.dataset.clone(), mountpoint.to_string()));
        }
    }

    let paths: Vec<String> = candidates
        .iter()
        .map(|(_, mountpoint)| trash_path(mountpoint))
        .collect();
    let sizes = du_kilobytes(password, &paths);

    let mut entries = Vec::with_capacity(candidates.len());
    let mut total_bytes = 0u64;

    for (dataset, mountpoint) in candidates {
        // A directory `du` could not measure still gets an entry: it is emptied like
        // any other, its size is simply unknown
        let bytes = sizes
            .get(&trash_path(&mountpoint))
            .map_or(0, |kb| kb.saturating_mul(1024));
        total_bytes = total_bytes.saturating_add(bytes);
        entries.push(TrashEntry {
            dataset_path: dataset,
            mountpoint,
            bytes,
        });
    }

    Ok(TrashUsage {
        total_bytes,
        entries,
    })
}

/// `du -sk` over every trash directory in one process.
///
/// `du` exits non-zero as soon as a single entry cannot be read, which would throw
/// away the measurements of every other dataset - so a failed batch falls back to one
/// call per directory instead of reporting nothing.
fn du_kilobytes(password: &str, paths: &[String]) -> HashMap<String, u64> {
    if paths.is_empty() {
        return HashMap::new();
    }

    let mut args: Vec<&str> = vec!["-sk"];
    args.extend(paths.iter().map(String::as_str));

    match run_sudo_command(password, DU_BIN, &args) {
        Ok(output) => parse_du_output(&output).into_iter().collect(),
        Err(e) => {
            warn!("Batched du failed ({e}); measuring each trash directory separately");

            let mut sizes = HashMap::new();
            for path in paths {
                match run_sudo_command(password, DU_BIN, &["-sk", path]) {
                    Ok(output) => sizes.extend(parse_du_output(&output)),
                    Err(e) => warn!("Could not measure {path}: {e}"),
                }
            }
            sizes
        }
    }
}

/// Parse `du -sk` output: `<kilobytes>\t<path>` per line.
///
/// The path keeps everything after the first tab, so a directory name containing a
/// tab is still attributed correctly.
pub(crate) fn parse_du_output(output: &str) -> Vec<(String, u64)> {
    let mut sizes = Vec::new();

    for line in output.lines() {
        let Some((kb, path)) = line.split_once('\t') else {
            continue;
        };

        let path = path.trim_end_matches('\n').trim_end_matches('\r');
        let Ok(kb) = kb.trim().parse::<u64>() else {
            continue;
        };

        if !path.is_empty() {
            sizes.push((path.to_string(), kb));
        }
    }

    sizes
}

/// Empty every `.Trashes` on the pool, as a cancellable job.
///
/// A trash holding terabytes takes minutes to remove, so this returns a job id the
/// moment the work is queued and reports progress per dataset.
#[tauri::command]
pub async fn empty_trash(
    app: tauri::AppHandle,
    fs: State<'_, FsState>,
    pool: String,
) -> Result<EnqueueResult> {
    use crate::commands::keychain::get_password;

    validate_pool_name(&pool)?;
    let password = get_password()?;

    let scan_password = password.clone();
    let scan_pool = pool.clone();
    let usage = tokio::task::spawn_blocking(move || scan_trash(&scan_password, &scan_pool))
        .await
        .map_err(|e| AppError::Io(format!("Trash scan task failed: {e}")))??;

    if usage.entries.is_empty() {
        return Err(AppError::Conflict(format!(
            "No trash to empty in pool {pool}"
        )));
    }

    let record = JobRecord::new(
        JobKind::EmptyTrash,
        usage
            .entries
            .iter()
            .map(|entry| trash_path(&entry.mountpoint))
            .collect(),
        None,
    );

    info!(
        "Emptying trash in pool {pool}: {} dataset(s), {} bytes",
        usage.entries.len(),
        usage.total_bytes
    );
    // Through the same single-slot FIFO as moves and deletes: an `rm -rf` over a
    // terabyte of trash is exactly the kind of work that must not run alongside a
    // transfer on the same pool.
    let job_id = fs.enqueue(&app, record, "empty-trash", move |app, db, handle| {
        Box::pin(run_empty_trash_job(app, db, handle, usage, password))
    })?;

    Ok(EnqueueResult { job_id })
}

/// Remove and recreate one `.Trashes` per dataset, checking for cancellation between
/// datasets (a single `rm -rf` is not interruptible, so that is the finest granularity
/// that can be honoured without leaving a half-emptied trash behind).
async fn run_empty_trash_job(
    app: tauri::AppHandle,
    db: Arc<Database>,
    handle: JobHandle,
    usage: TrashUsage,
    password: Zeroizing<String>,
) {
    let reporter = Arc::new(JobReporter::new(&app, db, handle.clone()));

    let total_files = usage.entries.len() as u64;
    let total_bytes = usage.total_bytes;
    reporter.transition(|record| {
        record.state = JobState::Running;
        record.phase = JobPhase::Deleting;
        record.total_files = Some(total_files);
        record.total_bytes = Some(total_bytes);
        record.started_at = Some(crate::jobs::now_iso());
        record.sudo_used = true;
    });

    let uid = hygiene::current_uid();

    for entry in usage.entries {
        if handle.is_cancelled() {
            break;
        }

        let trash = trash_path(&entry.mountpoint);
        let task_password = password.clone();
        let task_trash = trash.clone();
        let task_mountpoint = entry.mountpoint.clone();

        let result = tokio::task::spawn_blocking(move || {
            run_sudo_command(&task_password, RM_BIN, &["-rf", &task_trash])?;
            // Recreate it immediately: a mountpoint without `.Trashes` sends Finder
            // back to deleting files outright
            hygiene::ensure_mountpoint_hygiene(&task_password, &[task_mountpoint], uid)
        })
        .await;

        match result {
            Ok(Ok(())) => {
                reporter.changes.note(Path::new(&trash));
                reporter.progress(|record| {
                    record.done_files += 1;
                    record.done_bytes = record.done_bytes.saturating_add(entry.bytes);
                    record.current_path = Some(entry.dataset_path.clone());
                });
            }
            Ok(Err(e)) => reporter.progress(|record| {
                record.push_error(format!("{}: {e}", entry.dataset_path));
            }),
            Err(e) => reporter.progress(|record| {
                record.push_error(format!("{}: worker failed: {e}", entry.dataset_path));
            }),
        }
    }

    reporter.finish(handle.is_cancelled());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_trash_path_is_a_literal_suffix() {
        assert_eq!(trash_path("/Volumes/tank"), "/Volumes/tank/.Trashes");
        assert_eq!(
            trash_path("/Volumes/tank/2025/HEATED_RIVALRY"),
            "/Volumes/tank/2025/HEATED_RIVALRY/.Trashes"
        );
    }

    #[test]
    fn test_parse_du_output_reads_every_measured_directory() {
        let output = "\
4\t/Volumes/tank/.Trashes
1048576\t/Volumes/tank/2025/HEATED_RIVALRY/.Trashes
0\t/Volumes/tank/SFX/.Trashes
";
        assert_eq!(
            parse_du_output(output),
            vec![
                ("/Volumes/tank/.Trashes".to_string(), 4),
                (
                    "/Volumes/tank/2025/HEATED_RIVALRY/.Trashes".to_string(),
                    1048576
                ),
                ("/Volumes/tank/SFX/.Trashes".to_string(), 0),
            ]
        );
    }

    #[test]
    fn test_parse_du_output_skips_unparseable_lines() {
        let output = "\
du: /Volumes/tank/.Trashes/501: Permission denied
12\t/Volumes/tank/.Trashes
not-a-number\t/Volumes/tank/SFX/.Trashes
34\t
";
        assert_eq!(
            parse_du_output(output),
            vec![("/Volumes/tank/.Trashes".to_string(), 12)]
        );
    }

    #[test]
    fn test_parse_du_output_keeps_tabs_inside_a_path() {
        let output = "8\t/Volumes/tank/od\td/.Trashes\n";
        assert_eq!(
            parse_du_output(output),
            vec![("/Volumes/tank/od\td/.Trashes".to_string(), 8)]
        );
    }

    #[test]
    fn test_du_kilobytes_without_paths_never_spawns_a_process() {
        assert!(du_kilobytes("", &[]).is_empty());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn test_du_binary_is_absolute_and_exists() {
        assert!(DU_BIN.starts_with('/'));
        assert!(Path::new(DU_BIN).exists());
    }

    #[test]
    fn test_usage_serializes_camel_case() {
        let usage = TrashUsage {
            total_bytes: 2048,
            entries: vec![TrashEntry {
                dataset_path: "tank/2025/HEATED_RIVALRY".to_string(),
                mountpoint: "/Volumes/tank/2025/HEATED_RIVALRY".to_string(),
                bytes: 2048,
            }],
        };

        let json = serde_json::to_string(&usage).unwrap();
        assert!(json.contains("\"totalBytes\":2048"));
        assert!(json.contains("\"datasetPath\""));
        assert!(json.contains("\"mountpoint\""));
    }
}
