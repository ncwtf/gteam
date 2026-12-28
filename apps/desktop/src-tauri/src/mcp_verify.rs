//! 一键配置 MCP 之后的轻量握手自检。
//!
//! 拉起指定的 gteam-mcp（本机直接执行，或经 `wsl.exe -d <发行版> -e` 在发行版里执行），
//! 向 stdin 写一条 JSON-RPC `initialize`，等待 stdout 上出现带 `result` 的响应。
//! 无论成功失败都返回结构化结果，失败原因用中文说明。自检结束会结束子进程，不留后台进程。

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub const DEFAULT_TIMEOUT_MS: u64 = 5_000;
const MIN_TIMEOUT_MS: u64 = 500;
const MAX_TIMEOUT_MS: u64 = 30_000;
const MAX_STDERR_BYTES: usize = 4_000;
const REQUEST_ID: &str = "gteam-self-check";

#[derive(Debug, Clone, Default)]
pub struct VerifyOptions {
    /// 非空表示在该 WSL 发行版里执行 `path`。
    pub distro: Option<String>,
    pub timeout_ms: Option<u64>,
    /// IDE 配置里的 GTEAM_* 环境变量（例如 GTEAM_TEAMS）。其他键会被忽略。
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpVerifyResult {
    pub ok: bool,
    /// ok / not_found / permission_denied / spawn_failed / timeout / startup_error /
    /// exited / invalid_input / unsupported
    pub code: String,
    /// 中文原因，可直接展示。
    pub reason: String,
    pub elapsed_ms: u64,
    pub server_name: Option<String>,
    pub server_version: Option<String>,
    /// 子进程 stderr 摘要（截断），便于排查。
    pub stderr: Option<String>,
    /// local 或 wsl。
    pub mode: String,
}

const INITIALIZE_REQUEST: &str = r#"{"jsonrpc":"2.0","id":"gteam-self-check","method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"gteam-desktop-self-check","version":"1"}}}"#;

fn clamp_timeout(timeout_ms: Option<u64>) -> Duration {
    Duration::from_millis(
        timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    )
}

fn assert_safe_distro(distro: &str) -> bool {
    !distro.is_empty()
        && distro.len() <= 64
        && distro
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.')
}

fn validate_path(path: &str) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("没有指定 gteam-mcp 的路径".into());
    }
    if path.chars().any(|ch| ch.is_control()) {
        return Err("gteam-mcp 路径包含无法识别的字符".into());
    }
    Ok(())
}

