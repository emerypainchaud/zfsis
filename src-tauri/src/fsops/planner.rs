//! Plan-then-execute for whole trees.
//!
//! Planning is a deterministic sorted walk on a blocking thread (the job reports
//! indeterminate progress while it runs, because no denominator exists yet). Execution
//! creates the destination skeleton first, then runs bounded workers: a per-file
//! failure is recorded and the job carries on.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use log::{debug, info, warn};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::database::Database;
use crate::error::{AppError, Result};
use crate::fsops::movers::{
    self, ConflictPolicy, MoveCtx, MoveOutcome, MoveResult,
};
use crate::fsops::probe::CloneMethod;
use crate::jobs::{FsChangeCollector, JobHandle, JobPhase, JobRecord, JobState, ProgressEmitter};

/// Parallel workers for the instant tiers (rename/clone): metadata-bound, so more
/// of them just finish sooner.
const WORKERS_INSTANT: usize = 8;
/// Parallel workers for tier 2. Kept low on purpose: eight parallel 40 GB streams
/// thrash the pool and finish later than two.
const WORKERS_COPY: usize = 2;

/// Finder's droppings are removed before a source directory is considered empty;
/// otherwise every moved folder would be "left behind, not empty".
const IGNORED_LEFTOVERS: [&str; 2] = [".DS_Store", ".localized"];

/// Files removed per blocking task in a delete job. See [`delete_batches`].
const DELETE_BATCH: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedFile {
    pub src: PathBuf,
    pub dst: PathBuf,
    pub size: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MovePlan {
    /// Destination directories to create, shallowest first.
    pub dirs: Vec<PathBuf>,
    pub files: Vec<PlannedFile>,
    /// Source directories to remove once emptied, deepest first.
    pub source_dirs: Vec<PathBuf>,
    pub total_bytes: u64,
    /// Planning stopped early because cancel was requested.
    pub cancelled: bool,
}

/// Walk the sources and decide, up front, every directory to create and every file
/// to move. Entries are sorted by name at each level so two runs of the same job
/// produce the same plan.
///
/// Destination names are handed out here, once, while the whole set is visible. Two
/// sources can carry the same name (`plates/sh0010` and `edit/sh0010`, or the same
/// `plate.exr` from two folders), and a plan that aims both at one destination path
/// is a race no worker can win - whichever finishes second either renames itself
/// aside or replaces the first.
pub fn plan_sources(sources: &[PathBuf], dest_dir: &Path, cancel: &AtomicBool) -> Result<MovePlan> {
    let mut plan = MovePlan::default();
    let mut taken: HashSet<PathBuf> = HashSet::new();

    for source in sources {
        if cancel.load(Ordering::Relaxed) {
            plan.cancelled = true;
            return Ok(plan);
        }

        let meta = std::fs::symlink_metadata(source)?;
        let name = source
            .file_name()
            .ok_or_else(|| AppError::Io(format!("Source has no name: {}", source.display())))?;
        let dst = reserve_dst(dest_dir.join(name), &mut taken);

        if meta.is_dir() {
            plan.dirs.push(dst.clone());
            plan.source_dirs.push(source.clone());
            walk_dir(source, &dst, cancel, &mut plan)?;
        } else {
            plan.total_bytes += meta.len();
            plan.files.push(PlannedFile {
                src: source.clone(),
                dst,
                size: meta.len(),
            });
        }
    }

    // Deepest first: a parent can only be removed after its children are gone
    plan.source_dirs.reverse();
    Ok(plan)
}

/// Claim `dst` for this plan, suffixing it until it is a path the plan has not
/// already promised to something else.
///
/// Only the plan's own collisions are settled here. A name that collides with a file
/// already on disk stays the conflict policy's business, at move time - the plan
/// cannot know whether the user asked to overwrite, skip or rename.
///
/// Nothing below the top level needs this: `readdir` names are unique within a
/// directory, and every source directory has already been given a distinct
/// destination, so two walked files can never meet.
fn reserve_dst(dst: PathBuf, taken: &mut HashSet<PathBuf>) -> PathBuf {
    let mut candidate = dst.clone();
    let mut index = 0u32;

    while !taken.insert(candidate.clone()) {
        index += 1;
        candidate = movers::suffixed_name(&dst, index);
    }

    candidate
}

fn walk_dir(src: &Path, dst: &Path, cancel: &AtomicBool, plan: &mut MovePlan) -> Result<()> {
    if cancel.load(Ordering::Relaxed) {
        plan.cancelled = true;
        return Ok(());
    }

    let mut entries: Vec<std::fs::DirEntry> = std::fs::read_dir(src)?.collect::<std::result::Result<_, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        // symlink_metadata throughout: a symlinked directory is moved as a link, never
        // descended into (which would duplicate a tree or loop forever)
        let meta = entry.metadata().or_else(|_| std::fs::symlink_metadata(entry.path()))?;
        let child_src = entry.path();
        let child_dst = dst.join(entry.file_name());

        if meta.is_dir() && !meta.file_type().is_symlink() {
            plan.dirs.push(child_dst.clone());
            plan.source_dirs.push(child_src.clone());
            walk_dir(&child_src, &child_dst, cancel, plan)?;
            if plan.cancelled {
                return Ok(());
            }
        } else {
            plan.total_bytes += meta.len();
            plan.files.push(PlannedFile {
                src: child_src,
                dst: child_dst,
                size: meta.len(),
            });
        }
    }

    Ok(())
}

