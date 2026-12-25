//! In-app auto-update helpers for the native GTeam desktop client.
//!
//! Pure logic (release asset selection, semantic version comparison, install planning) lives
//! here so it can be unit tested without touching the network or the UI.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// One downloadable file attached to a GitHub release.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default)]
pub struct ReleaseAsset {
    pub name: String,
    #[serde(alias = "browserDownloadUrl", alias = "browser_download_url")]
    pub download_url: String,
    pub size: u64,
}

/// Desktop platform + CPU architecture the running client was built for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateTarget {
    WindowsX64,
    MacOsAarch64,
    MacOsX86_64,
    LinuxX86_64,
    Unsupported,
}

impl UpdateTarget {
    pub fn current() -> Self {
        Self::from_os_arch(std::env::consts::OS, std::env::consts::ARCH)
    }

    pub fn from_os_arch(os: &str, arch: &str) -> Self {
        match (os, arch) {
            ("windows", "x86_64") => Self::WindowsX64,
            ("macos", "aarch64") => Self::MacOsAarch64,
            ("macos", "x86_64") => Self::MacOsX86_64,
            ("linux", "x86_64") => Self::LinuxX86_64,
            _ => Self::Unsupported,
        }
    }

    #[allow(dead_code)]
    pub fn label(self) -> &'static str {
        match self {
            Self::WindowsX64 => "Windows x86_64",
            Self::MacOsAarch64 => "macOS Apple 芯片",
            Self::MacOsX86_64 => "macOS Intel",
            Self::LinuxX86_64 => "Linux x86_64",
            Self::Unsupported => "当前平台",
        }
    }
}

