use rusqlite::Connection;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use crate::error::{AppError, Result};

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

        let db = Self {
            conn: Mutex::new(conn),
        };

        db.initialize()?;
        Ok(db)
    }

    /// Safely acquire the database connection lock, handling poison errors gracefully
    fn get_conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|e| AppError::Database(format!("Database lock poisoned: {e}")))
    }

    fn initialize(&self) -> Result<()> {
        let conn = self.get_conn()?;

        // Create settings table
        conn.execute(
            "CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )",
            [],
        ).map_err(|e| AppError::Database(e.to_string()))?;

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

        // Create mount_history table for tracking mount states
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

        // Insert default settings if they don't exist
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

    pub fn add_recent_project(&self, pool_name: &str, project_name: &str) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "INSERT OR REPLACE INTO recent_projects (pool_name, project_name, last_accessed)
             VALUES (?1, ?2, CURRENT_TIMESTAMP)",
            [pool_name, project_name],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
    }

    pub fn get_recent_projects(&self, limit: i32) -> Result<Vec<(String, String)>> {
        let conn = self.get_conn()?;
        let mut stmt = conn
            .prepare("SELECT pool_name, project_name FROM recent_projects ORDER BY last_accessed DESC LIMIT ?1")
            .map_err(|e| AppError::Database(e.to_string()))?;

        let rows = stmt.query_map([limit], |row| {
            Ok((row.get(0)?, row.get(1)?))
        }).map_err(|e| AppError::Database(e.to_string()))?;

        let mut projects = Vec::new();
        for row in rows {
            projects.push(row.map_err(|e| AppError::Database(e.to_string()))?);
        }
        Ok(projects)
    }

    pub fn log_mount_action(&self, dataset_path: &str, action: &str) -> Result<()> {
        let conn = self.get_conn()?;
        conn.execute(
            "INSERT INTO mount_history (dataset_path, action) VALUES (?1, ?2)",
            [dataset_path, action],
        ).map_err(|e| AppError::Database(e.to_string()))?;
        Ok(())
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

    pub fn is_project_pinned(&self, project_path: &str) -> Result<bool> {
        let conn = self.get_conn()?;
        let count: i32 = conn
            .query_row(
                "SELECT COUNT(*) FROM pinned_projects WHERE project_path = ?1",
                [project_path],
                |row| row.get(0),
            )
            .map_err(|e| AppError::Database(e.to_string()))?;
        Ok(count > 0)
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

    /// Update project path in all tables when a project is renamed
    pub fn update_project_path(&self, old_path: &str, new_path: &str) -> Result<()> {
        let conn = self.get_conn()?;

        // Update pinned_projects
        conn.execute(
            "UPDATE pinned_projects SET project_path = ?2 WHERE project_path = ?1",
            [old_path, new_path],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        // Update project_icons
        conn.execute(
            "UPDATE project_icons SET project_path = ?2 WHERE project_path = ?1",
            [old_path, new_path],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        // Update recent_projects (project_name is just the name, not full path)
        // Extract pool and new project name
        if let (Some(pool), Some(old_name), Some(new_name)) = (
            old_path.split('/').next(),
            old_path.split('/').nth(1),
            new_path.split('/').nth(1),
        ) {
            conn.execute(
                "UPDATE recent_projects SET project_name = ?3 WHERE pool_name = ?1 AND project_name = ?2",
                [pool, old_name, new_name],
            ).map_err(|e| AppError::Database(e.to_string()))?;
        }

        // Update dataset_mount_state
        conn.execute(
            "UPDATE dataset_mount_state SET dataset_path = ?2 WHERE dataset_path = ?1",
            [old_path, new_path],
        ).map_err(|e| AppError::Database(e.to_string()))?;

        Ok(())
    }
}

fn get_database_path() -> PathBuf {
    // Use data_dir for consistency with icons storage (com.avidz.zfs-manager)
    let data_dir = dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.avidz.zfs-manager");

    std::fs::create_dir_all(&data_dir).ok();
    data_dir.join("zfsis.db")
}