/// One file to delete, with the size the walk already measured.
///
/// The size rides along rather than being re-read at delete time: the walk has just
/// statted every one of these, and a second `stat` per file on a 200,000-frame render
/// directory is 200,000 syscalls to learn something already known.
pub type PlannedDelete = (PathBuf, u64);

/// Every file to delete plus the directories to remove afterwards, deepest first.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeletePlan {
    pub files: Vec<PlannedDelete>,
    pub dirs: Vec<PathBuf>,
    pub total_bytes: u64,
    pub cancelled: bool,
}

pub fn plan_deletes(paths: &[PathBuf], cancel: &AtomicBool) -> Result<DeletePlan> {
    let mut plan = DeletePlan::default();

    for path in paths {
        if cancel.load(Ordering::Relaxed) {
            plan.cancelled = true;
            return Ok(plan);
        }

        let meta = std::fs::symlink_metadata(path)?;
        if meta.is_dir() {
            plan.dirs.push(path.clone());
            walk_delete(path, cancel, &mut plan)?;
        } else {
            plan.total_bytes += meta.len();
            plan.files.push((path.clone(), meta.len()));
        }
    }

    plan.dirs.reverse();
    Ok(plan)
}

fn walk_delete(dir: &Path, cancel: &AtomicBool, plan: &mut DeletePlan) -> Result<()> {
    if cancel.load(Ordering::Relaxed) {
        plan.cancelled = true;
        return Ok(());
    }

    let mut entries: Vec<std::fs::DirEntry> = std::fs::read_dir(dir)?.collect::<std::result::Result<_, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        let meta = entry.metadata().or_else(|_| std::fs::symlink_metadata(entry.path()))?;
        let path = entry.path();

        if meta.is_dir() && !meta.file_type().is_symlink() {
            plan.dirs.push(path.clone());
            walk_delete(&path, cancel, plan)?;
            if plan.cancelled {
                return Ok(());
            }
        } else {
            plan.total_bytes += meta.len();
            plan.files.push((path, meta.len()));
        }
    }

    Ok(())
}

/// The directories whose LISTINGS a move changes: the one each source vanishes
/// from, and the one every source lands in.
///
/// This cannot be derived from the per-file notes the workers make. Those report
/// the parent of every FILE, which for a directory move is always somewhere
/// *inside* the moved tree - moving `.../plates/sh0010` into `.../edit` reports
/// `.../plates/sh0010` and `.../edit/sh0010`. The two directories a person is
/// actually looking at while they do it are `.../plates` and `.../edit`, and both
/// are ANCESTORS of everything the workers report. The frontend refuses to
/// refresh ancestors on purpose (a quiet copy deep in a tree must not make every
/// pane above it refetch), so unless these two are named explicitly nobody hears
/// about the folder that just appeared or disappeared in front of them.
///
/// Sorted and deduplicated so the rule can be asserted rather than trusted.
pub(crate) fn move_changed_dirs(sources: &[PathBuf], dest_dir: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = vec![dest_dir.to_path_buf()];
    dirs.extend(sources.iter().filter_map(|source| source.parent()).map(Path::to_path_buf));
    dirs.sort();
    dirs.dedup();
    dirs
}

/// Same rule for a delete: the directory each target disappears from.
pub(crate) fn delete_changed_dirs(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = paths
        .iter()
        .filter_map(|path| path.parent())
        .map(Path::to_path_buf)
        .collect();
    dirs.sort();
    dirs.dedup();
    dirs
}

/// Everything the executor needs that the command layer already validated.
pub struct MoveJobRequest {
    pub sources: Vec<PathBuf>,
    pub dest_dir: PathBuf,
    pub policy: ConflictPolicy,
    pub clone_method: Option<CloneMethod>,
    /// Sources and destination share a dataset, so tier 0 will carry the job.
    pub same_dataset: bool,
}

/// Mutate the record, emit, and persist - the three things every state change needs.
///
/// Shared with the trash job in `commands::trash`: any job that reports progress
/// wants exactly this trio, and a second copy of it would be a second place for the
/// persist-on-emit cadence to drift.
pub(crate) struct JobReporter {
    handle: JobHandle,
    db: Arc<Database>,
    emitter: Arc<ProgressEmitter>,
    pub(crate) changes: Arc<FsChangeCollector>,
    /// The directories this job's listings change, kept so they can be reported
    /// AGAIN when it ends. See [`JobReporter::note_roots`].
    roots: Mutex<Vec<PathBuf>>,
    /// Bytes the movers have reported since the record was last touched.
    ///
    /// See [`JobReporter::add_bytes`] - this is the counter that keeps a 400 GB copy
    /// from taking the record lock fifty thousand times.
    pending_bytes: AtomicU64,
}

