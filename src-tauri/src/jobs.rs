//! File job records, the in-memory registry, and the event emitters.
//!
//! A job is the unit the UI sees: one row in the jobs strip/drawer. Records live in
//! memory while running (with a cancel flag) and in SQLite for history, and progress
//! reaches the frontend as batched events rather than polling.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use chrono::{SecondsFormat, Utc};
use log::debug;
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

use crate::error::{AppError, Result};
use crate::fsops::movers::Tier;

/// Progress is emitted at most this often while a job is running.
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_secs(1);
/// ...unless this many files completed since the last event.
const PROGRESS_FILE_STRIDE: u64 = 200;
/// `fs-changed` is coalesced on the same cadence so panes do not thrash.
const FS_CHANGED_MIN_INTERVAL: Duration = Duration::from_secs(1);
/// Only the first errors are kept; the count keeps rising past the cap.
const MAX_RECORDED_ERRORS: usize = 50;

pub const EVENT_PROGRESS: &str = "file-job-progress";
pub const EVENT_FINISHED: &str = "file-job-finished";
pub const EVENT_FS_CHANGED: &str = "fs-changed";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobKind {
    Move,
    Delete,
    /// Emptying every `.Trashes` of a pool.
    EmptyTrash,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    Queued,
    Planning,
    Running,
    Completed,
    CompletedWithErrors,
    Failed,
    Cancelled,
}

impl JobState {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            JobState::Completed
                | JobState::CompletedWithErrors
                | JobState::Failed
                | JobState::Cancelled
        )
    }
}

/// What the job is doing right now - shown as a label, never as a percentage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobPhase {
    Queued,
    Planning,
    Transferring,
    Deleting,
    Cleanup,
    Done,
}

/// Which denominator the frontend is allowed to compute a percentage against.
///
/// A denominator that is not known yet is reported as `indeterminate` rather than
/// guessed - a bar that jumps backwards destroys trust in every other number.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProgressKind {
    Bytes,
    Files,
    Indeterminate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRecord {
    pub id: String,
    pub kind: JobKind,
    pub state: JobState,
    pub phase: JobPhase,
    pub sources: Vec<String>,
    pub dest_dir: Option<String>,
    pub total_files: Option<u64>,
    pub done_files: u64,
    pub total_bytes: Option<u64>,
    pub done_bytes: u64,
    pub renamed_count: u64,
    pub skipped_count: u64,
    pub error_count: u64,
    pub tier: Option<Tier>,
    pub errors: Vec<String>,
    /// A privileged fallback was needed for at least one source delete or rename.
    pub sudo_used: bool,
    pub current_path: Option<String>,
    /// Place in the FIFO while this job is waiting: 1 = next to run. `None` once
    /// it holds the slot, and on every job that has already finished.
    ///
    /// `serde(default)` because history rows written before the queue existed have
    /// no such field, and a 24h drawer must not fail to deserialize yesterday.
    #[serde(default)]
    pub queue_position: Option<u32>,
    pub created_at: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
}

impl JobRecord {
    pub fn new(kind: JobKind, sources: Vec<String>, dest_dir: Option<String>) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            kind,
            state: JobState::Queued,
            phase: JobPhase::Queued,
            sources,
            dest_dir,
            total_files: None,
            done_files: 0,
            total_bytes: None,
            done_bytes: 0,
            renamed_count: 0,
            skipped_count: 0,
            error_count: 0,
            tier: None,
            errors: Vec::new(),
            sudo_used: false,
            current_path: None,
            queue_position: None,
            created_at: now_iso(),
            started_at: None,
            finished_at: None,
        }
    }

    /// Record a failure. Every error is counted; only the first
    /// [`MAX_RECORDED_ERRORS`] are kept so a job that fails on 200k files does not
    /// turn into a multi-megabyte record.
    pub fn push_error(&mut self, message: impl Into<String>) {
        self.error_count += 1;
        if self.errors.len() < MAX_RECORDED_ERRORS {
            self.errors.push(message.into());
        }
    }

    /// Track the slowest tier the job actually used, so the summary cannot claim
    /// "instant" for a run that fell back to copying.
    pub fn note_tier(&mut self, tier: Tier) {
        self.tier = Some(match self.tier {
            Some(current) => current.max(tier),
            None => tier,
        });
    }

    pub fn progress_kind(&self) -> ProgressKind {
        match (self.total_bytes, self.total_files) {
            (Some(bytes), _) if bytes > 0 => ProgressKind::Bytes,
            (_, Some(_)) => ProgressKind::Files,
            _ => ProgressKind::Indeterminate,
        }
    }

    /// Final state from the counters: errors downgrade a completion, they never
    /// silently disappear.
    pub fn finish_state(&self, cancelled: bool) -> JobState {
        if cancelled {
            JobState::Cancelled
        } else if self.error_count > 0 {
            JobState::CompletedWithErrors
        } else {
            JobState::Completed
        }
    }
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// A running job: its shared record and its cooperative cancel flag.
#[derive(Clone)]
pub struct JobHandle {
    pub record: Arc<Mutex<JobRecord>>,
    pub cancel: Arc<AtomicBool>,
}

