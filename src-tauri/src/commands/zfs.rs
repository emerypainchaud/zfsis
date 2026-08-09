use log::warn;
use serde::{Deserialize, Serialize};
use std::process::Command;
use std::thread;
use std::time::Duration;
use crate::error::{AppError, Result};
use crate::fsops::paths::MountTable;

/// ZFS binary path - configurable via environment variable or default location
pub const ZFS_BIN: &str = match option_env!("ZFS_BIN_PATH") {
    Some(path) => path,
    None => "/usr/local/zfs/bin/zfs",
};

/// Zpool binary path - configurable via environment variable or default location
pub const ZPOOL_BIN: &str = match option_env!("ZPOOL_BIN_PATH") {
    Some(path) => path,
    None => "/usr/local/zfs/bin/zpool",
};

/// Maximum length of a full dataset path (and of any single component)
const MAX_DATASET_PATH_LEN: usize = 255;

/// Deepest a dataset may sit below the pool: `pool/group/project/partition`.
///
/// The studio layout is exactly three rungs and a partition is the floor of it -
/// the thing an editor mounts and writes files into, not a container. ZFS itself
/// would happily nest forever, so the cap lives here.
const MAX_DATASET_DEPTH: usize = 3;

/// Maximum retries for transient ZFS command failures
const MAX_RETRIES: u32 = 3;
/// Base delay between retries in milliseconds
const RETRY_DELAY_MS: u64 = 500;

/// Validate a ZFS dataset or pool name
/// Valid names contain only alphanumeric characters, underscores, hyphens, and periods
/// Names cannot start with a hyphen or be empty
pub fn validate_pool_name(name: &str) -> Result<()> {
    validate_dataset_name(name)
}

pub fn validate_dataset_name(name: &str) -> Result<()> {
    if name.is_empty() {
        return Err(AppError::Io("Dataset name cannot be empty".to_string()));
    }

    if name.starts_with('-') {
        return Err(AppError::Io("Dataset name cannot start with a hyphen".to_string()));
    }

    // Check for invalid characters
    if !name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-' || c == '.') {
        return Err(AppError::Io(
            "Dataset name can only contain letters, numbers, underscores, hyphens, and periods".to_string()
        ));
    }

    // Check for path traversal attempts
    if name.contains("..") {
        return Err(AppError::Io("Dataset name cannot contain '..'".to_string()));
    }

    // Check for shell metacharacters
    if name.contains('$') || name.contains('`') || name.contains('\\') ||
       name.contains(';') || name.contains('&') || name.contains('|') ||
       name.contains('<') || name.contains('>') || name.contains('\'') ||
       name.contains('"') || name.contains('\0') {
        return Err(AppError::Io("Dataset name contains invalid characters".to_string()));
    }

    // Reasonable length limit
    if name.len() > MAX_DATASET_PATH_LEN {
        return Err(AppError::Io(format!(
            "Dataset name is too long (max {MAX_DATASET_PATH_LEN} characters)"
        )));
    }

    Ok(())
}

/// Validate a full dataset path of arbitrary depth (`pool`, `pool/project`,
/// `pool/2025/PROJECT/PARTITION`, ...)
pub fn validate_dataset_path(path: &str) -> Result<()> {
    if path.is_empty() {
        return Err(AppError::Io("Dataset path cannot be empty".to_string()));
    }

    // ZFS caps the *whole* path, not just each component - a deep hierarchy can blow
    // the limit while every individual name is well within it.
    if path.len() > MAX_DATASET_PATH_LEN {
        return Err(AppError::Io(format!(
            "Dataset path is too long (max {MAX_DATASET_PATH_LEN} characters)"
        )));
    }

    for part in path.split('/') {
        validate_dataset_name(part)?;
    }

    Ok(())
}

/// How many segments below the pool a dataset path sits. The pool itself is 0,
/// `tank/SFX` is 1, `tank/2026/TCOTS/TCOTS_render` is 3.
pub fn dataset_depth(path: &str) -> usize {
    path.split('/').filter(|part| !part.is_empty()).count().saturating_sub(1)
}

/// Reject a dataset that would sit deeper than the studio hierarchy allows.
///
/// Applied to the path about to be created rather than to the parent, so the
/// message can name the offender. Existing over-deep datasets (created before the
/// cap, or from the CLI) still list and still mount - only *creation* is barred.
pub fn validate_dataset_depth(path: &str) -> Result<()> {
    let depth = dataset_depth(path);
    if depth > MAX_DATASET_DEPTH {
        return Err(AppError::Io(format!(
            "Partitions cannot contain nested datasets - max depth is group/project/partition. \
             '{path}' would sit {depth} levels below the pool (limit {MAX_DATASET_DEPTH})."
        )));
    }
    Ok(())
}