impl JobReporter {
    pub(crate) fn new(app: &tauri::AppHandle, db: Arc<Database>, handle: JobHandle) -> Self {
        Self {
            handle,
            db,
            emitter: Arc::new(ProgressEmitter::new(app.clone())),
            changes: Arc::new(FsChangeCollector::new(app.clone())),
            roots: Mutex::new(Vec::new()),
            pending_bytes: AtomicU64::new(0),
        }
    }

    /// A chunk of a copy landed: one atomic add, no lock and no record clone.
    ///
    /// The mover reports every chunk it writes, which on a 400 GB job is roughly
    /// 51,000 calls. Each one used to take the record mutex, mutate `done_bytes` and
    /// clone the entire `JobRecord` - id, source list, accumulated error strings and
    /// all - purely so the emitter could look at it and decide it was too soon to send
    /// anything. The bytes are now folded into the record only when the emitter is
    /// actually due, which is the only moment anybody could have seen them anyway.
    ///
    /// Nothing is lost by waiting: every state change and every finished file drains
    /// the counter on its way through [`Self::update`], so a transition never reports
    /// a byte total that is behind the file count.
    pub(crate) fn add_bytes(&self, bytes: u64) {
        self.pending_bytes.fetch_add(bytes, Ordering::Relaxed);

        // A single multi-GB file produces no per-file events at all, so without this
        // its bar would sit still until the file landed
        if self.emitter.is_due() {
            self.progress(|_| {});
        }
    }

    /// Fold the pending bytes into the record, then apply `f`.
    fn update(&self, f: impl FnOnce(&mut JobRecord)) -> Option<JobRecord> {
        let pending = self.pending_bytes.swap(0, Ordering::Relaxed);

        match self.handle.update(|record| {
            record.done_bytes += pending;
            f(record);
        }) {
            Ok((_, record)) => Some(record),
            Err(e) => {
                warn!("Job record update failed: {e}");
                None
            }
        }
    }

    /// Declare the directories whose listing this job changes, and report them
    /// both now and at the end.
    ///
    /// Twice, because once is demonstrably not enough. The collector coalesces to
    /// one event a second and DRAINS what it sends, so on any job lasting longer
    /// than a second the source directory goes out mid-flight - at which point
    /// the folder being moved is still sitting there, because it is only removed
    /// during cleanup. The pane refreshes, sees the folder, and is never told
    /// again. (Observed exactly this way: a 2.3 GB cross-dataset move whose
    /// destination pane updated and whose source pane kept the moved folder.)
    pub(crate) fn note_roots(&self, dirs: Vec<PathBuf>) {
        self.changes.note_dirs(&dirs);
        if let Ok(mut roots) = self.roots.lock() {
            *roots = dirs;
        }
    }

    /// The last word on this job: re-report the roots, then force the event out.
    fn flush_changes(&self) {
        if let Ok(roots) = self.roots.lock() {
            self.changes.note_dirs(roots.iter());
        }
        self.changes.flush(true);
    }

    /// A state/phase change: always emitted and always persisted.
    pub(crate) fn transition(&self, f: impl FnOnce(&mut JobRecord)) {
        if let Some(record) = self.update(f) {
            self.emitter.emit_now(&record);
            self.persist(&record);
        }
    }

    /// Incremental progress: emitted (and persisted) only when the batcher says so.
    pub(crate) fn progress(&self, f: impl FnOnce(&mut JobRecord)) {
        if let Some(record) = self.update(f) {
            if self.emitter.maybe_emit(&record) {
                self.persist(&record);
            }
        }
    }

    fn persist(&self, record: &JobRecord) {
        if let Err(e) = self.db.update_file_job_progress(record) {
            debug!("Could not persist job {}: {e}", record.id);
        }
    }

    pub(crate) fn finish(&self, cancelled: bool) {
        let finished = self.update(|record| {
            record.state = record.finish_state(cancelled);
            record.phase = JobPhase::Done;
            record.current_path = None;
            record.finished_at = Some(crate::jobs::now_iso());
        });

        if let Some(record) = finished {
            if let Err(e) = self.db.finish_file_job(&record) {
                warn!("Could not persist finished job {}: {e}", record.id);
            }
            self.emitter.emit_now(&record);
            self.emitter.emit_finished(&record);
            self.flush_changes();
            info!(
                "Job {} finished: {:?} ({} files, {} errors)",
                record.id, record.state, record.done_files, record.error_count
            );
        }
    }

    fn fail(&self, message: impl Into<String>) {
        let message = message.into();
        let failed = self.update(|record| {
            record.push_error(message.clone());
            record.state = JobState::Failed;
            record.phase = JobPhase::Done;
            record.finished_at = Some(crate::jobs::now_iso());
        });

        if let Some(record) = failed {
            if let Err(e) = self.db.finish_file_job(&record) {
                warn!("Could not persist failed job {}: {e}", record.id);
            }
            self.emitter.emit_now(&record);
            self.emitter.emit_finished(&record);
            self.flush_changes();
            warn!("Job {} failed: {message}", record.id);
        }
    }
}

