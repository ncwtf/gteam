//! Non-secret persisted application settings and OS keyring token helpers.
//!
//! Settings are written to a platform-standard config directory as `settings.json` using an
//! atomic temp-file + rename write:
//! - Windows: `%APPDATA%\GTeam\settings.json`
//! - macOS: `~/Library/Application Support/GTeam/settings.json`
//! - Linux: `$XDG_CONFIG_HOME/gteam/settings.json` or `~/.config/gteam/settings.json`
//!
//! Tokens and passwords are NEVER stored in `settings.json`. They live in the OS keyring under
//! the same service name/key format used by GTeam 0.3.8 (`com.gteam.desktop` + canonical server
//! URL) so existing credentials keep working after upgrading.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

/// Keyring service name, matching 0.3.8 `apps/desktop/src-tauri/src/keyring_store.rs`.
pub const KEYRING_SERVICE: &str = "com.gteam.desktop";

/// Persisted non-secret application settings.
///
/// This struct intentionally has no token/password/secret field; credentials are only stored
/// through the OS keyring helpers below.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    pub server_url: String,
    pub email: String,
    pub last_project_id: Option<String>,
    pub dark_mode: bool,
    /// `"readonly"` or `"cli"`.
    pub runner_mode: String,
    pub cli_preset: String,
    pub cli_program: String,
    pub cli_args: String,
    pub cli_adapter_name: String,
    /// project_id -> local repository path.
    pub repo_roots: HashMap<String, String>,
    /// project_id -> last read chat message id (non-secret unread tracking).
    #[serde(default)]
    pub last_read_message_ids: HashMap<String, String>,
    /// project_id -> timestamp of the last read chat message.
    #[serde(default)]
    pub last_read_timestamps: HashMap<String, String>,
    pub tutorial_completed: bool,
    pub tutorial_dismissed: bool,
    pub migrated_from_v038: bool,
    /// Last main-window content width in logical pixels (clamped before use).
    pub window_width: f32,
    /// Last main-window content height in logical pixels (clamped before use).
    pub window_height: f32,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            server_url: String::new(),
            email: String::new(),
            last_project_id: None,
            dark_mode: false,
            runner_mode: "readonly".to_string(),
            cli_preset: "claude-code".to_string(),
            cli_program: "claude".to_string(),
            cli_args: "-p".to_string(),
            cli_adapter_name: "claude-code".to_string(),
            repo_roots: HashMap::new(),
            last_read_message_ids: HashMap::new(),
            last_read_timestamps: HashMap::new(),
            tutorial_completed: false,
            tutorial_dismissed: false,
            migrated_from_v038: false,
            window_width: DEFAULT_WINDOW_WIDTH,
            window_height: DEFAULT_WINDOW_HEIGHT,
        }
    }
}

/// Default main-window content size in logical pixels.
pub const DEFAULT_WINDOW_WIDTH: f32 = 1180.0;
pub const DEFAULT_WINDOW_HEIGHT: f32 = 780.0;
/// Safe bounds for persisted main-window geometry.
pub const MIN_WINDOW_WIDTH: f32 = 800.0;
pub const MAX_WINDOW_WIDTH: f32 = 3840.0;
pub const MIN_WINDOW_HEIGHT: f32 = 560.0;
pub const MAX_WINDOW_HEIGHT: f32 = 2160.0;

/// Clamps a window size into safe bounds so a saved size from a larger or disconnected
/// display can never place the main window off-screen or unusably small.
pub fn clamp_window_size(width: f32, height: f32) -> (f32, f32) {
    let clamp_axis = |value: f32, fallback: f32, min: f32, max: f32| -> f32 {
        if !value.is_finite() || value <= 0.0 {
            fallback
        } else {
            value.clamp(min, max)
        }
    };
    (
        clamp_axis(width, DEFAULT_WINDOW_WIDTH, MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH),
        clamp_axis(
            height,
            DEFAULT_WINDOW_HEIGHT,
            MIN_WINDOW_HEIGHT,
            MAX_WINDOW_HEIGHT,
        ),
    )
}

/// Platform-standard config directory for GTeam.
pub fn config_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let appdata = std::env::var_os("APPDATA").filter(|value| !value.is_empty())?;
        return Some(PathBuf::from(appdata).join("GTeam"));
    }
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME").filter(|value| !value.is_empty())?;
        return Some(
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("GTeam"),
        );
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|value| !value.is_empty()) {
            return Some(PathBuf::from(xdg).join("gteam"));
        }
        let home = std::env::var_os("HOME")
            .filter(|value| !value.is_empty())
            .or_else(|| std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()))?;
        Some(PathBuf::from(home).join(".config").join("gteam"))
    }
}

