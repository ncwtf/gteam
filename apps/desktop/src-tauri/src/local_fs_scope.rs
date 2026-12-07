use std::path::{Component, Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_fs::FsExt;

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn is_fs_root(path: &Path) -> bool {
    let normalized = lexical_normalize(path);
    matches!(
        normalized.components().collect::<Vec<_>>().as_slice(),
        [Component::RootDir]
            | [Component::Prefix(_)]
            | [Component::Prefix(_), Component::RootDir]
    )
}

fn parse_user_path(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("路径不能为空".into());
    }
    if trimmed.contains('\0') {
        return Err("路径无效".into());
    }
    let parsed = PathBuf::from(trimmed);
    if !parsed.is_absolute() {
        return Err("只能授权绝对路径".into());
    }
    if is_fs_root(&parsed) {
        return Err("不能授权盘符根或系统根目录".into());
    }
    Ok(lexical_normalize(&parsed))
}

/// 主窗口才能打开已运行时授权过的绝对路径；拒绝盘符根和 `/`。
pub fn validate_open_user_fs_path(window_label: &str, path: &str) -> Result<PathBuf, String> {
    if window_label != "main" {
        return Err("只能由主窗口打开本地路径".into());
    }
    parse_user_path(path)
}

/// 在用户选定同步根目录或另存目标后，只把这一条路径加入运行时 FS 权限。
/// kind = "dir"：授权该目录及其子目录；kind = "file"：授权该文件及其直接父目录（不递归）。
/// 拒绝盘符根和 `/`；仅主窗口可调用。
#[tauri::command]
pub fn allow_user_fs_path(
    app: AppHandle,
    window: tauri::Window,
    path: String,
    kind: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只能由主窗口授权路径".into());
    }
    let parsed = parse_user_path(&path)?;
    match kind.as_deref().unwrap_or("dir") {
        "file" => allow_file_and_parent(&app, &parsed),
        _ => app
            .fs_scope()
            .allow_directory(&parsed, true)
            .map_err(|err| err.to_string()),
    }
}

/// 用系统文件管理器打开已经在运行时 FS 权限里的路径。
/// 不走 shell.open（默认只允许 http/mailto/tel），因此不会把本地路径误报成权限失败。
/// 拒绝盘符根和 `/`；仅主窗口可调用；不在权限范围里的路径直接拒绝，不会顺便扩大授权。
#[tauri::command]
pub fn open_user_fs_path(app: AppHandle, window: tauri::Window, path: String) -> Result<(), String> {
    let parsed = validate_open_user_fs_path(window.label(), &path)?;
    if !app.fs_scope().is_allowed(&parsed) {
        return Err("没有权限打开该路径，请确认已授权同步根目录".into());
    }
    open::that_detached(&parsed).map_err(|err| err.to_string())
}

fn allow_file_and_parent(app: &AppHandle, path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            if is_fs_root(parent) {
                return Err("不能授权盘符根或系统根目录".into());
            }
            app.fs_scope()
                .allow_directory(parent, false)
                .map_err(|err| err.to_string())?;
        }
    }
    app.fs_scope()
        .allow_file(path)
        .map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::{is_fs_root, parse_user_path, validate_open_user_fs_path};
    use std::path::Path;

    #[test]
    fn rejects_empty_and_relative() {
        assert!(parse_user_path("").is_err());
        assert!(parse_user_path("   ").is_err());
        assert!(parse_user_path("relative/path").is_err());
    }

    #[test]
    fn rejects_unix_root() {
        assert!(is_fs_root(Path::new("/")));
        assert!(is_fs_root(Path::new("/.")));
        assert!(is_fs_root(Path::new("/../")));
        assert!(is_fs_root(Path::new("//")));
        if cfg!(unix) {
            assert!(parse_user_path("/").is_err());
            assert!(parse_user_path("/.").is_err());
            assert!(parse_user_path("/..").is_err());
            assert!(parse_user_path("/tmp/../").is_err());
        }
    }

    #[test]
    fn accepts_non_root_absolute_paths() {
        if cfg!(windows) {
            assert!(parse_user_path(r"D:\DATA\gteam").is_ok());
            assert!(parse_user_path(r"D:\DATA\gteam\..").is_ok());
            assert!(parse_user_path(r"D:\").is_err());
            assert!(parse_user_path(r"D:").is_err());
            assert!(parse_user_path("D:/").is_err());
            assert!(parse_user_path(r"C:\.").is_err());
            assert!(parse_user_path(r"D:\DATA\gteam\..\..").is_err());
        } else {
            assert!(parse_user_path("/home/hunter/gteam").is_ok());
            assert!(parse_user_path("/tmp").is_ok());
            assert!(parse_user_path("/tmp/.").is_ok());
            assert!(parse_user_path("/home/hunter/../gteam").is_ok());
        }
    }

    #[test]
    fn open_rejects_non_main_window() {
        let err = validate_open_user_fs_path("preview-1", "/tmp/gteam-sync").unwrap_err();
        assert!(err.contains("主窗口"), "{err}");
    }

    #[test]
    fn open_rejects_fs_roots() {
        if cfg!(windows) {
            let err = validate_open_user_fs_path("main", r"D:\").unwrap_err();
            assert!(err.contains("根"), "{err}");
            assert!(validate_open_user_fs_path("main", r"C:").is_err());
        } else {
            let err = validate_open_user_fs_path("main", "/").unwrap_err();
            assert!(err.contains("根"), "{err}");
            assert!(validate_open_user_fs_path("main", "/.").is_err());
        }
    }

    #[test]
    fn open_accepts_main_non_root() {
        if cfg!(windows) {
            assert!(validate_open_user_fs_path("main", r"D:\DATA\gteam\Mi_team").is_ok());
        } else {
            assert!(validate_open_user_fs_path("main", "/tmp/gteam-sync").is_ok());
        }
    }
}
