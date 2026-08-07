//! Absolute paths to every system binary this app executes.
//!
//! Never invoke a system binary by bare name. Under `sudo` a bare name is resolved
//! through `PATH`, so a hijacked `mv` earlier on the path would run as root. Every
//! call site takes its binary from here, which also means the "does it exist on this
//! system" test below covers all of them at once - `mdutil` living in `/usr/bin` and
//! not `/usr/sbin` is exactly the kind of typo that otherwise only shows up as a
//! silent batch failure in a log nobody reads.

pub const CHFLAGS_BIN: &str = "/usr/bin/chflags";
pub const CHMOD_BIN: &str = "/bin/chmod";
pub const CHOWN_BIN: &str = "/usr/sbin/chown";
pub const CP_BIN: &str = "/bin/cp";
pub const DU_BIN: &str = "/usr/bin/du";
pub const LAUNCHCTL_BIN: &str = "/bin/launchctl";
pub const MDUTIL_BIN: &str = "/usr/bin/mdutil";
pub const MKDIR_BIN: &str = "/bin/mkdir";
pub const MV_BIN: &str = "/bin/mv";
pub const OSASCRIPT_BIN: &str = "/usr/bin/osascript";
pub const RM_BIN: &str = "/bin/rm";
pub const SETFILE_BIN: &str = "/usr/bin/SetFile";
pub const SUDO_BIN: &str = "/usr/bin/sudo";
pub const TOUCH_BIN: &str = "/usr/bin/touch";

/// Every binary in this module, for the checks below.
#[cfg(test)]
const ALL: [&str; 14] = [
    CHFLAGS_BIN,
    CHMOD_BIN,
    CHOWN_BIN,
    CP_BIN,
    DU_BIN,
    LAUNCHCTL_BIN,
    MDUTIL_BIN,
    MKDIR_BIN,
    MV_BIN,
    OSASCRIPT_BIN,
    RM_BIN,
    SETFILE_BIN,
    SUDO_BIN,
    TOUCH_BIN,
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_every_binary_is_an_absolute_path() {
        for binary in ALL {
            assert!(binary.starts_with('/'), "{binary} must be an absolute path");
        }
    }

    /// An absolute path that does not exist is worse than a bare name: the command
    /// fails under `sudo` with a message nobody reads.
    ///
    /// `SetFile` is the one exception - it ships with the Xcode command line tools
    /// rather than the base system, and the icon code already treats it as optional.
    #[test]
    #[cfg(target_os = "macos")]
    fn test_every_binary_exists_on_this_system() {
        for binary in ALL {
            if binary == SETFILE_BIN {
                continue;
            }
            assert!(
                std::path::Path::new(binary).exists(),
                "{binary} does not exist"
            );
        }
    }
}