/// Full path to `settings.json`.
pub fn settings_path() -> Option<PathBuf> {
    config_dir().map(|dir| dir.join("settings.json"))
}

/// Path to the legacy 0.3.8-era UI prefs file (`~/.config/gteam-cpui/ui-prefs.json`).
pub fn legacy_prefs_path() -> Option<PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(xdg).join("gteam-cpui").join("ui-prefs.json"));
    }
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()))?;
    Some(
        PathBuf::from(home)
            .join(".config")
            .join("gteam-cpui")
            .join("ui-prefs.json"),
    )
}

#[derive(Debug, Default, Deserialize)]
struct LegacyUiPrefs {
    #[serde(default)]
    dismissed: bool,
    #[serde(default)]
    completed: bool,
}

/// Parses `settings.json` contents.
pub fn parse_settings(text: &str) -> Result<AppSettings, String> {
    serde_json::from_str::<AppSettings>(text).map_err(|error| format!("解析设置失败：{error}"))
}

/// Loads settings from an explicit path; a missing file yields defaults.
pub fn load_from_path(path: &Path) -> Result<AppSettings, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => parse_settings(&text),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(AppSettings::default()),
        Err(error) => Err(format!("读取设置失败：{error}")),
    }
}

/// Loads settings, performing the one-time fallback read of legacy UI prefs when
/// `settings_path` does not exist yet.
pub fn load_with_legacy_fallback(
    settings_path: &Path,
    legacy_path: &Path,
) -> Result<AppSettings, String> {
    match std::fs::read_to_string(settings_path) {
        Ok(text) => parse_settings(&text),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            match std::fs::read_to_string(legacy_path) {
                Ok(text) => {
                    let legacy = serde_json::from_str::<LegacyUiPrefs>(&text).unwrap_or_default();
                    Ok(AppSettings {
                        tutorial_dismissed: legacy.dismissed,
                        tutorial_completed: legacy.completed,
                        migrated_from_v038: true,
                        ..AppSettings::default()
                    })
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    Ok(AppSettings::default())
                }
                Err(error) => Err(format!("读取旧版界面偏好失败：{error}")),
            }
        }
        Err(error) => Err(format!("读取设置失败：{error}")),
    }
}

/// Loads settings from the platform-standard location with legacy fallback.
pub fn load_settings() -> Result<AppSettings, String> {
    let Some(path) = settings_path() else {
        return Ok(AppSettings::default());
    };
    match legacy_prefs_path() {
        Some(legacy) => load_with_legacy_fallback(&path, &legacy),
        None => load_from_path(&path),
    }
}

/// Atomically writes settings to `path` (temp file + rename).
pub fn save_to_path(path: &Path, settings: &AppSettings) -> Result<(), String> {
    if let Some(parent) = path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建设置目录失败：{error}"))?;
    }
    let json = serde_json::to_string_pretty(settings)
        .map_err(|error| format!("序列化设置失败：{error}"))?;
    atomic_write(path, json.as_bytes())
}

/// Saves settings to the platform-standard location.
pub fn save_settings(settings: &AppSettings) -> Result<(), String> {
    let Some(path) = settings_path() else {
        return Err("无法确定设置目录".into());
    };
    save_to_path(&path, settings)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "设置文件名无效".to_string())?;
    let sequence = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp_path = parent.join(format!(
        ".{file_name}.tmp-{}-{sequence}",
        std::process::id()
    ));

    let write_result = (|| -> Result<(), String> {
        let mut file = std::fs::File::create(&temp_path)
            .map_err(|error| format!("创建临时设置文件失败：{error}"))?;
        file.write_all(bytes)
            .map_err(|error| format!("写入临时设置文件失败：{error}"))?;
        file.flush()
            .map_err(|error| format!("刷新临时设置文件失败：{error}"))?;
        file.sync_all()
            .map_err(|error| format!("同步临时设置文件失败：{error}"))?;
        drop(file);
        std::fs::rename(&temp_path, path)
            .map_err(|error| format!("替换设置文件失败：{error}"))?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&temp_path);
    }
    write_result
}

// ---------------------------------------------------------------------------
// OS keyring token helpers (compatible with GTeam 0.3.8)
// ---------------------------------------------------------------------------

/// Canonicalizes a server URL for keyring lookup: trim whitespace and trailing slashes.
pub fn canonical_server_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

