//! Path resolution - the security choke point for every file command.
//!
//! Nothing from the webview is ever handed to the filesystem before passing through
//! [`MountTable::resolve`]: a path must sit inside a ZFS mountpoint, must be
//! absolute, and must not try to escape with `..`. This is the same trust model as
//! `zfs::get_project_mountpoints`, applied to arbitrary user-chosen paths.

use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::commands::zfs::ZFS_BIN;
use crate::error::{AppError, Result};

/// How long a mount table stays usable before it is rebuilt from `zfs list`.
///
/// Mount state changes rarely, but a stale table would let a file command write into
/// the shadow directory of a dataset that was just unmounted.
pub const MOUNT_TABLE_TTL: Duration = Duration::from_secs(5);

/// One dataset with a real mountpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountEntry {
    pub dataset: String,
    pub mountpoint: PathBuf,
    pub mounted: bool,
}

impl MountEntry {
    /// The mountpoint as a string safe to hand to a privileged command, or `None`.
    ///
    /// [`MountTable::parse`] has already dropped `-`/`none`/`legacy` and anything not
    /// absolute; this is the extra vetting that only the `sudo` callers need. It
    /// exists so that no `chmod`, `chown` or `rm -rf` can ever be pointed at the boot
    /// volume's root, at a traversal, or at a path this process cannot even name -
    /// mountpoints come from ZFS, so it is belt-and-braces, and belt-and-braces is
    /// exactly what a batched `rm -rf` deserves.
    pub fn usable_mountpoint(&self) -> Option<&str> {
        usable_mountpoint(self.mountpoint.to_str()?)
    }
}

/// The vetted form of a raw mountpoint string, or `None` when it must never reach a
/// privileged command.
///
/// The predicate itself, so that the two places that need it agree: the table applies
/// it to the entries it parsed, and the `sudo` batch layer applies it again to
/// whatever it was handed. The second application is not redundant - it is the last
/// thing standing between a caller-supplied string and `rm -rf`, and it is cheap.
///
/// Rejects `-`/`none`/`legacy` and anything relative (no leading `/`), the boot
/// volume's root (nothing shorter than two characters survives the trailing-slash
/// trim), `..` traversals, and embedded null bytes.
pub fn usable_mountpoint(mountpoint: &str) -> Option<&str> {
    let trimmed = mountpoint.trim().trim_end_matches('/');

    if trimmed.len() < 2
        || !trimmed.starts_with('/')
        || trimmed.contains('\0')
        || trimmed.contains("/..")
    {
        return None;
    }

    Some(trimmed)
}

/// Vet and de-duplicate a list of raw mountpoint strings, preserving order.
pub fn usable_mountpoints(mountpoints: &[String]) -> Vec<String> {
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut usable = Vec::new();

    for mountpoint in mountpoints {
        let Some(trimmed) = usable_mountpoint(mountpoint) else {
            continue;
        };
        if seen.insert(trimmed) {
            usable.push(trimmed.to_string());
        }
    }

    usable
}

/// A resolved, trusted path plus the dataset it belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedPath {
    pub abs: PathBuf,
    pub dataset: String,
    pub pool: String,
    pub mounted: bool,
}

impl ResolvedPath {
    /// Is this path the mountpoint of its dataset (i.e. the dataset root)?
    pub fn is_dataset_root(&self, table: &MountTable) -> bool {
        table
            .entry(&self.dataset)
            .is_some_and(|entry| entry.mountpoint == self.abs)
    }
}

/// Every dataset mountpoint on the system, longest mountpoint first.
#[derive(Debug, Clone, Default)]
pub struct MountTable {
    entries: Vec<MountEntry>,
    /// Every dataset name the listing carried, *including* the ones with no
    /// filesystem path.
    ///
    /// `entries` drops those on purpose - a `legacy`/`none` dataset can never contain
    /// a file path, so it has no business in `resolve`. But "does this dataset still
    /// exist?" must still be answerable for it, or the stale-row pruning would decide
    /// a perfectly healthy `tank/TRANSFERT` had been destroyed and delete its rows.
    names: Vec<String>,
}

impl MountTable {
    /// Build the table from one `zfs list -H -o name,mountpoint,mounted`.
    pub fn load() -> Result<Self> {
        Self::run_list(&[])
    }

