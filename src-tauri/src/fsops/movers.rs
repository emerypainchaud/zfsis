//! Single-file move tiers.
//!
//! Tier 0 (`rename`) is instant and same-dataset only; tier 1 clones blocks
//! (instant at any size when the pool supports block cloning); tier 2 is a chunked
//! copy with byte progress. Every tier ends with the source removed, so a failure at
//! any point leaves the source intact - the source is only unlinked once the
//! destination is verified.

use std::ffi::CString;
use std::fs;
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use log::debug;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::bins::{CP_BIN, MV_BIN, RM_BIN};
use crate::commands::zfs::run_sudo_command;
use crate::error::{AppError, Result};
use crate::fsops::probe::CloneMethod;

/// Chunk size for tier 2 copies. Large enough to keep spinning media streaming,
/// small enough that cancel latency stays under a second.
pub const COPY_CHUNK_BYTES: usize = 8 * 1024 * 1024;

/// How far `name-1`, `name-2`, ... is followed before a destination is called hopeless.
const MAX_SUFFIX: u32 = 10_000;

/// Which strategy actually moved a file. Reported per job so "instant move" claims
/// can be checked against what really happened.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Tier {
    /// Tier 0 - same dataset, `rename(2)`.
    Rename,
    /// Tier 1 - cross dataset, block clone then unlink source.
    Clone,
    /// Tier 2 - chunked copy through a `.partial` staging file.
    Copy,
}

/// What to do when the destination already exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictPolicy {
    /// Abort the file with a `Conflict` error.
    Fail,
    /// Move as `name-1.ext`, `name-2.ext`, ... and count the rename.
    #[default]
    RenameSuffix,
    /// Leave the source alone and count the skip.
    Skip,
    /// Replace the destination.
    Overwrite,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoveResult {
    pub tier: Tier,
    pub bytes: u64,
    pub dst: PathBuf,
    /// The destination was renamed to avoid a conflict.
    pub renamed: bool,
    /// `sudo` was needed to remove or rename the source.
    pub sudo_used: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MoveOutcome {
    Moved(MoveResult),
    /// Destination existed and the policy is [`ConflictPolicy::Skip`].
    Skipped,
    /// Cancel was requested before or during the move; nothing was left behind.
    Cancelled,
}

/// Called with the number of bytes written by each chunk (and once with the whole
/// file size for the instant tiers) so a job can report byte progress.
pub type ByteProgress = Arc<dyn Fn(u64) + Send + Sync>;

/// Everything a single-file move needs that is shared across a whole job.
pub struct MoveCtx {
    pub job_id: String,
    pub policy: ConflictPolicy,
    /// `None` disables tier 1 (pool has no usable block cloning).
    pub clone_method: Option<CloneMethod>,
    pub cancel: Arc<AtomicBool>,
    pub sudo: LazySudo,
    pub progress: Option<ByteProgress>,
}

impl MoveCtx {
    pub fn new(job_id: impl Into<String>, policy: ConflictPolicy, cancel: Arc<AtomicBool>) -> Self {
        Self {
            job_id: job_id.into(),
            policy,
            clone_method: None,
            cancel,
            sudo: LazySudo::new(),
            progress: None,
        }
    }

    pub fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    fn report(&self, bytes: u64) {
        if let Some(progress) = &self.progress {
            progress(bytes);
        }
    }
}

/// Keychain password fetched at most once per job, and only if a privileged
/// fallback is actually needed.
///
/// Most moves never touch it: the fallback exists for foreign-owned sources that the
/// user can read but not unlink. The copy itself is never privileged.
pub struct LazySudo {
    state: Mutex<SudoState>,
    used: AtomicBool,
}

enum SudoState {
    NotFetched,
    Unavailable,
    Ready(Zeroizing<String>),
}

impl LazySudo {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(SudoState::NotFetched),
            used: AtomicBool::new(false),
        }
    }

    /// Did any operation in this job need privileges?
    pub fn was_used(&self) -> bool {
        self.used.load(Ordering::Relaxed)
    }

    /// Take the result of an unprivileged attempt, and retry it under `sudo` only if
    /// it failed for want of permission.
    ///
    /// Every privileged fallback in the app has this shape and only this shape: try
    /// as the user, and escalate for exactly one reason. Writing it once means the
    /// *reason* is stated once - any other error, including a missing file or a
    /// cross-device rename, is a real answer and must not be retried as root.
    ///
    /// The attempt is passed as a value rather than a closure so the caller can
    /// inspect the error first (a tier-0 rename has `EEXIST` and `EXDEV` cases that
    /// mean something else entirely) and hand the leftover here.
    pub fn or_escalate<T>(
        &self,
        attempt: std::io::Result<T>,
        escalate: impl FnOnce(&Self) -> Result<T>,
    ) -> Result<T> {
        match attempt {
            Ok(value) => Ok(value),
            Err(e) if is_permission_denied(&e) => escalate(self),
            Err(e) => Err(e.into()),
        }
    }

    fn with_password<T>(&self, f: impl FnOnce(&str) -> Result<T>) -> Result<T> {
        let mut state = self
            .state
            .lock()
            .map_err(|e| AppError::Io(format!("Sudo state lock poisoned: {e}")))?;

        if matches!(*state, SudoState::NotFetched) {
            *state = match crate::commands::keychain::get_password() {
                Ok(password) => SudoState::Ready(password),
                Err(e) => {
                    debug!("No stored credentials for privileged fallback: {e}");
                    SudoState::Unavailable
                }
            };
        }

        match &*state {
            SudoState::Ready(password) => {
                self.used.store(true, Ordering::Relaxed);
                f(password)
            }
            _ => Err(AppError::CredentialsNotFound),
        }
    }

    /// `rm -f <path>` - only ever called on a *source* the user could not unlink.
    pub fn remove_file(&self, path: &Path) -> Result<()> {
        let path = path_arg(path)?;
        self.with_password(|password| {
            run_sudo_command(password, RM_BIN, &["-f", "--", &path]).map(|_| ())
        })
    }

    /// `rm -d <path>` - removes an *empty* directory. Recursive removal is
    /// deliberately not offered: delete jobs walk the tree themselves so every
    /// unlink is counted and cancellable.
    pub fn remove_dir(&self, path: &Path) -> Result<()> {
        let path = path_arg(path)?;
        self.with_password(|password| {
            run_sudo_command(password, RM_BIN, &["-d", "--", &path]).map(|_| ())
        })
    }

    /// `mv <src> <dst>` - the privileged form of a tier 0 move.
    ///
    /// `exclusive` passes `-n`, which never clobbers - but `mv -n` exits 0 having done
    /// nothing when the destination is there, so the source is what decides. `Ok(false)`
    /// means the destination was taken and nothing moved.
    pub fn rename(&self, src: &Path, dst: &Path, exclusive: bool) -> Result<bool> {
        let src_arg = path_arg(src)?;
        let dst_arg = path_arg(dst)?;
        let flag = if exclusive { "-n" } else { "-f" };
        self.with_password(|password| {
            run_sudo_command(password, MV_BIN, &[flag, "--", &src_arg, &dst_arg]).map(|_| ())
        })?;

        Ok(fs::symlink_metadata(src).is_err())
    }
}

