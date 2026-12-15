use std::path::{Path, PathBuf};
use tauri::Manager;

/// Absolute path of the MCP sidecar shipped inside the app bundle.
/// IDEs launch this binary themselves, so the path has to be absolute and
/// must not point at a development checkout.
#[tauri::command]
pub fn mcp_server_path(app: tauri::AppHandle) -> Result<String, String> {
    bundled_binary_path(
        &app,
        crate::mcp_sidecar_path::SIDECAR_STEM,
        crate::mcp_sidecar_path::missing_message,
    )
    .and_then(config_path_for_ide)
}

/// 写进 IDE 配置的路径：去掉 Windows verbatim 前缀；macOS 上被 App Translocation 的路径直接拒绝。
fn config_path_for_ide(path: PathBuf) -> Result<String, String> {
    if crate::mcp_sidecar_path::is_app_translocated(&path) {
        return Err(crate::mcp_sidecar_path::TRANSLOCATED_MESSAGE.to_string());
    }
    Ok(crate::mcp_sidecar_path::config_command_path(&path))
}

/// Absolute path of the gteam-cred helper that reads the OS credential store.
#[tauri::command]
pub fn cred_helper_path(app: tauri::AppHandle) -> Result<String, String> {
    bundled_binary_path(
        &app,
        crate::mcp_sidecar_path::CRED_HELPER_STEM,
        crate::mcp_sidecar_path::cred_helper_missing_message,
    )
    .and_then(config_path_for_ide)
}

/// Existence check that is not limited to the webview filesystem scope.
/// Program Files, /usr/bin and the app bundle sit outside $HOME.
#[tauri::command]
pub fn paths_exist(paths: Vec<String>) -> Vec<bool> {
    paths
        .into_iter()
        .map(|path| Path::new(&path).is_file())
        .collect()
}

fn current_executable() -> Option<PathBuf> {
    // Same executable path the shell plugin uses for `sidecar()`, including
    // canonicalization. Fall back to the raw path if that lookup fails.
    tauri::utils::platform::current_exe()
        .ok()
        .or_else(|| std::env::current_exe().ok())
}

fn bundled_binary_path(
    app: &tauri::AppHandle,
    stem: &str,
    missing: fn(&str, bool) -> String,
) -> Result<PathBuf, String> {
    let triple = env!("GTEAM_TARGET_TRIPLE");
    let windows = cfg!(windows);
    let exe = current_executable();
    let resource = app.path().resource_dir().ok();
    let candidates = crate::mcp_sidecar_path::binary_candidate_paths(
        exe.as_deref(),
        resource.as_deref(),
        triple,
        windows,
        stem,
    );
    crate::mcp_sidecar_path::first_existing(&candidates).ok_or_else(|| missing(triple, windows))
}

fn mcp_sidecar_path_for(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    bundled_binary_path(
        app,
        crate::mcp_sidecar_path::SIDECAR_STEM,
        crate::mcp_sidecar_path::missing_message,
    )
}

/// 客户端退出时停止本应用附带的 gteam-mcp sidecar。
/// IDE 自行拉起的、路径与本安装一致的进程也会被停掉，避免退出后仍留在后台。
pub fn stop_mcp_sidecars(app: &tauri::AppHandle) {
    let path = mcp_sidecar_path_for(app).ok();
    crate::mcp_sidecar_stop::stop_sidecar_processes(path.as_deref());
}