impl JobHandle {
    pub fn new(record: JobRecord) -> Self {
        Self {
            record: Arc::new(Mutex::new(record)),
            cancel: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn snapshot(&self) -> Result<JobRecord> {
        self.record
            .lock()
            .map(|record| record.clone())
            .map_err(|e| AppError::Io(format!("Job record lock poisoned: {e}")))
    }

    /// Mutate the record and get a snapshot back in one lock acquisition.
    pub fn update<T>(&self, f: impl FnOnce(&mut JobRecord) -> T) -> Result<(T, JobRecord)> {
        let mut record = self
            .record
            .lock()
            .map_err(|e| AppError::Io(format!("Job record lock poisoned: {e}")))?;
        let value = f(&mut record);
        Ok((value, record.clone()))
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    pub fn request_cancel(&self) {
        self.cancel.store(true, Ordering::Relaxed);
    }
}

/// Every job this process knows about.
#[derive(Default)]
pub struct JobRegistry {
    jobs: RwLock<HashMap<String, JobHandle>>,
}

impl JobRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, record: JobRecord) -> Result<JobHandle> {
        let handle = JobHandle::new(record);
        let id = handle.snapshot()?.id;

        let mut jobs = self
            .jobs
            .write()
            .map_err(|e| AppError::Io(format!("Job registry lock poisoned: {e}")))?;
        jobs.insert(id, handle.clone());

        Ok(handle)
    }

    pub fn get(&self, job_id: &str) -> Result<Option<JobHandle>> {
        let jobs = self
            .jobs
            .read()
            .map_err(|e| AppError::Io(format!("Job registry lock poisoned: {e}")))?;
        Ok(jobs.get(job_id).cloned())
    }

    /// Snapshots of every job still held in memory.
    pub fn records(&self) -> Result<Vec<JobRecord>> {
        let jobs = self
            .jobs
            .read()
            .map_err(|e| AppError::Io(format!("Job registry lock poisoned: {e}")))?;
        jobs.values().map(|handle| handle.snapshot()).collect()
    }

    /// Drop finished jobs from memory; SQLite keeps the history.
    pub fn prune_finished(&self) -> Result<()> {
        let mut jobs = self
            .jobs
            .write()
            .map_err(|e| AppError::Io(format!("Job registry lock poisoned: {e}")))?;

        jobs.retain(|_, handle| {
            handle
                .snapshot()
                .map(|record| !record.state.is_terminal())
                .unwrap_or(false)
        });

        Ok(())
    }
}

/// The work of one job, parked until the queue's single slot frees up.
pub type JobTask = Pin<Box<dyn Future<Output = ()> + Send + 'static>>;

/// A global FIFO for filesystem jobs: **exactly one runs at a time**.
///
/// Pigeon's model, and for pigeon's reason: two moves running at once on the same
/// pool do not finish sooner, they finish later and each other's throughput
/// becomes unreadable. Serial also makes the one honest thing a person wants to
/// know - "when does mine start" - a number rather than a shrug.
///
/// The queue is *bookkeeping only*: it owns the ordering and the slot, never the
/// spawning. That is what lets the ordering be asserted in a plain unit test
/// while the driver that awaits the futures stays a thin, untestable wrapper.
#[derive(Default)]
pub struct JobQueue {
    inner: Mutex<QueueInner>,
}

#[derive(Default)]
struct QueueInner {
    /// Id of the job holding the slot, if any.
    running: Option<String>,
    pending: VecDeque<QueuedJob>,
}

struct QueuedJob {
    id: String,
    task: JobTask,
}

impl JobQueue {
    pub fn new() -> Self {
        Self::default()
    }