/// Reads the `assets` array of a GitHub release JSON payload.
pub fn parse_release_assets(value: &Value) -> Vec<ReleaseAsset> {
    value
        .get("assets")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = item.get("name").and_then(Value::as_str)?.trim().to_string();
                    let download_url = item
                        .get("browser_download_url")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if name.is_empty() || download_url.is_empty() {
                        return None;
                    }
                    Some(ReleaseAsset {
                        name,
                        download_url,
                        size: item.get("size").and_then(Value::as_u64).unwrap_or(0),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn matches_pattern(name: &str, prefix: &str, suffix: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower.starts_with(prefix) && lower.ends_with(suffix) && lower.len() > prefix.len() + suffix.len()
}

/// Picks the release asset that matches `target`.
///
/// Windows prefers the NSIS installer (`GTeam-*-x64-setup.exe`) and falls back to the
/// portable `GTeam-*-windows-x86_64.zip`.
pub fn select_update_asset(assets: &[ReleaseAsset], target: UpdateTarget) -> Option<ReleaseAsset> {
    let find = |suffix: &str| {
        assets
            .iter()
            .find(|asset| matches_pattern(&asset.name, "gteam-", suffix))
            .cloned()
    };
    match target {
        UpdateTarget::WindowsX64 => find("-x64-setup.exe").or_else(|| find("-windows-x86_64.zip")),
        UpdateTarget::MacOsAarch64 => find("-macos-aarch64.zip"),
        UpdateTarget::MacOsX86_64 => find("-macos-x86_64.zip"),
        UpdateTarget::LinuxX86_64 => find("-linux-x86_64.tar.gz"),
        UpdateTarget::Unsupported => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemVer {
    core: [u64; 3],
    pre: Option<Vec<PrePart>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PrePart {
    Num(u64),
    Text(String),
}

/// Parses `v1.2.3`, `1.2.3-beta.1`, `1.2.3+build`. Missing minor/patch default to 0.
fn parse_semver(raw: &str) -> Option<SemVer> {
    let trimmed = raw.trim();
    let trimmed = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let without_build = trimmed.split('+').next().unwrap_or("");
    let (core_part, pre_part) = match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    };
    if core_part.is_empty() {
        return None;
    }
    let mut core = [0u64; 3];
    let parts: Vec<&str> = core_part.split('.').collect();
    if parts.len() > 3 {
        return None;
    }
    for (index, part) in parts.iter().enumerate() {
        if part.is_empty() || !part.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        core[index] = part.parse().ok()?;
    }
    let pre = match pre_part {
        Some(pre) if !pre.trim().is_empty() => Some(
            pre.split('.')
                .map(|part| {
                    if !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()) {
                        part.parse().map(PrePart::Num).unwrap_or(PrePart::Num(0))
                    } else {
                        PrePart::Text(part.to_ascii_lowercase())
                    }
                })
                .collect(),
        ),
        _ => None,
    };
    Some(SemVer { core, pre })
}

fn compare_pre(a: &Option<Vec<PrePart>>, b: &Option<Vec<PrePart>>) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    match (a, b) {
        (None, None) => Ordering::Equal,
        // A release is newer than any prerelease of the same core version.
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(a), Some(b)) => {
            for (x, y) in a.iter().zip(b.iter()) {
                let ord = match (x, y) {
                    (PrePart::Num(x), PrePart::Num(y)) => x.cmp(y),
                    (PrePart::Num(_), PrePart::Text(_)) => Ordering::Less,
                    (PrePart::Text(_), PrePart::Num(_)) => Ordering::Greater,
                    (PrePart::Text(x), PrePart::Text(y)) => x.cmp(y),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            a.len().cmp(&b.len())
        }
    }
}

/// Compares two version strings semantically. Returns `None` if either is not a version.
pub fn compare_versions(a: &str, b: &str) -> Option<std::cmp::Ordering> {
    let a = parse_semver(a)?;
    let b = parse_semver(b)?;
    Some(a.core.cmp(&b.core).then_with(|| compare_pre(&a.pre, &b.pre)))
}

/// `true` when `latest` is strictly newer than `current`.
pub fn is_newer_version(latest: &str, current: &str) -> bool {
    matches!(
        compare_versions(latest, current),
        Some(std::cmp::Ordering::Greater)
    )
}

/// Human readable byte size.
pub fn format_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    let value = bytes as f64;
    if value >= MB {
        format!("{:.1} MB", value / MB)
    } else if value >= KB {
        format!("{:.0} KB", value / KB)
    } else {
        format!("{bytes} B")
    }
}

/// Safe file name for a downloaded asset (no path separators).
pub fn safe_asset_file_name(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned.chars().all(|c| c == '.') {
        "gteam-update".to_string()
    } else {
        cleaned
    }
}

/// Directory used for downloaded update packages.
pub fn update_download_dir(version: &str) -> PathBuf {
    std::env::temp_dir()
        .join("gteam-update")
        .join(safe_asset_file_name(version))
}

/// Finds `GTeam.app` directly inside `dir` or one level down.
pub fn find_app_bundle(dir: &Path) -> Option<PathBuf> {
    let direct = dir.join("GTeam.app");
    if direct.is_dir() {
        return Some(direct);
    }
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path.extension().is_some_and(|ext| ext == "app") {
                return Some(path);
            }
            let nested = path.join("GTeam.app");
            if nested.is_dir() {
                return Some(nested);
            }
        }
    }
    None
}

/// If `exe` lives inside a `.app` bundle (`X.app/Contents/MacOS/gteam`), returns `X.app`.
pub fn app_bundle_for_exe(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    if macos.file_name()? != "MacOS" {
        return None;
    }
    let contents = macos.parent()?;
    if contents.file_name()? != "Contents" {
        return None;
    }
    let bundle = contents.parent()?;
    bundle
        .extension()
        .is_some_and(|ext| ext == "app")
        .then(|| bundle.to_path_buf())
}

/// Finds the `gteam` executable inside an extracted Linux tarball.
pub fn find_linux_binary(dir: &Path) -> Option<PathBuf> {
    let direct = dir.join("gteam");
    if direct.is_file() {
        return Some(direct);
    }
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let nested = path.join("gteam");
            if nested.is_file() {
                return Some(nested);
            }
        }
    }
    None
}

/// Returns `true` when the directory containing `path` accepts new files.
pub fn dir_is_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".gteam-write-probe-{}", std::process::id()));
    match std::fs::File::create(&probe) {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Shell helper that swaps a macOS `.app` bundle after the current process exits and relaunches.
pub const MACOS_SWAP_SCRIPT: &str = r#"#!/bin/sh
# GTeam auto-update helper: wait for the running app to exit, swap the bundle, relaunch.
pid="$1"
src="$2"
dst="$3"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 300 ]; do
  sleep 0.2
  i=$((i+1))
done
backup="${dst}.gteam-backup-$$"
rm -rf "$backup"
if [ -e "$dst" ]; then
  mv "$dst" "$backup" || exit 1
fi
if /usr/bin/ditto "$src" "$dst"; then
  rm -rf "$backup"
else
  rm -rf "$dst"
  [ -e "$backup" ] && mv "$backup" "$dst"