/// The one error a privileged retry can fix.
///
/// Foreign-owned entries on a shared pool are routinely readable but not renamable or
/// unlinkable by the person browsing them; everything else `sudo` would just repeat.
pub(crate) fn is_permission_denied(e: &std::io::Error) -> bool {
    matches!(e.raw_os_error(), Some(libc::EACCES) | Some(libc::EPERM))
}

impl Default for LazySudo {
    fn default() -> Self {
        Self::new()
    }
}

fn path_arg(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_string)
        .ok_or_else(|| AppError::Io(format!("Path is not valid UTF-8: {}", path.display())))
}

/// Where one file is being placed, and on what terms.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Placement<'a> {
    pub(crate) dst: &'a Path,
    /// The name carries a conflict suffix (`plate-1.exr`).
    pub(crate) renamed: bool,
    /// The destination must be created without replacing anything already sitting
    /// there. Only [`ConflictPolicy::Overwrite`], and only on the name the caller
    /// actually asked for, clears this.
    pub(crate) exclusive: bool,
}

impl<'a> Placement<'a> {
    /// A first-choice destination that must not replace anything.
    ///
    /// `move_file` builds its own (it has a policy to honour); this is for the tests
    /// that drive a single tier directly.
    #[cfg(test)]
    pub(crate) fn new(dst: &'a Path) -> Self {
        Self {
            dst,
            renamed: false,
            exclusive: true,
        }
    }

    fn result(&self, tier: Tier, bytes: u64, sudo_used: bool) -> MoveResult {
        MoveResult {
            tier,
            bytes,
            dst: self.dst.to_path_buf(),
            renamed: self.renamed,
            sudo_used,
        }
    }
}

/// Move one file (or symlink) down the tier ladder.
///
/// `dst` is the desired final path; the conflict policy may move it aside.
///
/// A free-looking name is never a reservation - eight workers browse the same
/// destination directory at once, and the only thing that settles who gets a name is
/// the creating syscall itself. Every tier therefore creates the destination
/// exclusively and comes back here for the next suffix if it lost the race.
pub fn move_file(src: &Path, dst: &Path, ctx: &MoveCtx) -> Result<MoveOutcome> {
    if ctx.cancelled() {
        return Ok(MoveOutcome::Cancelled);
    }

    let src_meta = fs::symlink_metadata(src)?;
    if src_meta.is_dir() {
        return Err(AppError::Io(format!(
            "Directories are moved by the planner, not the mover: {}",
            src.display()
        )));
    }

    // Already exactly where it was asked to go. Renaming it aside would turn a
    // dropped-on-its-own-folder no-op into `plate-1.exr` sitting next to `plate.exr`,
    // and unlinking the "source" afterwards would delete the file outright.
    if src == dst {
        ctx.report(src_meta.len());
        return Ok(MoveOutcome::Moved(MoveResult {
            tier: Tier::Rename,
            bytes: src_meta.len(),
            dst: dst.to_path_buf(),
            renamed: false,
            sudo_used: false,
        }));
    }

    let mut from = 0u32;
    loop {
        let Some(candidate) = resolve_conflict(dst, from, ctx.policy)? else {
            return Ok(MoveOutcome::Skipped);
        };

        let placement = Placement {
            dst: &candidate.path,
            renamed: candidate.index > 0,
            exclusive: ctx.policy != ConflictPolicy::Overwrite || candidate.index > 0,
        };

        if let Some(outcome) = place_file(src, placement, &src_meta, ctx)? {
            return Ok(outcome);
        }

        // The destination was created underneath us between the look and the act.
        // Only RenameSuffix has somewhere else to go.
        match ctx.policy {
            ConflictPolicy::RenameSuffix => from = candidate.index + 1,
            ConflictPolicy::Skip => return Ok(MoveOutcome::Skipped),
            _ => {
                return Err(AppError::Conflict(format!(
                    "{} already exists",
                    candidate.path.display()
                )))
            }
        }
    }
}