fn entry_urls(server_url: &str) -> Vec<String> {
    let canonical = canonical_server_url(server_url);
    let raw = server_url.trim().to_string();
    if raw.is_empty() || raw == canonical {
        vec![canonical]
    } else {
        vec![canonical, raw]
    }
}

/// keyring 2.3 maps a missing credential to `Error::NoEntry` (Windows `ERROR_NOT_FOUND` 1168);
/// deleting/reading a missing entry is not an error for session restore.
fn is_missing_keyring_entry(err: &keyring::Error) -> bool {
    match err {
        keyring::Error::NoEntry => true,
        other => {
            let text = other.to_string().to_ascii_lowercase();
            text.contains("no matching entry")
                || text.contains("error_not_found")
                || text.contains("element not found")
                || text.contains("noentry")
                || text.contains("error code 1168")
        }
    }
}

/// Stores a session token in the OS keyring under the canonical server URL.
pub fn store_token(server_url: &str, token: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &canonical_server_url(server_url))
        .map_err(|error| format!("Failed to create keyring entry: {error}"))?;
    entry
        .set_password(token)
        .map_err(|error| format!("Failed to store token: {error}"))?;
    Ok(())
}

/// Alias for [`store_token`] used by the UI session flow.
pub fn save_token(server_url: &str, token: &str) -> Result<(), String> {
    store_token(server_url, token)
}

/// Loads a session token from the OS keyring; a missing entry returns `Ok(None)`.
pub fn load_token(server_url: &str) -> Result<Option<String>, String> {
    let mut last_error: Option<String> = None;
    for url in entry_urls(server_url) {
        let entry = keyring::Entry::new(KEYRING_SERVICE, &url)
            .map_err(|error| format!("Failed to create keyring entry: {error}"))?;
        match entry.get_password() {
            Ok(token) if !token.is_empty() => return Ok(Some(token)),
            Ok(_) => {}
            Err(error) if is_missing_keyring_entry(&error) => {}
            Err(error) => last_error = Some(format!("Failed to retrieve token: {error}")),
        }
    }
    match last_error {
        Some(error) => Err(error),
        None => Ok(None),
    }
}

