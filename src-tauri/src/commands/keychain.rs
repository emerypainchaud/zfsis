use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};
use std::process::Command;
use zeroize::{Zeroize, Zeroizing};

use crate::error::{AppError, Result};

const SERVICE_NAME: &str = "com.avidz.zfs-manager";
const ACCOUNT_NAME: &str = "sudo-password";

/// Securely retrieve password - returned in Zeroizing wrapper that clears memory on drop
pub fn get_password() -> Result<Zeroizing<String>> {
    get_generic_password(SERVICE_NAME, ACCOUNT_NAME)
        .map(|bytes| Zeroizing::new(String::from_utf8_lossy(&bytes).to_string()))
        .map_err(|_| AppError::CredentialsNotFound)
}

#[tauri::command]
pub fn store_credentials(mut password: String) -> Result<()> {
    // First validate the password works
    if !validate_sudo_password(&password) {
        password.zeroize();
        return Err(AppError::InvalidCredentials);
    }

    // Delete existing if present
    let _ = delete_generic_password(SERVICE_NAME, ACCOUNT_NAME);

    // Store the new password
    let result = set_generic_password(SERVICE_NAME, ACCOUNT_NAME, password.as_bytes())
        .map_err(|e| AppError::Keychain(e.to_string()));

    // Zeroize password from memory after storing
    password.zeroize();

    result
}

#[tauri::command]
pub fn has_credentials() -> Result<bool> {
    match get_generic_password(SERVICE_NAME, ACCOUNT_NAME) {
        Ok(_) => Ok(true),
        Err(_) => Ok(false),
    }
}

#[tauri::command]
pub fn clear_credentials() -> Result<()> {
    delete_generic_password(SERVICE_NAME, ACCOUNT_NAME)
        .map_err(|e| AppError::Keychain(e.to_string()))?;
    Ok(())
}

#[tauri::command]
pub fn validate_credentials() -> Result<bool> {
    let password = get_password()?;
    Ok(validate_sudo_password(&password))
}

fn validate_sudo_password(password: &str) -> bool {
    use std::io::Write;
    use std::process::Stdio;

    let mut child = match Command::new(crate::bins::SUDO_BIN)
        .args(["-S", "-v"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return false,
    };

    if let Some(mut stdin) = child.stdin.take() {
        if writeln!(stdin, "{password}").is_err() {
            // Kill the child process to prevent zombie processes
            let _ = child.kill();
            let _ = child.wait();
            return false;
        }
    }

    // wait_with_output consumes the child process, so no cleanup needed on error
    child
        .wait_with_output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}