/// 只保留 GTEAM_ 开头、由大写字母/数字/下划线组成的键。
fn allowed_env(env: &HashMap<String, String>) -> Vec<(String, String)> {
    let mut items: Vec<(String, String)> = env
        .iter()
        .filter(|(key, value)| {
            key.starts_with("GTEAM_")
                && key
                    .chars()
                    .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')
                && !value.contains('\0')
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    items.sort();
    items
}


#[derive(Debug, Clone, PartialEq, Eq)]
struct LaunchSpec {
    program: String,
    args: Vec<String>,
    env: Vec<(String, String)>,
}

/// 构造启动命令。WSL 模式用 `-e` 直接执行，不经过发行版默认登录 shell；
/// 环境变量经 `/usr/bin/env` 传入发行版（wsl.exe 默认不会把 Windows 进程的环境变量带进 Linux）。
fn build_launch(path: &str, distro: Option<&str>, env: &[(String, String)]) -> LaunchSpec {
    match distro {
        None => LaunchSpec {
            program: path.to_string(),
            args: Vec::new(),
            env: env.to_vec(),
        },
        Some(distro) => {
            let mut args = vec!["-d".to_string(), distro.to_string(), "-e".to_string()];
            if !env.is_empty() {
                args.push("/usr/bin/env".to_string());
                for (key, value) in env {
                    args.push(format!("{key}={value}"));
                }
            }
            if let Some(rest) = path.strip_prefix("~/") {
                // -e 不经过 shell，~ 不会展开；交给 /bin/sh -c 展开 $HOME，路径本身作为位置参数，避免注入。
                args.push("/bin/sh".to_string());
                args.push("-c".to_string());
                args.push(r#"exec "$HOME/$1""#.to_string());
                args.push("gteam-mcp-self-check".to_string());
                args.push(rest.to_string());
            } else {
                args.push(path.to_string());
            }
            LaunchSpec {
                program: "wsl.exe".to_string(),
                args,
                env: Vec::new(),
            }
        }
    }
}

fn spawn_with_busy_retry(command: &mut Command) -> std::io::Result<Child> {
    let mut attempt = 0;
    loop {
        match command.spawn() {
            Err(err) if err.raw_os_error() == Some(26) && attempt < 10 => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(20));
            }
            other => return other,
        }
    }
}

fn kill_child(child: &mut Child) {
    #[cfg(windows)]
    {
        let mut command = Command::new("taskkill");
        crate::process_win::hide_console(&mut command);
        let _ = command
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn truncate(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.len() <= max {
        return trimmed.to_string();
    }
    let mut end = max;
    while !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &trimmed[..end])
}

enum Outcome {
    Response(serde_json::Value),
    StdoutClosed,
}

fn result(
    ok: bool,
    code: &str,
    reason: String,
    started: Instant,
    mode: &str,
    stderr: &str,
) -> McpVerifyResult {
    let stderr = truncate(stderr, MAX_STDERR_BYTES);
    McpVerifyResult {
        ok,
        code: code.to_string(),
        reason,
        elapsed_ms: started.elapsed().as_millis() as u64,
        server_name: None,
        server_version: None,
        stderr: if stderr.is_empty() { None } else { Some(stderr) },
        mode: mode.to_string(),
    }
}

/// 把 gteam-mcp 启动阶段打印的已知错误翻译成中文原因。
fn classify_startup_failure(stderr: &str, exit_code: Option<i32>) -> (String, String) {
    let lower = stderr.to_lowercase();
    if stderr.contains("需要设置 GTEAM_TEAMS") {
        return (
            "startup_error".into(),
            "gteam-mcp 启动失败：缺少 GTEAM_TEAMS 配置。请重新执行一键配置，确认 IDE 配置里带有团队信息。".into(),
        );
    }
    if stderr.contains("未找到团队令牌") {
        return (
            "startup_error".into(),
            "gteam-mcp 能启动，但没有读到团队令牌。请在 gteam 客户端重新连接该团队，确认系统凭据库里保存了令牌。".into(),
        );
    }
    if stderr.contains("GTEAM_TEAMS 配置格式不正确") {
        return (
            "startup_error".into(),
            "gteam-mcp 启动失败：GTEAM_TEAMS 配置格式不正确。请重新执行一键配置。".into(),
        );
    }
    if lower.contains("permission denied") || lower.contains("access is denied") || stderr.contains("拒绝访问") {
        return (
            "permission_denied".into(),
            "没有权限运行 gteam-mcp。请确认文件有执行权限，或重新安装 gteam。".into(),
        );
    }
    if lower.contains("no such file") || lower.contains("not found") {
        return (
            "not_found".into(),
            "找不到 gteam-mcp，或它依赖的运行环境不存在。请重新执行一键配置。".into(),
        );
    }
    if lower.contains("exec format error")
        || lower.contains("cannot execute binary file")
        || lower.contains("is not recognized")
    {
        return (
            "startup_error".into(),
            "gteam-mcp 不是当前系统可以运行的程序（架构或平台不匹配）。".into(),
        );
    }
    let detail = truncate(stderr, 300);
    let code_text = exit_code
        .map(|code| format!("退出码 {code}"))
        .unwrap_or_else(|| "进程已结束".into());
    if detail.is_empty() {
        (
            "exited".into(),
            format!("gteam-mcp 在返回 initialize 结果前就退出了（{code_text}）。"),
        )
    } else {
        (
            "exited".into(),
            format!("gteam-mcp 在返回 initialize 结果前就退出了（{code_text}）：{detail}"),
        )
    }
}

pub fn verify(path: &str, options: &VerifyOptions) -> McpVerifyResult {
    let started = Instant::now();
    let distro = options
        .distro
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let mode = if distro.is_some() { "wsl" } else { "local" };

    if let Err(reason) = validate_path(path) {
        return result(false, "invalid_input", reason, started, mode, "");
    }
    if let Some(distro) = distro {
        if !assert_safe_distro(distro) {
            return result(false, "invalid_input", "发行版名称无效".into(), started, mode, "");
        }
        if !cfg!(windows) {
            return result(
                false,
                "unsupported",
                "当前系统不是 Windows，无法通过 WSL 自检 gteam-mcp。".into(),
                started,
                mode,
                "",
            );
        }
    } else {
        let file = Path::new(path);
        if !file.exists() {
            return result(
                false,
                "not_found",
                format!("找不到 gteam-mcp：{path}。请重新安装 gteam 或重新执行一键配置。"),
                started,
                mode,
                "",
            );
        }
        if !file.is_file() {
            return result(
                false,
                "not_found",
                format!("gteam-mcp 路径不是文件：{path}"),
                started,
                mode,
                "",
            );
        }
    }

    let env = allowed_env(&options.env);
    let spec = build_launch(path, distro, &env);
    let timeout = clamp_timeout(options.timeout_ms);

    let mut command = Command::new(&spec.program);
    crate::process_win::hide_console(&mut command);
    command
        .args(&spec.args)
        .envs(spec.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Linux 上刚写完的可执行文件可能仍被别的进程以写入方式打开（fork 继承的 fd），
    // 此时 exec 会报 ETXTBSY。短暂重试几次即可。
    let mut child = match spawn_with_busy_retry(&mut command) {
        Ok(child) => child,
        Err(err) => {
            let (code, reason) = match err.kind() {
                std::io::ErrorKind::NotFound => (
                    "not_found",
                    format!(
                        "无法启动 {}：找不到文件。请重新安装 gteam 或重新执行一键配置。",
                        if mode == "wsl" { "wsl.exe" } else { "gteam-mcp" }
                    ),
                ),
                std::io::ErrorKind::PermissionDenied => (
                    "permission_denied",
                    "没有权限运行 gteam-mcp。请确认文件有执行权限，或重新安装 gteam。".to_string(),
                ),
                _ => ("spawn_failed", format!("无法启动 gteam-mcp：{err}")),
            };
            return result(false, code, reason, started, mode, "");
        }
    };

    let (stderr_tx, stderr_rx) = mpsc::channel::<String>();
    if let Some(mut stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stderr.by_ref().take(64 * 1024).read_to_end(&mut buf);
            let _ = stderr_tx.send(crate::wsl_mcp::decode_output(&buf));
        });
    } else {
        let _ = stderr_tx.send(String::new());
    }

    let (out_tx, out_rx) = mpsc::channel::<Outcome>();
    if let Some(stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let text = line.as_str();
                let Ok(value) = serde_json::from_str::<serde_json::Value>(text.trim()) else {
                    continue;
                };
                let id_matches = value.get("id").and_then(|id| id.as_str()) == Some(REQUEST_ID);
                if id_matches && (value.get("result").is_some() || value.get("error").is_some()) {
                    let _ = out_tx.send(Outcome::Response(value));
                    return;
                }
            }
            let _ = out_tx.send(Outcome::StdoutClosed);
        });
    } else {
        let _ = out_tx.send(Outcome::StdoutClosed);
    }

    let mut held_stdin = child.stdin.take();
    if let Some(stdin) = held_stdin.as_mut() {
        let mut payload = INITIALIZE_REQUEST.as_bytes().to_vec();
        payload.push(b'\n');
        // 写入失败说明子进程已经退出，后面按 stdout 关闭处理。
        let _ = stdin.write_all(&payload);
        let _ = stdin.flush();
    }

    let outcome = out_rx.recv_timeout(timeout);
    // 结束子进程前先取退出码；随后关闭 stdin 并结束进程，不留后台进程。
    let exited_code = child.try_wait().ok().flatten().and_then(|status| status.code());
    drop(held_stdin);
    kill_child(&mut child);
    let stderr = stderr_rx
        .recv_timeout(Duration::from_secs(2))
        .unwrap_or_default();

    match outcome {
        Ok(Outcome::Response(value)) => {
            if let Some(error) = value.get("error") {
                let message = error
                    .get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or("未知错误");
                return result(
                    false,
                    "startup_error",
                    format!("gteam-mcp 拒绝了 initialize 请求：{}", truncate(message, 300)),
                    started,
                    mode,
                    &stderr,
                );
            }
            let info = value.pointer("/result/serverInfo");
            let mut ok = result(
                true,
                "ok",
                "gteam-mcp 握手成功，已响应 initialize。".into(),
                started,
                mode,
                &stderr,
            );
            ok.server_name = info
                .and_then(|i| i.get("name"))
                .and_then(|n| n.as_str())
                .map(str::to_string);
            ok.server_version = info
                .and_then(|i| i.get("version"))
                .and_then(|n| n.as_str())
                .map(str::to_string);
            if let Some(name) = &ok.server_name {
                ok.reason = format!(
                    "gteam-mcp 握手成功：{}{} 已响应 initialize。",
                    name,
                    ok.server_version
                        .as_ref()
                        .map(|v| format!(" {v}"))
                        .unwrap_or_default()
                );
            }
            ok
        }
        Ok(Outcome::StdoutClosed) => {
            let code = exited_code.or_else(|| child.try_wait().ok().flatten().and_then(|s| s.code()));
            let (code_name, reason) = classify_startup_failure(&stderr, code);
            result(false, &code_name, reason, started, mode, &stderr)
        }
        Err(_) => result(
            false,
            "timeout",
            format!(
                "gteam-mcp 在 {:.1} 秒内没有响应 initialize。可能是程序启动卡住、WSL 发行版正在启动，或被安全软件拦截。",
                timeout.as_secs_f64()
            ),
            started,
            mode,
            &stderr,
        ),
    }
}

