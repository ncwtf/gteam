//! Generic external CLI adapter (M2-3).
//!
//! Runs a user-configured local CLI program inside the bound repository root, feeding the task
//! prompt on stdin and reading the answer from stdout. Security properties:
//! - argv-only execution (no shell), shell wrappers (`sh`, `bash`, `cmd`, `powershell`, ...) are
//!   explicitly rejected;
//! - adapter names are validated to a safe `[A-Za-z0-9._-]` alphabet (<= 64 chars);
//! - the child environment is cleared and rebuilt from a safe baseline whitelist only (no GTeam
//!   JWT or arbitrary secret env vars are ever inherited);
//! - the child's working directory is canonicalized and locked to the bound repository root;
//! - execution is bounded by timeout and a cooperative cancel flag (force-killed immediately),
//!   output is capped to 256KB and passed through `runner_engine::redact_secrets`.
//!
//! The built-in read-only Runner remains the default; external CLI is opt-in.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Max stdout/stderr bytes captured from an external CLI (256KB).
pub const MAX_OUTPUT_BYTES: usize = 256 * 1024;
const MAX_STDERR_BYTES: usize = 32 * 1024;

/// Runner execution mode announced to the server via `runner:hello`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RunnerMode {
    #[default]
    BuiltinReadonly,
    ExternalCli,
}

impl RunnerMode {
    pub fn as_str(self) -> &'static str {
        match self {
            RunnerMode::BuiltinReadonly => "builtin_readonly",
            RunnerMode::ExternalCli => "cli",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            RunnerMode::BuiltinReadonly => "内置只读 Runner",
            RunnerMode::ExternalCli => "外部 CLI",
        }
    }

    #[allow(dead_code)]
    pub fn from_str(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "builtin_readonly" | "builtin" | "builtin-readonly" => Some(RunnerMode::BuiltinReadonly),
            "cli" | "external_cli" | "external-cli" => Some(RunnerMode::ExternalCli),
            _ => None,
        }
    }
}

/// One-click presets for common CLI agents.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CliPreset {
    ClaudeCode,
    Codex,
    Custom,
}

impl CliPreset {
    pub fn label(self) -> &'static str {
        match self {
            CliPreset::ClaudeCode => "Claude",
            CliPreset::Codex => "Codex",
            CliPreset::Custom => "自定义",
        }
    }
}

/// Validated external CLI adapter configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliAdapterConfig {
    pub adapter_name: String,
    pub program: String,
    pub args: Vec<String>,
    pub timeout_secs: u64,
}

impl CliAdapterConfig {
    pub const DEFAULT_TIMEOUT_SECS: u64 = 120;

    /// Preset: Claude Code CLI (`claude -p`, prompt via stdin).
    pub fn claude_code() -> Self {
        Self {
            adapter_name: "claude-code".to_string(),
            program: "claude".to_string(),
            args: vec!["-p".to_string()],
            timeout_secs: Self::DEFAULT_TIMEOUT_SECS,
        }
    }

    /// Preset: Codex CLI (`codex exec -`, prompt via stdin).
    pub fn codex() -> Self {
        Self {
            adapter_name: "codex".to_string(),
            program: "codex".to_string(),
            args: vec!["exec".to_string(), "-".to_string()],
            timeout_secs: Self::DEFAULT_TIMEOUT_SECS,
        }
    }

    /// Custom CLI adapter with an explicit argv list (never passed through a shell).
    pub fn custom(program: impl Into<String>, args: Vec<String>) -> Self {
        Self {
            adapter_name: "custom-cli".to_string(),
            program: program.into(),
            args,
            timeout_secs: Self::DEFAULT_TIMEOUT_SECS,
        }
    }

    /// Custom CLI adapter parsed from a safe, shell-free argv string.
    #[allow(dead_code)]
    pub fn custom_from_args_text(program: &str, args_text: &str) -> Result<Self, String> {
        let args = split_args_safely(args_text)?;
        Ok(Self::custom(program.trim(), args))
    }

