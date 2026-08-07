//! Runtime block-cloning capability probe.
//!
//! `feature@block_cloning` being enabled is necessary but not sufficient: the macOS
//! port can silently degrade a clone to a copy, and an intra-dataset clone succeeding
//! says nothing about cross-dataset BRT. So the probe is empirical and always runs
//! across two different datasets of the pool.

use log::{debug, info};
use serde::{Deserialize, Serialize};

use crate::commands::zfs::{run_zpool_command, validate_pool_name};
use crate::error::{AppError, Result};
use crate::fsops::movers::clone_path;
use crate::fsops::paths::MountTable;

/// How a copy-on-write clone is performed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CloneMethod {
    /// `clonefile(2)` directly.
    Clonefile,
    /// `/bin/cp -c`, which asks for a clone and fails if it cannot make one.
    CpClone,
}

/// What the UI needs to label a move "instant" or "copying", plus why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneCapability {
    pub pool: String,
    pub supported: bool,
    pub method: Option<CloneMethod>,
    /// Raw value of `feature@block_cloning` (`enabled`, `active`, `disabled`, ...).
    pub feature: String,
    /// Human-readable reason, shown when `supported` is false.
    pub detail: String,
}

impl CloneCapability {
    fn unsupported(pool: &str, feature: &str, detail: impl Into<String>) -> Self {
        Self {
            pool: pool.to_string(),
            supported: false,
            method: None,
            feature: feature.to_string(),
            detail: detail.into(),
        }
    }
}

/// Probe a pool: feature gate first, then a real cross-dataset clone.
pub fn probe_pool(pool: &str, table: &MountTable) -> Result<CloneCapability> {
    validate_pool_name(pool)?;

    let feature = block_cloning_feature(pool)?;
    if feature != "enabled" && feature != "active" {
        return Ok(CloneCapability::unsupported(
            pool,
            &feature,
            format!("feature@block_cloning is '{feature}' on this pool"),
        ));
    }

    let datasets = table.mounted_datasets_in_pool(pool);
    if datasets.len() < 2 {
        // Nothing to probe across; the tier ladder still degrades to a copy
        return Ok(CloneCapability::unsupported(
            pool,
            &feature,
            "Needs two mounted datasets in the pool to verify cross-dataset cloning",
        ));
    }

    // Try consecutive pairs so a read-only or full dataset does not end the probe
    for pair in datasets.windows(2) {
        let src_dir = pair[0].mountpoint.clone();
        let dst_dir = pair[1].mountpoint.clone();

        match probe_pair(&src_dir, &dst_dir) {
            Ok(Some(method)) => {
                info!("Block cloning verified on pool {pool} via {method:?}");
                return Ok(CloneCapability {
                    pool: pool.to_string(),
                    supported: true,
                    method: Some(method),
                    feature,
                    detail: format!(
                        "Verified across {} and {}",
                        pair[0].dataset, pair[1].dataset
                    ),
                });
            }
            Ok(None) => {
                return Ok(CloneCapability::unsupported(
                    pool,
                    &feature,
                    "Cross-dataset clone was refused; moves will copy",
                ));
            }
            Err(e) => {
                debug!("Clone probe pair {} -> {} unusable: {e}", pair[0].dataset, pair[1].dataset);
            }
        }
    }

    Ok(CloneCapability::unsupported(
        pool,
        &feature,
        "Could not write a probe file into any dataset of this pool",
    ))
}

/// `Ok(None)` means the probe file was written but no clone method worked.
/// `Err` means the pair itself was unusable (not writable), so try another.
fn probe_pair(src_dir: &std::path::Path, dst_dir: &std::path::Path) -> Result<Option<CloneMethod>> {
    let token = uuid::Uuid::new_v4();
    let src = src_dir.join(format!(".zfsis-clone-probe-{token}"));
    let dst = dst_dir.join(format!(".zfsis-clone-probe-{token}.clone"));

    std::fs::write(&src, b"zfsis clone probe")?;

    let result = try_methods(&src, &dst);

    // Both sides are cleaned up whatever happened - a probe must not leave litter
    cleanup(&src);
    cleanup(&dst);

    Ok(result)
}

fn try_methods(src: &std::path::Path, dst: &std::path::Path) -> Option<CloneMethod> {
    for method in [CloneMethod::Clonefile, CloneMethod::CpClone] {
        cleanup(dst);
        match clone_path(method, src, dst) {
            Ok(()) if dst.exists() => return Some(method),
            Ok(()) => {}
            Err(e) => debug!("Clone probe via {method:?} failed: {e}"),
        }
    }
    None
}

fn cleanup(path: &std::path::Path) {
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
}

fn block_cloning_feature(pool: &str) -> Result<String> {
    let output = run_zpool_command(&["get", "-H", "-o", "value", "feature@block_cloning", pool])
        .map_err(|e| AppError::ZfsCommand(format!("Could not read feature@block_cloning: {e}")))?;

    Ok(output.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_capability_serializes_camel_case() {
        let capability = CloneCapability {
            pool: "tank".to_string(),
            supported: true,
            method: Some(CloneMethod::Clonefile),
            feature: "active".to_string(),
            detail: String::new(),
        };

        let json = serde_json::to_string(&capability).unwrap();
        assert!(json.contains("\"method\":\"clonefile\""));
        assert!(json.contains("\"supported\":true"));
    }

    #[test]
    fn test_unsupported_reports_the_feature_value() {
        let capability = CloneCapability::unsupported("tank", "disabled", "off");
        assert!(!capability.supported);
        assert_eq!(capability.feature, "disabled");
        assert!(capability.method.is_none());
    }
}
