use rusqlite::Connection;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use crate::error::{AppError, Result};
use crate::jobs::{JobRecord, JobState};

/// Schema version this build expects. [`Database::initialize`] runs every migration
/// between the version recorded in `settings.schema_version` and this value.
const CURRENT_SCHEMA_VERSION: i32 = 4;

/// Settings key holding the schema version of the on-disk database.
const KEY_SCHEMA_VERSION: &str = "schema_version";

/// Every table/column pair that stores a full dataset path.
///
/// Used by [`Database::update_dataset_path`] to cascade a rename. Table and column
/// names are compile-time constants (never user input), so formatting them into the
/// SQL text is safe - the paths themselves stay bound parameters.
const DATASET_PATH_COLUMNS: [(&str, &str); 4] = [
    ("pinned_projects", "project_path"),
    ("project_icons", "project_path"),
    ("dataset_mount_state", "dataset_path"),
    ("recent_datasets", "dataset_path"),
];

pub struct Database {
    conn: Mutex<Connection>,
}

impl Database {
    pub fn new() -> Result<Self> {
        let db_path = get_database_path();
        let conn = Connection::open(&db_path)
            .map_err(|e| AppError::Database(e.to_string()))?;

        // Enable WAL mode for better concurrent access and performance
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;")
            .map_err(|e| AppError::Database(format!("Failed to enable WAL mode: {e}")))?;

        Self::from_connection(conn)
    }

    /// Wrap an already-open connection and bring its schema up to date.
    fn from_connection(conn: Connection) -> Result<Self> {
        let db = Self {
            conn: Mutex::new(conn),
        };

        db.initialize()?;
        Ok(db)
    }