/// Run a move job to completion. Never returns an error: every failure lands in the
/// job record, which is what the UI and the history table read.
pub async fn run_move_job(
    app: tauri::AppHandle,
    db: Arc<Database>,
    handle: JobHandle,
    request: MoveJobRequest,
) {
    let reporter = Arc::new(JobReporter::new(&app, db, handle.clone()));

    reporter.transition(|record| {
        record.state = JobState::Planning;
        record.phase = JobPhase::Planning;
        record.started_at = Some(crate::jobs::now_iso());
    });

    // Noted BEFORE any work happens, not after: a job that is cancelled or fails
    // halfway has still emptied part of a folder, and the pane showing it is just
    // as wrong as it would have been on a clean run.
    reporter.note_roots(move_changed_dirs(&request.sources, &request.dest_dir));

    let sources = request.sources.clone();
    let dest_dir = request.dest_dir.clone();
    let cancel = handle.cancel.clone();
    let plan = match tokio::task::spawn_blocking(move || plan_sources(&sources, &dest_dir, &cancel))
        .await
    {
        Ok(Ok(plan)) => plan,
        Ok(Err(e)) => return reporter.fail(format!("Planning failed: {e}")),
        Err(e) => return reporter.fail(format!("Planning task failed: {e}")),
    };

    if plan.cancelled || handle.is_cancelled() {
        return reporter.finish(true);
    }

    // Denominators exist from here on, so progress can stop being indeterminate
    let total_files = plan.files.len() as u64;
    let total_bytes = plan.total_bytes;
    reporter.transition(|record| {
        record.state = JobState::Running;
        record.phase = JobPhase::Transferring;
        record.total_files = Some(total_files);
        record.total_bytes = Some(total_bytes);
    });

    // The skeleton goes in first: a worker must never race another worker's mkdir
    let dirs = plan.dirs.clone();
    let skeleton = tokio::task::spawn_blocking(move || {
        for dir in &dirs {
            std::fs::create_dir_all(dir)?;
        }
        Ok::<(), std::io::Error>(())
    })
    .await;

    match skeleton {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return reporter.fail(format!("Could not create destination folders: {e}")),
        Err(e) => return reporter.fail(format!("Destination folder task failed: {e}")),
    }

    let ctx = Arc::new(build_ctx(&request, &handle, &reporter));
    let workers = if request.same_dataset || request.clone_method.is_some() {
        WORKERS_INSTANT
    } else {
        WORKERS_COPY
    };

    run_file_workers(plan.files, workers, ctx.clone(), reporter.clone(), handle.clone()).await;

    if handle.is_cancelled() {
        return reporter.finish(true);
    }

    if !plan.source_dirs.is_empty() {
        reporter.transition(|record| record.phase = JobPhase::Cleanup);
        let source_dirs = plan.source_dirs.clone();
        let cleanup_ctx = ctx.clone();
        let leftovers =
            tokio::task::spawn_blocking(move || cleanup_source_dirs(&source_dirs, &cleanup_ctx))
                .await
                .unwrap_or_default();

        // A tab parked inside a directory that has just been removed is showing
        // something that no longer exists, so the removed directories name
        // themselves too - the per-file notes only cover the ones that held files.
        reporter.changes.note_dirs(&plan.source_dirs);

        if !leftovers.is_empty() {
            reporter.transition(|record| {
                for leftover in &leftovers {
                    record.push_error(leftover.clone());
                }
            });
        }
    }

    let sudo_used = ctx.sudo.was_used();
    reporter.transition(|record| record.sudo_used = sudo_used);
    reporter.finish(false);
}