fi
/usr/bin/open -a "$dst"
"#;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn asset(name: &str) -> ReleaseAsset {
        ReleaseAsset {
            name: name.to_string(),
            download_url: format!("https://github.com/ncwtf/gteam/releases/download/v0.6.6/{name}"),
            size: 1,
        }
    }

    fn all_assets() -> Vec<ReleaseAsset> {
        vec![
            asset("GTeam-0.6.6-linux-x86_64.tar.gz"),
            asset("GTeam-0.6.6-windows-x86_64.zip"),
            asset("GTeam-0.6.6-x64-setup.exe"),
            asset("GTeam-0.6.6-macos-x86_64.zip"),
            asset("GTeam-0.6.6-macos-aarch64.zip"),
        ]
    }

    #[test]
    fn selects_matching_asset_for_all_four_targets() {
        let assets = all_assets();
        assert_eq!(
            select_update_asset(&assets, UpdateTarget::WindowsX64).unwrap().name,
            "GTeam-0.6.6-x64-setup.exe"
        );
        assert_eq!(
            select_update_asset(&assets, UpdateTarget::MacOsAarch64).unwrap().name,
            "GTeam-0.6.6-macos-aarch64.zip"
        );
        assert_eq!(
            select_update_asset(&assets, UpdateTarget::MacOsX86_64).unwrap().name,
            "GTeam-0.6.6-macos-x86_64.zip"
        );
        assert_eq!(
            select_update_asset(&assets, UpdateTarget::LinuxX86_64).unwrap().name,
            "GTeam-0.6.6-linux-x86_64.tar.gz"
        );
        assert!(select_update_asset(&assets, UpdateTarget::Unsupported).is_none());
    }

    #[test]
    fn windows_falls_back_to_portable_zip_without_installer() {
        let assets = vec![
            asset("GTeam-0.6.6-windows-x86_64.zip"),
            asset("GTeam-0.6.6-linux-x86_64.tar.gz"),
        ];
        assert_eq!(
            select_update_asset(&assets, UpdateTarget::WindowsX64).unwrap().name,
            "GTeam-0.6.6-windows-x86_64.zip"
        );
        let none = vec![asset("GTeam-0.6.6-macos-aarch64.zip")];
        assert!(select_update_asset(&none, UpdateTarget::WindowsX64).is_none());
        assert!(select_update_asset(&none, UpdateTarget::LinuxX86_64).is_none());
    }

    #[test]
    fn target_detection_maps_os_and_arch() {
        assert_eq!(UpdateTarget::from_os_arch("windows", "x86_64"), UpdateTarget::WindowsX64);
        assert_eq!(UpdateTarget::from_os_arch("macos", "aarch64"), UpdateTarget::MacOsAarch64);
        assert_eq!(UpdateTarget::from_os_arch("macos", "x86_64"), UpdateTarget::MacOsX86_64);
        assert_eq!(UpdateTarget::from_os_arch("linux", "x86_64"), UpdateTarget::LinuxX86_64);
        assert_eq!(UpdateTarget::from_os_arch("linux", "aarch64"), UpdateTarget::Unsupported);
    }

    #[test]
    fn parses_assets_from_github_release_json() {
        let value = json!({
            "tag_name": "v0.6.6",
            "assets": [
                {"name": "GTeam-0.6.6-x64-setup.exe", "browser_download_url": "https://example.com/a.exe", "size": 42},
                {"name": "", "browser_download_url": "https://example.com/x"},
                {"name": "no-url.zip"}
            ]
        });
        let assets = parse_release_assets(&value);
        assert_eq!(assets.len(), 1);
        assert_eq!(assets[0].size, 42);
        assert_eq!(assets[0].download_url, "https://example.com/a.exe");
        assert!(parse_release_assets(&json!({})).is_empty());
    }

    #[test]
    fn semver_comparison_handles_prefixes_lengths_and_prereleases() {
        assert!(is_newer_version("v0.6.6", "0.6.5"));
        assert!(is_newer_version("0.10.0", "0.9.9"));
        assert!(is_newer_version("v1.0.0", "v1.0.0-beta.2"));
        assert!(is_newer_version("0.6.6-beta.10", "0.6.6-beta.2"));
        assert!(!is_newer_version("v0.6.5", "0.6.5"));
        assert!(is_newer_version("0.6.5", "0.6"));
        assert!(!is_newer_version("0.6.4", "0.6.5"));
        assert!(!is_newer_version("0.6.5-beta.1", "0.6.5"));
        assert!(!is_newer_version("not-a-version", "0.6.5"));
        assert!(!is_newer_version("0.6.6", "dev"));
        assert_eq!(compare_versions("v0.6.5+abc", "0.6.5"), Some(std::cmp::Ordering::Equal));
    }

    #[test]
    fn bundle_detection_and_safe_names() {
        assert_eq!(
            app_bundle_for_exe(Path::new("/Applications/GTeam.app/Contents/MacOS/gteam")),
            Some(PathBuf::from("/Applications/GTeam.app"))
        );
        assert_eq!(app_bundle_for_exe(Path::new("/usr/local/bin/gteam")), None);
        assert_eq!(safe_asset_file_name("../GTeam 0.6.6/x.exe"), ".._GTeam_0.6.6_x.exe");
        assert_eq!(format_bytes(3 * 1024 * 1024), "3.0 MB");
    }
}