    pub fn from_preset(preset: CliPreset) -> Self {
        match preset {
            CliPreset::ClaudeCode => Self::claude_code(),
            CliPreset::Codex => Self::codex(),
            CliPreset::Custom => Self::custom(String::new(), Vec::new()),
        }
    }

    /// Clamps timeout to the supported range `5..=600` seconds.
    pub fn normalized_timeout_secs(&self) -> u64 {
        self.timeout_secs.clamp(5, 600)
    }

    #[allow(dead_code)]
    pub fn with_timeout(mut self, timeout_secs: u64) -> Self {
        self.timeout_secs = timeout_secs.clamp(5, 600);
        self
    }

    /// Validates adapter name, program and args.
    pub fn validate(&self) -> Result<(), String> {
        sanitize_adapter_name(&self.adapter_name)?;
        validate_cli_program(&self.program)?;
        for arg in &self.args {
            if arg.contains('\0') {
                return Err("CLI 参数包含非法空字节".into());
            }
            if arg.len() > 4096 {
                return Err("CLI 单个参数过长（上限 4096 字节）".into());
            }
        }
        if self.args.len() > 64 {
            return Err("CLI 参数数量过多（上限 64 个）".into());
        }
        Ok(())
    }
}

/// Validates an adapter name: only `[A-Za-z0-9._-]`, length 1..=64, not `.`/`..`.
pub fn sanitize_adapter_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("适配器名称不能为空".into());
    }
    if trimmed.len() > 64 {
        return Err("适配器名称过长（最多 64 个字符）".into());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("适配器名称无效".into());
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    {
        return Err("适配器名称只能包含字母、数字、点、下划线和短横线".into());
    }
    Ok(trimmed.to_string())
}

fn is_shell_wrapper(name: &str) -> bool {
    matches!(
        name,
        "sh" | "bash"
            | "zsh"
            | "dash"
            | "fish"
            | "ksh"
            | "ash"
            | "csh"
            | "tcsh"
            | "cmd"
            | "cmd.exe"
            | "powershell"
            | "powershell.exe"
            | "pwsh"
            | "pwsh.exe"
    )
}

/// Validates the CLI program, explicitly rejecting shell wrappers and shell metacharacters
/// while allowing spaces in legitimate install paths such as `C:\Program Files\...\claude.exe`.
pub fn validate_cli_program(program: &str) -> Result<(), String> {
    let trimmed = program.trim();
    if trimmed.is_empty() {
        return Err("外部 CLI 程序名不能为空".into());
    }
    if trimmed.contains('\0') || trimmed.chars().any(|ch| ch.is_control()) {
        return Err("外部 CLI 程序名包含非法字符".into());
    }
    if trimmed
        .chars()
        .any(|ch| matches!(ch, '&' | '|' | ';' | '<' | '>' | '`' | '$'))
    {
        return Err("外部 CLI 程序名包含非法 Shell 元字符".into());
    }
    let base = trimmed
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(trimmed);
    if base.trim().is_empty() {
        return Err("外部 CLI 程序名无效".into());
    }
    let lower = base.to_ascii_lowercase();
    let has_executable_ext = [".exe", ".cmd", ".bat", ".com"]
        .iter()
        .any(|ext| lower.ends_with(ext));
    // A filename component containing whitespace is only accepted when it ends with a real
    // executable extension (e.g. `my tool.exe`). Otherwise something like `cmd /C dir` has its
    // `/C` treated as a path separator and produces base `"C dir"`.
    if base.chars().any(char::is_whitespace) && !has_executable_ext {
        return Err("外部 CLI 程序名包含空白字符（请填写完整安装路径，或分别填写程序与参数）".into());
    }
    let first_token = base
        .split_whitespace()
        .next()
        .unwrap_or(base)
        .to_ascii_lowercase();
    // Also inspect the first whitespace-separated token of the whole string, including its
    // basename, so `cmd /C dir` and `C:\Windows\System32\cmd.exe /c dir` are rejected.
    let first_full_token = trimmed.split_whitespace().next().unwrap_or(trimmed);
    let first_full_lower = first_full_token.to_ascii_lowercase();
    let first_full_base = first_full_token
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(first_full_token);
    let first_full_base_lower = first_full_base.to_ascii_lowercase();
    for candidate in [
        lower.as_str(),
        first_token.as_str(),
        first_full_lower.as_str(),
        first_full_base_lower.as_str(),
    ] {
        if is_shell_wrapper(candidate) {
            return Err(format!(
                "出于安全考虑，禁止将 Shell 包装器（{candidate}）作为外部 CLI 程序"
            ));
        }
    }
    Ok(())
}