/// 一键配置后自检 gteam-mcp。`distro` 为空表示本机程序；非空表示在该 WSL 发行版里执行 `path`
/// （`path` 可以是发行版里的绝对路径或以 `~/` 开头的家目录相对路径）。
/// `env` 可传入 IDE 配置里的 GTEAM_* 环境变量（例如 GTEAM_TEAMS）。
#[tauri::command]
pub async fn verify_mcp_binary(
    path: String,
    distro: Option<String>,
    timeout_ms: Option<u64>,
    env: Option<HashMap<String, String>>,
) -> Result<McpVerifyResult, String> {
    let options = VerifyOptions {
        distro,
        timeout_ms,
        env: env.unwrap_or_default(),
    };
    tauri::async_runtime::spawn_blocking(move || verify(&path, &options))
        .await
        .map_err(|err| format!("自检任务失败: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wsl_launch_bypasses_login_shell() {
        let spec = build_launch("/home/u/.local/share/gteam/gteam-mcp", Some("Ubuntu"), &[]);
        assert_eq!(spec.program, "wsl.exe");
        assert_eq!(
            spec.args,
            ["-d", "Ubuntu", "-e", "/home/u/.local/share/gteam/gteam-mcp"]
        );
        let env = vec![("GTEAM_TEAMS".to_string(), r#"[{"a":1}]"#.to_string())];
        let spec = build_launch("~/.local/share/gteam/gteam-mcp", Some("Ubuntu"), &env);
        assert_eq!(
            spec.args,
            [
                "-d",
                "Ubuntu",
                "-e",
                "/usr/bin/env",
                r#"GTEAM_TEAMS=[{"a":1}]"#,
                "/bin/sh",
                "-c",
                r#"exec "$HOME/$1""#,
                "gteam-mcp-self-check",
                ".local/share/gteam/gteam-mcp"
            ]
        );
        let local = build_launch("/opt/gteam-mcp", None, &env);
        assert_eq!(local.program, "/opt/gteam-mcp");
        assert!(local.args.is_empty());
        assert_eq!(local.env, env);
    }

    #[test]
    fn only_gteam_env_keys_are_forwarded() {
        let mut env = HashMap::new();
        env.insert("GTEAM_TEAMS".to_string(), "x".to_string());
        env.insert("LD_PRELOAD".to_string(), "evil".to_string());
        env.insert("GTEAM_BAD-KEY".to_string(), "evil".to_string());
        assert_eq!(allowed_env(&env), vec![("GTEAM_TEAMS".to_string(), "x".to_string())]);
    }

    #[test]
    fn timeout_is_clamped() {
        assert_eq!(clamp_timeout(None), Duration::from_millis(DEFAULT_TIMEOUT_MS));
        assert_eq!(clamp_timeout(Some(1)), Duration::from_millis(MIN_TIMEOUT_MS));
        assert_eq!(clamp_timeout(Some(999_999)), Duration::from_millis(MAX_TIMEOUT_MS));
    }

    #[test]
    fn invalid_inputs_are_rejected() {
        assert_eq!(verify("  ", &VerifyOptions::default()).code, "invalid_input");
        assert_eq!(
            verify(
                "/bin/true",
                &VerifyOptions { distro: Some("bad;rm".into()), ..Default::default() }
            )
            .code,
            "invalid_input"
        );
        if !cfg!(windows) {
            assert_eq!(
                verify(
                    "/bin/true",
                    &VerifyOptions { distro: Some("Ubuntu".into()), ..Default::default() }
                )
                .code,
                "unsupported"
            );
        }
    }
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gteam-mcp-verify-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_script(dir: &Path, name: &str, body: &str, mode: u32) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        path
    }

    #[test]
    fn mock_server_answering_initialize_succeeds() {
        let dir = temp_dir("ok");
        let script = write_script(
            &dir,
            "gteam-mcp",
            r#"read line
case "$line" in
  *'"method":"initialize"'*) ;;
  *) echo "bad request" >&2; exit 3 ;;
esac
echo '{"jsonrpc":"2.0","id":"gteam-self-check","result":{"protocolVersion":"2024-11-05","serverInfo":{"name":"gteam-multi","version":"0.2.0"}}}'
sleep 30"#,
            0o755,
        );
        let out = verify(script.to_str().unwrap(), &VerifyOptions::default());
        let _ = fs::remove_dir_all(&dir);
        assert!(out.ok, "{out:?}");
        assert_eq!(out.code, "ok");
        assert_eq!(out.server_name.as_deref(), Some("gteam-multi"));
        assert_eq!(out.server_version.as_deref(), Some("0.2.0"));
        assert!(out.reason.contains("握手成功"), "{}", out.reason);
        assert_eq!(out.mode, "local");
        assert!(
            out.elapsed_ms < 5_000,
            "响应后应立即结束，不等待子进程: {}",
            out.elapsed_ms
        );
    }

    #[test]
    fn gteam_env_is_forwarded_and_other_keys_are_dropped() {
        let dir = temp_dir("env");
        let script = write_script(
            &dir,
            "gteam-mcp",
            r#"read line
if [ "$GTEAM_TEAMS" != "teams-json" ] || [ -n "$EVIL" ]; then echo "env mismatch" >&2; exit 4; fi
echo '{"jsonrpc":"2.0","id":"gteam-self-check","result":{"serverInfo":{"name":"mock"}}}'"#,
            0o755,
        );
        let mut env = HashMap::new();
        env.insert("GTEAM_TEAMS".to_string(), "teams-json".to_string());
        env.insert("EVIL".to_string(), "1".to_string());
        let out = verify(
            script.to_str().unwrap(),
            &VerifyOptions { env, ..Default::default() },
        );
        let _ = fs::remove_dir_all(&dir);
        assert!(out.ok, "{out:?}");
    }

    #[test]
    fn missing_binary_is_reported_as_not_found() {
        let dir = temp_dir("missing");
        let out = verify(dir.join("nope").to_str().unwrap(), &VerifyOptions::default());
        let _ = fs::remove_dir_all(&dir);
        assert!(!out.ok);
        assert_eq!(out.code, "not_found");
        assert!(out.reason.contains("找不到"), "{}", out.reason);
    }

    #[test]
    fn non_executable_binary_is_reported_as_permission_denied() {
        let dir = temp_dir("perm");
        let script = write_script(&dir, "gteam-mcp", "exit 0", 0o644);
        let out = verify(script.to_str().unwrap(), &VerifyOptions::default());
        let _ = fs::remove_dir_all(&dir);
        if out.ok {
            // 以 root 运行时执行位不起作用，跳过断言。
            return;
        }
        assert_eq!(out.code, "permission_denied", "{out:?}");
        assert!(out.reason.contains("权限"), "{}", out.reason);
    }


    #[test]
    fn silent_binary_times_out_and_is_killed() {
        let dir = temp_dir("timeout");
        let marker = dir.join("marker");
        let script = write_script(
            &dir,
            "gteam-mcp",
            &format!(
                "read line\nsleep 2\necho late > '{}'\
sleep 30",
                marker.display()
            ),
            0o755,
        );
        let started = Instant::now();
        let out = verify(
            script.to_str().unwrap(),
            &VerifyOptions { timeout_ms: Some(700), ..Default::default() },
        );
        let elapsed = started.elapsed();
        std::thread::sleep(Duration::from_millis(2_200));
        let marker_written = marker.exists();
        let _ = fs::remove_dir_all(&dir);
        assert!(!out.ok);
        assert_eq!(out.code, "timeout", "{out:?}");
        assert!(out.reason.contains("没有响应"), "{}", out.reason);
        assert!(elapsed < Duration::from_secs(3), "超时应及时返回: {elapsed:?}");
        assert!(!marker_written, "超时后子进程应被结束");
    }

    #[test]
    fn known_startup_errors_are_translated() {
        let dir = temp_dir("startup");
        let script = write_script(
            &dir,
            "gteam-mcp",
            "echo '错误: 需要设置 GTEAM_TEAMS 环境变量' >&2\nexit 1",
            0o755,
        );
        let out = verify(script.to_str().unwrap(), &VerifyOptions::default());
        assert!(!out.ok);
        assert_eq!(out.code, "startup_error", "{out:?}");
        assert!(out.reason.contains("缺少 GTEAM_TEAMS"), "{}", out.reason);

        let script = write_script(
            &dir,
            "gteam-mcp-token",
            "echo '错误: 未找到团队令牌，请在 gteam 客户端重新连接。' >&2\nexit 1",
            0o755,
        );
        let out = verify(script.to_str().unwrap(), &VerifyOptions::default());
        assert_eq!(out.code, "startup_error", "{out:?}");
        assert!(out.reason.contains("令牌"), "{}", out.reason);

        let script = write_script(&dir, "gteam-mcp-crash", "echo 'boom' >&2\nexit 9", 0o755);
        let out = verify(script.to_str().unwrap(), &VerifyOptions::default());
        let _ = fs::remove_dir_all(&dir);
        assert!(!out.ok);
        assert_eq!(out.code, "exited", "{out:?}");
        assert!(out.reason.contains("退出码 9"), "{}", out.reason);
        assert!(out.reason.contains("boom"), "{}", out.reason);
    }

    #[test]
    fn json_rpc_error_response_is_reported() {
        let dir = temp_dir("rpc-error");
        let script = write_script(
            &dir,
            "gteam-mcp",
            r#"read line
echo 'not json'
echo '{"jsonrpc":"2.0","id":"gteam-self-check","error":{"code":-32600,"message":"bad initialize"}}'"#,
            0o755,
        );
        let out = verify(script.to_str().unwrap(), &VerifyOptions::default());
        let _ = fs::remove_dir_all(&dir);
        assert!(!out.ok);
        assert_eq!(out.code, "startup_error", "{out:?}");
        assert!(out.reason.contains("bad initialize"), "{}", out.reason);
    }

    /// 用真实的 Linux 版 gteam-mcp 做一次握手（存在时才跑）。
    #[test]
    fn real_linux_sidecar_handshake_when_available() {
        let real = Path::new("/workspace/gteam-recorded-batch/apps/desktop/src-tauri/binaries/gteam-mcp-x86_64-unknown-linux-gnu");
        if !real.is_file() {
            return;
        }
        let mut env = HashMap::new();
        env.insert(
            "GTEAM_TEAMS".to_string(),
            r#"[{"serverUrl":"https://example.invalid","teamName":"t","token":"x"}]"#.to_string(),
        );
        let out = verify(real.to_str().unwrap(), &VerifyOptions { env, ..Default::default() });
        assert!(out.ok, "{out:?}");
        let out = verify(real.to_str().unwrap(), &VerifyOptions::default());
        assert!(!out.ok);
        assert_eq!(out.code, "startup_error", "{out:?}");
    }
}