    /// In-memory database for unit tests (migrations run exactly as on disk).
    #[cfg(test)]
    pub(crate) fn new_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()
            .map_err(|e| AppError::Database(e.to_string()))?;
        Self::from_connection(conn)
    }

    /// Safely acquire the database connection lock, handling poison errors gracefully
    fn get_conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|e| AppError::Database(format!("Database lock poisoned: {e}")))
    }

    /// Bring the schema up to [`CURRENT_SCHEMA_VERSION`].
    ///
    /// The version lives in `settings.schema_version`; databases created before
    /// migrations existed have no such key and are treated as version 0, which is
    /// exactly right - every step is written to be safe on both a fresh file and a
    /// database carrying the original v1 schema.
    fn initialize(&self) -> Result<()> {
        let mut conn = self.get_conn()?;

        // The settings table has to exist before the version can be read
        conn.execute(
            "CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        let version: i32 = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [KEY_SCHEMA_VERSION],
                |row| row.get::<_, String>(0),
            )
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);

        if version < 1 {
            Self::migrate_v1(&conn)?;
        }

        if version < 2 {
            Self::migrate_v2(&mut conn)?;
        }

        if version < 3 {
            Self::migrate_v3(&conn)?;
        }

        if version < 4 {
            Self::migrate_v4(&conn)?;
        }

        if version < CURRENT_SCHEMA_VERSION {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                [KEY_SCHEMA_VERSION, &CURRENT_SCHEMA_VERSION.to_string()],
            ).map_err(|e| AppError::Database(e.to_string()))?;
        }

        Ok(())
    }

    /// v1 - the original schema (kept verbatim so existing databases are a no-op).
    fn migrate_v1(conn: &Connection) -> Result<()> {
        // Create recent_projects table for quick access
        conn.execute(
            "CREATE TABLE IF NOT EXISTS recent_projects (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                pool_name TEXT NOT NULL,
                project_name TEXT NOT NULL,
                last_accessed DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(pool_name, project_name)
            )",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        // Kept without a writer, like `recent_datasets` below: the `log_mount_action`
        // command that filled this had no reader on either side, but dropping a table
        // in a migration throws away whatever a previous version recorded.
        conn.execute(
            "CREATE TABLE IF NOT EXISTS mount_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dataset_path TEXT NOT NULL,
                action TEXT NOT NULL,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
            )",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        // Create scrub_history table for tracking scrub operations
        conn.execute(
            "CREATE TABLE IF NOT EXISTS scrub_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                pool_name TEXT NOT NULL,
                started_at DATETIME NOT NULL,
                completed_at DATETIME,
                status TEXT NOT NULL,
                errors_found INTEGER DEFAULT 0
            )",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        // Create pinned_projects table for sidebar favorites
        conn.execute(
            "CREATE TABLE IF NOT EXISTS pinned_projects (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_path TEXT NOT NULL UNIQUE,
                display_order INTEGER DEFAULT 0,
                pinned_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        // Create project_icons table for custom icons (stores path to .icns file)
        conn.execute(
            "CREATE TABLE IF NOT EXISTS project_icons (
                project_path TEXT PRIMARY KEY,
                icon_file_path TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        // Create dataset_mount_state table to track desired mount state for auto-restore on boot
        conn.execute(
            "CREATE TABLE IF NOT EXISTS dataset_mount_state (
                dataset_path TEXT PRIMARY KEY,
                pool_name TEXT NOT NULL,
                should_be_mounted INTEGER NOT NULL DEFAULT 1,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        // Insert default settings if they don't exist.
        //
        // `scrub_schedule_enabled` ships ON, deliberately. This is a storage product:
        // an unscrubbed pool silently rots, and the person who most needs the weekly
        // scrub is the one who never opens the settings panel. The setup wizard turns
        // it on explicitly anyway, so the default only decides what happens for an
        // install that skipped the wizard - and "scrubs weekly" is the right answer
        // there. The Settings panel shows the real state either way.
        let defaults = [
            ("selected_pool", ""),
            ("scrub_schedule_enabled", "true"),
            ("scrub_day", "0"),
            ("scrub_hour", "3"),
            ("health_poll_interval", "60"),
            ("first_launch_complete", "false"),
            ("launch_at_startup", "false"),
        ];

        for (key, value) in defaults {
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
                [key, value],
            ).map_err(|e| AppError::Database(e.to_string()))?;
        }

        Ok(())
    }

    /// v2 - replace the two-segment `recent_projects` table with path-keyed
    /// `recent_datasets`, so recents can point at a dataset at any depth
    /// (`tank/2025/HEATED_RIVALRY/HR_media`) instead of only `pool` + `project`.
    fn migrate_v2(conn: &mut Connection) -> Result<()> {
        let tx = conn.transaction()
            .map_err(|e| AppError::Database(e.to_string()))?;

        tx.execute(
            "CREATE TABLE IF NOT EXISTS recent_datasets (
                dataset_path TEXT PRIMARY KEY,
                last_accessed DATETIME DEFAULT CURRENT_TIMESTAMP
            )",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        // Carry over the old rows as `pool/project` paths, then retire the table
        let legacy_rows: i32 = tx
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'recent_projects'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| AppError::Database(e.to_string()))?;

        if legacy_rows > 0 {
            tx.execute(
                "INSERT OR REPLACE INTO recent_datasets (dataset_path, last_accessed)
                 SELECT pool_name || '/' || project_name, last_accessed FROM recent_projects",
                [],
            ).map_err(|e| AppError::Database(e.to_string()))?;

            tx.execute("DROP TABLE recent_projects", [])
                .map_err(|e| AppError::Database(e.to_string()))?;
        }

        tx.commit().map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    /// v3 - `file_jobs`, the 24h history behind the jobs drawer.
    ///
    /// The full record is kept as JSON so the shape can grow without another
    /// migration; the columns beside it are only what queries filter on.
    fn migrate_v3(conn: &Connection) -> Result<()> {
        conn.execute(
            "CREATE TABLE IF NOT EXISTS file_jobs (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                state TEXT NOT NULL,
                created_at TEXT NOT NULL,
                finished_at TEXT,
                record_json TEXT NOT NULL
            )",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_file_jobs_created_at ON file_jobs (created_at)",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        Ok(())
    }

    /// v4 - seed `export_pool_on_sleep` for databases that predate it.
    ///
    /// A settings row rather than a schema change, and a migration rather than an
    /// addition to the v1 defaults, because v1 only ever runs on a database that
    /// does not exist yet: every install already out there is at v3 and would
    /// otherwise never see the key. `INSERT OR IGNORE` so an upgrade cannot
    /// silently re-enable something the user turned off, in the unlikely event
    /// they got here twice.
    fn migrate_v4(conn: &Connection) -> Result<()> {
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            [crate::power::KEY_EXPORT_ON_SLEEP, "true"],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        Ok(())
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        let conn = self.get_conn()?;
        let mut stmt = conn
            .prepare("SELECT value FROM settings WHERE key = ?1")
            .map_err(|e| AppError::Database(e.to_string()))?;

        let result = stmt.query_row([key], |row| row.get(0));

        match result {
            Ok(value) => Ok(Some(value)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(AppError::Database(e.to_string())),
        }
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            [key, value],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    // The `recent_datasets` table, these two methods and the v2 migration that built
    // it are deliberately kept with no caller. There is no Recents UI today - the
    // commands and the write from `datasetStore` were removed because nothing ever
    // read them back - but the rows a previous version accumulated are a person's
    // history, and the migration that reshaped them from `recent_projects` is not
    // something to write twice. A future Recents panel picks this up as it stands.

    /// Record a dataset (at any depth) as recently accessed.
    #[allow(dead_code, reason = "kept for a future Recents UI - see the note above")]
    pub fn add_recent_dataset(&self, dataset_path: &str) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "INSERT OR REPLACE INTO recent_datasets (dataset_path, last_accessed)
             VALUES (?1, CURRENT_TIMESTAMP)",
            [dataset_path],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    /// Most recently accessed dataset paths, newest first.
    #[allow(dead_code, reason = "kept for a future Recents UI - see the note above")]
    pub fn get_recent_datasets(&self, limit: i32) -> Result<Vec<String>> {
        let conn = self.get_conn()?;
        let mut stmt = conn
            .prepare("SELECT dataset_path FROM recent_datasets ORDER BY last_accessed DESC LIMIT ?1")
            .map_err(|e| AppError::Database(e.to_string()))?;

        let rows = stmt.query_map([limit], |row| row.get(0))
            .map_err(|e| AppError::Database(e.to_string()))?;

        let mut datasets = Vec::new();
        for row in rows {
            datasets.push(row.map_err(|e| AppError::Database(e.to_string()))?);
        }
        Ok(datasets)
    }

    // Pinned projects methods
    pub fn pin_project(&self, project_path: &str) -> Result<()> {
        let conn = self.get_conn()?;
        let max_order: i32 = conn
            .query_row("SELECT COALESCE(MAX(display_order), 0) FROM pinned_projects", [], |row| row.get(0))
            .unwrap_or(0);
        conn.execute(
            "INSERT OR REPLACE INTO pinned_projects (project_path, display_order) VALUES (?1, ?2)",
            rusqlite::params![project_path, max_order + 1],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    pub fn unpin_project(&self, project_path: &str) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "DELETE FROM pinned_projects WHERE project_path = ?1",
            [project_path],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    pub fn get_pinned_projects(&self) -> Result<Vec<String>> {
        let conn = self.get_conn()?;
        let mut stmt = conn
            .prepare("SELECT project_path FROM pinned_projects ORDER BY display_order ASC")
            .map_err(|e| AppError::Database(e.to_string()))?;

        let rows = stmt.query_map([], |row| row.get(0))
            .map_err(|e| AppError::Database(e.to_string()))?;

        let mut projects = Vec::new();
        for row in rows {
            projects.push(row.map_err(|e| AppError::Database(e.to_string()))?);
        }
        Ok(projects)
    }

    // Project icons methods (stores path to .icns files)
    pub fn set_project_icon(&self, project_path: &str, icon_file_path: &str) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "INSERT OR REPLACE INTO project_icons (project_path, icon_file_path) VALUES (?1, ?2)",
            [project_path, icon_file_path],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    pub fn get_project_icon(&self, project_path: &str) -> Result<Option<String>> {
        let conn = self.get_conn()?;
        let result = conn.query_row(
            "SELECT icon_file_path FROM project_icons WHERE project_path = ?1",
            [project_path],
            |row| row.get(0),
        );

        match result {
            Ok(icon_path) => Ok(Some(icon_path)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(AppError::Database(e.to_string())),
        }
    }

    pub fn get_all_project_icons(&self) -> Result<Vec<(String, String)>> {
        let conn = self.get_conn()?;
        let mut stmt = conn
            .prepare("SELECT project_path, icon_file_path FROM project_icons")
            .map_err(|e| AppError::Database(e.to_string()))?;

        let rows = stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?))
        }).map_err(|e| AppError::Database(e.to_string()))?;

        let mut icons = Vec::new();
        for row in rows {
            icons.push(row.map_err(|e| AppError::Database(e.to_string()))?);
        }
        Ok(icons)
    }

    pub fn remove_project_icon(&self, project_path: &str) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "DELETE FROM project_icons WHERE project_path = ?1",
            [project_path],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    // Dataset mount state methods for auto-restore on boot

    /// Set the desired mount state for a dataset
    pub fn set_mount_state(&self, dataset_path: &str, pool_name: &str, should_be_mounted: bool) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "INSERT OR REPLACE INTO dataset_mount_state (dataset_path, pool_name, should_be_mounted, updated_at)
             VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP)",
            rusqlite::params![dataset_path, pool_name, should_be_mounted as i32],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    /// Get all datasets with their mount state for a specific pool
    pub fn get_mount_states_for_pool(&self, pool_name: &str) -> Result<Vec<(String, bool)>> {
        let conn = self.get_conn()?;
        let mut stmt = conn
            .prepare("SELECT dataset_path, should_be_mounted FROM dataset_mount_state WHERE pool_name = ?1")
            .map_err(|e| AppError::Database(e.to_string()))?;

        let rows = stmt.query_map([pool_name], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i32>(1)? != 0))
        }).map_err(|e| AppError::Database(e.to_string()))?;

        let mut states = Vec::new();
        for row in rows {
            states.push(row.map_err(|e| AppError::Database(e.to_string()))?);
        }
        Ok(states)
    }

    /// Remove mount state entries for a dataset (e.g., when dataset is deleted)
    pub fn remove_mount_state(&self, dataset_path: &str) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "DELETE FROM dataset_mount_state WHERE dataset_path = ?1",
            [dataset_path],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    /// Re-key every stored path after a dataset was renamed or re-parented.
    ///
    /// The rename cascades to descendants: renaming `tank/HR` also moves
    /// `tank/HR/HR_media`'s pin, icon and mount-state rows. (The old
    /// exact-match-only version stranded partition rows behind a project rename.)
    ///
    /// Descendants are matched with `substr(col, 1, length(?1) + 1) = ?1 || '/'`
    /// rather than `LIKE ?1 || '/%'` on purpose: dataset names routinely contain `_`,
    /// which `LIKE` treats as a single-character wildcard, so `tank/HEATED_RIVALRY/%`
    /// would also match `tank/HEATEDxRIVALRY/...`. The `substr` form is an exact
    /// comparison with no escaping to get wrong.
    ///
    /// All statements run in one transaction so a partial rename can never be
    /// observed by another connection.
    pub fn update_dataset_path(&self, old_path: &str, new_path: &str) -> Result<()> {
        if old_path == new_path {
            return Ok(());
        }

        let mut conn = self.get_conn()?;
        let tx = conn.transaction()
            .map_err(|e| AppError::Database(e.to_string()))?;

        for (table, column) in DATASET_PATH_COLUMNS {
            // Clear anything already sitting at the destination: those rows describe
            // a dataset that no longer exists (all four columns are unique keys, so
            // leaving them would make the UPDATE fail on a constraint violation).
            tx.execute(
                &format!(
                    "DELETE FROM {table}
                     WHERE {column} = ?1 OR substr({column}, 1, length(?1) + 1) = ?1 || '/'"
                ),
                [new_path],
            ).map_err(|e| AppError::Database(e.to_string()))?;

            tx.execute(
                &format!(
                    "UPDATE {table} SET {column} = ?2 || substr({column}, length(?1) + 1)
                     WHERE {column} = ?1 OR substr({column}, 1, length(?1) + 1) = ?1 || '/'"
                ),
                [old_path, new_path],
            ).map_err(|e| AppError::Database(e.to_string()))?;
        }

        // A re-parent can move a dataset to a different pool - keep the denormalized
        // pool column in sync with the path it was derived from.
        let new_pool = new_path.split('/').next().unwrap_or(new_path);
        tx.execute(
            "UPDATE dataset_mount_state SET pool_name = ?2
             WHERE dataset_path = ?1 OR substr(dataset_path, 1, length(?1) + 1) = ?1 || '/'",
            [new_path, new_pool],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        tx.commit().map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    // ==================== File jobs (move/delete history) ====================

    /// Record a job the moment it is enqueued, so a crash mid-run still leaves a
    /// trace the next launch can mark as failed.
    pub fn insert_file_job(&self, record: &JobRecord) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "INSERT OR REPLACE INTO file_jobs (id, kind, state, created_at, finished_at, record_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                record.id,
                enum_key(&record.kind)?,
                enum_key(&record.state)?,
                record.created_at,
                record.finished_at,
                encode_record(record)?,
            ],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    /// Persist an in-flight snapshot. Called on the same batched cadence as the
    /// progress events, not on every counter tick.
    pub fn update_file_job_progress(&self, record: &JobRecord) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "UPDATE file_jobs SET state = ?2, record_json = ?3 WHERE id = ?1",
            rusqlite::params![record.id, enum_key(&record.state)?, encode_record(record)?],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    pub fn finish_file_job(&self, record: &JobRecord) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "UPDATE file_jobs SET state = ?2, finished_at = ?3, record_json = ?4 WHERE id = ?1",
            rusqlite::params![
                record.id,
                enum_key(&record.state)?,
                record.finished_at,
                encode_record(record)?,
            ],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    pub fn get_file_job(&self, job_id: &str) -> Result<Option<JobRecord>> {
        let conn = self.get_conn()?;
        let result = conn.query_row(
            "SELECT record_json FROM file_jobs WHERE id = ?1",
            [job_id],
            |row| row.get::<_, String>(0),
        );

        match result {
            Ok(json) => Ok(Some(decode_record(&json)?)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(AppError::Database(e.to_string())),
        }
    }

    /// Jobs created within the last `since_hours`, newest first.
    pub fn list_file_jobs(&self, since_hours: i64) -> Result<Vec<JobRecord>> {
        let conn = self.get_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT record_json FROM file_jobs
                 WHERE created_at >= ?1 ORDER BY created_at DESC",
            )
            .map_err(|e| AppError::Database(e.to_string()))?;

        let rows = stmt
            .query_map([cutoff_iso(since_hours)], |row| row.get::<_, String>(0))
            .map_err(|e| AppError::Database(e.to_string()))?;

        let mut jobs = Vec::new();
        for row in rows {
            let json = row.map_err(|e| AppError::Database(e.to_string()))?;
            // A row written by a newer build must not break the whole listing
            match decode_record(&json) {
                Ok(record) => jobs.push(record),
                Err(e) => log::debug!("Skipping unreadable file_jobs row: {e}"),
            }
        }
        Ok(jobs)
    }

    /// Drop history older than `older_than_hours`. Returns the number of rows removed.
    pub fn purge_old_file_jobs(&self, older_than_hours: i64) -> Result<usize> {
        let conn = self.get_conn()?;
        let removed = conn
            .execute(
                "DELETE FROM file_jobs WHERE created_at < ?1",
                [cutoff_iso(older_than_hours)],
            )
            .map_err(|e| AppError::Database(e.to_string()))?;
        Ok(removed)
    }

    /// Mark jobs that were still running when the app stopped as failed.
    ///
    /// Their worker threads died with the process, so leaving them "running" would
    /// show a job in the drawer that can never finish or be cancelled.
    pub fn mark_orphaned_jobs_failed(&self) -> Result<usize> {
        let conn = self.get_conn()?;

        let mut stmt = conn
            .prepare(
                "SELECT id, record_json FROM file_jobs
                 WHERE state IN ('queued', 'planning', 'running')",
            )
            .map_err(|e| AppError::Database(e.to_string()))?;

        let orphans: Vec<(String, String)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| AppError::Database(e.to_string()))?
            .collect::<std::result::Result<_, _>>()
            .map_err(|e| AppError::Database(e.to_string()))?;
        drop(stmt);

        let finished_at = crate::jobs::now_iso();
        let mut marked = 0usize;

        for (id, json) in orphans {
            let mut record = match decode_record(&json) {
                Ok(record) => record,
                Err(e) => {
                    log::debug!("Orphaned job {id} has an unreadable record: {e}");
                    continue;
                }
            };

            record.state = JobState::Failed;
            record.finished_at = Some(finished_at.clone());
            record.push_error("Interrupted: the app stopped while this job was running");

            conn.execute(
                "UPDATE file_jobs SET state = ?2, finished_at = ?3, record_json = ?4 WHERE id = ?1",
                rusqlite::params![
                    id,
                    enum_key(&record.state)?,
                    record.finished_at,
                    encode_record(&record)?,
                ],
            ).map_err(|e| AppError::Database(e.to_string()))?;

            marked += 1;
        }

        Ok(marked)
    }
}