/// Run a delete job: files first (counted and cancellable), then the emptied
/// directories bottom-up.
pub async fn run_delete_job(
    app: tauri::AppHandle,
    db: Arc<Database>,
    handle: JobHandle,
    paths: Vec<PathBuf>,
) {
    let reporter = Arc::new(JobReporter::new(&app, db, handle.clone()));

    reporter.transition(|record| {
        record.state = JobState::Planning;
        record.phase = JobPhase::Planning;
        record.started_at = Some(crate::jobs::now_iso());
    });

    // Same reason as the move: deleting a folder changes the listing of the folder
    // it sat in, which is never the parent of any file inside it.
    reporter.note_roots(delete_changed_dirs(&paths));

    let targets = paths.clone();
    let cancel = handle.cancel.clone();
    let plan = match tokio::task::spawn_blocking(move || plan_deletes(&targets, &cancel)).await {
        Ok(Ok(plan)) => plan,
        Ok(Err(e)) => return reporter.fail(format!("Planning failed: {e}")),
        Err(e) => return reporter.fail(format!("Planning task failed: {e}")),
    };

    if plan.cancelled || handle.is_cancelled() {
        return reporter.finish(true);
    }

    let total_files = plan.files.len() as u64;
    let total_bytes = plan.total_bytes;
    reporter.transition(|record| {
        record.state = JobState::Running;
        record.phase = JobPhase::Deleting;
        record.total_files = Some(total_files);
        record.total_bytes = Some(total_bytes);
    });

    let ctx = Arc::new(MoveCtx::new(
        handle.snapshot().map(|r| r.id).unwrap_or_default(),
        ConflictPolicy::Fail,
        handle.cancel.clone(),
    ));

    for batch in delete_batches(plan.files) {
        if handle.is_cancelled() {
            break;
        }

        let delete_ctx = ctx.clone();
        let outcomes = match tokio::task::spawn_blocking(move || delete_batch(batch, &delete_ctx))
            .await
        {
            Ok(outcomes) => outcomes,
            Err(e) => {
                reporter.progress(|record| record.push_error(format!("Delete worker failed: {e}")));
                continue;
            }
        };

        // One record update for the whole batch rather than one per file: the
        // counters are only read by the emitter, and it sends once a second.
        let mut done_files = 0u64;
        let mut done_bytes = 0u64;
        let mut errors: Vec<String> = Vec::new();
        let mut last_path: Option<String> = None;

        for (path, size, error) in outcomes {
            match error {
                None => {
                    reporter.changes.note(&path);
                    done_files += 1;
                    done_bytes += size;
                    last_path = Some(path.to_string_lossy().to_string());
                }
                Some(message) => errors.push(message),
            }
        }

        reporter.progress(|record| {
            record.done_files += done_files;
            record.done_bytes += done_bytes;
            if last_path.is_some() {
                record.current_path = last_path;
            }
            for error in errors {
                record.push_error(error);
            }
        });
    }

    if handle.is_cancelled() {
        return reporter.finish(true);
    }

    if !plan.dirs.is_empty() {
        reporter.transition(|record| record.phase = JobPhase::Cleanup);
        let dirs = plan.dirs.clone();
        let cleanup_ctx = ctx.clone();
        let leftovers =
            tokio::task::spawn_blocking(move || cleanup_source_dirs(&dirs, &cleanup_ctx))
                .await
                .unwrap_or_default();

        reporter.changes.note_dirs(&plan.dirs);

        if !leftovers.is_empty() {
            reporter.transition(|record| {
                for leftover in &leftovers {
                    record.push_error(leftover.clone());
                }
            });
        }
    }

    let sudo_used = ctx.sudo.was_used();
    reporter.transition(|record| record.sudo_used = sudo_used);
    reporter.finish(false);
}

/// Split the planned deletes into the batches the workers will get.
///
/// One `spawn_blocking` round trip per file cost more than the `unlink` did: on a
/// 200,000-frame render directory that is 200,000 hops onto the blocking pool and
/// back. Batching amortises the hop while keeping a batch short enough that cancel
/// still feels immediate - it is honoured between batches here, and file by file
/// inside one (see [`delete_batch`]).
pub(crate) fn delete_batches(files: Vec<PlannedDelete>) -> Vec<Vec<PlannedDelete>> {
    files
        .chunks(DELETE_BATCH)
        .map(<[PlannedDelete]>::to_vec)
        .collect()
}

/// Remove one batch on a blocking thread, reporting what happened to each file.
///
/// A file that cannot be removed is recorded and the batch carries on: a delete job
/// that stops at the first locked file leaves a half-emptied folder and no account of
/// which half.
fn delete_batch(batch: Vec<PlannedDelete>, ctx: &MoveCtx) -> Vec<(PathBuf, u64, Option<String>)> {
    let mut outcomes = Vec::with_capacity(batch.len());

    for (path, size) in batch {
        if ctx.cancelled() {
            break;
        }

        let error = movers::delete_file(&path, ctx)
            .err()
            .map(|e| format!("{}: {e}", path.display()));
        outcomes.push((path, size, error));
    }

    outcomes
}

fn build_ctx(request: &MoveJobRequest, handle: &JobHandle, reporter: &Arc<JobReporter>) -> MoveCtx {
    let job_id = handle.snapshot().map(|record| record.id).unwrap_or_default();
    let mut ctx = MoveCtx::new(job_id, request.policy, handle.cancel.clone());
    ctx.clone_method = request.clone_method;

    // Per-chunk byte progress: the only honest denominator for a multi-GB file
    let byte_reporter = reporter.clone();
    ctx.progress = Some(Arc::new(move |bytes| byte_reporter.add_bytes(bytes)));

    ctx
}

async fn run_file_workers(
    files: Vec<PlannedFile>,
    workers: usize,
    ctx: Arc<MoveCtx>,
    reporter: Arc<JobReporter>,
    handle: JobHandle,
) {
    let semaphore = Arc::new(Semaphore::new(workers));
    let mut tasks: JoinSet<()> = JoinSet::new();

    for planned in files {
        if handle.is_cancelled() {
            break;
        }

        let Ok(permit) = semaphore.clone().acquire_owned().await else {
            break;
        };

        let ctx = ctx.clone();
        let reporter = reporter.clone();

        tasks.spawn_blocking(move || {
            let _permit = permit;
            let outcome = movers::move_file(&planned.src, &planned.dst, &ctx);
            record_outcome(&reporter, &planned, outcome);
        });

        // Keep the pending-task list bounded on 200k-file trees
        while tasks.len() >= workers * 4 {
            if tasks.join_next().await.is_none() {
                break;
            }
        }
    }

    while let Some(result) = tasks.join_next().await {
        if let Err(e) = result {
            reporter.progress(|record| record.push_error(format!("Worker failed: {e}")));
        }
    }
}