    /// The same table scoped to one dataset, and optionally everything below it.
    ///
    /// This is what the hygiene, icon and permission commands use: they only ever care
    /// about one project or one pool, and a system-wide listing on every mount would be
    /// both slower and wider than the thing being touched.
    pub fn load_for(dataset_path: &str, recursive: bool) -> Result<Self> {
        // Validated here rather than at each call site, so nothing can reach `zfs list`
        // as an argument without passing the same check
        crate::commands::zfs::validate_dataset_path(dataset_path)?;

        let mut extra: Vec<&str> = Vec::new();
        if recursive {
            extra.push("-r");
        }
        extra.push(dataset_path);

        Self::run_list(&extra)
    }

    fn run_list(extra: &[&str]) -> Result<Self> {
        let output = Command::new(ZFS_BIN)
            .args(["list", "-H", "-o", "name,mountpoint,mounted"])
            .args(extra)
            .output()
            .map_err(|e| AppError::ZfsCommand(e.to_string()))?;

        if !output.status.success() {
            return Err(AppError::ZfsCommand(
                String::from_utf8_lossy(&output.stderr).to_string(),
            ));
        }

        Ok(Self::parse(&String::from_utf8_lossy(&output.stdout)))
    }

    /// Parse raw `zfs list -H -o name,mountpoint,mounted` output.
    ///
    /// Split out from [`Self::load`] so path containment can be unit tested against a
    /// synthetic table without a ZFS install.
    pub fn parse(output: &str) -> Self {
        let mut entries: Vec<MountEntry> = Vec::new();
        let mut names: Vec<String> = Vec::new();

        for line in output.lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() < 3 {
                continue;
            }

            let dataset = parts[0].trim();
            let mountpoint = parts[1].trim();
            let mounted = parts[2].trim();

            if dataset.is_empty() {
                continue;
            }
            names.push(dataset.to_string());

            // Datasets with no filesystem path (legacy/none) can never contain a file path
            if mountpoint.is_empty()
                || mountpoint == "-"
                || mountpoint == "none"
                || mountpoint == "legacy"
                || !mountpoint.starts_with('/')
            {
                continue;
            }

            entries.push(MountEntry {
                dataset: dataset.to_string(),
                mountpoint: PathBuf::from(mountpoint),
                mounted: mounted.eq_ignore_ascii_case("yes"),
            });
        }

        // Longest mountpoint first so `resolve` can return on the first containment hit
        entries.sort_by(|a, b| {
            b.mountpoint
                .as_os_str()
                .len()
                .cmp(&a.mountpoint.as_os_str().len())
                .then_with(|| a.dataset.cmp(&b.dataset))
        });

        names.sort();
        names.dedup();