/// Check if a ZFS dataset exists
/// This is a public utility function used by multiple modules
pub fn dataset_exists(dataset_path: &str) -> bool {
    let output = Command::new(ZFS_BIN)
        .args(["list", "-H", "-o", "name", dataset_path])
        .output();

    match output {
        Ok(output) => output.status.success() && !output.stdout.is_empty(),
        Err(_) => false,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pool {
    pub name: String,
    pub size: u64,
    pub allocated: u64,
    pub free: u64,
    pub health: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dataset {
    pub name: String,
    pub full_path: String,
    pub mountpoint: String,
    pub used: u64,
    pub available: u64,
}

/// A dataset and its descendants.
///
/// The hierarchy is arbitrary depth: a pool can hold year groups
/// (`tank/2025/HEATED_RIVALRY/HR_media`) next to root-level global partitions
/// (`tank/SFX`). Role (group / project / partition / global) is derived by the
/// frontend from the shape of the tree, never stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetNode {
    pub name: String,
    pub full_path: String,
    pub mountpoint: String,
    pub used: u64,
    pub available: u64,
    pub mounted: bool,
    pub children: Vec<DatasetNode>,
}

/// Parse a ZFS size value to bytes.
///
/// The `zfs`/`zpool` commands are invoked with `-p` (parseable) so sizes arrive as
/// exact byte counts, which are parsed directly without float rounding. The
/// human-readable suffix form (e.g., "1G", "512M", "100K") is still handled as a
/// fallback for robustness.
pub(crate) fn parse_size(s: &str) -> u64 {
    let s = s.trim();
    if s == "-" || s.is_empty() {
        return 0;
    }

    // Exact byte count (from `-p` output) - parse directly to avoid precision loss
    if let Ok(bytes) = s.parse::<u64>() {
        return bytes;
    }

    let multiplier = match s.chars().last() {
        Some('K') => 1024u64,
        Some('M') => 1024u64 * 1024,
        Some('G') => 1024u64 * 1024 * 1024,
        Some('T') => 1024u64 * 1024 * 1024 * 1024,
        Some('P') => 1024u64 * 1024 * 1024 * 1024 * 1024,
        _ => 1,
    };

    let num_str: String = s.chars().take_while(|c| c.is_numeric() || *c == '.').collect();
    let num: f64 = num_str.parse().unwrap_or(0.0);

    (num * multiplier as f64) as u64
}

pub(crate) fn run_zfs_command(args: &[&str]) -> Result<String> {
    let output = Command::new(ZFS_BIN)
        .args(args)
        .output()
        .map_err(|e| AppError::ZfsCommand(e.to_string()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::ZfsCommand(stderr.to_string()));
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub fn run_zpool_command(args: &[&str]) -> Result<String> {
    let output = Command::new(ZPOOL_BIN)
        .args(args)
        .output()
        .map_err(|e| AppError::ZfsCommand(e.to_string()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::ZfsCommand(stderr.to_string()));
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// Check if an error is transient and worth retrying
pub(crate) fn is_transient_error(stderr: &str) -> bool {
    stderr.contains("device busy") ||
    stderr.contains("dataset is busy") ||
    stderr.contains("temporarily unavailable") ||
    stderr.contains("Resource temporarily unavailable") ||
    stderr.contains("try again")
}

/// Run a command under `sudo -S`, feeding the password on stdin.
///
/// This is the single shared entry point for privileged command execution across
/// the app (ZFS operations, icon/Finder attribute changes, scrubs). It retries
/// transient failures with exponential backoff and maps an authentication failure
/// to [`AppError::InvalidCredentials`].
///
/// `cmd` must be an absolute path to the binary to run.
pub fn run_sudo_command(password: &str, cmd: &str, args: &[&str]) -> Result<String> {
    run_sudo_command_with_retry(password, cmd, args, MAX_RETRIES)
}

/// Same as [`run_sudo_command`] but with a caller-controlled retry count.
pub fn run_sudo_command_with_retry(password: &str, cmd: &str, args: &[&str], max_retries: u32) -> Result<String> {
    use std::io::Write;
    use std::process::Stdio;

    let mut last_error: Option<AppError> = None;

    for attempt in 0..=max_retries {
        if attempt > 0 {
            // Exponential backoff: 500ms, 1000ms, 2000ms
            let delay = RETRY_DELAY_MS * (1 << (attempt - 1));
            thread::sleep(Duration::from_millis(delay));
        }

        let mut child = match Command::new(crate::bins::SUDO_BIN)
            .arg("-S")
            .arg(cmd)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                last_error = Some(AppError::ZfsCommand(e.to_string()));
                continue;
            }
        };

        if let Some(mut stdin) = child.stdin.take() {
            if let Err(e) = writeln!(stdin, "{password}") {
                // Kill the child process to prevent zombie processes
                let _ = child.kill();
                let _ = child.wait();
                last_error = Some(AppError::ZfsCommand(format!("Failed to write to stdin: {e}")));
                continue;
            }
        }

        let output = match child.wait_with_output() {
            Ok(o) => o,
            Err(e) => {
                last_error = Some(AppError::ZfsCommand(e.to_string()));
                continue;
            }
        };

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.contains("incorrect password") || stderr.contains("Sorry") {
                return Err(AppError::InvalidCredentials);
            }

            // Check if this is a transient error worth retrying
            if is_transient_error(&stderr) && attempt < max_retries {
                last_error = Some(AppError::ZfsCommand(stderr.to_string()));
                continue;
            }

            return Err(AppError::ZfsCommand(stderr.to_string()));
        }

        return Ok(String::from_utf8_lossy(&output.stdout).to_string());
    }

    Err(last_error.unwrap_or_else(|| AppError::ZfsCommand("Command failed after retries".to_string())))
}

#[tauri::command]
pub fn list_pools() -> Result<Vec<Pool>> {
    // -p: exact byte counts (parseable output) instead of rounded human-readable sizes
    let output = run_zpool_command(&["list", "-H", "-p", "-o", "name,size,alloc,free,health"])?;

    let pools: Vec<Pool> = output
        .lines()
        .filter(|line| !line.is_empty())
        .map(|line| {
            let parts: Vec<&str> = line.split('\t').collect();
            Pool {
                name: parts.first().unwrap_or(&"").to_string(),
                size: parse_size(parts.get(1).unwrap_or(&"0")),
                allocated: parse_size(parts.get(2).unwrap_or(&"0")),
                free: parse_size(parts.get(3).unwrap_or(&"0")),
                health: parts.get(4).unwrap_or(&"UNKNOWN").to_string(),
            }
        })
        .collect();

    Ok(pools)
}

/// Is `path` strictly below `ancestor` in the dataset hierarchy?
///
/// The `/` boundary check is what keeps `tank/HEATED_RIVALRY_OLD` from being treated
/// as a child of `tank/HEATED_RIVALRY`.
fn is_descendant_path(ancestor: &str, path: &str) -> bool {
    path.len() > ancestor.len()
        && path.starts_with(ancestor)
        && path.as_bytes()[ancestor.len()] == b'/'
}

/// Build the dataset tree for a pool from raw
/// `zfs list -H -p -o name,used,avail,mountpoint,mounted` output.
///
/// Split out from [`get_dataset_tree`] so the tree assembly can be unit tested
/// without a ZFS install.
pub(crate) fn build_dataset_tree(pool: &str, output: &str) -> Result<DatasetNode> {
    let child_prefix = format!("{pool}/");
    let mut rows: Vec<DatasetNode> = Vec::new();

    for line in output.lines() {
        if line.trim().is_empty() {
            continue;
        }

        let parts: Vec<&str> = line.split('\t').collect();
        let full_path = parts.first().unwrap_or(&"").trim().to_string();

        // Ignore anything that is not the pool or one of its descendants
        if full_path != pool && !full_path.starts_with(&child_prefix) {
            continue;
        }

        let name = full_path.rsplit('/').next().unwrap_or(&full_path).to_string();

        rows.push(DatasetNode {
            name,
            full_path,
            mountpoint: parts.get(3).unwrap_or(&"").trim().to_string(),
            used: parse_size(parts.get(1).unwrap_or(&"0")),
            available: parse_size(parts.get(2).unwrap_or(&"0")),
            mounted: parts.get(4).unwrap_or(&"no").trim().eq_ignore_ascii_case("yes"),
            children: Vec::new(),
        });
    }

    // `zfs list -r` already emits a depth-first walk, but sorting by path *segments*
    // makes the stack walk below independent of the listing order. A plain string
    // sort would not: `tank/2025-old` sorts between `tank/2025` and `tank/2025/A`
    // because '-' < '/', which would close the 2025 subtree too early.
    rows.sort_by(|a, b| a.full_path.split('/').cmp(b.full_path.split('/')));

    let mut rows = rows.into_iter();
    let root = rows
        .next()
        .filter(|node| node.full_path == pool)
        .ok_or_else(|| AppError::DatasetNotFound(pool.to_string()))?;

    // `stack` holds the chain of datasets whose subtree is still open; the last entry
    // is the parent of whatever comes next.
    let mut stack: Vec<DatasetNode> = vec![root];

    for node in rows {
        // Close every open subtree the new dataset does not belong to
        while stack.len() > 1
            && !stack
                .last()
                .is_some_and(|open| is_descendant_path(&open.full_path, &node.full_path))
        {
            close_subtree(&mut stack);
        }

        if let Some(parent) = stack.last() {
            let expected = node.full_path.rsplit_once('/').map_or("", |(head, _)| head);
            if parent.full_path != expected {
                // An intermediate dataset was filtered out of the listing (or the
                // pool was renamed mid-listing); attach to the nearest known ancestor
                // rather than dropping the dataset from the tree entirely.
                warn!(
                    "Dataset {} has no listed parent {expected}, attaching under {}",
                    node.full_path, parent.full_path
                );
            }
        }

        stack.push(node);
    }

    while stack.len() > 1 {
        close_subtree(&mut stack);
    }

    stack
        .pop()
        .ok_or_else(|| AppError::DatasetNotFound(pool.to_string()))
}

/// Pop the deepest open dataset and file it under its parent.
fn close_subtree(stack: &mut Vec<DatasetNode>) {
    let Some(finished) = stack.pop() else {
        return;
    };
    if let Some(parent) = stack.last_mut() {
        parent.children.push(finished);
    }
}

/// Get the full dataset hierarchy under a pool in a single `zfs` invocation.
///
/// This is the *only* listing the main view needs. It replaced a per-project list
/// plus a partition-count spawn per project plus a separate mount-status sweep -
/// one process instead of N+2, which matters most right after a sleep/wake when
/// every view refreshes at once. It is also the single source of `mounted`, so no
/// second call can disagree with the tree it is drawn next to.
#[tauri::command]
pub fn get_dataset_tree(pool: String) -> Result<DatasetNode> {
    // Validate input
    validate_pool_name(&pool)?;

    // -p: exact byte counts; -r: the whole hierarchy, at any depth
    let output = run_zfs_command(&[
        "list",
        "-H",
        "-p",
        "-r",
        "-o",
        "name,used,avail,mountpoint,mounted",
        &pool,
    ])?;

    build_dataset_tree(&pool, &output)
}

/// `zfs create` arguments for a new dataset.
///
/// Split out so the mount policy can be asserted without a pool: every dataset this
/// app creates is born `canmount=noauto`, because the openzfsonosx boot daemons mount
/// whatever they can before the app is running and a policy that lives only in our
/// mount commands is one the machine ignores at boot.
///
/// Deliberately not `-p`: the hierarchy is created one level at a time by the UI, so
/// there are never intermediate parents to create - and an intermediate dataset
/// created by `-p` does NOT inherit the `-o` properties, which would silently leave a
/// year group mounting itself at boot.
fn create_dataset_args(dataset_path: &str) -> Vec<String> {
    vec![
        "create".to_string(),
        "-o".to_string(),
        crate::commands::hygiene::NOAUTO_PROPERTY.to_string(),
        dataset_path.to_string(),
    ]
}

/// Create a dataset anywhere in the hierarchy (year group, project, partition or
/// root-level global partition - they are all just datasets).
#[tauri::command]
pub async fn create_dataset(parent_path: String, name: String) -> Result<DatasetNode> {
    use crate::commands::keychain::get_password;

    // Validate inputs, including the length of the combined path
    validate_dataset_path(&parent_path)?;
    validate_dataset_name(&name)?;
    let dataset_path = format!("{parent_path}/{name}");
    validate_dataset_path(&dataset_path)?;
    // The hierarchy is capped at group/project/partition, and the check belongs
    // here rather than in the dialog: the command is reachable from anywhere.
    validate_dataset_depth(&dataset_path)?;

    let password = get_password()?;

    // Create the dataset, and create it `noauto` (see `hygiene::NOAUTO_PROPERTY`): a
    // reboot or an import must bring up `/Volumes/<pool>` and nothing else.
    let create_args = create_dataset_args(&dataset_path);
    run_sudo_command(
        &password,
        ZFS_BIN,
        &create_args.iter().map(String::as_str).collect::<Vec<&str>>(),
    )?;

    // `noauto` means `zfs create` does NOT mount it, so the mount is explicit here.
    // Net effect for the person who just made a project: unchanged - it is mounted and
    // ready. What changed is that nothing brings it back by itself tomorrow morning.
    run_sudo_command(&password, ZFS_BIN, &["mount", &dataset_path])?;

    // Get the mountpoint
    let mountpoint_output = run_zfs_command(&["get", "-H", "-o", "value", "mountpoint", &dataset_path])?;
    let mountpoint = mountpoint_output.trim().to_string();

    // Set permissions to 777 (rwx for all users)
    // This is intentional for Avid/media workflows where multiple users and applications
    // need full read/write access to project files. ZFS datasets are typically mounted
    // with root ownership, so this ensures the current user can access the content.
    run_sudo_command(&password, crate::bins::CHMOD_BIN, &["777", &mountpoint])?;

    // A brand new mountpoint is a brand new volume as far as macOS is concerned:
    // Spotlight starts indexing it and Finder has nowhere to put trashed files until
    // `.Trashes` exists. Never fatal - the dataset itself is already created.
    crate::commands::hygiene::ensure_hygiene_best_effort(
        &password,
        std::slice::from_ref(&mountpoint),
    );

    Ok(DatasetNode {
        name,
        full_path: dataset_path,
        mountpoint,
        used: 0,
        available: 0,
        mounted: true,
        children: Vec::new(),
    })
}

#[tauri::command]
pub async fn delete_dataset(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate input
    validate_dataset_path(&dataset_path)?;

    let password = get_password()?;

    // Destroy the dataset recursively
    run_sudo_command(
        &password,
        ZFS_BIN,
        &["destroy", "-r", &dataset_path],
    )?;

    Ok(())
}

/// The full path a rename lands on: the parent of `dataset_path` plus `new_name`.
///
/// The combined path is validated as a whole, not just the two halves. ZFS caps the
/// *whole* path at 255 bytes, so a legal parent and a legal name can still add up to
/// a rename that `zfs` refuses - and it refuses it after the sudo prompt, with its own
/// wording. Checking here keeps the message ours and the prompt unspent.
fn renamed_dataset_path(dataset_path: &str, new_name: &str) -> Result<String> {
    validate_dataset_path(dataset_path)?;
    validate_dataset_name(new_name)?;

    let parent_path = dataset_path
        .rsplit_once('/')
        .map(|(parent, _)| parent)
        .ok_or_else(|| AppError::Io("Invalid dataset path".to_string()))?;

    let new_path = format!("{parent_path}/{new_name}");
    validate_dataset_path(&new_path)?;
    // A rename keeps the parent, so this can only fail on a dataset that was already
    // too deep - but it costs nothing to say so before renaming it
    validate_dataset_depth(&new_path)?;

    Ok(new_path)
}

#[tauri::command]
pub async fn rename_dataset(dataset_path: String, new_name: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate inputs, including the path the rename actually lands on
    let new_path = renamed_dataset_path(&dataset_path, &new_name)?;

    let password = get_password()?;

    // Rename the dataset using zfs rename
    run_sudo_command(
        &password,
        ZFS_BIN,
        &["rename", &dataset_path, &new_path],
    )?;

    Ok(())
}

/// The full path a re-parent lands on: `new_parent_path` plus the dataset's own
/// leaf name.
///
/// Everything a move can get wrong *from the paths alone* is decided here, before
/// the sudo prompt is spent: moving the pool itself, moving a dataset into the
/// parent it is already in, moving it inside its own subtree (which `zfs rename`
/// reports as "cannot rename: ... is a descendant"), and the 255-byte cap on the
/// combined path. The subtree's own height is not knowable from a path, so the
/// depth of the *descendants* is checked separately by the command - see
/// [`subtree_height`] and [`validate_moved_subtree_depth`].
fn moved_dataset_path(dataset_path: &str, new_parent_path: &str) -> Result<String> {
    validate_dataset_path(dataset_path)?;
    validate_dataset_path(new_parent_path)?;

    let (current_parent, name) = dataset_path
        .rsplit_once('/')
        .ok_or_else(|| AppError::Io("A pool cannot be moved".to_string()))?;

    if current_parent == new_parent_path {
        return Err(AppError::Io(format!(
            "'{name}' is already in {new_parent_path}"
        )));
    }

    // Into itself, or anywhere below itself: the destination would move along with
    // the thing being moved, so there is nowhere for it to land.
    if new_parent_path == dataset_path || is_descendant_path(dataset_path, new_parent_path) {
        return Err(AppError::Io(format!(
            "'{name}' cannot be moved into itself or into one of its own datasets"
        )));
    }

    let new_path = format!("{new_parent_path}/{name}");
    validate_dataset_path(&new_path)?;
    validate_dataset_depth(&new_path)?;

    Ok(new_path)
}

/// How many levels the deepest descendant sits below `dataset_path`, read off
/// `zfs list -H -o name -r <dataset_path>` output. A childless dataset is 0.
///
/// Split from the command so the depth arithmetic of a move is testable without a
/// pool. Rows that are neither the dataset nor one of its descendants are ignored:
/// a `-r` listing should only contain those, but a prefix sibling
/// (`tank/HR_OLD` next to `tank/HR`) must never be counted as one.
pub(crate) fn subtree_height(dataset_path: &str, list_output: &str) -> usize {
    let base = dataset_depth(dataset_path);

    list_output
        .lines()
        .map(str::trim)
        .filter(|line| *line == dataset_path || is_descendant_path(dataset_path, line))
        .map(|line| dataset_depth(line).saturating_sub(base))
        .max()
        .unwrap_or(0)
}

/// Reject a move whose *subtree* would not survive the hierarchy cap.
///
/// [`validate_dataset_depth`] only sees the dataset being moved; a project carrying
/// two partitions lands one level deeper than itself, so a project moved under
/// another project would put its partitions at depth 4 with the project itself
/// still legally at 3.
fn validate_moved_subtree_depth(new_path: &str, height: usize) -> Result<()> {
    let deepest = dataset_depth(new_path) + height;
    if deepest > MAX_DATASET_DEPTH {
        return Err(AppError::Io(format!(
            "Moving to '{new_path}' would put nested datasets {deepest} levels below the pool \
             (limit {MAX_DATASET_DEPTH}) - the hierarchy is group/project/partition."
        )));
    }
    Ok(())
}

/// Re-parent a dataset: same leaf name, new place in the hierarchy.
///
/// This is `rename_dataset`'s sibling - one `zfs rename`, which carries the whole
/// subtree with it - so it keeps the same policy: unmounted only, and the caller
/// follows up with `update_project_path` to cascade pins, icons, recents and saved
/// mount state onto the new paths.
#[tauri::command]
pub async fn move_dataset(dataset_path: String, new_parent_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Everything decidable from the two paths, before anything is spawned
    let new_path = moved_dataset_path(&dataset_path, &new_parent_path)?;

    // `zfs rename` would refuse this too, in its own words and after the sudo
    // prompt. Pre-checking keeps the message ours ("that name is taken here")
    // rather than a raw "cannot rename ... dataset already exists".
    if dataset_exists(&new_path) {
        return Err(AppError::Io(format!(
            "{new_parent_path} already contains a dataset named '{}'",
            new_path.rsplit('/').next().unwrap_or(&new_path)
        )));
    }

    // The subtree moves as one, so the deepest descendant is what has to fit under
    // the cap - and only ZFS knows how deep it goes.
    let listing = run_zfs_command(&["list", "-H", "-o", "name", "-r", &dataset_path])?;
    validate_moved_subtree_depth(&new_path, subtree_height(&dataset_path, &listing))?;

    // Same policy as a rename: the mountpoint moves with the dataset, and macOS
    // does not take kindly to a volume being pulled out from under an open file.
    let mounted = run_zfs_command(&["get", "-H", "-o", "value", "mounted", &dataset_path])?;
    if mounted.trim().eq_ignore_ascii_case("yes") {
        return Err(AppError::Io(format!(
            "{dataset_path} must be unmounted before it can be moved"
        )));
    }

    let password = get_password()?;

    run_sudo_command(&password, ZFS_BIN, &["rename", &dataset_path, &new_path])?;

    Ok(())
}

#[tauri::command]
pub fn get_dataset_info(dataset_path: String) -> Result<Dataset> {
    // Validate input
    validate_dataset_path(&dataset_path)?;

    let output = run_zfs_command(&[
        "list",
        "-H",
        "-p",
        "-o",
        "name,used,avail,mountpoint",
        &dataset_path,
    ])?;

    let line = output.lines().next().ok_or_else(|| {
        AppError::DatasetNotFound(dataset_path.clone())
    })?;

    let parts: Vec<&str> = line.split('\t').collect();
    let full_path = parts.first().unwrap_or(&"").to_string();
    let name = full_path.rsplit('/').next().unwrap_or(&full_path).to_string();

    Ok(Dataset {
        name,
        full_path,
        mountpoint: parts.get(3).unwrap_or(&"").to_string(),
        used: parse_size(parts.get(1).unwrap_or(&"0")),
        available: parse_size(parts.get(2).unwrap_or(&"0")),
    })
}

#[tauri::command]
pub async fn mount_dataset(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate input
    validate_dataset_path(&dataset_path)?;

    let password = get_password()?;

    run_sudo_command(
        &password,
        ZFS_BIN,
        &["mount", &dataset_path],
    )?;

    apply_hygiene_after_mount(&password, &dataset_path, false);

    Ok(())
}

/// Re-apply volume hygiene to whatever just came up.
///
/// The mountpoints are read back from ZFS rather than assumed: a mount can be a no-op
/// (already mounted) or partial (some children failed), and only what is actually
/// mounted can be written to. Failures are logged, never propagated - the mount itself
/// succeeded.
fn apply_hygiene_after_mount(password: &str, dataset_path: &str, recursive: bool) {
    use crate::commands::hygiene;

    match MountTable::load_for(dataset_path, recursive).map(|t| t.mounted_mountpoints()) {
        Ok(mountpoints) => hygiene::ensure_hygiene_best_effort(password, &mountpoints),
        Err(e) => warn!("Could not list mountpoints of {dataset_path} for hygiene: {e}"),
    }
}

#[tauri::command]
pub async fn unmount_dataset(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate input
    validate_dataset_path(&dataset_path)?;

    let password = get_password()?;

    run_sudo_command(
        &password,
        ZFS_BIN,
        &["unmount", &dataset_path],
    )?;

    Ok(())
}

/// Mount a dataset and everything below it.
#[tauri::command]
pub async fn mount_recursive(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate input
    validate_dataset_path(&dataset_path)?;

    let password = get_password()?;

    // Mount all datasets under this one
    let output = run_zfs_command(&["list", "-H", "-r", "-o", "name", &dataset_path])?;

    let mut failed_datasets: Vec<String> = Vec::new();
    for line in output.lines() {
        let dataset = line.trim();
        if !dataset.is_empty() {
            if let Err(e) = run_sudo_command(
                &password,
                ZFS_BIN,
                &["mount", dataset],
            ) {
                // Log the error but continue with other datasets
                warn!("Failed to mount {dataset}: {e}");
                failed_datasets.push(dataset.to_string());
            }
        }
    }

    // One hygiene pass over everything that ended up mounted, rather than one per
    // dataset: five sudo processes for the whole subtree instead of five per dataset
    apply_hygiene_after_mount(&password, &dataset_path, true);

    // Report partial failures
    if !failed_datasets.is_empty() {
        return Err(AppError::ZfsCommand(format!(
            "Failed to mount {} dataset(s): {}",
            failed_datasets.len(),
            failed_datasets.join(", ")
        )));
    }

    Ok(())
}

/// Unmount a dataset and everything below it.
#[tauri::command]
pub async fn unmount_recursive(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate input
    validate_dataset_path(&dataset_path)?;

    let password = get_password()?;

    // Unmount all datasets under this one (in reverse order - children first)
    let output = run_zfs_command(&["list", "-H", "-r", "-o", "name", &dataset_path])?;

    let datasets: Vec<&str> = output.lines().collect();
    let mut failed_datasets: Vec<String> = Vec::new();
    for dataset in datasets.iter().rev() {
        let dataset = dataset.trim();
        if !dataset.is_empty() {
            if let Err(e) = run_sudo_command(
                &password,
                ZFS_BIN,
                &["unmount", dataset],
            ) {
                // Log the error but continue with other datasets
                warn!("Failed to unmount {dataset}: {e}");
                failed_datasets.push(dataset.to_string());
            }
        }
    }

    // Report partial failures
    if !failed_datasets.is_empty() {
        return Err(AppError::ZfsCommand(format!(
            "Failed to unmount {} dataset(s): {}",
            failed_datasets.len(),
            failed_datasets.join(", ")
        )));
    }

    Ok(())
}

// The `(pool, project)` recursive commands below are thin wrappers kept so the
// existing frontend keeps working; they go away once it moves to the path-generic
// commands above.

#[tauri::command]
pub async fn reapply_permissions(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // One vetted mountpoint, through the same table every other privileged command
    // uses (which validates `dataset_path` as a side effect)
    let mountpoint = MountTable::load_for(&dataset_path, false)?
        .usable_mountpoints()
        .into_iter()
        .next()
        .ok_or_else(|| AppError::ZfsCommand("Dataset has no usable mountpoint".to_string()))?;

    let password = get_password()?;

    // Set permissions to 777 (rwx for all users)
    // This is intentional for Avid/media workflows where multiple users and applications
    // need full read/write access to project files. ZFS datasets are typically mounted
    // with root ownership, so this ensures the current user can access the content.
    run_sudo_command(&password, crate::bins::CHMOD_BIN, &["777", &mountpoint])?;

    Ok(())
}

/// Reapply permissions to a dataset and everything below it.
#[tauri::command]
pub async fn reapply_permissions_recursive(dataset_path: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate input
    validate_dataset_path(&dataset_path)?;

    let password = get_password()?;

    // Every vetted mountpoint under this dataset, from the one `zfs list` parser
    let mountpoints = MountTable::load_for(&dataset_path, true)?.usable_mountpoints();

    // Set permissions to 777 (rwx for all users) on each dataset
    // This is intentional for Avid/media workflows where multiple users and applications
    // need full read/write access to project files. ZFS datasets are typically mounted
    // with root ownership, so this ensures the current user can access the content.
    let mut failed_paths: Vec<String> = Vec::new();
    for mountpoint in &mountpoints {
        if let Err(e) = run_sudo_command(&password, crate::bins::CHMOD_BIN, &["777", mountpoint]) {
            warn!("Failed to set permissions on {mountpoint}: {e}");
            failed_paths.push(mountpoint.clone());
        }
    }

    // Report partial failures
    if !failed_paths.is_empty() {
        return Err(AppError::ZfsCommand(format!(
            "Failed to set permissions on {} path(s): {}",
            failed_paths.len(),
            failed_paths.join(", ")
        )));
    }

    Ok(())
}

#[tauri::command]
pub fn is_dataset_mounted(dataset_path: String) -> Result<bool> {
    // Validate input
    validate_dataset_path(&dataset_path)?;

    let output = run_zfs_command(&["get", "-H", "-o", "value", "mounted", &dataset_path])?;
    Ok(output.trim().to_lowercase() == "yes")
}

/// Resolve the on-disk mountpoints belonging to a project (the project itself plus
/// all of its partitions).
///
/// Mountpoints are derived from ZFS rather than accepted from the frontend so that
/// privileged operations (icon files written with `sudo`) can never be pointed at an
/// arbitrary path.
pub fn get_project_mountpoints(project_path: &str) -> Result<Vec<String>> {
    // `MountTable` is the single parser of `zfs list` and the single vetter of a
    // mountpoint bound for a privileged command. It is strictly stricter than the
    // hand-rolled filter this replaced (which let `/` and `..` through), and it
    // validates `project_path` on the way in.
    Ok(MountTable::load_for(project_path, true)?.usable_mountpoints())
}

// Pool import commands for auto-import on boot

/// Check if a pool is currently imported (available)
#[tauri::command]
pub fn is_pool_imported(pool: String) -> Result<bool> {
    validate_pool_name(&pool)?;

    let output = std::process::Command::new(ZPOOL_BIN)
        .args(["list", "-H", "-o", "name", &pool])
        .output()
        .map_err(|e| AppError::ZfsCommand(e.to_string()))?;

    Ok(output.status.success())
}

/// List pools that are available for import (not currently imported)
#[tauri::command]
pub fn list_importable_pools() -> Result<Vec<String>> {
    use crate::commands::keychain::get_password;

    let password = get_password()?;

    // Run zpool import to list importable pools
    // The output format is:
    //   pool: <poolname>
    //     id: <id>
    //     state: <state>
    //     ...
    let output = run_sudo_command(&password, ZPOOL_BIN, &["import"])?;

    let mut pools = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("pool:") {
            if let Some(pool_name) = trimmed.strip_prefix("pool:") {
                let name = pool_name.trim().to_string();
                if !name.is_empty() {
                    pools.push(name);
                }
            }
        }
    }

    Ok(pools)
}

/// Import a ZFS pool
#[tauri::command]
pub async fn import_pool(pool: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    validate_pool_name(&pool)?;

    let password = get_password()?;

    // Import the pool
    // -N: Don't mount any filesystems (we'll mount them manually based on saved state)
    // Note: no -f (force) - force-importing a pool that another system may still have
    // active risks pool corruption, so a stale hostid must be resolved by the user.
    run_sudo_command(&password, ZPOOL_BIN, &["import", "-N", &pool])?;

    Ok(())
}

/// Export a ZFS pool (unmounts all datasets first)
#[tauri::command]
pub async fn export_pool(pool: String) -> Result<()> {
    use crate::commands::keychain::get_password;

    validate_pool_name(&pool)?;

    let password = get_password()?;

    // Export the pool (this unmounts all filesystems)
    run_sudo_command(&password, ZPOOL_BIN, &["export", &pool])?;

    Ok(())
}

// ==================== Unit Tests ====================

#[cfg(test)]
mod tests {
    use super::*;

    // ==================== Input Validation Tests ====================

    #[test]
    fn test_validate_pool_name_valid() {
        assert!(validate_pool_name("tank").is_ok());
        assert!(validate_pool_name("my_pool").is_ok());
        assert!(validate_pool_name("pool-1").is_ok());
        assert!(validate_pool_name("pool.backup").is_ok());
        assert!(validate_pool_name("Pool123").is_ok());
    }

    #[test]
    fn test_validate_pool_name_empty() {
        let result = validate_pool_name("");
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("empty"));
    }

    #[test]
    fn test_validate_pool_name_starts_with_hyphen() {
        let result = validate_pool_name("-pool");
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("hyphen"));
    }

    #[test]
    fn test_validate_pool_name_invalid_chars() {
        // Test shell metacharacters are rejected (command injection prevention)
        assert!(validate_pool_name("pool;rm").is_err());
        assert!(validate_pool_name("pool&").is_err());
        assert!(validate_pool_name("pool|cat").is_err());
        assert!(validate_pool_name("pool$HOME").is_err());
        assert!(validate_pool_name("pool`id`").is_err());
        assert!(validate_pool_name("pool\\n").is_err());
        assert!(validate_pool_name("pool'test").is_err());
        assert!(validate_pool_name("pool\"test").is_err());
        assert!(validate_pool_name("pool<>").is_err());
    }

    #[test]
    fn test_validate_pool_name_path_traversal() {
        // Pool names can't contain '/', so this is rejected for invalid chars
        // The ".." check is more relevant for dataset paths
        let result = validate_pool_name("pool/../etc");
        assert!(result.is_err());
        // Just verify it's rejected (the specific error varies based on which check fails first)
    }

    #[test]
    fn test_validate_dataset_name_path_traversal() {
        // Direct test of ".." detection in dataset names
        let result = validate_dataset_name("pool..backup");
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains(".."));
    }

    #[test]
    fn test_validate_pool_name_null_byte() {
        let result = validate_pool_name("pool\0name");
        assert!(result.is_err());
    }

    #[test]
    fn test_validate_pool_name_too_long() {
        let long_name = "a".repeat(256);
        let result = validate_pool_name(&long_name);
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("too long"));
    }

    #[test]
    fn test_validate_pool_name_max_length() {
        let max_name = "a".repeat(255);
        assert!(validate_pool_name(&max_name).is_ok());
    }

    // ==================== Size Parsing Tests ====================

    #[test]
    fn test_parse_size_bytes() {
        assert_eq!(parse_size("1024"), 1024);
        assert_eq!(parse_size("0"), 0);
        assert_eq!(parse_size("999"), 999);
    }

    #[test]
    fn test_parse_size_kilobytes() {
        assert_eq!(parse_size("1K"), 1024);
        assert_eq!(parse_size("2.5K"), 2560);
        assert_eq!(parse_size("100K"), 102400);
    }

    #[test]
    fn test_parse_size_megabytes() {
        assert_eq!(parse_size("1M"), 1024 * 1024);
        assert_eq!(parse_size("512M"), 512 * 1024 * 1024);
    }

    #[test]
    fn test_parse_size_gigabytes() {
        assert_eq!(parse_size("1G"), 1024 * 1024 * 1024);
        assert_eq!(parse_size("2G"), 2 * 1024 * 1024 * 1024);
    }

    #[test]
    fn test_parse_size_terabytes() {
        assert_eq!(parse_size("1T"), 1024u64 * 1024 * 1024 * 1024);
    }

    #[test]
    fn test_parse_size_petabytes() {
        assert_eq!(parse_size("1P"), 1024u64 * 1024 * 1024 * 1024 * 1024);
    }

    #[test]
    fn test_parse_size_dash() {
        assert_eq!(parse_size("-"), 0);
    }

    #[test]
    fn test_parse_size_empty() {
        assert_eq!(parse_size(""), 0);
    }

    #[test]
    fn test_parse_size_whitespace() {
        assert_eq!(parse_size("  1G  "), 1024 * 1024 * 1024);
    }

    #[test]
    fn test_parse_size_exact_bytes() {
        // `-p` output is an exact byte count and must survive parsing without
        // float rounding (f64 loses precision above 2^53)
        assert_eq!(parse_size("1099511627776"), 1024u64 * 1024 * 1024 * 1024);
        assert_eq!(parse_size("9007199254740993"), 9007199254740993);
        assert_eq!(parse_size("18014398509481985"), 18014398509481985);
    }

    #[test]
    fn test_parse_size_decimal() {
        assert_eq!(parse_size("1.5G"), (1.5 * 1024.0 * 1024.0 * 1024.0) as u64);
    }

    // ==================== Transient Error Detection Tests ====================

    #[test]
    fn test_is_transient_error_busy() {
        assert!(is_transient_error("device busy"));
        assert!(is_transient_error("dataset is busy"));
        assert!(is_transient_error("Resource temporarily unavailable"));
        assert!(is_transient_error("temporarily unavailable"));
        assert!(is_transient_error("try again later"));
    }

    #[test]
    fn test_is_transient_error_permanent() {
        assert!(!is_transient_error("dataset does not exist"));
        assert!(!is_transient_error("permission denied"));
        assert!(!is_transient_error("invalid argument"));
        assert!(!is_transient_error(""));
    }

    // ==================== ZFS Binary Path Tests ====================

    #[test]
    fn test_zfs_binary_paths_defined() {
        assert!(!ZFS_BIN.is_empty());
        assert!(!ZPOOL_BIN.is_empty());
    }

    #[test]
    fn test_zfs_binary_paths_absolute() {
        assert!(ZFS_BIN.starts_with('/'));
        assert!(ZPOOL_BIN.starts_with('/'));
    }

    // ==================== Dataset Path Validation Tests ====================

    #[test]
    fn test_validate_dataset_path_valid() {
        assert!(validate_dataset_path("tank/project").is_ok());
        assert!(validate_dataset_path("pool/proj/part").is_ok());
        assert!(validate_dataset_path("my_pool/my_project").is_ok());
    }

    #[test]
    fn test_validate_dataset_path_empty() {
        assert!(validate_dataset_path("").is_err());
    }

    #[test]
    fn test_validate_dataset_path_empty_component() {
        assert!(validate_dataset_path("tank//project").is_err());
        assert!(validate_dataset_path("/tank/project").is_err());
        assert!(validate_dataset_path("tank/project/").is_err());
    }

    #[test]
    fn test_validate_dataset_path_total_length() {
        // Each component is fine on its own, but the whole path is over the limit
        let deep = format!("tank/{}/{}", "a".repeat(200), "b".repeat(60));
        assert!(deep.len() > 255);
        let result = validate_dataset_path(&deep);
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("too long"));

        // Exactly at the limit is still accepted
        let max_path = format!("tank/{}", "a".repeat(250));
        assert_eq!(max_path.len(), 255);
        assert!(validate_dataset_path(&max_path).is_ok());
    }

    /// Regression: `rename_dataset` validated the old path and the new *name*, and
    /// never the two put together - so a legal parent plus a legal name could hand
    /// `zfs rename` a path over the 255-byte cap, after spending the sudo prompt.
    #[test]
    fn test_renamed_dataset_path_validates_the_combined_path() {
        assert_eq!(
            renamed_dataset_path("tank/2026/TCOTS", "TCOTS_FINAL").unwrap(),
            "tank/2026/TCOTS_FINAL"
        );

        // Parent is 240 bytes of legal path, the new name is 60 more
        let long_parent = format!("tank/{}", "a".repeat(235));
        let dataset = format!("{long_parent}/old");
        assert!(validate_dataset_path(&dataset).is_ok());
        let new_name = "b".repeat(60);
        assert!(validate_dataset_name(&new_name).is_ok());

        let result = renamed_dataset_path(&dataset, &new_name);
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("too long"));

        // A pool root has no parent to rename inside of
        assert!(renamed_dataset_path("tank", "other").is_err());
        assert!(renamed_dataset_path("tank/PROJECT", "../escape").is_err());
    }

    // ==================== Re-parenting (Move) Tests ====================

    #[test]
    fn test_moved_dataset_path_reparents_keeping_the_leaf_name() {
        // A project moved between two year groups
        assert_eq!(
            moved_dataset_path("tank/2025/TCOTS", "tank/2026").unwrap(),
            "tank/2026/TCOTS"
        );
        // A partition promoted to a root-level global partition - legal: a
        // dataset straight on the pool IS a global partition (see `deriveNodeRole`)
        assert_eq!(
            moved_dataset_path("tank/2026/TCOTS/SFX", "tank").unwrap(),
            "tank/SFX"
        );
        // ...and a global partition demoted into a project
        assert_eq!(
            moved_dataset_path("tank/SFX", "tank/2026/TCOTS").unwrap(),
            "tank/2026/TCOTS/SFX"
        );
    }

    #[test]
    fn test_moved_dataset_path_rejects_its_own_subtree() {
        // Into itself
        let err = moved_dataset_path("tank/2026/TCOTS", "tank/2026/TCOTS")
            .expect_err("a dataset cannot be its own parent");
        assert!(err.to_string().contains("itself"), "got: {err}");

        // Into one of its own children
        let err = moved_dataset_path("tank/2026", "tank/2026/TCOTS")
            .expect_err("a dataset cannot be moved below itself");
        assert!(err.to_string().contains("itself"), "got: {err}");

        // ...and deeper still
        assert!(moved_dataset_path("tank/2026", "tank/2026/TCOTS/TCOTS_media").is_err());

        // A prefix sibling is NOT the subtree: this one is a legal move
        assert_eq!(
            moved_dataset_path("tank/HEATED_RIVALRY", "tank/HEATED_RIVALRY_OLD").unwrap(),
            "tank/HEATED_RIVALRY_OLD/HEATED_RIVALRY"
        );
    }

    #[test]
    fn test_moved_dataset_path_rejects_the_parent_it_is_already_in() {
        let err = moved_dataset_path("tank/2026/TCOTS", "tank/2026")
            .expect_err("moving a dataset where it already is is not a move");
        let message = err.to_string();
        assert!(message.contains("already in"), "got: {message}");
        assert!(message.contains("TCOTS"), "message should name it, got: {message}");

        // The pool root has no parent to move out of
        assert!(moved_dataset_path("tank", "tank/2026").is_err());
    }

    #[test]
    fn test_moved_dataset_path_rejects_a_destination_past_the_floor() {
        // The dataset itself would land at depth 4 - no subtree needed to see it
        assert!(moved_dataset_path("tank/SFX", "tank/2026/TCOTS/TCOTS_media").is_err());
    }

    #[test]
    fn test_moved_dataset_path_validates_the_combined_path() {
        // Both halves are legal on their own; together they blow the 255-byte cap
        let long_parent = format!("tank/{}", "a".repeat(240));
        assert!(validate_dataset_path(&long_parent).is_ok());
        let dataset = format!("tank/{}", "b".repeat(60));
        assert!(validate_dataset_path(&dataset).is_ok());

        let result = moved_dataset_path(&dataset, &long_parent);
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("too long"));

        // And an injection attempt in either half is refused
        assert!(moved_dataset_path("tank/SFX", "tank/../etc").is_err());
        assert!(moved_dataset_path("tank/SFX;rm -rf /", "tank/2026").is_err());
    }

    #[test]
    fn test_subtree_height_reads_the_deepest_descendant() {
        // `zfs list -H -o name -r tank/2026/TCOTS`
        let listing = "\
tank/2026/TCOTS
tank/2026/TCOTS/TCOTS_media
tank/2026/TCOTS/TCOTS_render
";
        assert_eq!(subtree_height("tank/2026/TCOTS", listing), 1);

        // A childless dataset lists only itself
        assert_eq!(subtree_height("tank/SFX", "tank/SFX\n"), 0);

        // Two levels below
        let deep = "\
tank/2026
tank/2026/TCOTS
tank/2026/TCOTS/TCOTS_media
";
        assert_eq!(subtree_height("tank/2026", deep), 2);

        // Blank lines and an empty listing are not a crash
        assert_eq!(subtree_height("tank/SFX", "\n\n"), 0);
        assert_eq!(subtree_height("tank/SFX", ""), 0);
    }

    #[test]
    fn test_subtree_height_ignores_a_prefix_sibling() {
        // `tank/HR_OLD` is not below `tank/HR` - counting it would invent a level
        let listing = "\
tank/HR
tank/HR_OLD/deep/deeper
";
        assert_eq!(subtree_height("tank/HR", listing), 0);
    }

    #[test]
    fn test_validate_moved_subtree_depth_keeps_the_descendants_legal() {
        // A project with partitions (height 1) into a year group: partitions land
        // at depth 3, which is the floor and therefore fine
        assert!(validate_moved_subtree_depth("tank/2026/TCOTS", 1).is_ok());

        // The same project under another project: it fits at 3, its partitions do not
        let err = validate_moved_subtree_depth("tank/2026/OTHER/TCOTS", 1)
            .expect_err("the subtree must survive the move, not just the dataset");
        let message = err.to_string();
        assert!(message.contains("nested datasets"), "got: {message}");
        assert!(message.contains("group/project/partition"), "got: {message}");
        assert!(message.contains("tank/2026/OTHER/TCOTS"), "got: {message}");

        // A childless dataset only has to fit itself
        assert!(validate_moved_subtree_depth("tank/2026/OTHER/SFX", 0).is_ok());

        // A whole year group (height 2) is only ever legal straight on the pool
        assert!(validate_moved_subtree_depth("tank/2026", 2).is_ok());
        assert!(validate_moved_subtree_depth("tank/OTHER/2026", 2).is_err());
    }

    // ==================== Dataset Tree Tests ====================

    /// `zfs list -H -p -r -o name,used,avail,mountpoint,mounted tank` for a pool that
    /// mixes year groups, deep partitions and root-level global partitions.
    const TREE_OUTPUT: &str = "\
tank\t1000\t500\t/Volumes/tank\tyes
tank/2025\t800\t500\t/Volumes/tank/2025\tyes
tank/2025/HEATED_RIVALRY\t600\t500\t/Volumes/tank/2025/HEATED_RIVALRY\tyes
tank/2025/HEATED_RIVALRY/HR_avid\t200\t500\t/Volumes/tank/2025/HEATED_RIVALRY/HR_avid\tno
tank/2025/HEATED_RIVALRY/HR_media\t400\t500\t/Volumes/tank/2025/HEATED_RIVALRY/HR_media\tyes
tank/2025/HEATED_RIVALRY/HR_media/dailies\t100\t500\t/Volumes/tank/2025/HEATED_RIVALRY/HR_media/dailies\tyes
tank/2026\t100\t500\t/Volumes/tank/2026\tyes
tank/2026/TCOTS\t50\t500\t/Volumes/tank/2026/TCOTS\tyes
tank/SFX\t60\t500\t/Volumes/tank/SFX\tyes
tank/TRANSFERT\t10\t500\t-\tno
";

    fn child<'a>(node: &'a DatasetNode, name: &str) -> &'a DatasetNode {
        node.children
            .iter()
            .find(|c| c.name == name)
            .unwrap_or_else(|| panic!("{} has no child {name}", node.full_path))
    }

    #[test]
    fn test_build_dataset_tree_root() {
        let tree = build_dataset_tree("tank", TREE_OUTPUT).unwrap();

        assert_eq!(tree.name, "tank");
        assert_eq!(tree.full_path, "tank");
        assert_eq!(tree.mountpoint, "/Volumes/tank");
        assert_eq!(tree.used, 1000);
        assert_eq!(tree.available, 500);
        assert!(tree.mounted);

        // Year groups and root-level global partitions live side by side
        let names: Vec<&str> = tree.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["2025", "2026", "SFX", "TRANSFERT"]);
    }

    #[test]
    fn test_build_dataset_tree_nests_year_groups_and_deep_partitions() {
        let tree = build_dataset_tree("tank", TREE_OUTPUT).unwrap();

        let project = child(child(&tree, "2025"), "HEATED_RIVALRY");
        assert_eq!(project.full_path, "tank/2025/HEATED_RIVALRY");

        let names: Vec<&str> = project.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["HR_avid", "HR_media"]);

        // Partitions can themselves have children - depth is not capped
        let dailies = child(child(project, "HR_media"), "dailies");
        assert_eq!(dailies.full_path, "tank/2025/HEATED_RIVALRY/HR_media/dailies");
        assert!(dailies.children.is_empty());
    }

    #[test]
    fn test_build_dataset_tree_root_level_leaves() {
        let tree = build_dataset_tree("tank", TREE_OUTPUT).unwrap();

        let sfx = child(&tree, "SFX");
        assert!(sfx.children.is_empty());
        assert_eq!(sfx.used, 60);
        assert!(sfx.mounted);

        // An unmounted dataset reports no mountpoint
        let transfert = child(&tree, "TRANSFERT");
        assert!(!transfert.mounted);
        assert_eq!(transfert.mountpoint, "-");
    }

    #[test]
    fn test_build_dataset_tree_flat_two_level_pool() {
        // The pre-hierarchy layout must still build identically
        let output = "\
tank\t1000\t500\t/Volumes/tank\tyes
tank/PROJECT\t600\t500\t/Volumes/tank/PROJECT\tyes
tank/PROJECT/MEDIA\t400\t500\t/Volumes/tank/PROJECT/MEDIA\tyes
";
        let tree = build_dataset_tree("tank", output).unwrap();

        assert_eq!(tree.children.len(), 1);
        let project = child(&tree, "PROJECT");
        assert_eq!(project.children.len(), 1);
        assert_eq!(child(project, "MEDIA").full_path, "tank/PROJECT/MEDIA");
    }

    #[test]
    fn test_build_dataset_tree_sibling_sorting_between_parent_and_children() {
        // A plain string sort puts `tank/2025-old` between `tank/2025` and its
        // children ('-' < '/'), which would close the 2025 subtree too early
        let output = "\
tank\t1000\t500\t/Volumes/tank\tyes
tank/2025\t800\t500\t/Volumes/tank/2025\tyes
tank/2025-old\t10\t500\t/Volumes/tank/2025-old\tyes
tank/2025/PROJECT\t600\t500\t/Volumes/tank/2025/PROJECT\tyes
";
        let tree = build_dataset_tree("tank", output).unwrap();

        let names: Vec<&str> = tree.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["2025", "2025-old"]);
        assert_eq!(child(&tree, "2025").children.len(), 1);
        assert!(child(&tree, "2025-old").children.is_empty());
    }

    #[test]
    fn test_build_dataset_tree_prefix_sibling_is_not_a_child() {
        let output = "\
tank\t1000\t500\t/Volumes/tank\tyes
tank/HEATED_RIVALRY\t600\t500\t/Volumes/tank/HEATED_RIVALRY\tyes
tank/HEATED_RIVALRY_OLD\t100\t500\t/Volumes/tank/HEATED_RIVALRY_OLD\tyes
";
        let tree = build_dataset_tree("tank", output).unwrap();

        assert_eq!(tree.children.len(), 2);
        assert!(child(&tree, "HEATED_RIVALRY").children.is_empty());
    }

    #[test]
    fn test_build_dataset_tree_ignores_other_pools() {
        let output = "\
tank\t1000\t500\t/Volumes/tank\tyes
tankard\t1000\t500\t/Volumes/tankard\tyes
tankard/PROJECT\t10\t500\t/Volumes/tankard/PROJECT\tyes
tank/PROJECT\t600\t500\t/Volumes/tank/PROJECT\tyes
";
        let tree = build_dataset_tree("tank", output).unwrap();

        let names: Vec<&str> = tree.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["PROJECT"]);
    }

    #[test]
    fn test_build_dataset_tree_skips_blank_lines() {
        let output = "tank\t1000\t500\t/Volumes/tank\tyes\n\ntank/SFX\t60\t500\t/Volumes/tank/SFX\tyes\n";
        let tree = build_dataset_tree("tank", output).unwrap();
        assert_eq!(tree.children.len(), 1);
    }

    #[test]
    fn test_build_dataset_tree_empty_output() {
        assert!(build_dataset_tree("tank", "").is_err());
    }

    #[test]
    fn test_build_dataset_tree_missing_pool_row() {
        // Descendants without the pool row itself is not a usable tree
        let output = "tank/PROJECT\t600\t500\t/Volumes/tank/PROJECT\tyes\n";
        assert!(build_dataset_tree("tank", output).is_err());
    }

    #[test]
    fn test_build_dataset_tree_orphan_attaches_to_nearest_ancestor() {
        // The intermediate `tank/2025` row is missing - the dataset must still show up
        let output = "\
tank\t1000\t500\t/Volumes/tank\tyes
tank/2025/PROJECT\t600\t500\t/Volumes/tank/2025/PROJECT\tyes
";
        let tree = build_dataset_tree("tank", output).unwrap();

        assert_eq!(tree.children.len(), 1);
        assert_eq!(tree.children[0].full_path, "tank/2025/PROJECT");
    }

    #[test]
    fn test_dataset_depth() {
        assert_eq!(dataset_depth("tank"), 0);
        assert_eq!(dataset_depth("tank/SFX"), 1);
        assert_eq!(dataset_depth("tank/2026/TCOTS"), 2);
        assert_eq!(dataset_depth("tank/2026/TCOTS/TCOTS_render"), 3);
        // A stray trailing slash must not invent a level
        assert_eq!(dataset_depth("tank/2026/"), 1);
    }

    /// Drift alarm for a constant that exists twice.
    ///
    /// `MAX_DATASET_DEPTH` is mirrored in `src/lib/types.ts`, where the frontend uses
    /// it to decide whether a node may hold children (`canHoldDatasets`). There is a
    /// matching test on that side pinning the same literal. Shipping a capability
    /// payload just to carry one integer is not worth it, but the two silently
    /// disagreeing is: the UI would offer a "New partition" button on something this
    /// command then refuses to create.
    #[test]
    fn test_max_dataset_depth_matches_the_frontend() {
        assert_eq!(
            MAX_DATASET_DEPTH, 3,
            "MAX_DATASET_DEPTH is mirrored in src/lib/types.ts - change both or neither"
        );
    }

    /// Every dataset this app creates is born `canmount=noauto`: an import or a reboot
    /// must yield `/Volumes/<pool>` and nothing else.
    #[test]
    fn test_create_dataset_never_asks_for_a_dataset_that_mounts_itself() {
        assert_eq!(
            create_dataset_args("tank/2026/TCOTS"),
            vec!["create", "-o", "canmount=noauto", "tank/2026/TCOTS"]
        );

        // `-p` is deliberately absent: an intermediate parent created by `-p` does not
        // inherit `-o`, and would come back on its own at the next boot
        assert!(!create_dataset_args("tank/2026/TCOTS").iter().any(|arg| arg == "-p"));
    }

    #[test]
    fn test_validate_dataset_depth_allows_the_whole_hierarchy() {
        assert!(validate_dataset_depth("tank").is_ok());
        assert!(validate_dataset_depth("tank/SFX").is_ok());
        assert!(validate_dataset_depth("tank/2026").is_ok());
        assert!(validate_dataset_depth("tank/2026/TCOTS").is_ok());
        assert!(validate_dataset_depth("tank/2026/TCOTS/TCOTS_render").is_ok());
    }

    #[test]
    fn test_validate_dataset_depth_rejects_a_dataset_inside_a_partition() {
        let err = validate_dataset_depth("tank/2026/TCOTS/TCOTS_render/dailies")
            .expect_err("a fourth level must be refused");
        let message = err.to_string();

        assert!(
            message.contains("Partitions cannot contain nested datasets"),
            "message should explain the rule, got: {message}"
        );
        assert!(
            message.contains("group/project/partition"),
            "message should name the hierarchy, got: {message}"
        );
        assert!(
            message.contains("tank/2026/TCOTS/TCOTS_render/dailies"),
            "message should name the offending path, got: {message}"
        );

        // And anything deeper still
        assert!(validate_dataset_depth("tank/a/b/c/d/e").is_err());
    }

    #[test]
    fn test_is_descendant_path() {
        assert!(is_descendant_path("tank", "tank/2025"));
        assert!(is_descendant_path("tank/2025", "tank/2025/PROJECT/MEDIA"));
        assert!(!is_descendant_path("tank", "tank"));
        assert!(!is_descendant_path("tank", "tankard/PROJECT"));
        assert!(!is_descendant_path("tank/HEATED_RIVALRY", "tank/HEATED_RIVALRY_OLD"));
    }

    // ==================== Integration Tests (require ZFS) ====================

    #[test]
    #[ignore] // Requires ZFS to be installed
    fn test_dataset_exists_nonexistent() {
        assert!(!dataset_exists("nonexistent_pool_12345/fake_dataset"));
    }

    #[test]
    #[ignore] // Requires ZFS pool to exist
    fn test_list_pools_returns_vec() {
        let result = list_pools();
        assert!(result.is_ok(), "list_pools should not fail on a ZFS system");
    }
}