    /// Offer a job to the queue.
    ///
    /// Returns the job to start *now* when the slot was free, and `None` when it
    /// was parked - in which case the caller has nothing to do, because whoever
    /// is draining the queue will pick it up. Either way the caller already has
    /// its job id, which is what the command returns.
    pub fn submit(&self, id: String, task: JobTask) -> Option<(String, JobTask)> {
        let Ok(mut inner) = self.inner.lock() else {
            // A poisoned queue must not silently swallow work: run it now.
            return Some((id, task));
        };

        if inner.running.is_none() {
            inner.running = Some(id.clone());
            return Some((id, task));
        }

        inner.pending.push_back(QueuedJob { id, task });
        None
    }

    /// Release the slot held by `id` and take the next job in line.
    ///
    /// The slot is released even when `id` is not the job holding it, so a job
    /// that ended by a route nobody anticipated cannot wedge the queue shut.
    pub fn finish(&self, id: &str) -> Option<(String, JobTask)> {
        let mut inner = self.inner.lock().ok()?;

        if inner.running.as_deref() == Some(id) {
            inner.running = None;
        }

        let next = inner.pending.pop_front()?;
        inner.running = Some(next.id.clone());
        Some((next.id, next.task))
    }

    /// Drop a job that has not started. Returns whether it was actually waiting.
    ///
    /// Cancelling something that never ran is a removal, not a cooperative stop:
    /// there is no worker to notice a flag, so the caller finalizes the record.
    pub fn cancel_queued(&self, id: &str) -> bool {
        let Ok(mut inner) = self.inner.lock() else {
            return false;
        };

        let before = inner.pending.len();
        inner.pending.retain(|job| job.id != id);
        before != inner.pending.len()
    }

    /// Every job the queue knows about and where it stands: `None` for the one
    /// holding the slot, `Some(1)` for the next to run, and so on.
    pub fn positions(&self) -> Vec<(String, Option<u32>)> {
        let Ok(inner) = self.inner.lock() else {
            return Vec::new();
        };

        let mut positions: Vec<(String, Option<u32>)> = Vec::with_capacity(inner.pending.len() + 1);
        if let Some(running) = &inner.running {
            positions.push((running.clone(), None));
        }
        for (index, job) in inner.pending.iter().enumerate() {
            positions.push((job.id.clone(), Some(index as u32 + 1)));
        }
        positions
    }

    /// How many jobs are waiting behind the running one.
    pub fn waiting(&self) -> usize {
        self.inner.lock().map(|inner| inner.pending.len()).unwrap_or(0)
    }
}

/// Payload of the `file-job-progress` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobProgress {
    pub job_id: String,
    pub state: JobState,
    pub phase: JobPhase,
    pub progress_kind: ProgressKind,
    pub done_bytes: u64,
    pub total_bytes: Option<u64>,
    pub done_files: u64,
    pub total_files: Option<u64>,
    pub current_path: Option<String>,
    pub renamed_count: u64,
    pub skipped_count: u64,
    pub error_count: u64,
    pub tier: Option<Tier>,
    /// Place in the FIFO, so the drawer can renumber a queue without refetching.
    #[serde(default)]
    pub queue_position: Option<u32>,
}

impl From<&JobRecord> for JobProgress {
    fn from(record: &JobRecord) -> Self {
        Self {
            job_id: record.id.clone(),
            state: record.state,
            phase: record.phase,
            progress_kind: record.progress_kind(),
            done_bytes: record.done_bytes,
            total_bytes: record.total_bytes,
            done_files: record.done_files,
            total_files: record.total_files,
            current_path: record.current_path.clone(),
            renamed_count: record.renamed_count,
            skipped_count: record.skipped_count,
            error_count: record.error_count,
            tier: record.tier,
            queue_position: record.queue_position,
        }
    }
}