        Self { entries, names }
    }

    /// Every dataset the listing named, in name order - mountpoint or not.
    pub fn dataset_names(&self) -> &[String] {
        &self.names
    }

    pub fn entry(&self, dataset: &str) -> Option<&MountEntry> {
        self.entries.iter().find(|e| e.dataset == dataset)
    }

    /// Every dataset in the table, ordered by name.
    pub fn datasets(&self) -> Vec<&MountEntry> {
        let mut found: Vec<&MountEntry> = self.entries.iter().collect();
        found.sort_by(|a, b| a.dataset.cmp(&b.dataset));
        found
    }

    /// Vetted, de-duplicated mountpoints of every dataset, ordered by dataset name.
    ///
    /// The one list a privileged batch is ever built from. Sorted by dataset rather
    /// than by mountpoint length (which is how the table itself is ordered, for
    /// `resolve`) so the batch a person reads in a log matches the hierarchy.
    pub fn usable_mountpoints(&self) -> Vec<String> {
        self.collect_usable(|_| true)
    }

    /// The same, restricted to datasets that are actually mounted.
    ///
    /// Nothing may be written into an unmounted dataset's mountpoint: it belongs to
    /// the parent dataset's shadow directory and disappears on the next mount.
    pub fn mounted_mountpoints(&self) -> Vec<String> {
        self.collect_usable(|entry| entry.mounted)
    }

    fn collect_usable(&self, keep: impl Fn(&MountEntry) -> bool) -> Vec<String> {
        // `to_str`, never `to_string_lossy`: a mountpoint this process cannot even name
        // in UTF-8 must be dropped, not silently rewritten with replacement characters
        // and then handed to `rm -rf`.
        let raw: Vec<String> = self
            .datasets()
            .into_iter()
            .filter(|entry| keep(entry))
            .filter_map(|entry| entry.mountpoint.to_str().map(str::to_string))
            .collect();

        usable_mountpoints(&raw)
    }

    /// Mounted datasets of a pool, ordered by dataset name.
    pub fn mounted_datasets_in_pool(&self, pool: &str) -> Vec<&MountEntry> {
        let prefix = format!("{pool}/");
        let mut found: Vec<&MountEntry> = self
            .entries
            .iter()
            .filter(|e| e.mounted && (e.dataset == pool || e.dataset.starts_with(&prefix)))
            .collect();
        found.sort_by(|a, b| a.dataset.cmp(&b.dataset));
        found
    }

    /// Resolve a caller-supplied path to the dataset that contains it.
    ///
    /// Rejects relative paths, null bytes, `..` components and anything that does not
    /// live under a ZFS mountpoint.
    pub fn resolve(&self, path: &str) -> Result<ResolvedPath> {
        let abs = normalize_path(path)?;

        // Longest mountpoint first: `tank/A/B` wins over `tank/A` for a path in B
        for entry in &self.entries {
            if path_contains(&entry.mountpoint, &abs) {
                let pool = entry
                    .dataset
                    .split('/')
                    .next()
                    .unwrap_or(&entry.dataset)
                    .to_string();

                return Ok(ResolvedPath {
                    abs,
                    dataset: entry.dataset.clone(),
                    pool,
                    mounted: entry.mounted,
                });
            }
        }

        Err(AppError::PathOutsidePool(abs.to_string_lossy().to_string()))
    }

    /// Resolve and require the containing dataset to be mounted.
    ///
    /// Writing into an unmounted dataset's mountpoint lands in the *parent* dataset's
    /// shadow directory; the data then "vanishes" the moment the dataset is mounted
    /// over it. Every write path must go through this.
    pub fn resolve_mounted(&self, path: &str) -> Result<ResolvedPath> {
        let resolved = self.resolve(path)?;
        if !resolved.mounted {
            return Err(AppError::DatasetNotMounted(resolved.dataset));
        }
        Ok(resolved)
    }
}

/// Lexically normalize a caller-supplied path without touching the filesystem.
///
/// Deliberately not `canonicalize()`: destinations frequently do not exist yet, and
/// symlink resolution would change which dataset a path appears to belong to.
fn normalize_path(path: &str) -> Result<PathBuf> {
    if path.is_empty() {
        return Err(AppError::Io("Path cannot be empty".to_string()));
    }

    if path.contains('\0') {
        return Err(AppError::Io("Path contains a null byte".to_string()));
    }

    let raw = Path::new(path);
    if !raw.is_absolute() {
        return Err(AppError::Io(format!("Path must be absolute: {path}")));
    }

    let mut normalized = PathBuf::new();
    for component in raw.components() {
        match component {
            Component::ParentDir => {
                // Rejected rather than popped: `/tank/a/../../etc` would otherwise
                // resolve to a path the caller never had access to.
                return Err(AppError::Io(format!("Path cannot contain '..': {path}")));
            }
            Component::CurDir => {}
            other => normalized.push(other.as_os_str()),
        }
    }

    Ok(normalized)
}

/// Is `path` `root` itself or below it? Compares whole components, so
/// `/Volumes/tank/AB` is not treated as living under `/Volumes/tank/A`.
fn path_contains(root: &Path, path: &Path) -> bool {
    path == root || path.starts_with(root)
}

/// Do two resolved paths live in the same dataset?
///
/// The dataset name is the primary answer; `st_dev` is a cross-check that catches a
/// stale mount table (a dataset unmounted or re-mounted since the table was built),
/// where a rename would otherwise be attempted across two different filesystems.
pub fn same_dataset(a: &ResolvedPath, b: &ResolvedPath) -> bool {
    if a.dataset != b.dataset {
        return false;
    }

    match (device_of_nearest_existing(&a.abs), device_of_nearest_existing(&b.abs)) {
        (Some(dev_a), Some(dev_b)) => dev_a == dev_b,
        // Nothing to compare against - trust the dataset names
        _ => true,
    }
}