fn record_outcome(reporter: &Arc<JobReporter>, planned: &PlannedFile, outcome: Result<MoveOutcome>) {
    match outcome {
        Ok(MoveOutcome::Moved(result)) => {
            reporter.changes.note(&planned.src);
            reporter.changes.note(&result.dst);
            reporter.progress(|record| apply_move_result(record, &result, &planned.src));
        }
        Ok(MoveOutcome::Skipped) => reporter.progress(|record| {
            record.done_files += 1;
            record.done_bytes += planned.size;
            record.skipped_count += 1;
        }),
        Ok(MoveOutcome::Cancelled) => {}
        Err(e) => reporter.progress(|record| {
            record.push_error(format!("{}: {e}", planned.src.display()));
        }),
    }
}

/// Fold one finished move into the job record.
///
/// Bytes are deliberately NOT added here. Every tier reports its size through the
/// mover's progress callback - tier 2 chunk by chunk, the instant tiers once when the
/// file lands - and [`build_ctx`] wires that callback straight into `done_bytes`.
/// Adding `result.bytes` on top of it double-counted every rename and every clone,
/// which is exactly the whole size of an in-dataset move job.
fn apply_move_result(record: &mut JobRecord, result: &MoveResult, src: &Path) {
    record.done_files += 1;
    if result.renamed {
        record.renamed_count += 1;
    }
    record.note_tier(result.tier);
    record.current_path = Some(src.to_string_lossy().to_string());
}

/// Remove source directories bottom-up, returning a message for every directory that
/// could not be removed. Leftovers are reported, never silently kept.
pub(crate) fn cleanup_source_dirs(dirs: &[PathBuf], ctx: &MoveCtx) -> Vec<String> {
    let mut leftovers = Vec::new();

    for dir in dirs {
        remove_ignored_leftovers(dir);

        match movers::delete_empty_dir(dir, ctx) {
            Ok(_) => {}
            Err(e) => {
                let remaining = remaining_entries(dir);
                if remaining.is_empty() {
                    leftovers.push(format!("Could not remove {}: {e}", dir.display()));
                } else {
                    leftovers.push(format!(
                        "Left {} in place: still contains {}",
                        dir.display(),
                        remaining.join(", ")
                    ));
                }
            }
        }
    }

    leftovers
}