/// Run the tier ladder against one candidate destination.
///
/// `Ok(None)` means the destination was taken while we worked and the caller should
/// pick another name; nothing was left behind at it.
fn place_file(
    src: &Path,
    placement: Placement,
    src_meta: &fs::Metadata,
    ctx: &MoveCtx,
) -> Result<Option<MoveOutcome>> {
    // Tier 0: an in-dataset rename is atomic and free, whatever the file size.
    match rename_path(src, placement.dst, placement.exclusive) {
        Ok(()) => {
            ctx.report(src_meta.len());
            return Ok(Some(MoveOutcome::Moved(placement.result(
                Tier::Rename,
                src_meta.len(),
                false,
            ))));
        }
        Err(e) => match e.raw_os_error() {
            // Someone else got there first
            Some(libc::EEXIST) => return Ok(None),
            // Cross-dataset - the whole point of the tiers below
            Some(libc::EXDEV) => {}
            // A foreign-owned source can be readable but not renamable by this user
            _ if is_permission_denied(&e) => {
                match ctx.sudo.rename(src, placement.dst, placement.exclusive) {
                    Ok(true) => {
                        ctx.report(src_meta.len());
                        return Ok(Some(MoveOutcome::Moved(placement.result(
                            Tier::Rename,
                            src_meta.len(),
                            true,
                        ))));
                    }
                    // `mv -n` refused to clobber: the destination is taken
                    Ok(false) => return Ok(None),
                    Err(e) => debug!("Privileged rename of {} failed: {e}", src.display()),
                }
            }
            _ => {}
        },
    }

    // A symlink has no contents to copy - recreate it and drop the original
    if src_meta.file_type().is_symlink() {
        return move_symlink(src, placement, ctx);
    }

    // Tier 1: block clone, then unlink the source. Instant at any size.
    if let Some(method) = ctx.clone_method {
        match move_via_clone(method, src, placement, src_meta, ctx) {
            Ok(outcome) => return Ok(outcome),
            Err(e) => {
                // Clones degrade silently on mismatched properties - fall to tier 2
                debug!("Clone of {} failed, falling back to copy: {e}", src.display());
            }
        }
    }

    move_via_copy(src, placement, ctx)
}

/// Tier 1 - block clone into a `.partial` staging file, verify it, then publish.
///
/// The staging name is the whole point: cloning straight onto an Overwrite
/// destination meant deleting a good file first (`clonefile` refuses to replace),
/// so a clone that then failed took the destination with it. Nothing at the
/// destination is touched until a verified clone is ready to replace it.
fn move_via_clone(
    method: CloneMethod,
    src: &Path,
    placement: Placement,
    src_meta: &fs::Metadata,
    ctx: &MoveCtx,
) -> Result<Option<MoveOutcome>> {
    let staged = partial_path(placement.dst, &ctx.job_id);
    // A crashed run can leave one behind, and `clonefile` refuses to overwrite
    let _ = fs::remove_file(&staged);

    if let Err(e) = clone_and_verify(method, src, &staged, src_meta.len()) {
        let _ = fs::remove_file(&staged);
        return Err(e);
    }

    match publish(&staged, placement) {
        Ok(true) => {}
        Ok(false) => {
            let _ = fs::remove_file(&staged);
            return Ok(None);
        }
        Err(e) => {
            let _ = fs::remove_file(&staged);
            return Err(e);
        }
    }

    let sudo_used = remove_source_file(src, ctx)?;
    ctx.report(src_meta.len());

    Ok(Some(MoveOutcome::Moved(placement.result(
        Tier::Clone,
        src_meta.len(),
        sudo_used,
    ))))
}

/// Tier 2 - chunked copy into a `.partial` staging file, then an atomic rename.
///
/// The staging name means a crash, cancel or mid-copy failure can never leave a
/// truncated file sitting at the destination path looking complete.
pub(crate) fn move_via_copy(
    src: &Path,
    placement: Placement,
    ctx: &MoveCtx,
) -> Result<Option<MoveOutcome>> {
    let src_meta = fs::symlink_metadata(src)?;
    let partial = partial_path(placement.dst, &ctx.job_id);

    let copied = match copy_chunked(src, &partial, ctx) {
        Ok(Some(copied)) => copied,
        Ok(None) => {
            let _ = fs::remove_file(&partial);
            return Ok(Some(MoveOutcome::Cancelled));
        }
        Err(e) => {
            let _ = fs::remove_file(&partial);
            return Err(e);
        }
    };

    let finish = (|| -> Result<()> {
        // Finder tags and resource forks live in xattrs; a move that drops them is
        // data loss the user only notices much later.
        if let Err(e) = replay_xattrs(src, &partial) {
            debug!("Could not replay xattrs onto {}: {e}", partial.display());
        }

        let _ = fs::set_permissions(&partial, fs::Permissions::from_mode(src_meta.mode() & 0o7777));
        preserve_times(&src_meta, &partial)?;

        let written = fs::symlink_metadata(&partial)?.len();
        if written != src_meta.len() || copied != src_meta.len() {
            return Err(AppError::Io(format!(
                "Size mismatch after copying {}: expected {} bytes, wrote {written}",
                src.display(),
                src_meta.len()
            )));
        }

        Ok(())
    })();

    if let Err(e) = finish {
        let _ = fs::remove_file(&partial);
        return Err(e);
    }

    match publish(&partial, placement) {
        Ok(true) => {}
        Ok(false) => {
            let _ = fs::remove_file(&partial);
            return Ok(None);
        }
        Err(e) => {
            let _ = fs::remove_file(&partial);
            return Err(e);
        }
    }

    let sudo_used = remove_source_file(src, ctx)?;

    Ok(Some(MoveOutcome::Moved(placement.result(
        Tier::Copy,
        src_meta.len(),
        sudo_used,
    ))))
}