fn encode_record(record: &JobRecord) -> Result<String> {
    serde_json::to_string(record).map_err(|e| AppError::Database(e.to_string()))
}

fn decode_record(json: &str) -> Result<JobRecord> {
    serde_json::from_str(json).map_err(|e| AppError::Database(e.to_string()))
}

/// The serde representation of an enum variant (`"completedWithErrors"`), so the
/// column and the JSON blob can never drift apart.
fn enum_key<T: serde::Serialize>(value: &T) -> Result<String> {
    match serde_json::to_value(value).map_err(|e| AppError::Database(e.to_string()))? {
        serde_json::Value::String(key) => Ok(key),
        other => Err(AppError::Database(format!(
            "Expected a string enum key, got {other}"
        ))),
    }
}

fn cutoff_iso(hours: i64) -> String {
    (chrono::Utc::now() - chrono::Duration::hours(hours))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn get_database_path() -> PathBuf {
    // Use data_dir for consistency with icons storage (com.avidz.zfs-manager)
    let data_dir = dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.avidz.zfs-manager");

    std::fs::create_dir_all(&data_dir).ok();
    data_dir.join("zfsis.db")
}

// ==================== Unit Tests ====================

#[cfg(test)]
mod tests {
    use super::*;

    /// Rows a rename must move, plus decoys that must stay untouched.
    fn seed_paths(db: &Database, paths: &[&str]) {
        for path in paths {
            db.pin_project(path).unwrap();
            db.set_project_icon(path, &format!("/icons/{}.icns", path.replace('/', "_"))).unwrap();
            db.set_mount_state(path, path.split('/').next().unwrap(), true).unwrap();
            db.add_recent_dataset(path).unwrap();
        }
    }

    fn stored_paths(db: &Database) -> Vec<String> {
        let mut paths = db.get_pinned_projects().unwrap();
        paths.sort();
        paths
    }

    // ==================== Migration Tests ====================

    #[test]
    fn test_fresh_database_is_at_current_schema_version() {
        let db = Database::new_in_memory().unwrap();
        assert_eq!(
            db.get_setting(KEY_SCHEMA_VERSION).unwrap().as_deref(),
            Some(CURRENT_SCHEMA_VERSION.to_string().as_str())
        );
    }

    #[test]
    fn test_fresh_database_has_no_legacy_recent_projects_table() {
        let db = Database::new_in_memory().unwrap();
        let conn = db.get_conn().unwrap();
        let count: i32 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'recent_projects'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn test_migration_v2_moves_recent_projects_to_recent_datasets() {
        // A v1 database: no schema_version key, rows in the old two-column table
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE recent_projects (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                pool_name TEXT NOT NULL,
                project_name TEXT NOT NULL,
                last_accessed DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(pool_name, project_name)
            );
            INSERT INTO recent_projects (pool_name, project_name, last_accessed)
            VALUES ('tank', 'ALPHA', '2025-01-01 00:00:00'),
                   ('tank', 'BETA', '2025-01-02 00:00:00');",
        ).unwrap();

        let db = Database::from_connection(conn).unwrap();

        // Newest first
        assert_eq!(
            db.get_recent_datasets(10).unwrap(),
            vec!["tank/BETA".to_string(), "tank/ALPHA".to_string()]
        );
        // A v1 database is brought all the way up, not just to v2
        assert_eq!(
            db.get_setting(KEY_SCHEMA_VERSION).unwrap().as_deref(),
            Some(CURRENT_SCHEMA_VERSION.to_string().as_str())
        );

        let conn = db.get_conn().unwrap();
        let legacy: i32 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'recent_projects'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(legacy, 0, "legacy table should be dropped");
    }

    // ==================== Path Cascade Tests ====================

    #[test]
    fn test_update_dataset_path_cascades_to_descendants() {
        let db = Database::new_in_memory().unwrap();
        seed_paths(
            &db,
            &[
                "tank/HEATED_RIVALRY",
                "tank/HEATED_RIVALRY/HR_media",
                "tank/HEATED_RIVALRY/HR_media/dailies",
            ],
        );

        db.update_dataset_path("tank/HEATED_RIVALRY", "tank/2025/HEATED_RIVALRY").unwrap();

        assert_eq!(
            stored_paths(&db),
            vec![
                "tank/2025/HEATED_RIVALRY".to_string(),
                "tank/2025/HEATED_RIVALRY/HR_media".to_string(),
                "tank/2025/HEATED_RIVALRY/HR_media/dailies".to_string(),
            ]
        );

        // Every path-keyed table moved, not just the pins
        assert_eq!(
            db.get_project_icon("tank/2025/HEATED_RIVALRY/HR_media").unwrap().as_deref(),
            Some("/icons/tank_HEATED_RIVALRY_HR_media.icns")
        );
        let mut mount_states = db.get_mount_states_for_pool("tank").unwrap();
        mount_states.sort();
        assert_eq!(mount_states.len(), 3);
        assert!(mount_states
            .iter()
            .all(|(path, _)| path.starts_with("tank/2025/HEATED_RIVALRY")));
        let mut recents = db.get_recent_datasets(10).unwrap();
        recents.sort();
        assert_eq!(recents, stored_paths(&db));
    }

    #[test]
    fn test_update_dataset_path_underscore_is_not_a_wildcard() {
        let db = Database::new_in_memory().unwrap();
        seed_paths(
            &db,
            &[
                "tank/HEATED_RIVALRY",
                "tank/HEATED_RIVALRY/HR_media",
                // `_` is a LIKE wildcard: a naive `LIKE 'tank/HEATED_RIVALRY/%'`
                // would sweep this unrelated dataset up in the rename
                "tank/HEATEDxRIVALRY/other",
                // Shares the prefix but is not a descendant (no `/` boundary)
                "tank/HEATED_RIVALRY_OLD",
                "tank/HEATED_RIVALRY_OLD/archive",
            ],
        );

        db.update_dataset_path("tank/HEATED_RIVALRY", "tank/HR").unwrap();

        assert_eq!(
            stored_paths(&db),
            vec![
                "tank/HEATED_RIVALRY_OLD".to_string(),
                "tank/HEATED_RIVALRY_OLD/archive".to_string(),
                "tank/HEATEDxRIVALRY/other".to_string(),
                "tank/HR".to_string(),
                "tank/HR/HR_media".to_string(),
            ]
        );
    }

    #[test]
    fn test_update_dataset_path_replaces_stale_destination_rows() {
        let db = Database::new_in_memory().unwrap();
        seed_paths(&db, &["tank/OLD", "tank/OLD/media", "tank/NEW", "tank/NEW/stale"]);

        // Rows left behind by a dataset that was destroyed outside the app must not
        // block the rename with a unique-constraint violation
        db.update_dataset_path("tank/OLD", "tank/NEW").unwrap();

        assert_eq!(
            stored_paths(&db),
            vec!["tank/NEW".to_string(), "tank/NEW/media".to_string()]
        );
        assert_eq!(
            db.get_project_icon("tank/NEW").unwrap().as_deref(),
            Some("/icons/tank_OLD.icns")
        );
    }

    #[test]
    fn test_update_dataset_path_moves_pool_name_on_reparent() {
        let db = Database::new_in_memory().unwrap();
        seed_paths(&db, &["tank/PROJ", "tank/PROJ/media"]);

        db.update_dataset_path("tank/PROJ", "archive/PROJ").unwrap();

        assert!(db.get_mount_states_for_pool("tank").unwrap().is_empty());
        let mut moved = db.get_mount_states_for_pool("archive").unwrap();
        moved.sort();
        assert_eq!(
            moved,
            vec![
                ("archive/PROJ".to_string(), true),
                ("archive/PROJ/media".to_string(), true),
            ]
        );
    }

    #[test]
    fn test_update_dataset_path_noop_when_unchanged() {
        let db = Database::new_in_memory().unwrap();
        seed_paths(&db, &["tank/PROJ", "tank/PROJ/media"]);

        db.update_dataset_path("tank/PROJ", "tank/PROJ").unwrap();

        assert_eq!(
            stored_paths(&db),
            vec!["tank/PROJ".to_string(), "tank/PROJ/media".to_string()]
        );
    }

    #[test]
    fn test_update_dataset_path_rename_in_place() {
        let db = Database::new_in_memory().unwrap();
        seed_paths(&db, &["tank/PROJ", "tank/PROJ/media"]);

        db.update_dataset_path("tank/PROJ", "tank/RENAMED").unwrap();

        assert_eq!(
            stored_paths(&db),
            vec!["tank/RENAMED".to_string(), "tank/RENAMED/media".to_string()]
        );
    }

    // ==================== File job history ====================

    fn move_job() -> JobRecord {
        JobRecord::new(
            crate::jobs::JobKind::Move,
            vec!["/Volumes/tank/a/plate.exr".to_string()],
            Some("/Volumes/tank/b".to_string()),
        )
    }

    #[test]
    fn test_file_job_insert_update_and_finish_round_trip() {
        let db = Database::new_in_memory().unwrap();
        let mut record = move_job();
        db.insert_file_job(&record).unwrap();

        assert_eq!(db.get_file_job(&record.id).unwrap().unwrap(), record);

        record.state = JobState::Running;
        record.done_files = 7;
        record.done_bytes = 4096;
        db.update_file_job_progress(&record).unwrap();

        let stored = db.get_file_job(&record.id).unwrap().unwrap();
        assert_eq!(stored.state, JobState::Running);
        assert_eq!(stored.done_files, 7);
        assert_eq!(stored.done_bytes, 4096);

        record.state = JobState::CompletedWithErrors;
        record.finished_at = Some(crate::jobs::now_iso());
        db.finish_file_job(&record).unwrap();

        let stored = db.get_file_job(&record.id).unwrap().unwrap();
        assert_eq!(stored.state, JobState::CompletedWithErrors);
        assert!(stored.finished_at.is_some());
    }

    #[test]
    fn test_list_file_jobs_respects_the_window_and_orders_newest_first() {
        let db = Database::new_in_memory().unwrap();

        let mut old = move_job();
        old.created_at = "2020-01-01T00:00:00.000Z".to_string();
        let recent = move_job();
        db.insert_file_job(&old).unwrap();
        db.insert_file_job(&recent).unwrap();

        let listed = db.list_file_jobs(24).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, recent.id);

        // A wide enough window sees both, newest first
        let all = db.list_file_jobs(24 * 365 * 100).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, recent.id);
    }

    #[test]
    fn test_purge_old_file_jobs_keeps_recent_rows() {
        let db = Database::new_in_memory().unwrap();

        let mut old = move_job();
        old.created_at = "2020-01-01T00:00:00.000Z".to_string();
        let recent = move_job();
        db.insert_file_job(&old).unwrap();
        db.insert_file_job(&recent).unwrap();

        assert_eq!(db.purge_old_file_jobs(24).unwrap(), 1);
        assert!(db.get_file_job(&old.id).unwrap().is_none());
        assert!(db.get_file_job(&recent.id).unwrap().is_some());
    }

    #[test]
    fn test_mark_orphaned_jobs_failed() {
        let db = Database::new_in_memory().unwrap();

        let mut running = move_job();
        running.state = JobState::Running;
        db.insert_file_job(&running).unwrap();

        let mut done = move_job();
        done.state = JobState::Completed;
        done.finished_at = Some(crate::jobs::now_iso());
        db.insert_file_job(&done).unwrap();

        assert_eq!(db.mark_orphaned_jobs_failed().unwrap(), 1);

        let orphan = db.get_file_job(&running.id).unwrap().unwrap();
        assert_eq!(orphan.state, JobState::Failed);
        assert_eq!(orphan.error_count, 1);
        assert!(orphan.finished_at.is_some());
        assert!(orphan.errors[0].contains("Interrupted"));

        // A job that had already finished is untouched
        assert_eq!(
            db.get_file_job(&done.id).unwrap().unwrap().state,
            JobState::Completed
        );

        // Idempotent: a second startup has nothing left to mark
        assert_eq!(db.mark_orphaned_jobs_failed().unwrap(), 0);
    }

    #[test]
    fn test_file_job_state_column_matches_the_serde_key() {
        let db = Database::new_in_memory().unwrap();
        let mut record = move_job();
        record.state = JobState::CompletedWithErrors;
        db.insert_file_job(&record).unwrap();

        let conn = db.get_conn().unwrap();
        let state: String = conn
            .query_row(
                "SELECT state FROM file_jobs WHERE id = ?1",
                [&record.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(state, "completedWithErrors");
    }
}