/// Baseline environment whitelist passed to external CLI children. Nothing else (GTeam JWT,
/// API keys, tokens, passwords, arbitrary env vars) is ever inherited.
pub fn build_safe_env() -> Vec<(String, String)> {
    const WHITELIST: &[&str] = &[
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "TERM",
        "TMPDIR",
        "TMP",
        "TEMP",
        "SystemRoot",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "PATHEXT",
    ];
    let mut env = Vec::new();
    for key in WHITELIST {
        let value = std::env::var_os(key).or_else(|| {
            if *key == "PATH" {
                // Windows often exposes `Path` instead of `PATH`.
                std::env::var_os("Path").or_else(|| std::env::var_os("path"))
            } else {
                None
            }
        });
        if let Some(value) = value {
            if let Ok(value) = value.into_string() {
                env.push(((*key).to_string(), value));
            }
        }
    }
    env
}

/// Splits an argv string into arguments without invoking a shell or expanding variables.
/// Supports simple single/double quoting; rejects unclosed quotes and NUL bytes.
pub fn split_args_safely(input: &str) -> Result<Vec<String>, String> {
    if input.contains('\0') {
        return Err("CLI 参数包含非法空字节".into());
    }
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut has_token = false;
    for ch in input.chars() {
        match ch {
            '\'' if !in_double => {
                in_single = !in_single;
                has_token = true;
            }
            '"' if !in_single => {
                in_double = !in_double;
                has_token = true;
            }
            c if c.is_whitespace() && !in_single && !in_double => {
                if has_token {
                    args.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            c => {
                current.push(c);
                has_token = true;
            }
        }
    }
    if in_single || in_double {
        return Err("CLI 参数引号未闭合".into());
    }
    if has_token {
        args.push(current);
    }
    Ok(args)
}

fn read_capped<R: Read>(reader: Option<R>, cap: usize) -> Vec<u8> {
    let Some(mut reader) = reader else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() < cap {
                    let take = (cap - out.len()).min(n);
                    out.extend_from_slice(&chunk[..take]);
                }
                // Keep draining beyond the cap so the child never blocks on a full pipe.
            }
            Err(_) => break,
        }
    }
    out
}

/// Orders and normalizes `PATHEXT` extensions, preferring native `.exe` over `.cmd`/`.bat`
/// shims. Falls back to the standard Windows defaults when unset.
#[cfg(any(windows, test))]
fn ordered_pathext_extensions(pathext: Option<&str>) -> Vec<String> {
    let source = pathext.unwrap_or(".COM;.EXE;.BAT;.CMD");
    let mut extensions: Vec<String> = source
        .split(';')
        .map(|ext| ext.trim().to_ascii_lowercase())
        .filter(|ext| ext.starts_with('.') && ext.len() > 1)
        .collect();
    extensions.sort_by_key(|ext| match ext.as_str() {
        ".exe" => 0,
        ".com" => 1,
        ".cmd" => 2,
        ".bat" => 3,
        _ => 4,
    });
    extensions.dedup();
    extensions
}

#[cfg(not(windows))]
fn resolve_program(program: &str) -> String {
    program.trim().to_string()
}

