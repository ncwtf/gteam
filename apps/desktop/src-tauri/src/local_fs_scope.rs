use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_fs::FsExt;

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
    Ok(parsed)
}

/// 在用户选定同步根目录或另存目标后，只把这一条路径加入运行时 FS 权限。
/// kind = "dir"：授权该目录及其子目录；kind = "file"：授权该文件及其直接父目录（不递归）。
#[tauri::command]
pub fn allow_user_fs_path(
    app: AppHandle,
    path: String,
    kind: Option<String>,
) -> Result<(), String> {
    let parsed = parse_user_path(&path)?;
    match kind.as_deref().unwrap_or("dir") {
        "file" => allow_file_and_parent(&app, &parsed),
        _ => app
            .fs_scope()
            .allow_directory(&parsed, true)
            .map_err(|err| err.to_string()),
    }
}

fn allow_file_and_parent(app: &AppHandle, path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if parent.as_os_str().is_empty() {
            // ignore
        } else {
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
    use super::parse_user_path;

    #[test]
    fn rejects_empty_and_relative() {
        assert!(parse_user_path("").is_err());
        assert!(parse_user_path("   ").is_err());
        assert!(parse_user_path("relative/path").is_err());
    }

    #[test]
    fn accepts_absolute_paths() {
        if cfg!(windows) {
            assert!(parse_user_path(r"D:\DATA\gteam").is_ok());
        } else {
            assert!(parse_user_path("/home/hunter/gteam").is_ok());
        }
    }
}
