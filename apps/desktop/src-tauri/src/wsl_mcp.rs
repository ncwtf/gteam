use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn wsl_exe() -> &'static str {
    "wsl.exe"
}

fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && ((bytes[0] == 0xff && bytes[1] == 0xfe) || (bytes.first().copied().unwrap_or(1) != 0 && bytes.get(1) == Some(&0)))
    {
        let count = bytes.len() / 2;
        let mut units = Vec::with_capacity(count);
        for chunk in bytes.chunks_exact(2) {
            units.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        return String::from_utf16_lossy(&units)
            .trim_start_matches('\u{feff}')
            .to_string();
    }
    String::from_utf8_lossy(bytes)
        .trim_start_matches('\u{feff}')
        .to_string()
}

fn run_wsl(args: &[&str]) -> Result<(String, String, i32), String> {
    let output = Command::new(wsl_exe())
        .args(args)
        .output()
        .map_err(|err| format!("无法运行 wsl.exe: {err}"))?;
    let stdout = decode_wsl_output(&output.stdout);
    let stderr = decode_wsl_output(&output.stderr);
    let code = output.status.code().unwrap_or(-1);
    Ok((stdout, stderr, code))
}

fn run_wsl_in_distro(distro: &str, bash: &str) -> Result<String, String> {
    let (stdout, stderr, code) = run_wsl(&["-d", distro, "--", "bash", "-lc", bash])?;
    if code != 0 {
        let detail = if stderr.trim().is_empty() { stdout } else { stderr };
        return Err(detail.trim().to_string().if_empty("WSL 命令失败"));
    }
    Ok(stdout)
}

trait IfEmpty {
    fn if_empty(self, fallback: &str) -> String;
}

impl IfEmpty for String {
    fn if_empty(self, fallback: &str) -> String {
        if self.is_empty() {
            fallback.to_string()
        } else {
            self
        }
    }
}

fn assert_safe_distro(distro: &str) -> Result<(), String> {
    if distro.is_empty() || distro.len() > 64 {
        return Err("发行版名称无效".into());
    }
    if !distro
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.')
    {
        return Err("发行版名称无效".into());
    }
    Ok(())
}

fn windows_path_to_wsl(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    if let Some((drive, rest)) = normalized.split_once(':') {
        if drive.len() == 1 && drive.chars().next().is_some_and(|ch| ch.is_ascii_alphabetic()) {
            return format!("/mnt/{}{}", drive.to_ascii_lowercase(), rest);
        }
    }
    normalized
}

/// 列出已安装的 WSL 发行版原文，给前端解析。非 Windows 返回空字符串。
#[tauri::command]
pub fn list_wsl_distros_raw() -> Result<String, String> {
    if !cfg!(windows) {
        return Ok(String::new());
    }
    if let Ok((stdout, _, 0)) = run_wsl(&["-l", "-v", "--utf8"]) {
        if !stdout.trim().is_empty() {
            return Ok(stdout);
        }
    }
    let (stdout, stderr, code) = run_wsl(&["-l", "-v"])?;
    if code != 0 && stdout.trim().is_empty() {
        return Err(stderr.trim().to_string().if_empty("列出 WSL 发行版失败"));
    }
    Ok(stdout)
}

#[tauri::command]
pub fn resolve_host_ips(host: String) -> Result<Vec<String>, String> {
    let host = host.trim();
    if host.is_empty() {
        return Ok(vec![]);
    }
    let lookup = if host.contains(':') && !host.contains('.') {
        host.to_string()
    } else {
        format!("{host}:0")
    };
    match lookup.parse::<std::net::SocketAddr>() {
        Ok(addr) => Ok(vec![addr.ip().to_string()]),
        Err(_) => {
            let addrs = std::net::ToSocketAddrs::to_socket_addrs(&lookup)
                .map_err(|err| format!("无法解析 {host}: {err}"))?;
            let mut ips: Vec<String> = addrs.map(|addr| addr.ip().to_string()).collect();
            ips.sort();
            ips.dedup();
            Ok(ips)
        }
    }
}