/// Batches `file-job-progress` events: at most one per second or every
/// [`PROGRESS_FILE_STRIDE`] files, but always on a state change.
pub struct ProgressEmitter {
    app: tauri::AppHandle,
    last: Mutex<EmitState>,
}

struct EmitState {
    at: Instant,
    files: u64,
    state: JobState,
    phase: JobPhase,
}

impl ProgressEmitter {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self {
            app,
            last: Mutex::new(EmitState {
                // Start in the past so the first update is emitted immediately
                at: Instant::now() - PROGRESS_MIN_INTERVAL,
                files: 0,
                state: JobState::Queued,
                phase: JobPhase::Queued,
            }),
        }
    }

    /// Returns whether an event was actually sent, so callers can persist the record
    /// on the same cadence instead of on every counter tick.
    pub fn maybe_emit(&self, record: &JobRecord) -> bool {
        self.emit_inner(record, false)
    }

    /// Emit unconditionally - used for state transitions.
    pub fn emit_now(&self, record: &JobRecord) -> bool {
        self.emit_inner(record, true)
    }

    /// Is enough time gone that the next update would actually be sent?
    ///
    /// Asked *before* building a record, by the byte counter: a copy reports a chunk
    /// tens of thousands of times per job, and taking the record lock to find out the
    /// emitter was going to say "too soon" is the whole cost of asking.
    pub fn is_due(&self) -> bool {
        self.last
            .lock()
            .map(|last| last.at.elapsed() >= PROGRESS_MIN_INTERVAL)
            .unwrap_or(false)
    }

    fn emit_inner(&self, record: &JobRecord, force: bool) -> bool {
        let Ok(mut last) = self.last.lock() else {
            return false;
        };

        let transitioned = last.state != record.state || last.phase != record.phase;
        let due = last.at.elapsed() >= PROGRESS_MIN_INTERVAL
            || record.done_files.saturating_sub(last.files) >= PROGRESS_FILE_STRIDE;

        if !(force || transitioned || due) {
            return false;
        }

        last.at = Instant::now();
        last.files = record.done_files;
        last.state = record.state;
        last.phase = record.phase;
        drop(last);

        emit_to_main(&self.app, EVENT_PROGRESS, JobProgress::from(record));
        true
    }

    pub fn emit_finished(&self, record: &JobRecord) {
        emit_to_main(&self.app, EVENT_FINISHED, record.clone());
    }
}

/// Collects the directories a job touched and emits `fs-changed` at most once a
/// second, so both panes can refresh without polling.
pub struct FsChangeCollector {
    app: tauri::AppHandle,
    inner: Mutex<FsChangeState>,
}

struct FsChangeState {
    pending: HashSet<String>,
    last: Instant,
}

impl FsChangeCollector {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self {
            app,
            inner: Mutex::new(FsChangeState {
                pending: HashSet::new(),
                last: Instant::now(),
            }),
        }
    }

    /// Note that the entry at `path` appeared or vanished; the *parent* directory
    /// is the listing a pane is showing, so that is what gets reported.
    pub fn note(&self, path: &Path) {
        let Some(parent) = path.parent() else {
            return;
        };
        self.note_dir(parent);
    }

    /// Note that `dir`'s OWN listing changed.
    ///
    /// The distinction from [`note`] is the whole fix for the stale-pane bug: a
    /// job that moves the folder `plates/sh0010` into `edit` only ever touches
    /// FILES three levels down, so noting their parents reports `plates/sh0010`
    /// and `edit/sh0010` - both of which are *below* the two directories the user
    /// is actually looking at. The frontend deliberately does not refresh
    /// ancestors (see `isPathAffected`), so those two panes never heard about
    /// their own contents changing. The directories a job adds or removes an
    /// entry from have to be named directly.
    pub fn note_dir(&self, dir: &Path) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.pending.insert(dir.to_string_lossy().to_string());
        }

        self.flush(false);
    }

    /// Note several directories, paying the flush check once rather than per entry.
    pub fn note_dirs<I, P>(&self, dirs: I)
    where
        I: IntoIterator<Item = P>,
        P: AsRef<Path>,
    {
        if let Ok(mut inner) = self.inner.lock() {
            for dir in dirs {
                inner
                    .pending
                    .insert(dir.as_ref().to_string_lossy().to_string());
            }
        }

        self.flush(false);
    }

    pub fn flush(&self, force: bool) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };

        if inner.pending.is_empty() || (!force && inner.last.elapsed() < FS_CHANGED_MIN_INTERVAL) {
            return;
        }

        let mut paths: Vec<String> = inner.pending.drain().collect();
        inner.last = Instant::now();
        drop(inner);

        paths.sort();
        emit_to_main(
            &self.app,
            EVENT_FS_CHANGED,
            serde_json::json!({ "paths": paths }),
        );
    }
}

