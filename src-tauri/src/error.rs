use serde::Serialize;
use thiserror::Error;

#[derive(Error, Debug, Serialize)]
pub enum AppError {
    #[error("ZFS command failed: {0}")]
    ZfsCommand(String),

    #[error("Dataset not found: {0}")]
    DatasetNotFound(String),

    #[error("Keychain error: {0}")]
    Keychain(String),

    #[error("Invalid credentials")]
    InvalidCredentials,

    #[error("Credentials not found")]
    CredentialsNotFound,

    #[error("Scheduler error: {0}")]
    Scheduler(String),

    #[error("IO error: {0}")]
    Io(String),

    #[error("Database error: {0}")]
    Database(String),
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        AppError::Io(err.to_string())
    }
}

// AppError implements Serialize, so Tauri's blanket impl handles InvokeError conversion

pub type Result<T> = std::result::Result<T, AppError>;