pub fn linux_wsl_sidecar_names() -> [&'static str; 4] {
    [
        "gteam-mcp-x86_64-unknown-linux-gnu",
        "gteam-mcp-aarch64-unknown-linux-gnu",
        "gteam-mcp-linux-x64",
        "gteam-mcp-linux",
    ]
}

pub fn linux_wsl_sidecar_candidates(
    current_exe: Option<&Path>,
    resource_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut push = |path: PathBuf| {
        if !paths.iter().any(|existing| existing == &path) {
            paths.push(path);
        }
    };
    let mut push_dir = |dir: &Path| {
        for name in linux_wsl_sidecar_names() {
            push(dir.join(name));
            push(dir.join("binaries").join(name));
            push(dir.join("resources").join(name));
        }
    };
    if let Some(exe) = current_exe {
        if let Some(dir) = exe.parent() {
            let dir = if dir.ends_with("deps") {
                dir.parent().unwrap_or(dir)
            } else {
                dir
            };
            push_dir(dir);
        }
    }
    if let Some(resource_dir) = resource_dir {
        push_dir(resource_dir);
        if let Some(parent) = resource_dir.parent() {
            push_dir(parent);
        }
    }
    paths
}

fn first_existing(paths: &[PathBuf]) -> Option<PathBuf> {
    paths.iter().find(|path| path.is_file()).cloned()
}

#[tauri::command]
pub fn linux_mcp_sidecar_path(app: tauri::AppHandle) -> Result<String, String> {
    use tauri::Manager;
    let exe = tauri::utils::platform::current_exe()
        .ok()
        .or_else(|| std::env::current_exe().ok());
    let resource = app.path().resource_dir().ok();
    first_existing(&linux_wsl_sidecar_candidates(exe.as_deref(), resource.as_deref()))
        .map(|path| path.to_string_lossy().to_string())
        .ok_or_else(|| "未找到给 WSL 使用的 Linux 版 gteam-mcp。请在安装包中附带 gteam-mcp-x86_64-unknown-linux-gnu。".to_string())
}

#[tauri::command]
pub fn read_wsl_cursor_mcp(distro: String) -> Result<Option<String>, String> {
    assert_safe_distro(&distro)?;
    if !cfg!(windows) {
        return Err("当前系统不是 Windows，没有 WSL".into());
    }
    let (stdout, stderr, code) = run_wsl(&[
        "-d",
        &distro,
        "--",
        "bash",
        "-lc",
        "if [ -f \"$HOME/.cursor/mcp.json\" ]; then cat \"$HOME/.cursor/mcp.json\"; else exit 44; fi",
    ])?;
    if code == 44 {
        return Ok(None);
    }
    if code != 0 {
        let detail = if stderr.trim().is_empty() { stdout } else { stderr };
        return Err(detail.trim().to_string().if_empty("读取 WSL mcp.json 失败"));
    }
    Ok(Some(stdout))
}

#[tauri::command]
pub fn wsl_paths_exist(distro: String, paths: Vec<String>) -> Result<Vec<bool>, String> {
    assert_safe_distro(&distro)?;
    if !cfg!(windows) {
        return Ok(paths.iter().map(|_| false).collect());
    }
    let mut flags = Vec::with_capacity(paths.len());
    for path in paths {
        if path.is_empty() || path.contains(['\n', '\r', ';', '|', '&']) {
            flags.push(false);
            continue;
        }
        let script = format!(
            "if [ -e {quoted} ]; then echo yes; else echo no; fi",
            quoted = sh_single(&expand_home_for_test(&path))
        );
        match run_wsl_in_distro(&distro, &script) {
            Ok(out) => flags.push(out.trim() == "yes"),
            Err(_) => flags.push(false),
        }
    }
    Ok(flags)
}

fn expand_home_for_test(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        format!("$HOME/{rest}")
    } else if path == "~" {
        "$HOME".into()
    } else {
        path.to_string()
    }
}