fn remove_ignored_leftovers(dir: &Path) {
    for name in IGNORED_LEFTOVERS {
        let path = dir.join(name);
        if path.exists() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Names still inside a directory, capped so an error message stays readable.
fn remaining_entries(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };

    let names: HashSet<String> = entries
        .flatten()
        .take(6)
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();

    let mut names: Vec<String> = names.into_iter().collect();
    names.sort();
    if names.len() > 5 {
        names.truncate(5);
        names.push("...".to_string());
    }
    names
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fsops::movers::Tier;
    use crate::jobs::JobKind;
    use std::fs;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!("zfsis-{tag}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn tree(root: &Path) {
        fs::create_dir_all(root.join("shot/plates")).unwrap();
        fs::create_dir_all(root.join("shot/comp")).unwrap();
        fs::write(root.join("shot/notes.txt"), b"12345").unwrap();
        fs::write(root.join("shot/plates/a.exr"), b"aa").unwrap();
        fs::write(root.join("shot/plates/b.exr"), b"bbb").unwrap();
        fs::write(root.join("shot/comp/c.nk"), b"c").unwrap();
    }

    #[test]
    fn test_plan_is_deterministic_and_complete() {
        let dir = TempDir::new("plan");
        let src_root = dir.path().join("src");
        let dst_root = dir.path().join("dst");
        fs::create_dir_all(&dst_root).unwrap();
        tree(&src_root);

        let cancel = AtomicBool::new(false);
        let plan = plan_sources(&[src_root.join("shot")], &dst_root, &cancel).unwrap();
        let again = plan_sources(&[src_root.join("shot")], &dst_root, &cancel).unwrap();

        assert_eq!(plan, again);
        assert_eq!(plan.files.len(), 4);
        assert_eq!(plan.total_bytes, 5 + 2 + 3 + 1);
        assert!(!plan.cancelled);

        // Destination skeleton mirrors the source, shallowest first
        assert_eq!(
            plan.dirs,
            vec![
                dst_root.join("shot"),
                dst_root.join("shot/comp"),
                dst_root.join("shot/plates"),
            ]
        );

        // Source cleanup runs deepest first
        assert_eq!(
            plan.source_dirs,
            vec![
                src_root.join("shot/plates"),
                src_root.join("shot/comp"),
                src_root.join("shot"),
            ]
        );
    }

    #[test]
    fn test_plan_of_a_flat_file_list() {
        let dir = TempDir::new("plan-flat");
        let dst = dir.path().join("dst");
        fs::create_dir_all(&dst).unwrap();
        fs::write(dir.path().join("a.exr"), b"aa").unwrap();
        fs::write(dir.path().join("b.exr"), b"bbb").unwrap();

        let cancel = AtomicBool::new(false);
        let plan = plan_sources(
            &[dir.path().join("a.exr"), dir.path().join("b.exr")],
            &dst,
            &cancel,
        )
        .unwrap();

        assert!(plan.dirs.is_empty());
        assert!(plan.source_dirs.is_empty());
        assert_eq!(plan.files.len(), 2);
        assert_eq!(plan.files[0].dst, dst.join("a.exr"));
    }

    /// Regression: two sources with the same name were both planned onto one
    /// destination path, and the eight instant-tier workers then raced for it.
    #[test]
    fn test_plan_gives_duplicate_names_distinct_destinations() {
        let dir = TempDir::new("plan-dupes");
        let dst = dir.path().join("dst");
        fs::create_dir_all(&dst).unwrap();

        // Same file name from two folders, and same folder name from two places
        fs::create_dir_all(dir.path().join("a/shot")).unwrap();
        fs::create_dir_all(dir.path().join("b/shot")).unwrap();
        fs::write(dir.path().join("a/plate.exr"), b"aa").unwrap();
        fs::write(dir.path().join("b/plate.exr"), b"bbb").unwrap();
        fs::write(dir.path().join("a/shot/take.mov"), b"a").unwrap();
        fs::write(dir.path().join("b/shot/take.mov"), b"b").unwrap();

        let cancel = AtomicBool::new(false);
        let plan = plan_sources(
            &[
                dir.path().join("a/plate.exr"),
                dir.path().join("b/plate.exr"),
                dir.path().join("a/shot"),
                dir.path().join("b/shot"),
            ],
            &dst,
            &cancel,
        )
        .unwrap();

        let dsts: Vec<&PathBuf> = plan.files.iter().map(|file| &file.dst).collect();
        assert_eq!(
            dsts,
            vec![
                &dst.join("plate.exr"),
                &dst.join("plate-1.exr"),
                &dst.join("shot/take.mov"),
                &dst.join("shot-1/take.mov"),
            ]
        );
        assert_eq!(plan.dirs, vec![dst.join("shot"), dst.join("shot-1")]);

        // The property that matters, stated directly: no two files share a destination
        let unique: HashSet<&PathBuf> = dsts.iter().copied().collect();
        assert_eq!(unique.len(), dsts.len());
    }

    #[test]
    fn test_plan_stops_when_cancelled() {
        let dir = TempDir::new("plan-cancel");
        let src_root = dir.path().join("src");
        tree(&src_root);

        let cancel = AtomicBool::new(true);
        let plan = plan_sources(&[src_root.join("shot")], dir.path(), &cancel).unwrap();
        assert!(plan.cancelled);
        assert!(plan.files.is_empty());
    }

    #[test]
    fn test_delete_plan_lists_files_then_dirs_bottom_up() {
        let dir = TempDir::new("plan-delete");
        let src_root = dir.path().join("src");
        tree(&src_root);

        let cancel = AtomicBool::new(false);
        let plan = plan_deletes(&[src_root.join("shot")], &cancel).unwrap();

        assert_eq!(plan.files.len(), 4);
        assert_eq!(plan.total_bytes, 11);
        assert_eq!(
            plan.dirs,
            vec![
                src_root.join("shot/plates"),
                src_root.join("shot/comp"),
                src_root.join("shot"),
            ]
        );

        // The size the walk measured rides along, so the delete never re-stats
        assert_eq!(
            plan.files.iter().map(|(_, size)| *size).sum::<u64>(),
            plan.total_bytes
        );
        let notes = plan
            .files
            .iter()
            .find(|(path, _)| path.ends_with("notes.txt"))
            .expect("notes.txt is in the plan");
        assert_eq!(notes.1, 5);
    }

    /// Batching exists so a 200,000-frame delete is 1,000 hops onto the blocking pool
    /// instead of 200,000. What it must not do is lose or reorder a single file.
    #[test]
    fn test_delete_batches_cover_every_file_exactly_once_in_order() {
        let files = |n: usize| -> Vec<PlannedDelete> {
            (0..n)
                .map(|i| (PathBuf::from(format!("/Volumes/tank/f{i:06}.exr")), i as u64))
                .collect()
        };

        // Nothing to delete plans no work at all
        assert!(delete_batches(Vec::new()).is_empty());

        // A short job is one batch; the batch size itself is still one batch
        assert_eq!(delete_batches(files(1)).len(), 1);
        assert_eq!(delete_batches(files(DELETE_BATCH)).len(), 1);

        // One over rolls to a second batch holding exactly the remainder
        let split = delete_batches(files(DELETE_BATCH + 1));
        assert_eq!(split.len(), 2);
        assert_eq!(split[0].len(), DELETE_BATCH);
        assert_eq!(split[1].len(), 1);

        // The property that matters: every file, once, in the planned order
        let planned = files(DELETE_BATCH * 3 + 7);
        let batched: Vec<PlannedDelete> = delete_batches(planned.clone())
            .into_iter()
            .flatten()
            .collect();
        assert_eq!(batched, planned);
        assert_eq!(delete_batches(planned).len(), 4);
    }

    /// Regression, with the exact shapes of the move that shipped stale panes:
    /// job `bfa8eff8`, 150 files, `.../plates/sh0010` -> `.../edit`.
    ///
    /// The per-file notes for that job reported `.../plates/sh0010` and
    /// `.../edit/sh0010`. Neither pane was sitting at either of those - they were
    /// at `.../plates` and `.../edit`, whose listings are what actually changed.
    #[test]
    fn test_move_reports_the_directories_a_pane_is_looking_at() {
        let source = PathBuf::from("/Volumes/ZFSIS/2026/TCOTS/TCOTS_media/plates/sh0010");
        let dest = PathBuf::from("/Volumes/ZFSIS/2026/TCOTS/TCOTS_media/edit");

        assert_eq!(
            move_changed_dirs(&[source], &dest),
            vec![
                PathBuf::from("/Volumes/ZFSIS/2026/TCOTS/TCOTS_media/edit"),
                PathBuf::from("/Volumes/ZFSIS/2026/TCOTS/TCOTS_media/plates"),
            ]
        );
    }

    #[test]
    fn test_move_changed_dirs_dedupes_and_always_names_the_destination() {
        let dest = PathBuf::from("/Volumes/tank/edit");
        let dirs = move_changed_dirs(
            &[
                PathBuf::from("/Volumes/tank/plates/a.exr"),
                PathBuf::from("/Volumes/tank/plates/b.exr"),
                PathBuf::from("/Volumes/tank/comp/c.nk"),
            ],
            &dest,
        );

        assert_eq!(
            dirs,
            vec![
                PathBuf::from("/Volumes/tank/comp"),
                PathBuf::from("/Volumes/tank/edit"),
                PathBuf::from("/Volumes/tank/plates"),
            ]
        );

        // A move whose sources already sit in the destination still names it once
        let same = move_changed_dirs(&[PathBuf::from("/Volumes/tank/edit/a.exr")], &dest);
        assert_eq!(same, vec![dest]);
    }

    #[test]
    fn test_delete_changed_dirs_names_the_holding_directory() {
        assert_eq!(
            delete_changed_dirs(&[
                PathBuf::from("/Volumes/tank/plates/sh0010"),
                PathBuf::from("/Volumes/tank/plates/sh0020"),
            ]),
            vec![PathBuf::from("/Volumes/tank/plates")]
        );
    }

    /// Regression: `ctx.report` already counts the whole file when a rename or clone
    /// lands, and `record_outcome` added `result.bytes` on top of it - so an
    /// in-dataset move reported twice the bytes it moved and the bar ran to 200%.
    #[test]
    fn test_instant_tier_bytes_are_counted_exactly_once() {
        for tier in [Tier::Rename, Tier::Clone, Tier::Copy] {
            let mut record = JobRecord::new(JobKind::Move, Vec::new(), None);
            let result = MoveResult {
                tier,
                bytes: 4096,
                dst: PathBuf::from("/Volumes/tank/edit/plate.exr"),
                renamed: false,
                sudo_used: false,
            };

            // What `build_ctx`'s progress callback does when the mover reports
            record.done_bytes += result.bytes;
            apply_move_result(&mut record, &result, Path::new("/Volumes/tank/a/plate.exr"));

            assert_eq!(record.done_bytes, 4096, "{tier:?} counted twice");
            assert_eq!(record.done_files, 1);
            assert_eq!(record.tier, Some(tier));
        }
    }

    #[test]
    fn test_cleanup_removes_ds_store_and_reports_leftovers() {
        let dir = TempDir::new("cleanup");
        let empty = dir.path().join("empty");
        let with_dsstore = dir.path().join("dsstore");
        let not_empty = dir.path().join("busy");
        fs::create_dir_all(&empty).unwrap();
        fs::create_dir_all(&with_dsstore).unwrap();
        fs::create_dir_all(&not_empty).unwrap();
        fs::write(with_dsstore.join(".DS_Store"), b"junk").unwrap();
        fs::write(not_empty.join("keeper.mov"), b"data").unwrap();

        let ctx = MoveCtx::new(
            "cleanup-job",
            ConflictPolicy::RenameSuffix,
            Arc::new(AtomicBool::new(false)),
        );
        let leftovers = cleanup_source_dirs(
            &[empty.clone(), with_dsstore.clone(), not_empty.clone()],
            &ctx,
        );

        assert!(!empty.exists());
        assert!(!with_dsstore.exists());
        assert!(not_empty.exists());
        assert_eq!(leftovers.len(), 1);
        assert!(leftovers[0].contains("keeper.mov"));
    }
}