fn move_symlink(src: &Path, placement: Placement, ctx: &MoveCtx) -> Result<Option<MoveOutcome>> {
    let target = fs::read_link(src)?;

    if placement.exclusive {
        // `symlink(2)` refuses to replace an existing name, which is exactly the
        // exclusive creation the conflict policy is asking for
        if let Err(e) = std::os::unix::fs::symlink(&target, placement.dst) {
            if e.raw_os_error() == Some(libc::EEXIST) {
                return Ok(None);
            }
            return Err(e.into());
        }
    } else {
        // Overwrite: stage the link and rename it over the destination, so the
        // destination is never briefly missing
        let staged = partial_path(placement.dst, &ctx.job_id);
        let _ = fs::remove_file(&staged);
        std::os::unix::fs::symlink(&target, &staged)?;
        if let Err(e) = fs::rename(&staged, placement.dst) {
            let _ = fs::remove_file(&staged);
            return Err(e.into());
        }
    }

    let sudo_used = remove_source_file(src, ctx)?;

    Ok(Some(MoveOutcome::Moved(
        placement.result(Tier::Copy, 0, sudo_used),
    )))
}

/// Put a finished staging file at its destination.
///
/// `Ok(false)` means the destination appeared underneath us and the staging file is
/// still the caller's to clean up.
fn publish(staged: &Path, placement: Placement) -> Result<bool> {
    match rename_path(staged, placement.dst, placement.exclusive) {
        Ok(()) => Ok(true),
        Err(e) if e.raw_os_error() == Some(libc::EEXIST) => Ok(false),
        Err(e) => Err(e.into()),
    }
}

/// `rename(2)`, refusing to replace an existing destination when `exclusive`.
///
/// macOS gives this atomically through `renamex_np(RENAME_EXCL)`, which is what makes
/// a name safe to hand to eight workers at once: the loser gets `EEXIST` instead of
/// silently clobbering the winner. A filesystem that does not implement the flag
/// falls back to check-then-rename, which is no worse than not trying.
pub(crate) fn rename_path(src: &Path, dst: &Path, exclusive: bool) -> std::io::Result<()> {
    if !exclusive {
        return fs::rename(src, dst);
    }

    let c_src = c_path_io(src)?;
    let c_dst = c_path_io(dst)?;
    // SAFETY: both pointers are NUL-terminated and live for the duration of the call
    let rc = unsafe { libc::renamex_np(c_src.as_ptr(), c_dst.as_ptr(), libc::RENAME_EXCL) };
    if rc == 0 {
        return Ok(());
    }

    let err = std::io::Error::last_os_error();
    if !matches!(
        err.raw_os_error(),
        Some(libc::ENOTSUP) | Some(libc::EINVAL) | Some(libc::ENOSYS)
    ) {
        return Err(err);
    }

    if fs::symlink_metadata(dst).is_ok() {
        return Err(std::io::Error::from_raw_os_error(libc::EEXIST));
    }
    fs::rename(src, dst)
}

/// `Ok(None)` means cancel was observed between chunks.
fn copy_chunked(src: &Path, partial: &Path, ctx: &MoveCtx) -> Result<Option<u64>> {
    let mut reader = fs::File::open(src)?;
    let mut writer = fs::File::create(partial)?;
    let mut buffer = vec![0u8; COPY_CHUNK_BYTES];
    let mut total: u64 = 0;

    loop {
        if ctx.cancelled() {
            return Ok(None);
        }

        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }

        writer.write_all(&buffer[..read])?;
        total += read as u64;
        ctx.report(read as u64);
    }

    writer.flush()?;
    Ok(Some(total))
}

/// Delete the source, escalating to `sudo` only on a permission error.
/// Returns whether privileges were needed.
fn remove_source_file(src: &Path, ctx: &MoveCtx) -> Result<bool> {
    ctx.sudo.or_escalate(fs::remove_file(src).map(|()| false), |sudo| {
        sudo.remove_file(src).map(|()| true)
    })
}

/// Delete a file the same way a move would, for delete jobs.
pub fn delete_file(path: &Path, ctx: &MoveCtx) -> Result<bool> {
    remove_source_file(path, ctx)
}

/// Remove an empty directory, escalating to `sudo` only on a permission error.
pub fn delete_empty_dir(path: &Path, ctx: &MoveCtx) -> Result<bool> {
    ctx.sudo.or_escalate(fs::remove_dir(path).map(|()| false), |sudo| {
        sudo.remove_dir(path).map(|()| true)
    })
}

fn partial_path(dst: &Path, job_id: &str) -> PathBuf {
    let name = dst
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    dst.with_file_name(format!("{name}.partial-{job_id}"))
}

/// A destination the mover is about to try.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Candidate {
    path: PathBuf,
    /// 0 is the requested name; 1.. are the `-1`, `-2`, ... suffixes.
    index: u32,
}

/// The next destination worth trying, at or after suffix `from`.
///
/// `Ok(None)` when the policy is [`ConflictPolicy::Skip`] and the destination exists.
/// What comes back is a candidate, not a reservation: two workers can be handed the
/// same free-looking name, which is why every tier creates it exclusively.
fn resolve_conflict(dst: &Path, from: u32, policy: ConflictPolicy) -> Result<Option<Candidate>> {
    if from == 0 {
        let Ok(existing) = fs::symlink_metadata(dst) else {
            return Ok(Some(Candidate {
                path: dst.to_path_buf(),
                index: 0,
            }));
        };

        if existing.is_dir() {
            // Replacing a directory with a file is never what the user meant
            return Err(AppError::Conflict(format!(
                "A folder already exists at {}",
                dst.display()
            )));
        }

        match policy {
            ConflictPolicy::Fail => {
                return Err(AppError::Conflict(format!(
                    "{} already exists",
                    dst.display()
                )))
            }
            ConflictPolicy::Skip => return Ok(None),
            ConflictPolicy::Overwrite => {
                return Ok(Some(Candidate {
                    path: dst.to_path_buf(),
                    index: 0,
                }))
            }
            // Fall through to the suffix search
            ConflictPolicy::RenameSuffix => {}
        }
    }

    for index in from.max(1)..MAX_SUFFIX {
        let path = suffixed_name(dst, index);
        if fs::symlink_metadata(&path).is_err() {
            return Ok(Some(Candidate { path, index }));
        }
    }

    Err(AppError::Conflict(format!(
        "Could not find a free name next to {}",
        dst.display()
    )))
}