/// `st_dev` of the path, or of its nearest existing ancestor when the path itself has
/// not been created yet (the usual case for a move destination).
fn device_of_nearest_existing(path: &Path) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;

    let mut current = Some(path);
    while let Some(candidate) = current {
        if let Ok(meta) = std::fs::symlink_metadata(candidate) {
            return Some(meta.dev());
        }
        current = candidate.parent();
    }
    None
}

/// Mount table plus the instant it was built, for TTL checks.
#[derive(Debug, Clone)]
pub struct CachedMountTable {
    pub table: MountTable,
    pub built_at: Instant,
}

impl CachedMountTable {
    pub fn is_fresh(&self) -> bool {
        self.built_at.elapsed() < MOUNT_TABLE_TTL
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two pools, nested datasets, one unmounted dataset and one `none` mountpoint.
    fn table() -> MountTable {
        MountTable::parse(
            "tank\t/Volumes/tank\tyes\n\
             tank/2025\t/Volumes/tank/2025\tyes\n\
             tank/2025/HEATED_RIVALRY\t/Volumes/tank/2025/HEATED_RIVALRY\tyes\n\
             tank/2025/HEATED_RIVALRY/HR_media\t/Volumes/tank/2025/HEATED_RIVALRY/HR_media\tyes\n\
             tank/2025/HEATED_RIVALRY_OLD\t/Volumes/tank/2025/HEATED_RIVALRY_OLD\tyes\n\
             tank/SFX\t/Volumes/tank/SFX\tno\n\
             tank/legacy\tnone\tno\n\
             other\t/Volumes/other\tyes\n",
        )
    }

    #[test]
    fn test_parse_skips_datasets_without_a_filesystem_path() {
        let table = table();
        assert!(table.entry("tank/legacy").is_none());
        // A path that would have been in the legacy dataset resolves to its parent
        assert_eq!(table.resolve("/Volumes/tank/x").unwrap().dataset, "tank");
    }

    #[test]
    fn test_resolve_picks_the_longest_matching_mountpoint() {
        let table = table();

        let resolved = table
            .resolve("/Volumes/tank/2025/HEATED_RIVALRY/HR_media/shot/plate.exr")
            .unwrap();
        assert_eq!(resolved.dataset, "tank/2025/HEATED_RIVALRY/HR_media");
        assert_eq!(resolved.pool, "tank");
        assert!(resolved.mounted);
    }

    #[test]
    fn test_resolve_mountpoint_itself() {
        let table = table();
        let resolved = table.resolve("/Volumes/tank/2025").unwrap();
        assert_eq!(resolved.dataset, "tank/2025");
    }

    #[test]
    fn test_resolve_does_not_match_a_sibling_with_a_shared_prefix() {
        let table = table();
        // `HEATED_RIVALRY_OLD` must not be attributed to `HEATED_RIVALRY`
        let resolved = table
            .resolve("/Volumes/tank/2025/HEATED_RIVALRY_OLD/file.mov")
            .unwrap();
        assert_eq!(resolved.dataset, "tank/2025/HEATED_RIVALRY_OLD");
    }

    #[test]
    fn test_resolve_rejects_paths_outside_every_mountpoint() {
        let table = table();
        assert!(matches!(
            table.resolve("/etc/passwd"),
            Err(AppError::PathOutsidePool(_))
        ));
        assert!(matches!(
            table.resolve("/Volumes/tank2/file"),
            Err(AppError::PathOutsidePool(_))
        ));
    }

    #[test]
    fn test_resolve_rejects_parent_dir_escape() {
        let table = table();
        // Would land in /etc if `..` were collapsed instead of rejected
        assert!(table
            .resolve("/Volumes/tank/2025/../../../etc/passwd")
            .is_err());
        assert!(table.resolve("/Volumes/tank/..").is_err());
    }

    #[test]
    fn test_resolve_rejects_relative_paths_and_null_bytes() {
        let table = table();
        assert!(table.resolve("tank/file").is_err());
        assert!(table.resolve("").is_err());
        assert!(table.resolve("/Volumes/tank/fi\0le").is_err());
    }

    #[test]
    fn test_resolve_normalizes_redundant_components() {
        let table = table();
        let resolved = table.resolve("/Volumes/tank/./2025//HEATED_RIVALRY/").unwrap();
        assert_eq!(resolved.dataset, "tank/2025/HEATED_RIVALRY");
        assert_eq!(
            resolved.abs,
            PathBuf::from("/Volumes/tank/2025/HEATED_RIVALRY")
        );
    }

    #[test]
    fn test_resolve_mounted_rejects_unmounted_dataset() {
        let table = table();
        let resolved = table.resolve("/Volumes/tank/SFX/boom.wav").unwrap();
        assert!(!resolved.mounted);
        assert!(matches!(
            table.resolve_mounted("/Volumes/tank/SFX/boom.wav"),
            Err(AppError::DatasetNotMounted(_))
        ));
    }

    #[test]
    fn test_is_dataset_root() {
        let table = table();
        let root = table.resolve("/Volumes/tank/2025").unwrap();
        let inside = table.resolve("/Volumes/tank/2025/file").unwrap();
        assert!(root.is_dataset_root(&table));
        assert!(!inside.is_dataset_root(&table));
    }

    #[test]
    fn test_pools_are_distinguished() {
        let table = table();
        let a = table.resolve("/Volumes/tank/2025/a.mov").unwrap();
        let b = table.resolve("/Volumes/other/b.mov").unwrap();
        assert_eq!(a.pool, "tank");
        assert_eq!(b.pool, "other");
    }

    #[test]
    fn test_mounted_datasets_in_pool_excludes_unmounted_and_other_pools() {
        let table = table();
        let datasets: Vec<&str> = table
            .mounted_datasets_in_pool("tank")
            .iter()
            .map(|e| e.dataset.as_str())
            .collect();
        assert_eq!(
            datasets,
            vec![
                "tank",
                "tank/2025",
                "tank/2025/HEATED_RIVALRY",
                "tank/2025/HEATED_RIVALRY/HR_media",
                "tank/2025/HEATED_RIVALRY_OLD",
            ]
        );
    }

    /// Migrated from `hygiene::usable_mountpoints`, which this replaced: every rule
    /// that module applied before handing a path to `sudo` still applies here.
    #[test]
    fn test_usable_mountpoint_rejects_anything_not_a_real_subpath() {
        let rejected = MountTable::parse(
            "a\t-\tyes\n\
             b\tnone\tyes\n\
             c\tlegacy\tyes\n\
             d\t\tyes\n\
             e\t/\tyes\n\
             f\tVolumes/relative\tyes\n\
             g\t/Volumes/tank/../etc\tyes\n\
             h\t/Volumes/nul\0l\tyes\n",
        );
        assert!(
            rejected.usable_mountpoints().is_empty(),
            "got {:?}",
            rejected.usable_mountpoints()
        );

        // A trailing slash names the same mountpoint, and is only listed once
        let duplicated = MountTable::parse(
            "tank\t/Volumes/tank\tyes\n\
             tank/mirror\t/Volumes/tank/\tyes\n",
        );
        assert_eq!(duplicated.usable_mountpoints(), vec!["/Volumes/tank"]);
    }

    #[test]
    fn test_mounted_mountpoints_excludes_unmounted_and_pathless_datasets() {
        let table = table();
        assert_eq!(
            table.mounted_mountpoints(),
            vec![
                "/Volumes/other",
                "/Volumes/tank",
                "/Volumes/tank/2025",
                "/Volumes/tank/2025/HEATED_RIVALRY",
                "/Volumes/tank/2025/HEATED_RIVALRY/HR_media",
                "/Volumes/tank/2025/HEATED_RIVALRY_OLD",
            ]
        );

        // Unmounted datasets are still in the table, just not in the mounted list
        assert!(table
            .usable_mountpoints()
            .contains(&"/Volumes/tank/SFX".to_string()));
        assert!(!table
            .mounted_mountpoints()
            .contains(&"/Volumes/tank/SFX".to_string()));
    }

    #[test]
    fn test_same_dataset_compares_names() {
        let table = table();
        let a = table.resolve("/Volumes/tank/2025/a.mov").unwrap();
        let b = table.resolve("/Volumes/tank/2025/sub/b.mov").unwrap();
        let c = table.resolve("/Volumes/tank/2025/HEATED_RIVALRY/c.mov").unwrap();
        assert!(same_dataset(&a, &b));
        assert!(!same_dataset(&a, &c));
    }
}