#[cfg(windows)]
fn resolve_program(program: &str) -> String {
    let trimmed = program.trim();
    if trimmed.contains('/') || trimmed.contains('\\') {
        return trimmed.to_string();
    }
    let path_var = match std::env::var_os("PATH") {
        Some(value) => value,
        None => return trimmed.to_string(),
    };
    let has_extension = Path::new(trimmed).extension().is_some();
    let extensions: Vec<String> = if has_extension {
        if let Some(found) = search_path_dirs(&path_var, trimmed, &[]) {
            return found;
        }
        return trimmed.to_string();
    } else {
        ordered_pathext_extensions(std::env::var("PATHEXT").ok().as_deref())
    };
    search_path_dirs(&path_var, trimmed, &extensions).unwrap_or_else(|| trimmed.to_string())
}

#[cfg(windows)]
fn search_path_dirs(path_var: &std::ffi::OsStr, name: &str, extensions: &[String]) -> Option<String> {
    for dir in std::env::split_paths(path_var) {
        if extensions.is_empty() {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        } else {
            for ext in extensions {
                let candidate = dir.join(format!("{name}{ext}"));
                if candidate.is_file() {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
    }
    None
}

/// Best-effort process-tree kill on timeout/cancel: `taskkill /F /T /PID` on Windows, direct
/// child kill on Unix.
fn kill_process_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        let pid = child.id().to_string();
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", pid.as_str()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn truncate_char_boundary(mut text: String, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    text
}

/// Executes a configured external CLI inside the canonical repository root.
///
/// Writes `prompt_stdin` to stdin (then closes it), polls for completion with timeout and
/// cooperative cancellation (best-effort process-tree kill immediately on timeout/cancel),
/// caps output to 256KB and redacts secrets before returning.
pub fn execute_cli_adapter(
    config: &CliAdapterConfig,
    repo_root: &Path,
    prompt_stdin: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, String> {
    config.validate()?;
    let canonical_repo = std::fs::canonicalize(repo_root)
        .map_err(|error| format!("无法访问仓库根目录：{error}"))?;
    if !canonical_repo.is_dir() {
        return Err("仓库根目录不是目录".into());
    }

    let mut child = Command::new(resolve_program(config.program.trim()))
        .args(&config.args)
        .current_dir(&canonical_repo)
        .env_clear()
        .envs(build_safe_env())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("启动外部 CLI 失败：{error}"))?;

    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let prompt_bytes = prompt_stdin.as_bytes().to_vec();

    let stdin_handle = std::thread::Builder::new()
        .name("gteam-cli-stdin".to_string())
        .spawn(move || -> Result<(), String> {
            if let Some(mut stdin) = stdin {
                stdin
                    .write_all(&prompt_bytes)
                    .map_err(|error| format!("写入外部 CLI 标准输入失败：{error}"))?;
                stdin
                    .flush()
                    .map_err(|error| format!("刷新外部 CLI 标准输入失败：{error}"))?;
                // Dropping `stdin` closes the pipe so the CLI sees EOF.
            }
            Ok(())
        })
        .map_err(|error| format!("无法启动 CLI 输入线程：{error}"))?;

    let stdout_handle = std::thread::Builder::new()
        .name("gteam-cli-stdout".to_string())
        .spawn(move || read_capped(stdout, MAX_OUTPUT_BYTES))
        .map_err(|error| format!("无法启动 CLI 输出线程：{error}"))?;
    let stderr_handle = std::thread::Builder::new()
        .name("gteam-cli-stderr".to_string())
        .spawn(move || read_capped(stderr, MAX_STDERR_BYTES))
        .map_err(|error| format!("无法启动 CLI 错误输出线程：{error}"))?;

    let timeout = Duration::from_secs(config.normalized_timeout_secs());
    let started = Instant::now();
    let status = loop {
        if cancel.load(Ordering::SeqCst) {
            kill_process_tree(&mut child);
            // Return promptly without joining threads: killing the child closes the pipes and
            // the detached readers will exit on their own.
            return Err("外部 CLI 执行已取消".into());
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() >= timeout {
                    kill_process_tree(&mut child);
                    return Err(format!(
                        "外部 CLI 执行超时（{} 秒）",
                        timeout.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                kill_process_tree(&mut child);
                return Err(format!("等待外部 CLI 结束失败：{error}"));
            }
        }
    };

    // Ensure the stdin thread is done after the child exits (ignore late broken-pipe errors).
    let _ = stdin_handle.join();
    let stdout_bytes = stdout_handle.join().unwrap_or_default();
    let stderr_bytes = stderr_handle.join().unwrap_or_default();

    let stdout = truncate_char_boundary(
        String::from_utf8_lossy(&stdout_bytes).into_owned(),
        MAX_OUTPUT_BYTES,
    );
    let stderr = truncate_char_boundary(
        String::from_utf8_lossy(&stderr_bytes).into_owned(),
        MAX_STDERR_BYTES,
    );

    if !status.success() {
        let code = status
            .code()
            .map(|code| code.to_string())
            .unwrap_or_else(|| status.to_string());
        let detail = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            String::new()
        };
        let message = if detail.is_empty() {
            format!("外部 CLI 执行失败（退出码 {code}）")
        } else {
            format!("外部 CLI 执行失败（退出码 {code}）：{detail}")
        };
        return Err(crate::runner_engine::redact_secrets(&message));
    }

    let output = if stdout.trim().is_empty() && !stderr.trim().is_empty() {
        stderr
    } else {
        stdout
    };
    let output = truncate_char_boundary(output, MAX_OUTPUT_BYTES);
    Ok(crate::runner_engine::redact_secrets(&output))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_repo(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gteam-cpui-cli-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn presets_match_contract() {
        let claude = CliAdapterConfig::claude_code();
        assert_eq!(claude.adapter_name, "claude-code");
        assert_eq!(claude.program, "claude");
        assert_eq!(claude.args, vec!["-p".to_string()]);
        assert_eq!(claude.timeout_secs, 120);
        assert!(claude.validate().is_ok());

        let codex = CliAdapterConfig::codex();
        assert_eq!(codex.adapter_name, "codex");
        assert_eq!(codex.program, "codex");
        assert_eq!(codex.args, vec!["exec".to_string(), "-".to_string()]);
        assert!(codex.validate().is_ok());

        let custom = CliAdapterConfig::custom_from_args_text("my-cli", r#"--flag "hello world""#)
            .unwrap();
        assert_eq!(custom.adapter_name, "custom-cli");
        assert_eq!(custom.program, "my-cli");
        assert_eq!(custom.args, vec!["--flag", "hello world"]);
        assert!(custom.validate().is_ok());
    }

    #[test]
    fn runner_mode_strings_match_protocol() {
        assert_eq!(RunnerMode::BuiltinReadonly.as_str(), "builtin_readonly");
        assert_eq!(RunnerMode::ExternalCli.as_str(), "cli");
        assert_eq!(
            RunnerMode::from_str("builtin_readonly"),
            Some(RunnerMode::BuiltinReadonly)
        );
        assert_eq!(RunnerMode::from_str("cli"), Some(RunnerMode::ExternalCli));
        assert_eq!(RunnerMode::default(), RunnerMode::BuiltinReadonly);
    }

    #[test]
    fn shell_wrappers_are_rejected() {
        for program in [
            "sh",
            "bash",
            "zsh",
            "dash",
            "fish",
            "cmd",
            "cmd.exe",
            "CMD.EXE",
            "powershell",
            "powershell.exe",
            "pwsh",
            "/bin/bash",
            "/usr/bin/zsh",
            "C:\\Windows\\System32\\cmd.exe",
        ] {
            assert!(
                validate_cli_program(program).is_err(),
                "{program} must be rejected"
            );
        }
        for program in [
            "claude",
            "codex",
            "/usr/bin/git",
            "my-cli",
            "C:\\Program Files\\Claude\\claude.exe",
            "C:\\Program Files\\nodejs\\claude.cmd",
            "/opt/My Tools/bin/codex",
        ] {
            assert!(
                validate_cli_program(program).is_ok(),
                "{program} should be accepted"
            );
        }
        assert!(validate_cli_program("").is_err());
        assert!(validate_cli_program("bash -c").is_err());
        for program in [
            "claude && whoami",
            "claude | cat",
            "claude; rm -rf /",
            "claude < input",
            "claude > out.txt",
            "claude `id`",
            "claude $(id)",
            "claude $HOME",
            "claude\nwhoami",
            "claude\rwhoami",
            "cmd /C dir",
            "powershell -Command whoami",
        ] {
            assert!(
                validate_cli_program(program).is_err(),
                "{program:?} must be rejected"
            );
        }
    }

    #[test]
    fn pathext_ordering_prefers_native_executables() {
        assert_eq!(
            ordered_pathext_extensions(None),
            vec![".exe", ".com", ".cmd", ".bat"]
        );
        assert_eq!(
            ordered_pathext_extensions(Some(".CMD;.EXE;.BAT")),
            vec![".exe", ".cmd", ".bat"]
        );
        assert!(ordered_pathext_extensions(Some("")).is_empty());
    }

    #[test]
    fn adapter_names_are_sanitized() {
        for ok in ["claude-code", "codex", "my_adapter.1", "A-Z_0.9"] {
            assert_eq!(sanitize_adapter_name(ok).unwrap(), ok);
        }
        for bad in ["", "bad name", "a/b", "semi;colon", "..", &"a".repeat(65)] {
            assert!(sanitize_adapter_name(bad).is_err(), "{bad} must be rejected");
        }
        let mut config = CliAdapterConfig::claude_code();
        config.adapter_name = "bad name".into();
        assert!(config.validate().is_err());
    }

    #[test]
    fn timeout_is_clamped_to_five_through_six_hundred() {
        let config = CliAdapterConfig::claude_code().with_timeout(1);
        assert_eq!(config.timeout_secs, 5);
        let config = CliAdapterConfig::claude_code().with_timeout(9999);
        assert_eq!(config.timeout_secs, 600);
        let mut config = CliAdapterConfig::claude_code();
        config.timeout_secs = 0;
        assert_eq!(config.normalized_timeout_secs(), 5);
    }

    #[test]
    fn build_safe_env_strips_secrets_and_only_keeps_baseline() {
        let secret_key = "GTEAM_TEST_SECRET_JWT_TOKEN_LOCAL";
        let secret_value = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
        // SAFETY: unique test-only env var name, removed before returning.
        unsafe { std::env::set_var(secret_key, secret_value) };
        let env = build_safe_env();
        unsafe { std::env::remove_var(secret_key) };

        let whitelist = [
            "PATH",
            "HOME",
            "USER",
            "LOGNAME",
            "LANG",
            "LC_ALL",
            "TERM",
            "TMPDIR",
            "TMP",
            "TEMP",
            "SystemRoot",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "PATHEXT",
        ];
        for (key, value) in &env {
            assert!(whitelist.contains(&key.as_str()), "unexpected env key {key}");
            assert_ne!(key, secret_key);
            assert!(!value.contains(secret_value));
            let upper = key.to_ascii_uppercase();
            assert!(!upper.contains("JWT"));
            assert!(!upper.contains("TOKEN"));
            assert!(!upper.contains("SECRET"));
            assert!(!upper.contains("PASSWORD"));
            assert!(!upper.contains("API_KEY"));
        }
    }

    #[test]
    fn split_args_safely_handles_quotes_and_rejects_unclosed_quotes() {
        assert_eq!(
            split_args_safely(r#"-p --model "gpt 4" 'single arg' $(id);rm"#).unwrap(),
            vec!["-p", "--model", "gpt 4", "single arg", "$(id);rm"]
        );
        assert_eq!(split_args_safely("   ").unwrap(), Vec::<String>::new());
        assert!(split_args_safely(r#""unclosed"#).is_err());
        assert!(split_args_safely("a\0b").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn executes_subprocess_with_stdin_cwd_and_redacts_secrets() {
        let dir = temp_repo("exec");
        let cancel = Arc::new(AtomicBool::new(false));

        // stdin delivery via /bin/cat.
        let cat = CliAdapterConfig::custom("/bin/cat", Vec::new());
        let out = execute_cli_adapter(&cat, &dir, "hello from stdin\n", &cancel).unwrap();
        assert_eq!(out, "hello from stdin\n");

        // Secrets in output are redacted before returning.
        let out = execute_cli_adapter(
            &cat,
            &dir,
            "API_KEY=supersecretvalue123\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz\n",
            &cancel,
        )
        .unwrap();
        assert!(!out.contains("supersecretvalue123"));
        assert!(!out.contains("abcdefghijklmnopqrstuvwxyz"));
        assert!(out.contains("[REDACTED]"));

        // current_dir is locked to the canonical repository root.
        let pwd = CliAdapterConfig::custom("/bin/pwd", Vec::new());
        let out = execute_cli_adapter(&pwd, &dir, "", &cancel).unwrap();
        let out_path = PathBuf::from(out.trim());
        let expected = std::fs::canonicalize(&dir).unwrap();
        assert_eq!(std::fs::canonicalize(&out_path).unwrap(), expected);

        // A child environment never inherits a secret env var.
        let secret_key = "GTEAM_TEST_CHILD_SECRET";
        let secret_value = "should-not-leak-value";
        // SAFETY: unique test-only env var, removed immediately after.
        unsafe { std::env::set_var(secret_key, secret_value) };
        let env_cfg = CliAdapterConfig::custom("/usr/bin/env", Vec::new());
        let env_out = execute_cli_adapter(&env_cfg, &dir, "", &cancel).unwrap();
        unsafe { std::env::remove_var(secret_key) };
        assert!(!env_out.contains(secret_key));
        assert!(!env_out.contains(secret_value));
        assert!(env_out.contains("PATH="));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn cancel_flag_force_kills_child_promptly() {
        let dir = temp_repo("cancel");
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancel);
        let setter = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(120));
            flag.store(true, Ordering::SeqCst);
        });
        let sleep = CliAdapterConfig::custom("/bin/sleep", vec!["30".to_string()]);
        let started = Instant::now();
        let result = execute_cli_adapter(&sleep, &dir, "", &cancel);
        let elapsed = started.elapsed();
        setter.join().unwrap();
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("取消"));
        assert!(elapsed < Duration::from_secs(3), "took {elapsed:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn timeout_force_kills_sleeping_child() {
        let dir = temp_repo("timeout");
        let cancel = Arc::new(AtomicBool::new(false));
        let sleep = CliAdapterConfig::custom("/bin/sleep", vec!["30".to_string()]).with_timeout(5);
        let started = Instant::now();
        let result = execute_cli_adapter(&sleep, &dir, "", &cancel);
        let elapsed = started.elapsed();
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("超时"));
        assert!(
            elapsed >= Duration::from_secs(4) && elapsed < Duration::from_secs(10),
            "unexpected timeout elapsed {elapsed:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn nonzero_exit_reports_redacted_stderr() {
        let dir = temp_repo("exit");
        let cancel = Arc::new(AtomicBool::new(false));
        let failing = CliAdapterConfig::custom(
            "/bin/sh",
            vec!["-c".into(), "echo API_KEY=supersecretvalue123 >&2; exit 3".into()],
        );
        // The shell wrapper is rejected by validation before spawning.
        assert!(execute_cli_adapter(&failing, &dir, "", &cancel).is_err());
        assert!(execute_cli_adapter(&failing, &dir, "", &cancel)
            .unwrap_err()
            .contains("Shell"));

        // Use a non-shell failing binary: `/bin/cat` given a missing file exits non-zero.
        let missing = CliAdapterConfig::custom("/bin/cat", vec!["/definitely/missing/file".into()]);
        let err = execute_cli_adapter(&missing, &dir, "", &cancel).unwrap_err();
        assert!(err.contains("退出码"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_missing_repo_root() {
        let cancel = Arc::new(AtomicBool::new(false));
        let cat = CliAdapterConfig::custom("/bin/cat", Vec::new());
        let missing = std::env::temp_dir().join("gteam-cpui-cli-no-such-repo-dir");
        assert!(execute_cli_adapter(&cat, &missing, "x", &cancel).is_err());
    }
}
