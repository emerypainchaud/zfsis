# ZFSIS

<!-- TODO: Add header GIF/screenshot here -->
<!-- ![ZFSIS Demo](docs/demo.gif) -->

A macOS menu bar app for managing ZFS storage with an Avid NEXIS/ISIS-style workflow.

Organize your ZFS pool into **Projects** and **Partitions** — the same hierarchy Avid editors use on shared storage — but running locally on your Mac.

---

## Features

- 🗂️ **Project-Based Organization** — Create projects and partitions just like NEXIS workspaces
- ⚡ **Quick Mount/Unmount** — One-click mounting from the menu bar
- 📌 **Pinned Projects** — Keep your active projects in the system tray
- 🛡️ **ZFS Data Integrity** — Checksumming, scrubbing, and self-healing
- 🔄 **Scheduled Scrubs** — Automated pool health maintenance
- 🎨 **Custom Project Icons** — Personalize your Finder folders
- 📊 **Pool Health Monitoring** — Real-time status in your menu bar

<!-- TODO: Add feature screenshots -->
<!-- ![Project List](docs/projects.png) -->
<!-- ![Health Dashboard](docs/health.png) -->

---

## Requirements

- **macOS 11.0** (Big Sur) or later
- **OpenZFS for macOS** — [openzfsonosx.org](https://openzfsonosx.org/)

---

## Installation

1. Install [OpenZFS for macOS](https://openzfsonosx.org/)
2. Download the latest `.dmg` from [Releases](https://github.com/emerypainchaud/zfsis/releases)
3. Drag ZFSIS to Applications
4. Clear the quarantine attribute and launch:
   ```bash
   xattr -cr /Applications/ZFSIS.app
   open /Applications/ZFSIS.app
   ```
5. If macOS blocks it, go to **System Settings → Privacy & Security** and click "Open Anyway"

### Troubleshooting: Menu Bar Icon Not Visible

ZFSIS lives in your menu bar. If you don't see the icon:

- **Too many menu bar items**: macOS hides overflow icons without warning. Quit some menu bar apps or **Cmd+drag** icons to make space.
- **MacBook with notch**: The notch takes significant space. Move other icons away from the notch area.

---

## Quick Start

```bash
# Create a ZFS pool (if you don't have one)
sudo zpool create tank /dev/diskX

# Launch ZFSIS and it will detect your pools automatically
```

The setup wizard will guide you through:
1. Selecting your ZFS pool
2. Setting up admin credentials
3. Configuring automatic scrub schedules
4. Optional: Launch at startup

---

## NEXIS/ISIS Mapping

| NEXIS/ISIS | ZFSIS | ZFS |
|------------|-------|-----|
| Workspace | Project | Dataset |
| Partition | Partition | Child Dataset |
| Mount/Unmount | Mount/Unmount | `zfs mount/unmount` |

---

## Credits

Built with [Tauri](https://tauri.app/), [React](https://react.dev/), and [OpenZFS on OS X](https://openzfsonosx.org/).

---

## License

[MIT](LICENSE)