/// `plate.exr` -> `plate-1.exr` -> `plate-2.exr` ...
///
/// Shared with the planner, which hands out the same suffixes when two planned files
/// would land on one destination path.
pub(crate) fn suffixed_name(dst: &Path, index: u32) -> PathBuf {
    let stem = dst
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();

    match dst.extension() {
        Some(ext) => dst.with_file_name(format!("{stem}-{index}.{}", ext.to_string_lossy())),
        None => dst.with_file_name(format!("{stem}-{index}")),
    }
}

/// Clone `src` onto `dst` and check the result is the size it should be.
///
/// `dst` is always a staging path the caller owns, never a real destination: a clone
/// that fails must not have cost anyone the file it was going to replace.
fn clone_and_verify(method: CloneMethod, src: &Path, dst: &Path, expected: u64) -> Result<()> {
    clone_path(method, src, dst)?;

    let cloned = fs::symlink_metadata(dst)?.len();
    if cloned != expected {
        let _ = fs::remove_file(dst);
        return Err(AppError::Io(format!(
            "Clone size mismatch for {}: expected {expected} bytes, got {cloned}",
            src.display()
        )));
    }

    Ok(())
}

/// Copy-on-write clone of a single file. Used by the tier 1 mover and by the
/// capability probe.
pub fn clone_path(method: CloneMethod, src: &Path, dst: &Path) -> Result<()> {
    match method {
        CloneMethod::Clonefile => {
            let c_src = c_path(src)?;
            let c_dst = c_path(dst)?;
            // SAFETY: both pointers are NUL-terminated and live for the call
            let rc = unsafe { libc::clonefile(c_src.as_ptr(), c_dst.as_ptr(), 0) };
            if rc != 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            Ok(())
        }
        CloneMethod::CpClone => {
            let src = path_arg(src)?;
            let dst = path_arg(dst)?;
            let output = std::process::Command::new(CP_BIN)
                .args(["-c", "--", &src, &dst])
                .output()?;
            if !output.status.success() {
                return Err(AppError::Io(
                    String::from_utf8_lossy(&output.stderr).trim().to_string(),
                ));
            }
            Ok(())
        }
    }
}

fn c_path(path: &Path) -> Result<CString> {
    c_path_io(path)
        .map_err(|_| AppError::Io(format!("Path contains a null byte: {}", path.display())))
}

/// [`c_path`] for the callers that have to stay in `io::Result` so an `errno` survives.
fn c_path_io(path: &Path) -> std::io::Result<CString> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))
}

/// Copy every extended attribute from `src` onto `dst`.
///
/// Individual attributes are allowed to fail: some (`com.apple.rootless`,
/// `com.apple.provenance`) are system-owned and refuse to be set, and losing one of
/// those is not a reason to fail a move that otherwise succeeded.
pub(crate) fn replay_xattrs(src: &Path, dst: &Path) -> Result<usize> {
    let c_src = c_path(src)?;
    let c_dst = c_path(dst)?;
    let mut copied = 0usize;

    for name in list_xattr_names(&c_src)? {
        let Some(value) = get_xattr(&c_src, &name) else {
            continue;
        };

        // SAFETY: name/value pointers are valid for the length passed alongside them
        let rc = unsafe {
            libc::setxattr(
                c_dst.as_ptr(),
                name.as_ptr(),
                value.as_ptr() as *const libc::c_void,
                value.len(),
                0,
                libc::XATTR_NOFOLLOW,
            )
        };

        if rc == 0 {
            copied += 1;
        } else {
            debug!(
                "Could not set xattr {:?} on {}: {}",
                name,
                dst.display(),
                std::io::Error::last_os_error()
            );
        }
    }

    Ok(copied)
}

fn list_xattr_names(path: &CString) -> Result<Vec<CString>> {
    // SAFETY: a NULL buffer with size 0 asks only for the required length
    let size = unsafe { libc::listxattr(path.as_ptr(), std::ptr::null_mut(), 0, libc::XATTR_NOFOLLOW) };
    if size < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    if size == 0 {
        return Ok(Vec::new());
    }

    let mut buffer = vec![0i8; size as usize];
    // SAFETY: buffer holds `size` bytes as reported by the sizing call above
    let written = unsafe {
        libc::listxattr(
            path.as_ptr(),
            buffer.as_mut_ptr(),
            buffer.len(),
            libc::XATTR_NOFOLLOW,
        )
    };
    if written < 0 {
        return Err(std::io::Error::last_os_error().into());
    }

    let bytes: Vec<u8> = buffer[..written as usize].iter().map(|b| *b as u8).collect();

    Ok(bytes
        .split(|b| *b == 0)
        .filter(|name| !name.is_empty())
        .filter_map(|name| CString::new(name).ok())
        .collect())
}