/// Same delivery path as the tray's mount notifications: the main window only.
fn emit_to_main<P: Serialize + Clone>(app: &tauri::AppHandle, event: &str, payload: P) {
    if let Some(window) = app.get_webview_window("main") {
        if let Err(e) = window.emit(event, payload) {
            debug!("Failed to emit {event}: {e}");
        }
    }
}

/// Announce a job that ended without ever running: both events, in the order the
/// frontend expects, so a removed queue entry closes out exactly like a real one.
pub fn emit_job_ended(app: &tauri::AppHandle, record: &JobRecord) {
    emit_to_main(app, EVENT_PROGRESS, JobProgress::from(record));
    emit_to_main(app, EVENT_FINISHED, record.clone());
}

/// Everything the queue driver needs to move a job along and say so.
#[derive(Clone)]
pub struct QueueCtx {
    pub app: tauri::AppHandle,
    pub queue: Arc<JobQueue>,
    pub registry: Arc<JobRegistry>,
    pub db: Arc<crate::database::Database>,
}

impl QueueCtx {
    /// Write every job's current place back onto its record and emit it.
    ///
    /// Only rows whose position actually moved are emitted: a queue of twenty
    /// that loses its head should send nineteen renumberings, not twenty.
    pub fn publish_positions(&self) {
        for (id, position) in self.queue.positions() {
            let Ok(Some(handle)) = self.registry.get(&id) else {
                continue;
            };

            let Ok((changed, record)) = handle.update(|record| {
                let changed = record.queue_position != position;
                record.queue_position = position;
                changed
            }) else {
                continue;
            };

            if changed {
                emit_to_main(&self.app, EVENT_PROGRESS, JobProgress::from(&record));
                if let Err(e) = self.db.update_file_job_progress(&record) {
                    debug!("Could not persist queue position for {}: {e}", record.id);
                }
            }
        }
    }
}

/// Hand a job's work to the FIFO and return immediately.
///
/// Starts it now when the slot is free, otherwise parks it - and in both cases
/// the caller's job id is already valid, already in the database, and already
/// visible in the drawer as `queued`.
pub fn enqueue_job(ctx: QueueCtx, id: String, task: JobTask) {
    let started = ctx.queue.submit(id, task);
    ctx.publish_positions();

    if let Some(first) = started {
        drive_queue(ctx, first);
    }
}

