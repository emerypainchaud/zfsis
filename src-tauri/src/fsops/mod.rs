//! Filesystem operations on ZFS mountpoints: path resolution, clone capability,
//! the move tiers, and the plan/execute engine that drives file jobs.

pub mod movers;
pub mod paths;
pub mod planner;
pub mod probe;

use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Instant;

use log::info;

use crate::database::Database;
use crate::error::{AppError, Result};
use crate::jobs::{self, JobHandle, JobQueue, JobRecord, JobRegistry, JobTask, QueueCtx};
use paths::{CachedMountTable, MountTable};
use probe::CloneCapability;

/// Tauri-managed state for every file command.
pub struct FsState {
    pub db: Arc<Database>,
    /// `Arc` because the queue driver outlives any one command's borrow of state.
    pub jobs: Arc<JobRegistry>,
    /// The single-slot FIFO every move, delete and empty-trash goes through.
    pub queue: Arc<JobQueue>,
    mount_table: RwLock<Option<CachedMountTable>>,
    clone_capabilities: RwLock<HashMap<String, CloneCapability>>,
}

impl FsState {
    pub fn new(db: Arc<Database>) -> Self {
        Self {
            db,
            jobs: Arc::new(JobRegistry::new()),
            queue: Arc::new(JobQueue::new()),
            mount_table: RwLock::new(None),
            clone_capabilities: RwLock::new(HashMap::new()),
        }
    }

    /// Everything the queue driver needs, detached from this state's lifetime.
    pub fn queue_ctx(&self, app: &tauri::AppHandle) -> QueueCtx {
        QueueCtx {
            app: app.clone(),
            queue: self.queue.clone(),
            registry: self.jobs.clone(),
            db: self.db.clone(),
        }
    }

    /// Persist, register and queue a job - the four steps in the one order that works.
    ///
    /// The order is not arbitrary and is the reason this is a single helper rather
    /// than four lines repeated three times: the history row is written before the job
    /// can report anything (so a crash mid-job leaves a row to mark failed), finished
    /// jobs are pruned before a new handle goes in (so the registry does not grow for
    /// the life of the process), and the handle exists before the future is submitted
    /// (so a cancel arriving in the same tick has something to raise the flag on).
    ///
    /// `build` receives everything the job body needs that outlives this borrow of
    /// state; the caller adds its own request payload by closure.
    pub fn enqueue(
        &self,
        app: &tauri::AppHandle,
        record: JobRecord,
        what: &str,
        build: impl FnOnce(tauri::AppHandle, Arc<Database>, JobHandle) -> JobTask,
    ) -> Result<String> {
        let job_id = record.id.clone();

        self.db.insert_file_job(&record)?;
        self.jobs.prune_finished()?;
        let handle = self.jobs.register(record)?;

        let task = build(app.clone(), self.db.clone(), handle);
        info!(
            "Enqueued {what} job {job_id} ({} already waiting)",
            self.queue.waiting()
        );
        jobs::enqueue_job(self.queue_ctx(app), job_id.clone(), task);

        Ok(job_id)
    }

    /// The mount table, rebuilt from `zfs list` when the cached one has expired.
    ///
    /// One `zfs` process every 5 seconds at most, however many paths a burst of file
    /// commands resolves - and that one process runs on a blocking thread. Forking
    /// `zfs` and waiting on it from an async worker stalls every other command sharing
    /// that thread, which on a TTL boundary is every pane refreshing at once.
    pub async fn mount_table(&self) -> Result<MountTable> {
        if let Some(table) = self.fresh_mount_table() {
            return Ok(table);
        }

        let table = tokio::task::spawn_blocking(MountTable::load)
            .await
            .map_err(|e| AppError::Io(format!("Mount table task failed: {e}")))??;

        if let Ok(mut cached) = self.mount_table.write() {
            *cached = Some(CachedMountTable {
                table: table.clone(),
                built_at: Instant::now(),
            });
        }

        Ok(table)
    }

    /// The cached table if it is still within its TTL.
    ///
    /// Separate so the read guard is dropped before the `await` above - a lock held
    /// across an await point would make the future non-`Send`.
    fn fresh_mount_table(&self) -> Option<MountTable> {
        let cached = self.mount_table.read().ok()?;
        let entry = cached.as_ref()?;
        entry.is_fresh().then(|| entry.table.clone())
    }

    /// Clone capability for a pool, probed once per process unless `refresh` is set.
    ///
    /// The probe writes and clones a real file, so it is not something to repeat on
    /// every move - nor to run on an async worker.
    pub async fn clone_capability(&self, pool: &str, refresh: bool) -> Result<CloneCapability> {
        if !refresh {
            if let Ok(cache) = self.clone_capabilities.read() {
                if let Some(capability) = cache.get(pool) {
                    return Ok(capability.clone());
                }
            }
        }

        let table = self.mount_table().await?;
        let probed_pool = pool.to_string();
        let capability = tokio::task::spawn_blocking(move || probe::probe_pool(&probed_pool, &table))
            .await
            .map_err(|e| AppError::Io(format!("Clone probe task failed: {e}")))??;

        if let Ok(mut cache) = self.clone_capabilities.write() {
            cache.insert(pool.to_string(), capability.clone());
        }

        Ok(capability)
    }
}