fn get_xattr(path: &CString, name: &CString) -> Option<Vec<u8>> {
    // SAFETY: sizing call, then a read into a buffer of exactly that size
    let size = unsafe {
        libc::getxattr(
            path.as_ptr(),
            name.as_ptr(),
            std::ptr::null_mut(),
            0,
            0,
            libc::XATTR_NOFOLLOW,
        )
    };
    if size < 0 {
        return None;
    }

    let mut value = vec![0u8; size as usize];
    if size == 0 {
        return Some(value);
    }

    let read = unsafe {
        libc::getxattr(
            path.as_ptr(),
            name.as_ptr(),
            value.as_mut_ptr() as *mut libc::c_void,
            value.len(),
            0,
            libc::XATTR_NOFOLLOW,
        )
    };
    if read < 0 {
        return None;
    }

    value.truncate(read as usize);
    Some(value)
}

/// Carry the source's access and modification times onto the copy.
fn preserve_times(src_meta: &fs::Metadata, dst: &Path) -> Result<()> {
    let times = [
        libc::timespec {
            tv_sec: src_meta.atime() as libc::time_t,
            tv_nsec: src_meta.atime_nsec() as libc::c_long,
        },
        libc::timespec {
            tv_sec: src_meta.mtime() as libc::time_t,
            tv_nsec: src_meta.mtime_nsec() as libc::c_long,
        },
    ];

    let c_dst = c_path(dst)?;
    // SAFETY: `times` is a two-element array as utimensat expects
    let rc = unsafe { libc::utimensat(libc::AT_FDCWD, c_dst.as_ptr(), times.as_ptr(), 0) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    /// Temp directory that cleans itself up, so the tests need no dev-dependency.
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

    fn ctx(policy: ConflictPolicy) -> MoveCtx {
        MoveCtx::new("test-job", policy, Arc::new(AtomicBool::new(false)))
    }

    fn counting_ctx(policy: ConflictPolicy) -> (MoveCtx, Arc<AtomicU64>) {
        let counter = Arc::new(AtomicU64::new(0));
        let sink = counter.clone();
        let mut ctx = ctx(policy);
        ctx.progress = Some(Arc::new(move |bytes| {
            sink.fetch_add(bytes, Ordering::Relaxed);
        }));
        (ctx, counter)
    }

    fn write_file(path: &Path, contents: &[u8]) {
        fs::write(path, contents).unwrap();
    }

    // ==================== Tier 0 ====================

    #[test]
    fn test_tier0_rename_moves_within_a_filesystem() {
        let dir = TempDir::new("tier0");
        let src = dir.path().join("plate.exr");
        let dst = dir.path().join("sub/plate.exr");
        fs::create_dir_all(dst.parent().unwrap()).unwrap();
        write_file(&src, b"frame data");

        let (ctx, counted) = counting_ctx(ConflictPolicy::RenameSuffix);
        let outcome = move_file(&src, &dst, &ctx).unwrap();

        let MoveOutcome::Moved(result) = outcome else {
            panic!("expected a move, got {outcome:?}");
        };
        assert_eq!(result.tier, Tier::Rename);
        assert_eq!(result.bytes, 10);
        assert!(!result.renamed);
        assert!(!result.sudo_used);
        assert!(!src.exists());
        assert_eq!(fs::read(&dst).unwrap(), b"frame data");
        assert_eq!(counted.load(Ordering::Relaxed), 10);
    }

    #[test]
    fn test_cancel_before_start_moves_nothing() {
        let dir = TempDir::new("cancel0");
        let src = dir.path().join("a.mov");
        write_file(&src, b"x");

        let ctx = MoveCtx::new(
            "test-job",
            ConflictPolicy::RenameSuffix,
            Arc::new(AtomicBool::new(true)),
        );
        assert_eq!(
            move_file(&src, &dir.path().join("b.mov"), &ctx).unwrap(),
            MoveOutcome::Cancelled
        );
        assert!(src.exists());
    }

    // ==================== Conflict policies ====================

    #[test]
    fn test_conflict_rename_suffix_is_counted() {
        let dir = TempDir::new("conflict-rename");
        let src = dir.path().join("src/plate.exr");
        fs::create_dir_all(src.parent().unwrap()).unwrap();
        write_file(&src, b"new");
        let dst = dir.path().join("plate.exr");
        write_file(&dst, b"old");

        let ctx = ctx(ConflictPolicy::RenameSuffix);
        let MoveOutcome::Moved(result) = move_file(&src, &dst, &ctx).unwrap() else {
            panic!("expected a move");
        };

        assert!(result.renamed);
        assert_eq!(result.dst, dir.path().join("plate-1.exr"));
        assert_eq!(fs::read(&dst).unwrap(), b"old");
        assert_eq!(fs::read(result.dst).unwrap(), b"new");
    }

    #[test]
    fn test_conflict_rename_suffix_increments_until_free() {
        let dir = TempDir::new("conflict-rename2");
        let src = dir.path().join("src/plate.exr");
        fs::create_dir_all(src.parent().unwrap()).unwrap();
        write_file(&src, b"new");
        write_file(&dir.path().join("plate.exr"), b"old");
        write_file(&dir.path().join("plate-1.exr"), b"older");

        let ctx = ctx(ConflictPolicy::RenameSuffix);
        let MoveOutcome::Moved(result) = move_file(&src, &dir.path().join("plate.exr"), &ctx).unwrap()
        else {
            panic!("expected a move");
        };
        assert_eq!(result.dst, dir.path().join("plate-2.exr"));
    }

    #[test]
    fn test_conflict_skip_leaves_both_sides_alone() {
        let dir = TempDir::new("conflict-skip");
        let src = dir.path().join("src/a.mov");
        fs::create_dir_all(src.parent().unwrap()).unwrap();
        write_file(&src, b"new");
        let dst = dir.path().join("a.mov");
        write_file(&dst, b"old");

        let ctx = ctx(ConflictPolicy::Skip);
        assert_eq!(move_file(&src, &dst, &ctx).unwrap(), MoveOutcome::Skipped);
        assert!(src.exists());
        assert_eq!(fs::read(&dst).unwrap(), b"old");
    }

    #[test]
    fn test_conflict_fail_errors() {
        let dir = TempDir::new("conflict-fail");
        let src = dir.path().join("src/a.mov");
        fs::create_dir_all(src.parent().unwrap()).unwrap();
        write_file(&src, b"new");
        let dst = dir.path().join("a.mov");
        write_file(&dst, b"old");

        let ctx = ctx(ConflictPolicy::Fail);
        assert!(matches!(
            move_file(&src, &dst, &ctx),
            Err(AppError::Conflict(_))
        ));
        assert!(src.exists());
    }

    #[test]
    fn test_conflict_overwrite_replaces_destination() {
        let dir = TempDir::new("conflict-overwrite");
        let src = dir.path().join("src/a.mov");
        fs::create_dir_all(src.parent().unwrap()).unwrap();
        write_file(&src, b"new");
        let dst = dir.path().join("a.mov");
        write_file(&dst, b"old");

        let ctx = ctx(ConflictPolicy::Overwrite);
        let MoveOutcome::Moved(result) = move_file(&src, &dst, &ctx).unwrap() else {
            panic!("expected a move");
        };
        assert!(!result.renamed);
        assert_eq!(fs::read(&dst).unwrap(), b"new");
    }

    #[test]
    fn test_conflict_with_a_directory_always_fails() {
        let dir = TempDir::new("conflict-dir");
        let src = dir.path().join("a.mov");
        write_file(&src, b"new");
        let dst = dir.path().join("dst");
        fs::create_dir_all(&dst).unwrap();

        for policy in [
            ConflictPolicy::Overwrite,
            ConflictPolicy::RenameSuffix,
            ConflictPolicy::Skip,
        ] {
            let ctx = ctx(policy);
            assert!(matches!(
                move_file(&src, &dst, &ctx),
                Err(AppError::Conflict(_))
            ));
        }
        assert!(src.exists());
    }

    // ==================== Tier 2 ====================

    #[test]
    fn test_tier2_copy_preserves_contents_size_and_mtime() {
        let dir = TempDir::new("tier2");
        let src = dir.path().join("big.mov");
        let dst = dir.path().join("out/big.mov");
        fs::create_dir_all(dst.parent().unwrap()).unwrap();

        // Two chunks plus a remainder, so the loop really iterates
        let payload: Vec<u8> = (0..(COPY_CHUNK_BYTES * 2 + 1234))
            .map(|i| (i % 251) as u8)
            .collect();
        write_file(&src, &payload);
        let src_mtime = fs::metadata(&src).unwrap().mtime();

        let (ctx, counted) = counting_ctx(ConflictPolicy::RenameSuffix);
        let Some(MoveOutcome::Moved(result)) =
            move_via_copy(&src, Placement::new(&dst), &ctx).unwrap()
        else {
            panic!("expected a move");
        };

        assert_eq!(result.tier, Tier::Copy);
        assert_eq!(result.bytes, payload.len() as u64);
        assert_eq!(counted.load(Ordering::Relaxed), payload.len() as u64);
        assert!(!src.exists());
        assert_eq!(fs::read(&dst).unwrap(), payload);
        assert_eq!(fs::metadata(&dst).unwrap().mtime(), src_mtime);
        assert!(no_partial_residue(dst.parent().unwrap()));
    }

    #[test]
    fn test_tier2_replays_xattrs() {
        let dir = TempDir::new("tier2-xattr");
        let src = dir.path().join("tagged.mov");
        let dst = dir.path().join("out/tagged.mov");
        fs::create_dir_all(dst.parent().unwrap()).unwrap();
        write_file(&src, b"payload");

        set_xattr(&src, "com.zfsis.test", b"finder-tag");

        let ctx = ctx(ConflictPolicy::RenameSuffix);
        move_via_copy(&src, Placement::new(&dst), &ctx).unwrap();

        assert_eq!(read_xattr(&dst, "com.zfsis.test").as_deref(), Some(&b"finder-tag"[..]));
    }

    #[test]
    fn test_tier2_cancel_leaves_no_partial_and_keeps_source() {
        let dir = TempDir::new("tier2-cancel");
        let src = dir.path().join("big.mov");
        let dst = dir.path().join("out/big.mov");
        fs::create_dir_all(dst.parent().unwrap()).unwrap();
        write_file(&src, &vec![7u8; COPY_CHUNK_BYTES * 2]);

        let cancel = Arc::new(AtomicBool::new(false));
        let mut ctx = MoveCtx::new("cancel-job", ConflictPolicy::RenameSuffix, cancel.clone());
        // Cancel as soon as the first chunk lands
        ctx.progress = Some(Arc::new(move |_| cancel.store(true, Ordering::Relaxed)));

        assert_eq!(
            move_via_copy(&src, Placement::new(&dst), &ctx).unwrap(),
            Some(MoveOutcome::Cancelled)
        );
        assert!(src.exists());
        assert!(!dst.exists());
        assert!(no_partial_residue(dst.parent().unwrap()));
    }

    #[test]
    fn test_tier2_empty_file_round_trips() {
        let dir = TempDir::new("tier2-empty");
        let src = dir.path().join("empty.txt");
        let dst = dir.path().join("empty-out.txt");
        write_file(&src, b"");

        let ctx = ctx(ConflictPolicy::RenameSuffix);
        let Some(MoveOutcome::Moved(result)) =
            move_via_copy(&src, Placement::new(&dst), &ctx).unwrap()
        else {
            panic!("expected a move");
        };
        assert_eq!(result.bytes, 0);
        assert!(dst.exists());
        assert!(!src.exists());
    }

    // ==================== Races on the same destination ====================

    /// Regression: `resolve_conflict` looked, then the tier acted, and eight workers
    /// browsing one destination directory could all be handed the same free name.
    /// Whichever finished second used to replace the first one's file.
    #[test]
    fn test_exclusive_rename_refuses_an_existing_destination() {
        let dir = TempDir::new("rename-excl");
        let src = dir.path().join("src.exr");
        let dst = dir.path().join("dst.exr");
        write_file(&src, b"new");
        write_file(&dst, b"winner");

        let err = rename_path(&src, &dst, true).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(libc::EEXIST));
        // Neither side moved: the loser still has its source to retry with
        assert_eq!(fs::read(&dst).unwrap(), b"winner");
        assert_eq!(fs::read(&src).unwrap(), b"new");

        // A free destination is still taken, and the non-exclusive form still replaces
        let free = dir.path().join("free.exr");
        rename_path(&src, &free, true).unwrap();
        assert_eq!(fs::read(&free).unwrap(), b"new");
        rename_path(&free, &dst, false).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"new");
    }

    /// A file dropped on the folder it already lives in is a no-op, not a duplicate.
    #[test]
    fn test_move_onto_itself_is_already_done() {
        let dir = TempDir::new("self-move");
        let src = dir.path().join("plate.exr");
        write_file(&src, b"frame data");

        let (ctx, counted) = counting_ctx(ConflictPolicy::RenameSuffix);
        let MoveOutcome::Moved(result) = move_file(&src, &src, &ctx).unwrap() else {
            panic!("expected an already-done move");
        };

        assert!(!result.renamed);
        assert_eq!(result.dst, src);
        assert_eq!(result.bytes, 10);
        // Counted exactly once, and nothing was created next to it
        assert_eq!(counted.load(Ordering::Relaxed), 10);
        assert_eq!(fs::read(&src).unwrap(), b"frame data");
        assert!(!dir.path().join("plate-1.exr").exists());
    }

    #[test]
    fn test_suffixed_name_walks_the_indices() {
        assert_eq!(
            suffixed_name(Path::new("/tank/plate.exr"), 1),
            PathBuf::from("/tank/plate-1.exr")
        );
        assert_eq!(
            suffixed_name(Path::new("/tank/plate.exr"), 12),
            PathBuf::from("/tank/plate-12.exr")
        );
        // No extension, and a name that is nothing but a dotted suffix
        assert_eq!(
            suffixed_name(Path::new("/tank/README"), 3),
            PathBuf::from("/tank/README-3")
        );
    }

    /// Regression: Overwrite used to delete the destination before cloning, so a
    /// clone that failed afterwards had already destroyed a perfectly good file.
    #[test]
    fn test_clone_failure_leaves_the_destination_intact() {
        let dir = TempDir::new("tier1-fail");
        let dst = dir.path().join("plate.exr");
        write_file(&dst, b"the file that must survive");
        let real = dir.path().join("real.exr");
        write_file(&real, b"new");
        let meta = fs::symlink_metadata(&real).unwrap();

        let ctx = ctx(ConflictPolicy::Overwrite);
        let placement = Placement {
            dst: &dst,
            renamed: false,
            exclusive: false,
        };

        // A source that is not there fails the clone itself
        let missing = dir.path().join("gone.exr");
        assert!(move_via_clone(CloneMethod::Clonefile, &missing, placement, &meta, &ctx).is_err());
        assert_eq!(fs::read(&dst).unwrap(), b"the file that must survive");

        // A clone that lands but does not verify fails the same way: `dst`'s metadata
        // says 26 bytes, the clone of `real` is 3
        let wrong_size = fs::symlink_metadata(&dst).unwrap();
        assert!(
            move_via_clone(CloneMethod::Clonefile, &real, placement, &wrong_size, &ctx).is_err()
        );
        assert_eq!(fs::read(&dst).unwrap(), b"the file that must survive");
        assert!(real.exists());
        assert!(no_partial_residue(dir.path()));
    }

    // ==================== Deletes ====================

    #[test]
    fn test_delete_file_and_empty_dir() {
        let dir = TempDir::new("delete");
        let file = dir.path().join("a.mov");
        let sub = dir.path().join("sub");
        write_file(&file, b"x");
        fs::create_dir_all(&sub).unwrap();

        let ctx = ctx(ConflictPolicy::RenameSuffix);
        assert!(!delete_file(&file, &ctx).unwrap());
        assert!(!delete_empty_dir(&sub, &ctx).unwrap());
        assert!(!file.exists());
        assert!(!sub.exists());
    }

    #[test]
    fn test_partial_path_is_namespaced_by_job() {
        let partial = partial_path(Path::new("/Volumes/tank/a/plate.exr"), "job-7");
        assert_eq!(
            partial,
            PathBuf::from("/Volumes/tank/a/plate.exr.partial-job-7")
        );
    }

    // ==================== Helpers ====================

    fn no_partial_residue(dir: &Path) -> bool {
        fs::read_dir(dir).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".partial-")
        })
    }

    fn set_xattr(path: &Path, name: &str, value: &[u8]) {
        let c_path = super::c_path(path).unwrap();
        let c_name = CString::new(name).unwrap();
        let rc = unsafe {
            libc::setxattr(
                c_path.as_ptr(),
                c_name.as_ptr(),
                value.as_ptr() as *const libc::c_void,
                value.len(),
                0,
                libc::XATTR_NOFOLLOW,
            )
        };
        assert_eq!(rc, 0, "setxattr failed: {}", std::io::Error::last_os_error());
    }

    fn read_xattr(path: &Path, name: &str) -> Option<Vec<u8>> {
        get_xattr(&super::c_path(path).unwrap(), &CString::new(name).unwrap())
    }
}