/// Drain the queue in order, one job at a time.
///
/// The handoff happens inside a *single* spawned task rather than by each job
/// spawning its successor: one task that awaits jobs in a loop is the shortest
/// possible statement of "at most one at a time", and it cannot be defeated by a
/// job that ends on an error path the author forgot about.
fn drive_queue(ctx: QueueCtx, first: (String, JobTask)) {
    tauri::async_runtime::spawn(async move {
        let mut current = Some(first);

        while let Some((id, task)) = current {
            task.await;
            current = ctx.queue.finish(&id);
            // The next job has taken the slot: everyone behind it moved up one.
            ctx.publish_positions();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record() -> JobRecord {
        JobRecord::new(
            JobKind::Move,
            vec!["/Volumes/tank/a/plate.exr".to_string()],
            Some("/Volumes/tank/b".to_string()),
        )
    }

    #[test]
    fn test_new_record_defaults() {
        let record = record();
        assert_eq!(record.state, JobState::Queued);
        assert_eq!(record.phase, JobPhase::Queued);
        assert!(record.total_files.is_none());
        assert!(record.total_bytes.is_none());
        assert!(!record.id.is_empty());
        assert!(record.finished_at.is_none());
    }

    #[test]
    fn test_errors_are_capped_but_counted() {
        let mut record = record();
        for i in 0..(MAX_RECORDED_ERRORS + 25) {
            record.push_error(format!("failure {i}"));
        }
        assert_eq!(record.errors.len(), MAX_RECORDED_ERRORS);
        assert_eq!(record.error_count as usize, MAX_RECORDED_ERRORS + 25);
    }

    #[test]
    fn test_note_tier_keeps_the_slowest_tier() {
        let mut record = record();
        record.note_tier(Tier::Rename);
        assert_eq!(record.tier, Some(Tier::Rename));
        record.note_tier(Tier::Copy);
        record.note_tier(Tier::Clone);
        assert_eq!(record.tier, Some(Tier::Copy));
    }

    #[test]
    fn test_progress_kind_never_invents_a_denominator() {
        let mut record = record();
        assert_eq!(record.progress_kind(), ProgressKind::Indeterminate);

        record.total_files = Some(12);
        assert_eq!(record.progress_kind(), ProgressKind::Files);

        // A zero-byte total is not a usable denominator
        record.total_bytes = Some(0);
        assert_eq!(record.progress_kind(), ProgressKind::Files);

        record.total_bytes = Some(4096);
        assert_eq!(record.progress_kind(), ProgressKind::Bytes);
    }

    #[test]
    fn test_finish_state_reflects_errors_and_cancellation() {
        let mut record = record();
        assert_eq!(record.finish_state(false), JobState::Completed);
        assert_eq!(record.finish_state(true), JobState::Cancelled);

        record.push_error("boom");
        assert_eq!(record.finish_state(false), JobState::CompletedWithErrors);
        // Cancellation wins: a cancelled job is not a completion
        assert_eq!(record.finish_state(true), JobState::Cancelled);
    }

    #[test]
    fn test_record_serializes_camel_case() {
        let json = serde_json::to_string(&record()).unwrap();
        assert!(json.contains("\"destDir\""));
        assert!(json.contains("\"renamedCount\""));
        assert!(json.contains("\"createdAt\""));
        assert!(json.contains("\"state\":\"queued\""));
    }

    #[test]
    fn test_progress_payload_shape() {
        let mut record = record();
        record.state = JobState::Running;
        record.phase = JobPhase::Transferring;
        record.total_bytes = Some(100);
        record.done_bytes = 50;

        let json = serde_json::to_string(&JobProgress::from(&record)).unwrap();
        assert!(json.contains("\"jobId\""));
        assert!(json.contains("\"progressKind\":\"bytes\""));
        assert!(json.contains("\"phase\":\"transferring\""));
    }

    #[test]
    fn test_registry_register_get_cancel_and_prune() {
        let registry = JobRegistry::new();
        let handle = registry.register(record()).unwrap();
        let id = handle.snapshot().unwrap().id;

        assert!(registry.get(&id).unwrap().is_some());
        assert!(!handle.is_cancelled());

        registry.get(&id).unwrap().unwrap().request_cancel();
        assert!(handle.is_cancelled());
        assert!(registry.get("missing").unwrap().is_none());

        // Still running - pruning must keep it
        registry.prune_finished().unwrap();
        assert_eq!(registry.records().unwrap().len(), 1);

        handle
            .update(|record| record.state = JobState::Completed)
            .unwrap();
        registry.prune_finished().unwrap();
        assert!(registry.records().unwrap().is_empty());
    }

    /// A task that records the fact it ran, so ORDER can be asserted rather than
    /// inferred from a log line.
    fn task(order: &Arc<Mutex<Vec<&'static str>>>, tag: &'static str) -> JobTask {
        let order = order.clone();
        Box::pin(async move {
            order.lock().unwrap().push(tag);
        })
    }

    #[test]
    fn test_queue_runs_one_job_and_parks_the_rest_in_order() {
        let queue = JobQueue::new();
        let order = Arc::new(Mutex::new(Vec::new()));

        // The first submission takes the slot and comes straight back to be run
        let first = queue.submit("a".into(), task(&order, "a"));
        assert!(first.is_some());
        assert_eq!(first.unwrap().0, "a");

        // Everything after it waits, however fast the enqueues arrive
        assert!(queue.submit("b".into(), task(&order, "b")).is_none());
        assert!(queue.submit("c".into(), task(&order, "c")).is_none());
        assert_eq!(queue.waiting(), 2);

        assert_eq!(
            queue.positions(),
            vec![
                ("a".to_string(), None),
                ("b".to_string(), Some(1)),
                ("c".to_string(), Some(2)),
            ]
        );
    }

    #[test]
    fn test_queue_hands_the_slot_over_in_fifo_order() {
        let queue = JobQueue::new();
        let order = Arc::new(Mutex::new(Vec::new()));

        queue.submit("a".into(), task(&order, "a"));
        queue.submit("b".into(), task(&order, "b"));
        queue.submit("c".into(), task(&order, "c"));

        let next = queue.finish("a").expect("b should take the slot");
        assert_eq!(next.0, "b");
        // b is running now, so c has moved up to first in line
        assert_eq!(
            queue.positions(),
            vec![("b".to_string(), None), ("c".to_string(), Some(1))]
        );

        assert_eq!(queue.finish("b").expect("c is next").0, "c");
        assert_eq!(queue.positions(), vec![("c".to_string(), None)]);

        // An empty queue frees the slot rather than holding it for a ghost
        assert!(queue.finish("c").is_none());
        assert!(queue.positions().is_empty());
        assert_eq!(queue.waiting(), 0);

        // ...and the slot really is free: the next submission starts immediately
        assert!(queue.submit("d".into(), task(&order, "d")).is_some());
    }

    #[test]
    fn test_cancelling_a_queued_job_removes_it_and_closes_the_gap() {
        let queue = JobQueue::new();
        let order = Arc::new(Mutex::new(Vec::new()));

        queue.submit("a".into(), task(&order, "a"));
        queue.submit("b".into(), task(&order, "b"));
        queue.submit("c".into(), task(&order, "c"));

        assert!(queue.cancel_queued("b"));
        // Gone entirely, and c has taken its place in the line
        assert_eq!(
            queue.positions(),
            vec![("a".to_string(), None), ("c".to_string(), Some(1))]
        );

        // The running job is NOT removable this way - it is stopped cooperatively
        assert!(!queue.cancel_queued("a"));
        assert!(!queue.cancel_queued("nobody"));

        // The slot still hands over to what is actually left
        assert_eq!(queue.finish("a").expect("c is next").0, "c");
    }

    #[test]
    fn test_finish_from_a_job_that_never_held_the_slot_still_advances() {
        // Defensive: a job ending by an unexpected route must not wedge the queue
        let queue = JobQueue::new();
        let order = Arc::new(Mutex::new(Vec::new()));

        queue.submit("a".into(), task(&order, "a"));
        queue.submit("b".into(), task(&order, "b"));

        assert_eq!(queue.finish("stranger").expect("b is next").0, "b");
        assert_eq!(queue.positions(), vec![("b".to_string(), None)]);
    }

    #[test]
    fn test_queue_position_rides_on_the_record_and_the_progress_payload() {
        let mut record = record();
        assert!(record.queue_position.is_none());
        assert!(JobProgress::from(&record).queue_position.is_none());

        record.queue_position = Some(2);
        let json = serde_json::to_string(&JobProgress::from(&record)).unwrap();
        assert!(json.contains("\"queuePosition\":2"));

        // History written before the queue existed still deserializes
        let legacy = r#"{"id":"x","kind":"move","state":"completed","phase":"done",
            "sources":[],"destDir":null,"totalFiles":null,"doneFiles":0,"totalBytes":null,
            "doneBytes":0,"renamedCount":0,"skippedCount":0,"errorCount":0,"tier":null,
            "errors":[],"sudoUsed":false,"currentPath":null,"createdAt":"2026-01-01T00:00:00Z",
            "startedAt":null,"finishedAt":null}"#;
        let parsed: JobRecord = serde_json::from_str(legacy).unwrap();
        assert!(parsed.queue_position.is_none());
    }

    #[test]
    fn test_handle_update_returns_a_snapshot() {
        let handle = JobHandle::new(record());
        let (value, snapshot) = handle
            .update(|record| {
                record.done_files += 3;
                record.done_files
            })
            .unwrap();
        assert_eq!(value, 3);
        assert_eq!(snapshot.done_files, 3);
    }
}