fn sh_single(value: &str) -> String {
    format!("'{}'", value.replace('\'', r#"'"'"'"#))
}

#[tauri::command]
pub fn install_wsl_cursor_mcp(
    app: tauri::AppHandle,
    distro: String,
    mcp_json: String,
    credentials_json: Option<String>,
    linux_binary: Option<String>,
) -> Result<String, String> {
    assert_safe_distro(&distro)?;
    if !cfg!(windows) {
        return Err("当前系统不是 Windows，没有 WSL".into());
    }
    let binary = match linux_binary.filter(|item| !item.is_empty()) {
        Some(path) => PathBuf::from(path),
        None => PathBuf::from(linux_mcp_sidecar_path(app)?),
    };
    if !binary.is_file() {
        return Err("未找到给 WSL 使用的 Linux 版 gteam-mcp".into());
    }
    let wsl_binary = windows_path_to_wsl(&binary.to_string_lossy());
    let temp = std::env::temp_dir().join(format!("gteam-wsl-mcp-{}.json", std::process::id()));
    fs::write(&temp, mcp_json.as_bytes()).map_err(|err| format!("无法写入临时配置: {err}"))?;
    let wsl_json = windows_path_to_wsl(&temp.to_string_lossy());
    let creds = credentials_json.filter(|item| !item.is_empty());
    let temp_creds = std::env::temp_dir().join(format!("gteam-wsl-creds-{}.json", std::process::id()));
    let mut creds_part = String::new();
    if let Some(contents) = creds.as_ref() {
        fs::write(&temp_creds, contents.as_bytes()).map_err(|err| format!("无法写入临时凭据: {err}"))?;
        let wsl_creds = windows_path_to_wsl(&temp_creds.to_string_lossy());
        creds_part = format!(
            "; mkdir -p \"$HOME/.gteam\"; cp {creds} \"$HOME/.gteam/mcp-credentials.json\"; chmod 600 \"$HOME/.gteam/mcp-credentials.json\"",
            creds = sh_single(&wsl_creds),
        );
    }
    let script = format!(
        "set -e; mkdir -p \"$HOME/.local/share/gteam\" \"$HOME/.cursor\"; cp {bin} \"$HOME/.local/share/gteam/gteam-mcp\"; chmod +x \"$HOME/.local/share/gteam/gteam-mcp\"; cp {cfg} \"$HOME/.cursor/mcp.json\"{creds_part}",
        bin = sh_single(&wsl_binary),
        cfg = sh_single(&wsl_json),
        creds_part = creds_part,
    );
    let result = run_wsl_in_distro(&distro, &script);
    let _ = fs::remove_file(&temp);
    let _ = fs::remove_file(&temp_creds);
    result?;
    Ok(format!(
        "已写入 {distro} 的 ~/.cursor/mcp.json，令牌写在 ~/.gteam/mcp-credentials.json，MCP 程序在 ~/.local/share/gteam/gteam-mcp"
    ))
}

#[tauri::command]
pub fn write_restricted_file(path: String, contents: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("无法创建目录: {err}"))?;
    }
    fs::write(&path, contents.as_bytes()).map_err(|err| format!("无法写入文件: {err}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .map_err(|err| format!("无法设置文件权限: {err}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_utf16le_list() {
        let mut bytes = Vec::new();
        for unit in "* Ubuntu  Running  2\n".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let text = decode_wsl_output(&bytes);
        assert!(text.contains("Ubuntu"));
    }

    #[test]
    fn converts_windows_path() {
        assert_eq!(
            windows_path_to_wsl(r"C:\Users\hunter\gteam-mcp-linux"),
            "/mnt/c/Users/hunter/gteam-mcp-linux"
        );
    }

    #[test]
    fn rejects_unsafe_distro() {
        assert!(assert_safe_distro("Ubuntu-22.04").is_ok());
        assert!(assert_safe_distro("bad;rm").is_err());
    }
}