/// Deletes a session token from the OS keyring; a missing entry returns `Ok(())`.
pub fn delete_token(server_url: &str) -> Result<(), String> {
    for url in entry_urls(server_url) {
        let entry = keyring::Entry::new(KEYRING_SERVICE, &url)
            .map_err(|error| format!("Failed to create keyring entry: {error}"))?;
        match entry.delete_password() {
            Ok(()) => {}
            Err(error) if is_missing_keyring_entry(&error) => {}
            Err(error) => return Err(format!("Failed to delete token: {error}")),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gteam-session-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn atomic_save_and_load_round_trip_settings() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("nested").join("settings.json");
        let mut settings = AppSettings::default();
        settings.server_url = "https://gteam.example.com".into();
        settings.email = "ada@example.com".into();
        settings.last_project_id = Some("proj-1".into());
        settings.dark_mode = true;
        settings.runner_mode = "cli".into();
        settings.cli_preset = "codex".into();
        settings.cli_program = "codex".into();
        settings.cli_args = "exec -".into();
        settings.cli_adapter_name = "codex".into();
        settings
            .repo_roots
            .insert("proj-1".into(), "/tmp/repo".into());
        settings
            .last_read_message_ids
            .insert("proj-1".into(), "msg-9".into());
        settings
            .last_read_timestamps
            .insert("proj-1".into(), "2026-12-24T00:00:00Z".into());
        settings.tutorial_completed = true;
        settings.tutorial_dismissed = true;
        settings.migrated_from_v038 = true;

        save_to_path(&path, &settings).unwrap();
        assert!(path.exists());
        let loaded = load_from_path(&path).unwrap();
        assert_eq!(loaded, settings);

        // No temp files left behind after a successful atomic write.
        let names: Vec<String> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["settings.json".to_string()]);

        // Overwrite works and stays atomic.
        settings.dark_mode = false;
        save_to_path(&path, &settings).unwrap();
        assert_eq!(load_from_path(&path).unwrap().dark_mode, false);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_from_missing_path_returns_defaults_and_corrupt_is_an_error() {
        let dir = temp_dir("missing");
        let missing = dir.join("settings.json");
        assert_eq!(load_from_path(&missing).unwrap(), AppSettings::default());

        std::fs::write(&missing, "{not json").unwrap();
        assert!(load_from_path(&missing).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn canonical_server_url_trims_whitespace_and_trailing_slashes() {
        assert_eq!(
            canonical_server_url("http://192.168.1.200:3000/"),
            "http://192.168.1.200:3000"
        );
        assert_eq!(
            canonical_server_url("  https://team.example.com///  "),
            "https://team.example.com"
        );
        assert_eq!(canonical_server_url("   "), "");
        assert_eq!(
            entry_urls("http://192.168.1.200:3000/"),
            vec![
                "http://192.168.1.200:3000".to_string(),
                "http://192.168.1.200:3000/".to_string()
            ]
        );
    }

    #[test]
    fn legacy_ui_prefs_migrate_once_when_settings_are_missing() {
        let dir = temp_dir("legacy");
        let settings = dir.join("GTeam").join("settings.json");
        let legacy = dir.join("gteam-cpui").join("ui-prefs.json");
        std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        std::fs::write(&legacy, r#"{"dismissed":true,"completed":false}"#).unwrap();

        let migrated = load_with_legacy_fallback(&settings, &legacy).unwrap();
        assert!(migrated.migrated_from_v038);
        assert!(migrated.tutorial_dismissed);
        assert!(!migrated.tutorial_completed);
        assert_eq!(migrated.runner_mode, "readonly");

        // Once settings.json exists, it wins and legacy prefs are no longer consulted.
        let mut saved = migrated.clone();
        saved.tutorial_completed = true;
        saved.migrated_from_v038 = false;
        save_to_path(&settings, &saved).unwrap();
        std::fs::write(&legacy, r#"{"dismissed":false,"completed":false}"#).unwrap();
        let loaded = load_with_legacy_fallback(&settings, &legacy).unwrap();
        assert_eq!(loaded, saved);

        // Missing legacy file -> plain defaults.
        let fresh = dir.join("fresh").join("settings.json");
        let loaded = load_with_legacy_fallback(&fresh, &dir.join("none.json")).unwrap();
        assert_eq!(loaded, AppSettings::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn window_geometry_clamps_and_falls_back_safely() {
        assert_eq!(
            clamp_window_size(500.0, 300.0),
            (800.0, 560.0)
        );
        assert_eq!(
            clamp_window_size(5000.0, 3000.0),
            (3840.0, 2160.0)
        );
        assert_eq!(
            clamp_window_size(1200.0, 800.0),
            (1200.0, 800.0)
        );
        // Invalid/non-positive saved values fall back to the default size.
        assert_eq!(
            clamp_window_size(f32::NAN, 0.0),
            (1180.0, 780.0)
        );
        assert_eq!(
            clamp_window_size(-100.0, f32::INFINITY),
            (1180.0, 780.0)
        );

        let mut settings = AppSettings::default();
        settings.window_width = 1280.0;
        settings.window_height = 820.0;
        let text = serde_json::to_string(&settings).unwrap();
        let round_trip = parse_settings(&text).unwrap();
        assert_eq!(round_trip.window_width, 1280.0);
        assert_eq!(round_trip.window_height, 820.0);
        // Older settings.json without geometry fields still load defaults.
        let legacy = parse_settings(r#"{"server_url":"https://example.com"}"#).unwrap();
        assert_eq!(legacy.window_width, DEFAULT_WINDOW_WIDTH);
        assert_eq!(legacy.window_height, DEFAULT_WINDOW_HEIGHT);
    }

    #[test]
    fn app_settings_has_no_token_or_password_fields() {
        let value = serde_json::to_value(AppSettings::default()).unwrap();
        let object = value.as_object().unwrap();
        for key in object.keys() {
            let lower = key.to_ascii_lowercase();
            assert!(!lower.contains("token"), "unexpected secret-like field {key}");
            assert!(!lower.contains("password"), "unexpected secret-like field {key}");
            assert!(!lower.contains("secret"), "unexpected secret-like field {key}");
        }
        let fields = [
            "server_url",
            "email",
            "last_project_id",
            "dark_mode",
            "runner_mode",
            "cli_preset",
            "cli_program",
            "cli_args",
            "cli_adapter_name",
            "repo_roots",
            "last_read_message_ids",
            "last_read_timestamps",
            "tutorial_completed",
            "tutorial_dismissed",
            "migrated_from_v038",
            "window_width",
            "window_height",
        ];
        for field in fields {
            assert!(object.contains_key(field), "missing settings field {field}");
        }
        assert_eq!(object.len(), fields.len());
    }
}
