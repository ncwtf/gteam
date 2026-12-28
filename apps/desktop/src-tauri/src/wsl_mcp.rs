use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

fn wsl_exe() -> &'static str {
    "wsl.exe"
}

/// 解码 wsl.exe 输出（部分版本输出 UTF-16LE）。mcp_verify 也用它读取经 wsl.exe 启动的进程输出。
pub(crate) fn decode_output(bytes: &[u8]) -> String {
    decode_wsl_output(bytes)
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

const WSL_LIST_TIMEOUT: Duration = Duration::from_secs(8);
const WSL_INSPECT_TIMEOUT: Duration = Duration::from_secs(8);
const WSL_INSTALL_TIMEOUT: Duration = Duration::from_secs(90);
const RESOLVE_HOST_TIMEOUT: Duration = Duration::from_secs(3);

fn kill_process(pid: u32) {
    #[cfg(windows)]
    {
        let mut command = Command::new("taskkill");
        crate::process_win::hide_console(&mut command);
        let _ = command.args(["/PID", &pid.to_string(), "/T", "/F"]).status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
    }
}

fn run_wsl(args: &[&str]) -> Result<(String, String, i32), String> {
    run_wsl_timeout(args, WSL_INSPECT_TIMEOUT)
}

fn run_wsl_timeout(args: &[&str], timeout: Duration) -> Result<(String, String, i32), String> {
    run_wsl_timeout_with_stdin(args, None, timeout)
}

fn run_wsl_timeout_with_stdin(
    args: &[&str],
    stdin_text: Option<&str>,
    timeout: Duration,
) -> Result<(String, String, i32), String> {
    let mut command = Command::new(wsl_exe());
    crate::process_win::hide_console(&mut command);
    let mut child = command
        .args(args)
        .stdin(if stdin_text.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("无法运行 wsl.exe: {err}"))?;
    if let Some(text) = stdin_text {
        // 脚本经 stdin 交给 /bin/sh -s。写完立刻关掉 stdin，让 sh 读到 EOF 后开始执行。
        if let Some(mut stdin) = child.stdin.take() {
            use std::io::Write;
            let mut payload = text.as_bytes().to_vec();
            if !payload.ends_with(b"\n") {
                payload.push(b'\n');
            }
            let _ = stdin.write_all(&payload);
        }
    }
    let pid = child.id();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    match rx.recv_timeout(timeout) {
        Ok(Ok(output)) => Ok((
            decode_wsl_output(&output.stdout),
            decode_wsl_output(&output.stderr),
            output.status.code().unwrap_or(-1),
        )),
        Ok(Err(err)) => Err(format!("无法运行 wsl.exe: {err}")),
        Err(_) => {
            kill_process(pid);
            Err(format!(
                "WSL 在 {} 秒内没有响应。若发行版正在启动，请稍后再试，或在终端确认 wsl.exe 可用。",
                timeout.as_secs()
            ))
        }
    }
}

/// `wsl.exe -d <发行版> -e /bin/sh -s` 的参数。`-e` 直接执行 /bin/sh，不经过发行版默认登录 shell。
fn wsl_script_args(distro: &str) -> [&str; 5] {
    ["-d", distro, "-e", "/bin/sh", "-s"]
}

/// 在发行版里用 /bin/sh 执行脚本。脚本通过 stdin 传入，不作为命令行参数，
/// 因此不会被 wsl.exe 或默认 shell（zsh/fish 等）二次展开或改写引号。
fn run_wsl_script_timeout(
    distro: &str,
    script: &str,
    timeout: Duration,
) -> Result<(String, String, i32), String> {
    run_wsl_timeout_with_stdin(&wsl_script_args(distro), Some(script), timeout)
}

fn run_wsl_in_distro(distro: &str, script: &str, timeout: Duration) -> Result<String, String> {
    let (stdout, stderr, code) = run_wsl_script_timeout(distro, script, timeout)?;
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
    let mut normalized = path.replace('\\', "/");
    // Windows/Tauri often returns verbatim paths like \\?\D:\...; WSL cannot stat //?/D:/...
    if let Some(rest) = normalized.strip_prefix("//?/") {
        normalized = rest.to_string();
    } else if let Some(rest) = normalized.strip_prefix("//./") {
        normalized = rest.to_string();
    }
    if let Some((drive, rest)) = normalized.split_once(':') {
        if drive.len() == 1 && drive.chars().next().is_some_and(|ch| ch.is_ascii_alphabetic()) {
            let rest = if rest.starts_with('/') {
                rest.to_string()
            } else {
                format!("/{rest}")
            };
            return format!("/mnt/{}{}", drive.to_ascii_lowercase(), rest);
        }
    }
    normalized
}

fn assert_wsl_reachable_path(path: &str, source: &str) -> Result<(), String> {
    if path.starts_with("/mnt/") && !path.contains("..") {
        return Ok(());
    }
    Err(format!(
        "无法把 Windows 路径转成 WSL 可访问的地址（{source} → {path}）。请确认 Linux sidecar 在本机磁盘上。"
    ))
}

/// 列出已安装的 WSL 发行版原文，给前端解析。非 Windows 返回空字符串。
#[tauri::command]
pub fn list_wsl_distros_raw() -> Result<String, String> {
    if !cfg!(windows) {
        return Ok(String::new());
    }
    if let Ok((stdout, _, 0)) = run_wsl_timeout(&["-l", "-v", "--utf8"], WSL_LIST_TIMEOUT) {
        if !stdout.trim().is_empty() {
            return Ok(stdout);
        }
    }
    let (stdout, stderr, code) = run_wsl_timeout(&["-l", "-v"], WSL_LIST_TIMEOUT)?;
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
    let host_owned = host.to_string();
    let lookup_owned = lookup;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let result = lookup_owned
            .parse::<std::net::SocketAddr>()
            .map(|addr| vec![addr.ip().to_string()])
            .or_else(|_| {
                std::net::ToSocketAddrs::to_socket_addrs(&lookup_owned).map(|addrs| {
                    let mut ips: Vec<String> = addrs.map(|addr| addr.ip().to_string()).collect();
                    ips.sort();
                    ips.dedup();
                    ips
                })
            });
        let _ = tx.send(result);
    });
    match rx.recv_timeout(RESOLVE_HOST_TIMEOUT) {
        Ok(Ok(ips)) => Ok(ips),
        Ok(Err(err)) => Err(format!("无法解析 {host_owned}: {err}")),
        Err(_) => Err(format!(
            "解析 {host_owned} 超时，请改用 WSL 能访问的 IP，例如 192.168.1.200"
        )),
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

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslCursorInspect {
    pub mcp_json: Option<String>,
    pub binary_exists: bool,
}

fn parse_inspect_output(stdout: &str) -> WslCursorInspect {
    let (head, tail) = match stdout.split_once("__GTEAM_MCP_JSON__") {
        Some(pair) => pair,
        None => (stdout, ""),
    };
    let binary_exists = head.lines().any(|line| line.trim() == "YESBIN");
    let mcp = tail.trim();
    WslCursorInspect {
        mcp_json: if mcp.is_empty() { None } else { Some(mcp.to_string()) },
        binary_exists,
    }
}

/// 一次调用同时读取 mcp.json 和 Linux sidecar 是否存在，避免连续启动多次 wsl.exe。
#[tauri::command]
pub fn inspect_wsl_cursor_mcp(distro: String) -> Result<WslCursorInspect, String> {
    assert_safe_distro(&distro)?;
    if !cfg!(windows) {
        return Err("当前系统不是 Windows，没有 WSL".into());
    }
    let stdout = run_wsl_in_distro(
        &distro,
        r#"set +e; if [ -e "$HOME/.local/share/gteam/gteam-mcp" ]; then echo YESBIN; else echo NOBIN; fi; echo __GTEAM_MCP_JSON__; if [ -f "$HOME/.cursor/mcp.json" ]; then cat "$HOME/.cursor/mcp.json"; fi"#,
        WSL_INSPECT_TIMEOUT,
    )?;
    Ok(parse_inspect_output(&stdout))
}

#[tauri::command]
pub fn read_wsl_cursor_mcp(distro: String) -> Result<Option<String>, String> {
    assert_safe_distro(&distro)?;
    if !cfg!(windows) {
        return Err("当前系统不是 Windows，没有 WSL".into());
    }
    let (stdout, stderr, code) = run_wsl_script_timeout(
        &distro,
        "if [ -f \"$HOME/.cursor/mcp.json\" ]; then cat \"$HOME/.cursor/mcp.json\"; else exit 44; fi",
        WSL_INSPECT_TIMEOUT,
    )?;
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
        match run_wsl_in_distro(&distro, &script, WSL_INSPECT_TIMEOUT) {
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

fn assert_safe_home_relative(path: &str) -> Result<(), String> {
    if path.is_empty()
        || path.starts_with('/')
        || path.contains("..")
        || path.contains('\\')
        || !path.starts_with('.')
    {
        return Err("WSL 配置路径无效".into());
    }
    if !path
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '/' | '_' | '-'))
    {
        return Err("WSL 配置路径无效".into());
    }
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WslHomeFile {
    pub relative_path: String,
    pub contents: String,
}

/// 读取发行版家目录下的多个相对路径，文件不存在时对应项为 None。
#[tauri::command]
pub fn read_wsl_home_files(distro: String, relative_paths: Vec<String>) -> Result<Vec<Option<String>>, String> {
    assert_safe_distro(&distro)?;
    if !cfg!(windows) {
        return Err("当前系统不是 Windows，没有 WSL".into());
    }
    for path in &relative_paths {
        assert_safe_home_relative(path)?;
    }
    let mut script = String::from("set +e;");
    for (index, path) in relative_paths.iter().enumerate() {
        script.push_str(&format!(
            "echo __GTEAM_FILE_{index}__; if [ -f \"$HOME/{rel}\" ]; then cat \"$HOME/{rel}\"; fi; echo; echo __GTEAM_FILE_END_{index}__;",
            index = index,
            rel = path,
        ));
    }
    let stdout = run_wsl_in_distro(&distro, &script, WSL_INSPECT_TIMEOUT)?;
    Ok(parse_home_files_output(&stdout, relative_paths.len()))
}

fn parse_home_files_output(stdout: &str, count: usize) -> Vec<Option<String>> {
    let mut files = Vec::with_capacity(count);
    for index in 0..count {
        let start = format!("__GTEAM_FILE_{index}__");
        let end = format!("__GTEAM_FILE_END_{index}__");
        let Some(rest) = stdout.split(&start).nth(1) else {
            files.push(None);
            continue;
        };
        let body = rest.split(&end).next().unwrap_or("").trim();
        files.push(if body.is_empty() { None } else { Some(body.to_string()) });
    }
    files
}

/// 把 Linux 版 gteam-mcp 装到 WSL 的 ~/.local/share/gteam/gteam-mcp。
/// 先复制到同目录的临时文件，再 mv 替换。目标文件正在被 WSL 里的 IDE 运行时，
/// 直接 cp 覆盖会报 "Text file busy"；mv 只替换目录项，正在运行的旧进程不受影响。
/// 脚本经 stdin 交给 `wsl.exe -d <发行版> -e /bin/sh -s` 执行，不经过默认登录 shell。
/// 临时文件名仍直接写入 Rust 进程号，脚本里只保留 $HOME，即使脚本被别的方式调用也不会误展开。
fn wsl_install_binary_script(wsl_binary: &str, pid: u32) -> String {
    let tmp = format!("$HOME/.local/share/gteam/.gteam-mcp.tmp.{pid}");
    format!(
        "set -e; mkdir -p \"$HOME/.local/share/gteam\"; trap 'rm -f \"{tmp}\"' EXIT; cp {bin} \"{tmp}\"; chmod +x \"{tmp}\"; mv -f \"{tmp}\" \"$HOME/.local/share/gteam/gteam-mcp\"; trap - EXIT; rm -f \"$HOME/.gteam/mcp-credentials.json\";",
        bin = sh_single(wsl_binary),
        tmp = tmp,
    )
}

#[tauri::command]
pub fn install_wsl_cursor_mcp(
    app: tauri::AppHandle,
    distro: String,
    mcp_json: String,
    linux_binary: Option<String>,
    extra_files: Option<Vec<WslHomeFile>>,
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
        return Err("未找到给 WSL 使用的 Linux 版 gteam-mcp。请确认安装包里带有 gteam-mcp-x86_64-unknown-linux-gnu。".into());
    }
    let mut files = vec![WslHomeFile {
        relative_path: ".cursor/mcp.json".into(),
        contents: mcp_json,
    }];
    if let Some(extra) = extra_files {
        for file in extra {
            assert_safe_home_relative(&file.relative_path)?;
            if file.relative_path != ".cursor/mcp.json" {
                files.push(file);
            }
        }
    }
    let wsl_binary = windows_path_to_wsl(&binary.to_string_lossy());
    assert_wsl_reachable_path(&wsl_binary, &binary.to_string_lossy())?;
    let mut temps = Vec::new();
    let pid = std::process::id();
    let mut script = wsl_install_binary_script(&wsl_binary, pid);
    for (index, file) in files.iter().enumerate() {
        assert_safe_home_relative(&file.relative_path)?;
        let temp = std::env::temp_dir().join(format!("gteam-wsl-file-{pid}-{index}"));
        fs::write(&temp, file.contents.as_bytes()).map_err(|err| format!("无法写入临时配置: {err}"))?;
        let wsl_temp = windows_path_to_wsl(&temp.to_string_lossy());
        assert_wsl_reachable_path(&wsl_temp, &temp.to_string_lossy())?;
        let parent = file
            .relative_path
            .rsplit_once('/')
            .map(|(dir, _)| dir)
            .unwrap_or("");
        if !parent.is_empty() {
            script.push_str(&format!("mkdir -p \"$HOME/{parent}\"; "));
        }
        script.push_str(&format!(
            "cp {src} \"$HOME/{dest}\"; test -s \"$HOME/{dest}\" || {{ echo \"没有写入 ~/{dest}\"; exit 1; }}; ",
            src = sh_single(&wsl_temp),
            dest = file.relative_path,
        ));
        temps.push(temp);
    }
    script.push_str("test -x \"$HOME/.local/share/gteam/gteam-mcp\" || { echo \"Linux gteam-mcp 没有安装成功\"; exit 1; }");
    let result = run_wsl_in_distro(&distro, &script, WSL_INSTALL_TIMEOUT);
    for temp in temps {
        let _ = fs::remove_file(&temp);
    }
    result.map_err(|err| format!("写入 {distro} 失败: {err}"))?;
    let names = files
        .iter()
        .map(|file| format!("~/{}", file.relative_path))
        .collect::<Vec<_>>()
        .join("、");
    Ok(format!(
        "已在 {distro} 安装 Linux gteam-mcp，并写入 {names}。配置里不写令牌，令牌来自 Windows 凭据管理器。"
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
        assert_eq!(
            windows_path_to_wsl(r"\\?\D:\Users\hunter\AppData\Local\gteam\binaries\gteam-mcp-x86_64-unknown-linux-gnu"),
            "/mnt/d/Users/hunter/AppData/Local/gteam/binaries/gteam-mcp-x86_64-unknown-linux-gnu"
        );
        assert_eq!(
            windows_path_to_wsl(r"//?/D:/Users/hunter/AppData/Local/gteam/binaries/gteam-mcp-x86_64-unknown-linux-gnu"),
            "/mnt/d/Users/hunter/AppData/Local/gteam/binaries/gteam-mcp-x86_64-unknown-linux-gnu"
        );
        assert!(assert_wsl_reachable_path(
            "/mnt/d/Users/hunter/AppData/Local/gteam/binaries/gteam-mcp-x86_64-unknown-linux-gnu",
            r"\\?\D:\sidecar"
        )
        .is_ok());
        assert!(assert_wsl_reachable_path("//?/D:/Users/hunter/sidecar", r"\\?\D:\sidecar").is_err());
    }

    fn rejects_unsafe_distro() {
        assert!(assert_safe_distro("Ubuntu-22.04").is_ok());
        assert!(assert_safe_distro("bad;rm").is_err());
    }

    #[test]
    fn parses_combined_inspect_output() {
        let found = parse_inspect_output("YESBIN\n__GTEAM_MCP_JSON__\n{\"mcpServers\":{}}\n");
        assert_eq!(found.binary_exists, true);
        assert_eq!(found.mcp_json.as_deref(), Some("{\"mcpServers\":{}}"));
        let missing = parse_inspect_output("NOBIN\n__GTEAM_MCP_JSON__\n");
        assert_eq!(missing.binary_exists, false);
        assert_eq!(missing.mcp_json, None);
    }

    #[test]
    fn accepts_safe_home_relative_paths() {
        assert!(assert_safe_home_relative(".cursor/mcp.json").is_ok());
        assert!(assert_safe_home_relative(".claude.json").is_ok());
        assert!(assert_safe_home_relative(".codebuddy/.mcp.json").is_ok());
        assert!(assert_safe_home_relative("../etc/passwd").is_err());
        assert!(assert_safe_home_relative("/etc/passwd").is_err());
    }

    #[test]
    fn parses_home_file_sections() {
        let out = "__GTEAM_FILE_0__\n{\"ok\":true}\n__GTEAM_FILE_END_0__\n__GTEAM_FILE_1__\n\n__GTEAM_FILE_END_1__\n";
        let files = parse_home_files_output(out, 2);
        assert_eq!(files[0].as_deref(), Some("{\"ok\":true}"));
        assert_eq!(files[1], None);
    }

    #[cfg(unix)]
    #[test]
    fn replaces_running_wsl_mcp_without_text_file_busy() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;
        let root = std::env::temp_dir().join(format!("gteam-wsl-busy-{}", std::process::id()));
        let home = root.join("home");
        let dest_dir = home.join(".local/share/gteam");
        fs::create_dir_all(&dest_dir).unwrap();
        // 不用 /bin/sleep 改名：Ubuntu 25.10+ 的 coreutils 是 uutils 多合一程序，
        // 按 argv[0] 选择命令，改名成 gteam-mcp 后会立刻报错退出，进程不再驻留。
        // 这里用 cc 编译一个只调用 sleep 的独立 ELF，行为与程序名无关。
        let stub_c = root.join("sleeper.c");
        fs::write(&stub_c, "#include <unistd.h>\nint main(void){sleep(40);return 0;}\n").unwrap();
        let stub = root.join("sleeper");
        let cc = Command::new("cc").arg(&stub_c).arg("-o").arg(&stub).output().unwrap();
        assert!(
            cc.status.success(),
            "编译测试用独立 ELF 失败: {}",
            String::from_utf8_lossy(&cc.stderr)
        );
        let src = root.join("gteam-mcp-linux");
        fs::copy(&stub, &src).unwrap();
        let dest = dest_dir.join("gteam-mcp");
        fs::copy(&stub, &dest).unwrap();
        fs::set_permissions(&dest, fs::Permissions::from_mode(0o755)).unwrap();
        let mut running = Command::new(&dest).spawn().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(
            running.try_wait().unwrap().is_none(),
            "测试用程序应保持运行，才能复现 Text file busy"
        );

        let direct = Command::new("cp").arg(&src).arg(&dest).output().unwrap();
        assert!(!direct.status.success(), "直接覆盖正在运行的程序应当失败");
        assert!(String::from_utf8_lossy(&direct.stderr).contains("Text file busy"));

        let script = wsl_install_binary_script(&src.to_string_lossy(), std::process::id());
        // 脚本会先经过 WSL 发行版的默认 shell（可能是 zsh），里面不能有 $tmp、$$ 这类局部变量，
        // 只允许 $HOME。
        assert!(!script.contains("$tmp"), "脚本不能使用 $tmp: {script}");
        assert!(!script.contains("$$"), "脚本不能使用 $$: {script}");
        assert!(
            script.match_indices('$').all(|(i, _)| script[i..].starts_with("$HOME")),
            "脚本里只允许出现 $HOME: {script}"
        );
        assert!(script.contains(&format!(".gteam-mcp.tmp.{}", std::process::id())));
        // 与线上一致：脚本原样经 stdin 交给 /bin/sh -s，由它自己展开 $HOME。
        let out = run_sh_stdin(&script, &home);
        let still_running = running.try_wait().unwrap().is_none();
        let leftovers: Vec<_> = fs::read_dir(&dest_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with(".gteam-mcp.tmp."))
            .collect();
        let _ = running.kill();
        let _ = running.wait();
        let _ = fs::remove_dir_all(&root);
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert!(still_running, "替换后旧进程应继续运行");
        assert!(leftovers.is_empty(), "不应留下临时文件: {:?}", leftovers);
    }

    /// 把脚本写进 `/bin/sh -s` 的 stdin 并关闭，返回输出。模拟 `wsl.exe ... -e /bin/sh -s`。
    #[cfg(unix)]
    fn run_sh_stdin(script: &str, home: &std::path::Path) -> std::process::Output {
        use std::io::Write;
        let mut child = Command::new("/bin/sh")
            .arg("-s")
            .env("HOME", home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        {
            let mut stdin = child.stdin.take().unwrap();
            stdin.write_all(script.as_bytes()).unwrap();
            stdin.write_all(b"\n").unwrap();
        }
        child.wait_with_output().unwrap()
    }

    #[test]
    fn wsl_scripts_are_passed_via_stdin_to_sh() {
        let args = wsl_script_args("Ubuntu-22.04");
        assert_eq!(args, ["-d", "Ubuntu-22.04", "-e", "/bin/sh", "-s"]);
        assert!(!args.contains(&"bash"));
        assert!(!args.contains(&"-lc"));
        assert!(!args.contains(&"--"));
    }

    #[cfg(unix)]
    #[test]
    fn sh_stdin_does_not_expand_script_before_sh_sees_it() {
        let home = std::env::temp_dir();
        // 这些内容若先被外层 shell（zsh 等）解析，会被提前展开或改写。
        let script = r#"tmp="a b"; printf '%s|%s|%s\n' "$tmp" "$$" '$HOME'; printf '%s\n' "it's quoted"; exit 7"#;
        let out = run_sh_stdin(script, &home);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let mut lines = stdout.lines();
        let first = lines.next().unwrap_or("");
        let parts: Vec<&str> = first.split('|').collect();
        assert_eq!(parts.len(), 3, "{stdout}");
        assert_eq!(parts[0], "a b");
        assert!(parts[1].chars().all(|c| c.is_ascii_digit()) && !parts[1].is_empty(), "$$ 应由 sh 展开: {first}");
        assert_eq!(parts[2], "$HOME", "单引号里的 $HOME 不应展开");
        assert_eq!(lines.next(), Some("it's quoted"));
        assert_eq!(out.status.code(), Some(7), "退出码应原样传回");
    }

    #[cfg(unix)]
    #[test]
    fn install_script_keeps_atomic_replace_when_run_via_sh_stdin() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("gteam-wsl-stdin-{}", std::process::id()));
        let home = root.join("home");
        let dest_dir = home.join(".local/share/gteam");
        fs::create_dir_all(&dest_dir).unwrap();
        let src = root.join("gteam-mcp-linux");
        fs::write(&src, b"#!/bin/sh\necho new\n").unwrap();
        let dest = dest_dir.join("gteam-mcp");
        fs::write(&dest, b"old").unwrap();

        let script = wsl_install_binary_script(&src.to_string_lossy(), std::process::id());
        let out = run_sh_stdin(&script, &home);
        let installed = fs::read(&dest).unwrap_or_default();
        let mode = fs::metadata(&dest).map(|m| m.permissions().mode() & 0o777).unwrap_or(0);
        let leftovers: Vec<_> = fs::read_dir(&dest_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with(".gteam-mcp.tmp."))
            .collect();
        let _ = fs::remove_dir_all(&root);
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(installed, b"#!/bin/sh\necho new\n");
        assert_eq!(mode, 0o755, "安装后的 gteam-mcp 应可执行");
        assert!(leftovers.is_empty(), "不应留下临时文件: {:?}", leftovers);
        assert!(script.contains("mv -f"), "应保留 mv 原子替换: {script}");
    }
}
