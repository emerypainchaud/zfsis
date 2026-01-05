use crate::error::{AppError, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use icns::{IconFamily, IconType, Image as IcnsImage, PixelFormat};
use image::{imageops::FilterType, DynamicImage, GenericImageView, ImageFormat};
use log::warn;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Escape a string for safe use in AppleScript double-quoted strings
/// Prevents command injection by escaping all potentially dangerous characters
/// Note: AppleScript natively supports UTF-8, so non-ASCII Unicode characters
/// are passed through directly. Control characters are stripped since
/// AppleScript doesn't have a universal escape syntax for them.
fn escape_applescript_string(s: &str) -> String {
    s.chars()
        .filter_map(|c| match c {
            '\\' => Some("\\\\".to_string()),
            '"' => Some("\\\"".to_string()),
            '\n' => Some("\\n".to_string()),
            '\r' => Some("\\r".to_string()),
            '\t' => Some("\\t".to_string()),
            // Strip other control characters (0x00-0x1F, 0x7F) since AppleScript
            // doesn't have a universal escape syntax for them
            c if c.is_control() => None,
            // Pass through all other characters including Unicode directly
            // AppleScript handles UTF-8 natively
            c => Some(c.to_string()),
        })
        .collect()
}

/// Validate that a path is safe and doesn't contain injection attempts
fn is_safe_path(path: &str) -> bool {
    // Reject empty paths
    if path.is_empty() {
        return false;
    }
    // Reject paths with null bytes or other dangerous patterns
    if path.contains('\0') {
        return false;
    }
    // Reject paths that look like they're trying to escape
    if path.contains("$(") || path.contains("`") || path.contains("&&") || path.contains("||") {
        return false;
    }
    true
}

/// Icon sizes required for macOS .icns files
/// Format: (pixel_size, IconType)
const ICON_SIZES: &[(u32, IconType)] = &[
    (16, IconType::RGBA32_16x16),
    (32, IconType::RGBA32_16x16_2x),  // 16@2x = 32px
    (32, IconType::RGBA32_32x32),
    (64, IconType::RGBA32_32x32_2x),  // 32@2x = 64px
    (64, IconType::RGBA32_64x64),
    (128, IconType::RGBA32_128x128),
    (256, IconType::RGBA32_128x128_2x), // 128@2x = 256px
    (256, IconType::RGBA32_256x256),
    (512, IconType::RGBA32_256x256_2x), // 256@2x = 512px
    (512, IconType::RGBA32_512x512),
    (1024, IconType::RGBA32_512x512_2x), // 512@2x = 1024px
];

/// Get the icons directory for storing project icons
pub fn get_icons_dir() -> Result<PathBuf> {
    let app_data = dirs::data_dir()
        .ok_or_else(|| AppError::Io("Could not find app data directory".to_string()))?;
    let icons_dir = app_data.join("com.avidz.zfs-manager").join("icons");

    if !icons_dir.exists() {
        fs::create_dir_all(&icons_dir)
            .map_err(|e| AppError::Io(format!("Failed to create icons directory: {e}")))?;
    }

    Ok(icons_dir)
}

/// Maximum allowed image file size (10 MB)
const MAX_IMAGE_SIZE: usize = 10 * 1024 * 1024;
/// Maximum allowed image dimension (8192 pixels)
const MAX_IMAGE_DIMENSION: u32 = 8192;
/// Minimum allowed image dimension (16 pixels)
const MIN_IMAGE_DIMENSION: u32 = 16;

/// Convert base64 image data to a .icns file
pub fn create_icns_from_base64(base64_data: &str, output_name: &str) -> Result<PathBuf> {
    // Validate base64 data size before decoding (base64 is ~4/3 of original size)
    // Using a generous estimate of the decoded size
    let estimated_size = base64_data.len() * 3 / 4;
    if estimated_size > MAX_IMAGE_SIZE {
        return Err(AppError::Io(format!(
            "Image too large: estimated {estimated_size} bytes exceeds maximum {MAX_IMAGE_SIZE} bytes"
        )));
    }

    // Decode base64
    let image_data = STANDARD
        .decode(base64_data)
        .map_err(|e| AppError::Io(format!("Failed to decode base64: {e}")))?;

    // Validate actual decoded size
    if image_data.len() > MAX_IMAGE_SIZE {
        return Err(AppError::Io(format!(
            "Image too large: {} bytes exceeds maximum {} bytes",
            image_data.len(), MAX_IMAGE_SIZE
        )));
    }

    // Load image
    let img = image::load_from_memory(&image_data)
        .map_err(|e| AppError::Io(format!("Failed to load image: {e}")))?;

    // Validate image dimensions
    let (width, height) = img.dimensions();
    if width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION {
        return Err(AppError::Io(format!(
            "Image dimensions {width}x{height} exceed maximum {MAX_IMAGE_DIMENSION}x{MAX_IMAGE_DIMENSION}"
        )));
    }
    if width < MIN_IMAGE_DIMENSION || height < MIN_IMAGE_DIMENSION {
        return Err(AppError::Io(format!(
            "Image dimensions {width}x{height} below minimum {MIN_IMAGE_DIMENSION}x{MIN_IMAGE_DIMENSION}"
        )));
    }

    // Create .icns file
    let icons_dir = get_icons_dir()?;
    let icns_path = icons_dir.join(format!("{output_name}.icns"));

    create_icns_from_image(&img, &icns_path)?;

    Ok(icns_path)
}

/// Create a .icns file from a DynamicImage
fn create_icns_from_image(img: &DynamicImage, output_path: &Path) -> Result<()> {
    let mut icon_family = IconFamily::new();

    for (size, icon_type) in ICON_SIZES {
        // Resize image to the required size
        let resized = img.resize_exact(*size, *size, FilterType::Lanczos3);
        let rgba = resized.to_rgba8();

        // Create icns image with RGBA pixel format
        let icns_image = IcnsImage::from_data(
            PixelFormat::RGBA,
            rgba.width(),
            rgba.height(),
            rgba.into_raw(),
        )
        .map_err(|e| AppError::Io(format!("Failed to create icns image: {e}")))?;

        // Add to icon family with the specific icon type
        icon_family
            .add_icon_with_type(&icns_image, *icon_type)
            .map_err(|e| AppError::Io(format!("Failed to add icon to family: {e}")))?;
    }

    // Write to file
    let file = fs::File::create(output_path)
        .map_err(|e| AppError::Io(format!("Failed to create icns file: {e}")))?;

    icon_family
        .write(file)
        .map_err(|e| AppError::Io(format!("Failed to write icns file: {e}")))?;

    Ok(())
}

/// Apply a custom icon to a folder by copying .VolumeIcon.icns and setting attributes
/// Uses sudo for operations on ZFS volumes that require elevated permissions
pub fn set_folder_icon(folder_path: &str, icon_path: &str) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate paths for safety
    if !is_safe_path(folder_path) || !is_safe_path(icon_path) {
        return Err(AppError::Io("Invalid path detected".to_string()));
    }

    let folder = Path::new(folder_path);

    // Check if folder exists
    if !folder.exists() {
        return Ok(());
    }

    let volume_icon_path = folder.join(".VolumeIcon.icns");
    let volume_icon_str = volume_icon_path.to_string_lossy().to_string();

    // Get password for sudo operations
    let password = match get_password() {
        Ok(p) => p,
        Err(e) => {
            warn!("No password available, trying without sudo: {e}");
            // Try without sudo first
            if volume_icon_path.exists() {
                if let Err(e) = fs::remove_file(&volume_icon_path) {
                    warn!("Failed to remove existing icon (no sudo): {e}");
                }
            }
            match fs::copy(icon_path, &volume_icon_path) {
                Ok(_) => {
                    apply_icon_attributes(folder_path, &volume_icon_str);
                    return Ok(());
                }
                Err(e) => {
                    warn!("Failed to copy icon file (no sudo): {e}");
                    return Ok(());
                }
            }
        }
    };

    // Remove existing icon file first using sudo
    if volume_icon_path.exists() {
        if let Err(e) = run_sudo_simple(&password, "rm", &["-f", &volume_icon_str]) {
            warn!("Failed to remove existing icon with sudo: {e}");
        }
    }

    // Copy the icns file using sudo
    if let Err(e) = run_sudo_simple(&password, "cp", &[icon_path, &volume_icon_str]) {
        warn!("Failed to copy icon file with sudo: {e}");
        return Ok(());
    }

    // Apply icon attributes
    apply_icon_attributes_sudo(&password, folder_path, &volume_icon_str);

    Ok(())
}

/// Helper to run a simple sudo command
fn run_sudo_simple(password: &str, cmd: &str, args: &[&str]) -> Result<()> {
    use std::io::Write;
    use std::process::Stdio;

    let mut child = Command::new("/usr/bin/sudo")
        .arg("-S")
        .arg(cmd)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| AppError::Io(e.to_string()))?;

    if let Some(mut stdin) = child.stdin.take() {
        writeln!(stdin, "{password}").ok();
    }

    let output = child
        .wait_with_output()
        .map_err(|e| AppError::Io(e.to_string()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Io(stderr.to_string()));
    }

    Ok(())
}

/// Apply icon attributes without sudo
fn apply_icon_attributes(folder_path: &str, volume_icon_path: &str) {
    // Try to set the custom icon attribute using SetFile
    let setfile_result = Command::new("SetFile")
        .arg("-a")
        .arg("C")
        .arg(folder_path)
        .output();

    if let Ok(output) = setfile_result {
        if output.status.success() {
            if let Err(e) = Command::new("chflags").arg("hidden").arg(volume_icon_path).output() {
                warn!("Failed to hide volume icon: {e}");
            }
            if let Err(e) = Command::new("touch").arg(folder_path).output() {
                warn!("Failed to touch folder: {e}");
            }
            return;
        }
    }

    // Fallback: Use osascript (escape paths to prevent injection)
    let escaped_icon_path = escape_applescript_string(volume_icon_path);
    let escaped_folder_path = escape_applescript_string(folder_path);
    let script = format!(
        r#"
        use framework "AppKit"
        set iconImage to (current application's NSImage's alloc()'s initWithContentsOfFile:"{escaped_icon_path}")
        (current application's NSWorkspace's sharedWorkspace()'s setIcon:iconImage forFile:"{escaped_folder_path}" options:0)
        "#
    );

    if let Err(e) = Command::new("osascript")
        .arg("-l")
        .arg("AppleScript")
        .arg("-e")
        .arg(&script)
        .output()
    {
        warn!("AppleScript icon set failed: {e}");
    }

    if let Err(e) = Command::new("chflags").arg("hidden").arg(volume_icon_path).output() {
        warn!("Failed to hide volume icon: {e}");
    }
    if let Err(e) = Command::new("touch").arg(folder_path).output() {
        warn!("Failed to touch folder: {e}");
    }
}

/// Apply icon attributes with sudo
fn apply_icon_attributes_sudo(password: &str, folder_path: &str, volume_icon_path: &str) {
    // Try SetFile with sudo
    if let Err(e) = run_sudo_simple(password, "SetFile", &["-a", "C", folder_path]) {
        warn!("SetFile failed for {folder_path}: {e}");
    }

    // Hide the icon file with sudo
    if let Err(e) = run_sudo_simple(password, "chflags", &["hidden", volume_icon_path]) {
        warn!("chflags hidden failed for {volume_icon_path}: {e}");
    }

    // Touch folder to refresh Finder
    if let Err(e) = run_sudo_simple(password, "touch", &[folder_path]) {
        warn!("touch failed for {folder_path}: {e}");
    }
}

/// Remove custom icon from a folder
pub fn remove_folder_icon(folder_path: &str) -> Result<()> {
    use crate::commands::keychain::get_password;

    // Validate path for safety
    if !is_safe_path(folder_path) {
        return Err(AppError::Io("Invalid path detected".to_string()));
    }

    let folder = Path::new(folder_path);

    // If folder doesn't exist, nothing to do
    if !folder.exists() {
        return Ok(());
    }

    let volume_icon_path = folder.join(".VolumeIcon.icns");
    let volume_icon_str = volume_icon_path.to_string_lossy().to_string();

    // Try to get password for sudo
    if let Ok(password) = get_password() {
        // Remove the .VolumeIcon.icns file with sudo
        if volume_icon_path.exists() {
            if let Err(e) = run_sudo_simple(&password, "rm", &["-f", &volume_icon_str]) {
                warn!("Failed to remove volume icon file: {e}");
            }
        }
        // Clear the custom icon attribute with sudo
        if let Err(e) = run_sudo_simple(&password, "SetFile", &["-a", "c", folder_path]) {
            warn!("Failed to clear icon attribute: {e}");
        }
    } else {
        // Fallback without sudo
        if volume_icon_path.exists() {
            if let Err(e) = fs::remove_file(&volume_icon_path) {
                warn!("Failed to remove volume icon file (no sudo): {e}");
            }
        }
        if let Err(e) = Command::new("SetFile")
            .arg("-a")
            .arg("c")
            .arg(folder_path)
            .output()
        {
            warn!("SetFile failed (no sudo): {e}");
        }
    }

    // Use osascript to clear the icon (works without sudo, escape path for safety)
    let escaped_folder_path = escape_applescript_string(folder_path);
    let script = format!(
        r#"
        use framework "AppKit"
        (current application's NSWorkspace's sharedWorkspace()'s setIcon:(missing value) forFile:"{escaped_folder_path}" options:0)
        "#
    );

    if let Err(e) = Command::new("osascript")
        .arg("-l")
        .arg("AppleScript")
        .arg("-e")
        .arg(&script)
        .output()
    {
        warn!("AppleScript icon clear failed: {e}");
    }

    Ok(())
}

/// Get icon as base64 PNG for display in the app
pub fn get_icon_as_base64(icon_path: &str) -> Result<String> {
    // Read the icns file and extract the largest icon
    let file = fs::File::open(icon_path)
        .map_err(|e| AppError::Io(format!("Failed to open icon file: {e}")))?;

    let icon_family = IconFamily::read(file)
        .map_err(|e| AppError::Io(format!("Failed to read icns file: {e}")))?;

    // Get the largest available icon
    let icon_types = [
        IconType::RGBA32_512x512_2x,
        IconType::RGBA32_512x512,
        IconType::RGBA32_256x256_2x,
        IconType::RGBA32_256x256,
        IconType::RGBA32_128x128_2x,
        IconType::RGBA32_128x128,
        IconType::RGBA32_64x64,
        IconType::RGBA32_32x32_2x,
        IconType::RGBA32_32x32,
    ];

    let mut tried_types: Vec<&str> = Vec::new();
    for icon_type in icon_types {
        tried_types.push(match icon_type {
            IconType::RGBA32_512x512_2x => "512x512@2x",
            IconType::RGBA32_512x512 => "512x512",
            IconType::RGBA32_256x256_2x => "256x256@2x",
            IconType::RGBA32_256x256 => "256x256",
            IconType::RGBA32_128x128_2x => "128x128@2x",
            IconType::RGBA32_128x128 => "128x128",
            IconType::RGBA32_64x64 => "64x64",
            IconType::RGBA32_32x32_2x => "32x32@2x",
            IconType::RGBA32_32x32 => "32x32",
            _ => "unknown",
        });
        if let Ok(image) = icon_family.get_icon_with_type(icon_type) {
            // Convert to PNG
            let rgba_image = image::RgbaImage::from_raw(
                image.width(),
                image.height(),
                image.data().to_vec(),
            )
            .ok_or_else(|| AppError::Io("Failed to create image from icon data".to_string()))?;

            let mut png_data = Cursor::new(Vec::new());
            DynamicImage::ImageRgba8(rgba_image)
                .write_to(&mut png_data, ImageFormat::Png)
                .map_err(|e| AppError::Io(format!("Failed to encode PNG: {e}")))?;

            return Ok(STANDARD.encode(png_data.into_inner()));
        }
    }

    warn!("No suitable icon found in icns file. Tried types: {tried_types:?}");
    Err(AppError::Io("No suitable icon found in icns file".to_string()))
}

/// Delete an icon file
pub fn delete_icon(icon_path: &str) -> Result<()> {
    if Path::new(icon_path).exists() {
        fs::remove_file(icon_path)
            .map_err(|e| AppError::Io(format!("Failed to delete icon file: {e}")))?;
    }
    Ok(())
}
