//! First-login tutorial (4 steps) and zero-plaintext-token MCP configuration snippets.
//!
//! Persistence lives in [`session_store::AppSettings`] (`tutorial_completed`,
//! `tutorial_dismissed`, `migrated_from_v038`). No secrets are ever written to settings or
//! embedded into the generated MCP snippets: snippets always reference the `${GTEAM_TOKEN}`
//! environment variable placeholder.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};

use crate::session_store::AppSettings;

/// The four first-login tutorial steps, in order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TutorialStep {
    Workspace,
    RoleAndPrompt,
    McpAndRules,
    DocsAndTips,
}

impl TutorialStep {
    pub const ALL: [TutorialStep; 4] = [
        TutorialStep::Workspace,
        TutorialStep::RoleAndPrompt,
        TutorialStep::McpAndRules,
        TutorialStep::DocsAndTips,
    ];

    /// Short human-readable title for the step.
    pub fn label(self) -> &'static str {
        match self {
            TutorialStep::Workspace => "认识工作台",
            TutorialStep::RoleAndPrompt => "设定角色与 AI 提示词",
            TutorialStep::McpAndRules => "接入 MCP 与项目 AI 规则",
            TutorialStep::DocsAndTips => "项目文档与常用操作",
        }
    }

    /// 1-based step index in `1..=4`.
    pub fn step_index(self) -> usize {
        match self {
            TutorialStep::Workspace => 1,
            TutorialStep::RoleAndPrompt => 2,
            TutorialStep::McpAndRules => 3,
            TutorialStep::DocsAndTips => 4,
        }
    }

    /// Advances to the next step (clamped at the last step).
    pub fn next(self) -> Self {
        match self {
            TutorialStep::Workspace => TutorialStep::RoleAndPrompt,
            TutorialStep::RoleAndPrompt => TutorialStep::McpAndRules,
            TutorialStep::McpAndRules => TutorialStep::DocsAndTips,
            TutorialStep::DocsAndTips => TutorialStep::DocsAndTips,
        }
    }

    /// Goes back to the previous step (clamped at the first step).
    pub fn prev(self) -> Self {
        match self {
            TutorialStep::Workspace => TutorialStep::Workspace,
            TutorialStep::RoleAndPrompt => TutorialStep::Workspace,
            TutorialStep::McpAndRules => TutorialStep::RoleAndPrompt,
            TutorialStep::DocsAndTips => TutorialStep::McpAndRules,
        }
    }

    /// Number of steps in the tutorial.
    pub const COUNT: usize = 4;
}

/// Supported MCP client configuration targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum McpClient {
    ClaudeCode,
    CodeBuddyCli,
    OpenCode,
    Cursor,
    CodexCli,
    Cline,
    Windsurf,
    GeminiCli,
}

impl McpClient {
    pub const ALL: [McpClient; 8] = [
        McpClient::ClaudeCode,
        McpClient::CodeBuddyCli,
        McpClient::OpenCode,
        McpClient::Cursor,
        McpClient::CodexCli,
        McpClient::Cline,
        McpClient::Windsurf,
        McpClient::GeminiCli,
    ];

    pub fn label(self) -> &'static str {
        match self {
            McpClient::ClaudeCode => "Claude Code",
            McpClient::CodeBuddyCli => "CodeBuddy CLI",
            McpClient::OpenCode => "OpenCode",
            McpClient::Cursor => "Cursor",
            McpClient::CodexCli => "Codex CLI",
            McpClient::Cline => "Cline",
            McpClient::Windsurf => "Windsurf",
            McpClient::GeminiCli => "Gemini CLI",
        }
    }

    /// Where the configuration snippet is applied.
    pub fn hint(self) -> &'static str {
        match self {
            McpClient::ClaudeCode => "claude mcp add gteam ...",
            McpClient::CodeBuddyCli => "~/.codebuddy/mcp.json",
            McpClient::OpenCode => "~/.config/opencode/opencode.json",
            McpClient::Cursor => "~/.cursor/mcp.json",
            McpClient::CodexCli => "~/.codex/config.toml",
            McpClient::Cline => "~/.cline/data/settings/cline_mcp_settings.json",
            McpClient::Windsurf => "~/.codeium/windsurf/mcp_config.json",
            McpClient::GeminiCli => "~/.gemini/settings.json",
        }
    }

    /// Whether this client stores its MCP configuration as TOML instead of JSON.
    pub fn is_toml_config(self) -> bool {
        matches!(self, McpClient::CodexCli)
    }

    /// Root object key used by this client's JSON config (`mcp` for OpenCode, `mcpServers`
    /// for the other JSON-based agents).
    pub fn json_root_key(self) -> &'static str {
        match self {
            McpClient::OpenCode => "mcp",
            _ => "mcpServers",
        }
    }
}

/// Whether generated paths and commands target the host OS or a WSL Linux environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum McpPathMode {
    #[default]
    Native,
    WslLinux,
}

/// Options used when generating or writing MCP configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpConfigOptions {
    pub server_url: String,
    /// Claude Code only: enable the real-time channel/events push (`GTEAM_MCP_CHANNEL=1`).
    pub enable_channel: bool,
    pub mode: McpPathMode,
}

impl Default for McpConfigOptions {
    fn default() -> Self {
        Self {
            server_url: String::new(),
            enable_channel: false,
            mode: McpPathMode::Native,
        }
    }
}

impl McpConfigOptions {
    pub fn new(server_url: impl Into<String>) -> Self {
        Self {
            server_url: server_url.into(),
            ..Self::default()
        }
    }

    pub fn with_channel(mut self, enabled: bool) -> Self {
        self.enable_channel = enabled;
        self
    }

    pub fn with_mode(mut self, mode: McpPathMode) -> Self {
        self.mode = mode;
        self
    }
}

/// Whether the first-login tutorial should open automatically after login.
///
/// Skips users who already completed or dismissed the tutorial, and users migrated from the
/// legacy 0.3.8 client.
pub fn should_auto_open(settings: &AppSettings) -> bool {
    !settings.tutorial_completed && !settings.tutorial_dismissed && !settings.migrated_from_v038
}

fn normalized_server_url(server_url: &str) -> String {
    let trimmed = server_url.trim().trim_end_matches('/');
    let cleaned = trimmed.trim();
    if cleaned.is_empty() {
        "https://gteam.example.com".to_string()
    } else {
        cleaned.to_string()
    }
}

fn escape_toml_string(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
        .replace('\t', "\\t")
}

fn escape_shell_double_quoted(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('$', "\\$")
        .replace('`', "\\`")
}

// ---------------------------------------------------------------------------
// Snippet generation (zero plaintext tokens; always `${GTEAM_TOKEN}`)
// ---------------------------------------------------------------------------

/// Zero-plaintext-token MCP snippet for Claude Code (`claude mcp add gteam ...`).
#[allow(dead_code)]
pub fn mcp_snippet_claude_code(server_url: &str) -> String {
    mcp_snippet_claude_code_with_channel(server_url, false)
}

/// Claude Code CLI snippet with an optional real-time channel/events push toggle.
pub fn mcp_snippet_claude_code_with_channel(server_url: &str, enable_channel: bool) -> String {
    let url = normalized_server_url(server_url);
    let channel_line = if enable_channel {
        " \\\n  --env GTEAM_MCP_CHANNEL=1"
    } else {
        ""
    };
    let note = if enable_channel {
        "\n# 已启用实时通道/事件推送（channel/events push）"
    } else {
        ""
    };
    format!(
        "claude mcp add gteam \\\n  --env GTEAM_SERVER_URL=\"{}\" \\\n  --env GTEAM_TOKEN='${{GTEAM_TOKEN}}'{} \\\n  -- gteam-mcp{}",
        escape_shell_double_quoted(&url),
        channel_line,
        note
    )
}

/// Zero-plaintext-token MCP JSON snippet for Claude Code's `~/.claude.json` entry.
#[allow(dead_code)]
pub fn mcp_snippet_claude_code_json(server_url: &str, enable_channel: bool) -> String {
    let url = normalized_server_url(server_url);
    let entry = mcp_json_entry_value(McpClient::ClaudeCode, "gteam-mcp", &url, enable_channel);
    let mut root = serde_json::Map::new();
    let mut servers = serde_json::Map::new();
    servers.insert("gteam".to_string(), entry);
    root.insert("mcpServers".to_string(), Value::Object(servers));
    let mut text = serde_json::to_string_pretty(&Value::Object(root))
        .unwrap_or_else(|_| "{}".to_string());
    text.push('\n');
    text
}

/// Zero-plaintext-token MCP snippet for Cursor (`.cursor/mcp.json`).
#[allow(dead_code)]
pub fn mcp_snippet_cursor(server_url: &str) -> String {
    mcp_json_snippet(McpClient::Cursor, server_url, false)
}

/// Zero-plaintext-token MCP snippet for Codex (`~/.codex/config.toml`).
#[allow(dead_code)]
pub fn mcp_snippet_codex(server_url: &str) -> String {
    mcp_toml_snippet(server_url, false)
}

fn mcp_toml_snippet(server_url: &str, enable_channel: bool) -> String {
    let url = normalized_server_url(server_url);
    let channel_line = if enable_channel {
        "\nGTEAM_MCP_CHANNEL = \"1\""
    } else {
        ""
    };
    format!(
        "[mcp_servers.gteam]\ncommand = \"gteam-mcp\"\nargs = []\n\n[mcp_servers.gteam.env]\nGTEAM_SERVER_URL = \"{}\"\nGTEAM_TOKEN = \"${{GTEAM_TOKEN}}\"{}",
        escape_toml_string(&url),
        channel_line
    )
}

fn mcp_json_entry_value(
    client: McpClient,
    command: &str,
    url: &str,
    enable_channel: bool,
) -> Value {
    if client == McpClient::OpenCode {
        let mut environment = serde_json::Map::new();
        environment.insert("GTEAM_SERVER_URL".to_string(), json!(url));
        environment.insert("GTEAM_TOKEN".to_string(), json!("${GTEAM_TOKEN}"));
        return json!({
            "type": "local",
            "command": [command],
            "environment": Value::Object(environment),
            "enabled": true
        });
    }
    let mut env = serde_json::Map::new();
    env.insert("GTEAM_SERVER_URL".to_string(), json!(url));
    env.insert("GTEAM_TOKEN".to_string(), json!("${GTEAM_TOKEN}"));
    if enable_channel && client == McpClient::ClaudeCode {
        env.insert("GTEAM_MCP_CHANNEL".to_string(), json!("1"));
    }
    json!({
        "command": command,
        "args": [],
        "env": Value::Object(env)
    })
}

fn mcp_json_snippet(client: McpClient, server_url: &str, enable_channel: bool) -> String {
    let url = normalized_server_url(server_url);
    let entry = mcp_json_entry_value(client, "gteam-mcp", &url, enable_channel);
    let mut servers = serde_json::Map::new();
    servers.insert("gteam".to_string(), entry);
    let mut root = serde_json::Map::new();
    root.insert(client.json_root_key().to_string(), Value::Object(servers));
    let mut text = serde_json::to_string_pretty(&Value::Object(root))
        .unwrap_or_else(|_| "{}".to_string());
    text.push('\n');
    text
}

/// Short alias for [`mcp_config_snippet`].
#[allow(dead_code)]
pub fn mcp_snippet(client: McpClient, server_url: &str) -> String {
    mcp_config_snippet(client, server_url)
}

/// Returns the zero-plaintext-token MCP configuration snippet for `client`.
pub fn mcp_config_snippet(client: McpClient, server_url: &str) -> String {
    mcp_config_snippet_with_options(client, server_url, false)
}

/// Returns the zero-plaintext-token MCP configuration snippet for `client`, optionally enabling
/// the Claude Code real-time channel/events push.
pub fn mcp_config_snippet_with_options(
    client: McpClient,
    server_url: &str,
    enable_channel: bool,
) -> String {
    match client {
        McpClient::ClaudeCode => {
            mcp_snippet_claude_code_with_channel(server_url, enable_channel)
        }
        McpClient::CodexCli => mcp_toml_snippet(server_url, false),
        _ => mcp_json_snippet(client, server_url, enable_channel),
    }
}

// ---------------------------------------------------------------------------
// Path detection & WSL conversion
// ---------------------------------------------------------------------------

/// Converts a Windows drive path such as `C:\foo\bar` into a WSL mount path
/// `/mnt/c/foo/bar`. Unix and relative paths are returned with forward slashes.
pub fn windows_path_to_wsl(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let normalized = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
    // UNC paths into a WSL distribution: `\\wsl$\Ubuntu\home\ada` -> `/home/ada`.
    for prefix in ["\\\\wsl$\\", "\\\\wsl.localhost\\"] {
        if let Some(rest) = normalized.strip_prefix(prefix) {
            let mut parts = rest.splitn(2, '\\');
            let _distro = parts.next();
            let inner = parts.next().unwrap_or("").replace('\\', "/");
            return if inner.is_empty() {
                "/".to_string()
            } else {
                format!("/{}", inner.trim_start_matches('/'))
            };
        }
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let letter = (bytes[0] as char).to_ascii_lowercase();
        let rest = normalized[2..].replace('\\', "/");
        let rest = rest.trim_start_matches('/');
        return if rest.is_empty() {
            format!("/mnt/{letter}")
        } else {
            format!("/mnt/{letter}/{rest}")
        };
    }
    normalized.replace('\\', "/")
}

/// Detects the bundled `gteam-mcp` executable relative to the current executable.
///
/// - `Native`: checks `gteam-mcp.exe` / `gteam-mcp` beside the desktop binary.
/// - `WslLinux`: checks `binaries/gteam-mcp-x86_64-unknown-linux-gnu` (plus plain
///   `gteam-mcp`), converting Windows drive paths to `/mnt/<drive>/...`.
///
/// Falls back to the bare command `"gteam-mcp"` when no bundled binary is found.
pub fn detect_gteam_mcp_binary(mode: McpPathMode) -> String {
    match std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
    {
        Some(dir) => detect_gteam_mcp_binary_in(&dir, mode),
        None => "gteam-mcp".to_string(),
    }
}

/// Same as [`detect_gteam_mcp_binary`] but rooted at an explicit directory (testable).
pub fn detect_gteam_mcp_binary_in(dir: &Path, mode: McpPathMode) -> String {
    let candidates: &[&str] = match mode {
        McpPathMode::Native => &["gteam-mcp.exe", "gteam-mcp"],
        McpPathMode::WslLinux => &[
            "binaries/gteam-mcp-x86_64-unknown-linux-gnu",
            "gteam-mcp",
            "gteam-mcp.exe",
        ],
    };
    for relative in candidates {
        let candidate = dir.join(relative);
        if candidate.is_file() {
            let text = candidate.to_string_lossy().into_owned();
            return match mode {
                McpPathMode::Native => text,
                McpPathMode::WslLinux => windows_path_to_wsl(&text),
            };
        }
    }
    "gteam-mcp".to_string()
}

fn home_dir(mode: McpPathMode) -> PathBuf {
    match mode {
        McpPathMode::WslLinux => {
            if let Some(home) = std::env::var_os("HOME").filter(|value| !value.is_empty()) {
                return PathBuf::from(home);
            }
            if let Some(profile) = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty())
            {
                if let Some(name) = Path::new(&profile)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .filter(|name| !name.is_empty())
                {
                    return PathBuf::from(format!("/home/{}", name.to_ascii_lowercase()));
                }
            }
            PathBuf::from("/tmp")
        }
        McpPathMode::Native => {
            #[cfg(windows)]
            {
                if let Some(profile) =
                    std::env::var_os("USERPROFILE").filter(|value| !value.is_empty())
                {
                    return PathBuf::from(profile);
                }
            }
            if let Some(home) = std::env::var_os("HOME").filter(|value| !value.is_empty()) {
                return PathBuf::from(home);
            }
            if let Some(profile) = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty())
            {
                return PathBuf::from(profile);
            }
            PathBuf::from(".")
        }
    }
}

/// Resolves the agent's standard MCP config path under an explicit home directory.
pub fn agent_config_path_in_home(client: McpClient, home: &Path) -> PathBuf {
    match client {
        McpClient::ClaudeCode => home.join(".claude.json"),
        McpClient::CodeBuddyCli => home.join(".codebuddy").join("mcp.json"),
        McpClient::OpenCode => home
            .join(".config")
            .join("opencode")
            .join("opencode.json"),
        McpClient::Cursor => home.join(".cursor").join("mcp.json"),
        McpClient::CodexCli => home.join(".codex").join("config.toml"),
        McpClient::Cline => home
            .join(".cline")
            .join("data")
            .join("settings")
            .join("cline_mcp_settings.json"),
        McpClient::Windsurf => home.join(".codeium").join("windsurf").join("mcp_config.json"),
        McpClient::GeminiCli => home.join(".gemini").join("settings.json"),
    }
}

/// Resolves the standard config path for `client` in `mode`.
pub fn agent_config_path(client: McpClient, mode: McpPathMode) -> PathBuf {
    agent_config_path_in_home(client, &home_dir(mode))
}

// ---------------------------------------------------------------------------
// Incremental merge & atomic write
// ---------------------------------------------------------------------------

/// Incrementally merges one MCP server entry into a JSON config, preserving all existing root
/// keys and all other servers under `root_key`.
pub fn merge_mcp_json_config(
    existing: Option<&str>,
    root_key: &str,
    entry_key: &str,
    entry_val: &Value,
) -> Result<String, String> {
    let mut root = match existing.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => {
            let value: Value = serde_json::from_str(text)
                .map_err(|error| format!("解析现有 MCP JSON 配置失败：{error}"))?;
            match value {
                Value::Object(map) => map,
                _ => return Err("现有 MCP JSON 配置的根节点不是对象".to_string()),
            }
        }
        None => serde_json::Map::new(),
    };
    let servers = root
        .entry(root_key.to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    if !servers.is_object() {
        *servers = Value::Object(serde_json::Map::new());
    }
    if let Some(map) = servers.as_object_mut() {
        map.insert(entry_key.to_string(), entry_val.clone());
    }
    let mut text = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|error| format!("序列化 MCP JSON 配置失败：{error}"))?;
    text.push('\n');
    Ok(text)
}

fn toml_section_parts(line: &str) -> Option<Vec<String>> {
    let trimmed = line.trim();
    if !trimmed.starts_with('[') || trimmed.starts_with("[[") {
        return None;
    }
    let end = trimmed.find(']')?;
    let inner = trimmed[1..end].trim();
    if inner.is_empty() {
        return None;
    }
    Some(
        inner
            .split('.')
            .map(|part| {
                part.trim()
                    .trim_matches('"')
                    .trim_matches('\'')
                    .to_string()
            })
            .collect(),
    )
}

fn is_target_toml_section(parts: &[String], server_name: &str) -> bool {
    parts.len() >= 2 && parts[0] == "mcp_servers" && parts[1] == server_name
}

/// Incrementally merges/replaces a `[mcp_servers.<server_name>]` section in a TOML config,
/// preserving every other TOML section and top-level key.
pub fn merge_mcp_toml_config(
    existing: Option<&str>,
    server_name: &str,
    command: &str,
    server_url: &str,
    enable_channel: bool,
) -> Result<String, String> {
    let server_name = server_name.trim();
    if server_name.is_empty()
        || server_name
            .chars()
            .any(|ch| ch.is_whitespace() || matches!(ch, '[' | ']' | '.' | '"' | '\''))
    {
        return Err("MCP 服务名无效".to_string());
    }
    let url = normalized_server_url(server_url);
    let mut kept: Vec<&str> = Vec::new();
    let mut skipping = false;
    let prefix_dot = format!("mcp_servers.{server_name}.");
    let prefix_bare = format!("mcp_servers.{server_name}");

    for line in existing.unwrap_or("").lines() {
        if let Some(parts) = toml_section_parts(line) {
            skipping = is_target_toml_section(&parts, server_name);
            if skipping {
                continue;
            }
            kept.push(line);
            continue;
        }
        if skipping {
            continue;
        }
        let trimmed = line.trim_start();
        if trimmed.starts_with(&prefix_dot) {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix(&prefix_bare) {
            let rest = rest.trim_start();
            if rest.starts_with('=') || rest.starts_with('.') {
                continue;
            }
        }
        kept.push(line);
    }

    while kept.first().is_some_and(|line| line.trim().is_empty()) {
        kept.remove(0);
    }
    while kept.last().is_some_and(|line| line.trim().is_empty()) {
        kept.pop();
    }

    let mut out = kept.join("\n");
    if !out.is_empty() {
        out.push('\n');
        out.push('\n');
    }
    out.push_str(&format!(
        "[mcp_servers.{server_name}]\ncommand = \"{}\"\nargs = []\n\n[mcp_servers.{server_name}.env]\nGTEAM_SERVER_URL = \"{}\"\nGTEAM_TOKEN = \"${{GTEAM_TOKEN}}\"",
        escape_toml_string(command),
        escape_toml_string(&url)
    ));
    if enable_channel {
        out.push_str("\nGTEAM_MCP_CHANNEL = \"1\"");
    }
    out.push('\n');
    Ok(out)
}

fn atomic_write_text(path: &Path, text: &str) -> Result<(), String> {
    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "MCP 配置文件路径无效".to_string())?;
    let sequence = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp_path = parent.join(format!(
        ".{file_name}.tmp-{}-{sequence}",
        std::process::id()
    ));

    let result = (|| -> Result<(), String> {
        let mut file = std::fs::File::create(&temp_path)
            .map_err(|error| format!("创建临时 MCP 配置文件失败：{error}"))?;
        file.write_all(text.as_bytes())
            .map_err(|error| format!("写入 MCP 配置失败：{error}"))?;
        file.flush()
            .map_err(|error| format!("刷新 MCP 配置失败：{error}"))?;
        file.sync_all()
            .map_err(|error| format!("同步 MCP 配置失败：{error}"))?;
        drop(file);
        std::fs::rename(&temp_path, path)
            .map_err(|error| format!("替换 MCP 配置失败：{error}"))?;
        Ok(())
    })();

    if result.is_err() {
        let _ = std::fs::remove_file(&temp_path);
    }
    result
}

/// Merges the GTeam MCP server into the config file at `path` (creating parent directories and
/// preserving existing entries) and writes it atomically. Returns the resolved path.
pub fn write_mcp_config_to_path(
    path: &Path,
    client: McpClient,
    opts: &McpConfigOptions,
) -> Result<PathBuf, String> {
    if let Some(parent) = path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("创建 MCP 配置目录失败：{error}"))?;
    }
    let existing = match std::fs::read_to_string(path) {
        Ok(text) => Some(text),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!("读取现有 MCP 配置失败：{error}")),
    };
    let url = normalized_server_url(&opts.server_url);
    let command = detect_gteam_mcp_binary(opts.mode);
    let channel = opts.enable_channel && client == McpClient::ClaudeCode;
    let content = if client.is_toml_config() {
        merge_mcp_toml_config(existing.as_deref(), "gteam", &command, &url, channel)?
    } else {
        let entry = mcp_json_entry_value(client, &command, &url, channel);
        merge_mcp_json_config(
            existing.as_deref(),
            client.json_root_key(),
            "gteam",
            &entry,
        )?
    };
    atomic_write_text(path, &content)?;
    Ok(path.to_path_buf())
}

/// Applies tutorial completion and persists the non-secret settings.
pub fn mark_tutorial_completed(settings: &mut AppSettings) {
    settings.tutorial_completed = true;
    settings.tutorial_dismissed = false;
    let _ = crate::session_store::save_settings(settings);
}

/// Marks the tutorial dismissed (skipped) and persists the non-secret settings.
pub fn mark_tutorial_dismissed(settings: &mut AppSettings) {
    settings.tutorial_dismissed = true;
    let _ = crate::session_store::save_settings(settings);
}


// ---------------------------------------------------------------------------
// Auto-sync stale gteam-mcp command paths in existing agent configs
// ---------------------------------------------------------------------------

/// Result of scanning existing agent MCP configs for stale \`gteam-mcp\` paths.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct McpPathSyncReport {
    /// Labels of clients whose config was rewritten.
    pub updated: Vec<String>,
    /// Errors encountered while reading/writing configs (never fatal).
    pub errors: Vec<String>,
}

impl McpPathSyncReport {
    pub fn notice(&self) -> Option<String> {
        if self.updated.is_empty() {
            return None;
        }
        Some(format!(
            "已自动同步 {} 的 GTeam MCP 路径至新版，请在 IDE 中重载 MCP 生效",
            self.updated.join("、")
        ))
    }
}

/// Candidate config files for one client under \`home\`.
fn sync_config_candidates(client: McpClient, home: &Path) -> Vec<PathBuf> {
    let mut paths = vec![agent_config_path_in_home(client, home)];
    if client == McpClient::ClaudeCode {
        paths.push(home.join(".claude").join("settings.json"));
    }
    if client == McpClient::OpenCode {
        paths.push(
            home.join(".config")
                .join("opencode")
                .join("opencode.jsonc"),
        );
    }
    paths
}

fn looks_like_wsl_command(command: &str) -> bool {
    let normalized = command.replace('\\', "/");
    normalized.starts_with("/mnt/")
        || normalized.contains("unknown-linux-gnu")
        || (normalized.starts_with("/home/") && cfg!(windows))
}

/// Scans existing agent configs and rewrites only the \`command\` of an existing \`gteam\` MCP
/// entry when it points to a different \`gteam-mcp\` binary than the bundled one.
///
/// Never creates files, never touches configs without a \`gteam\` entry, and never modifies
/// env vars, args or any other field.
pub fn sync_stale_mcp_paths_in_home(
    home: &Path,
    native_binary: &str,
    wsl_binary: &str,
) -> McpPathSyncReport {
    let mut report = McpPathSyncReport::default();
    let native_ok = native_binary != "gteam-mcp" && !native_binary.trim().is_empty();
    let wsl_ok = wsl_binary != "gteam-mcp" && !wsl_binary.trim().is_empty();
    if !native_ok && !wsl_ok {
        return report;
    }
    for client in McpClient::ALL {
        for path in sync_config_candidates(client, home) {
            if !path.is_file() {
                continue;
            }
            let text = match std::fs::read_to_string(&path) {
                Ok(text) => text,
                Err(error) => {
                    report
                        .errors
                        .push(format!("读取 {} 失败：{error}", path.display()));
                    continue;
                }
            };
            let choose = |existing: &str| -> Option<String> {
                if looks_like_wsl_command(existing) {
                    wsl_ok.then(|| wsl_binary.to_string())
                } else if native_ok {
                    Some(native_binary.to_string())
                } else {
                    None
                }
            };
            let rewritten = if client.is_toml_config() {
                rewrite_toml_gteam_command(&text, &choose)
            } else {
                rewrite_json_gteam_command(&text, &choose)
            };
            if let Some(new_text) = rewritten
                && new_text != text
            {
                match atomic_write_text(&path, &new_text) {
                    Ok(()) => {
                        let label = client.label().to_string();
                        if !report.updated.contains(&label) {
                            report.updated.push(label);
                        }
                    }
                    Err(error) => report.errors.push(error),
                }
            }
        }
    }
    report
}

/// Startup / manual entry point: detects bundled binaries and scans the current user's configs.
pub fn sync_stale_mcp_paths() -> McpPathSyncReport {
    let native = detect_gteam_mcp_binary(McpPathMode::Native);
    let wsl = detect_gteam_mcp_binary(McpPathMode::WslLinux);
    let home = home_dir(McpPathMode::Native);
    sync_stale_mcp_paths_in_home(&home, &native, &wsl)
}

fn same_command_path(a: &str, b: &str) -> bool {
    let norm = |s: &str| s.trim().replace('\\', "/").trim_end_matches('/').to_string();
    let (a, b) = (norm(a), norm(b));
    if cfg!(windows) {
        a.eq_ignore_ascii_case(&b)
    } else {
        a == b
    }
}

/// JSON string literal for a command path.
fn json_string_literal(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""))
}

struct JsonToken {
    start: usize,
    end: usize,
    kind: JsonTokenKind,
}

#[derive(PartialEq)]
enum JsonTokenKind {
    Str(String),
    Open,
    Close,
    Colon,
    Comma,
    Other,
}

/// Lenient tokenizer (also tolerates JSONC comments) producing byte spans.
fn json_tokens(text: &str) -> Option<Vec<JsonToken>> {
    let bytes = text.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if c == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if c == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        let start = i;
        match c {
            b'"' => {
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' {
                    if bytes[i] == b'\\' {
                        i += 1;
                    }
                    i += 1;
                }
                if i >= bytes.len() {
                    return None;
                }
                i += 1;
                let raw = &text[start..i];
                let decoded = serde_json::from_str::<String>(raw).unwrap_or_else(|_| raw.to_string());
                tokens.push(JsonToken {
                    start,
                    end: i,
                    kind: JsonTokenKind::Str(decoded),
                });
            }
            b'{' | b'[' => {
                i += 1;
                tokens.push(JsonToken { start, end: i, kind: JsonTokenKind::Open });
            }
            b'}' | b']' => {
                i += 1;
                tokens.push(JsonToken { start, end: i, kind: JsonTokenKind::Close });
            }
            b':' => {
                i += 1;
                tokens.push(JsonToken { start, end: i, kind: JsonTokenKind::Colon });
            }
            b',' => {
                i += 1;
                tokens.push(JsonToken { start, end: i, kind: JsonTokenKind::Comma });
            }
            _ => {
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b',' | b':' | b'{' | b'}' | b'[' | b']' | b'"')
                {
                    i += 1;
                }
                tokens.push(JsonToken { start, end: i, kind: JsonTokenKind::Other });
            }
        }
    }
    Some(tokens)
}

/// Index of the token closing the container opened at \`open\`.
fn matching_close(tokens: &[JsonToken], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (index, token) in tokens.iter().enumerate().skip(open) {
        match token.kind {
            JsonTokenKind::Open => depth += 1,
            JsonTokenKind::Close => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    return Some(index);
                }
            }
            _ => {}
        }
    }
    None
}

/// Rewrites the \`command\` of every existing \`gteam\` entry (inside any \`mcpServers\` / \`mcp\`
/// object, including Claude Code per-project entries). Returns \`None\` when nothing changes.
pub fn rewrite_json_gteam_command(
    text: &str,
    choose: &dyn Fn(&str) -> Option<String>,
) -> Option<String> {
    let tokens = json_tokens(text)?;
    let mut replacements: Vec<(usize, usize, String)> = Vec::new();
    for index in 0..tokens.len() {
        let JsonTokenKind::Str(key) = &tokens[index].kind else {
            continue;
        };
        if key != "mcpServers" && key != "mcp" {
            continue;
        }
        if tokens.get(index + 1).map(|t| &t.kind) != Some(&JsonTokenKind::Colon) {
            continue;
        }
        let Some(servers_open) = tokens.get(index + 2) else {
            continue;
        };
        if servers_open.kind != JsonTokenKind::Open || text.as_bytes()[servers_open.start] != b'{' {
            continue;
        }
        let servers_close = matching_close(&tokens, index + 2)?;
        // Iterate direct children of the servers object.
        let mut cursor = index + 3;
        while cursor < servers_close {
            let is_gteam = matches!(&tokens[cursor].kind, JsonTokenKind::Str(name) if name == "gteam")
                && tokens.get(cursor + 1).map(|t| &t.kind) == Some(&JsonTokenKind::Colon)
                && tokens.get(cursor + 2).is_some_and(|t| {
                    t.kind == JsonTokenKind::Open && text.as_bytes()[t.start] == b'{'
                });
            if is_gteam {
                let entry_open = cursor + 2;
                let entry_close = matching_close(&tokens, entry_open)?;
                if let Some(rep) = gteam_command_replacement(&tokens, text, entry_open, entry_close, choose) {
                    replacements.push(rep);
                }
                cursor = entry_close + 1;
                continue;
            }
            // Skip nested containers as a whole so nested keys are not mistaken for entries.
            if tokens[cursor].kind == JsonTokenKind::Open {
                cursor = matching_close(&tokens, cursor)? + 1;
            } else {
                cursor += 1;
            }
        }
    }
    if replacements.is_empty() {
        return None;
    }
    replacements.sort_by_key(|r| r.0);
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for (start, end, replacement) in replacements {
        if start < last {
            continue;
        }
        out.push_str(&text[last..start]);
        out.push_str(&replacement);
        last = end;
    }
    out.push_str(&text[last..]);
    Some(out)
}

fn gteam_command_replacement(
    tokens: &[JsonToken],
    text: &str,
    entry_open: usize,
    entry_close: usize,
    choose: &dyn Fn(&str) -> Option<String>,
) -> Option<(usize, usize, String)> {
    let mut cursor = entry_open + 1;
    while cursor < entry_close {
        let is_command = matches!(&tokens[cursor].kind, JsonTokenKind::Str(k) if k == "command")
            && tokens.get(cursor + 1).map(|t| &t.kind) == Some(&JsonTokenKind::Colon);
        if is_command {
            let value_index = cursor + 2;
            let value = tokens.get(value_index)?;
            match &value.kind {
                JsonTokenKind::Str(existing) => {
                    let target = choose(existing)?;
                    if same_command_path(existing, &target) {
                        return None;
                    }
                    return Some((value.start, value.end, json_string_literal(&target)));
                }
                JsonTokenKind::Open if text.as_bytes()[value.start] == b'[' => {
                    let first = tokens.get(value_index + 1)?;
                    if let JsonTokenKind::Str(existing) = &first.kind {
                        let target = choose(existing)?;
                        if same_command_path(existing, &target) {
                            return None;
                        }
                        return Some((first.start, first.end, json_string_literal(&target)));
                    }
                    return None;
                }
                _ => return None,
            }
        }
        if tokens[cursor].kind == JsonTokenKind::Open {
            cursor = matching_close(&tokens, cursor)? + 1;
        } else {
            cursor += 1;
        }
    }
    None
}

/// Rewrites \`command = "..."\` inside the \`[mcp_servers.gteam]\` TOML section only.
pub fn rewrite_toml_gteam_command(
    text: &str,
    choose: &dyn Fn(&str) -> Option<String>,
) -> Option<String> {
    let mut in_section = false;
    let mut changed = false;
    let mut out = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        if let Some(parts) = toml_section_parts(body) {
            in_section = parts.len() == 2 && parts[0] == "mcp_servers" && parts[1] == "gteam";
            out.push_str(line);
            continue;
        }
        if in_section && !changed {
            let trimmed = body.trim_start();
            if let Some(rest) = trimmed.strip_prefix("command") {
                let rest_trimmed = rest.trim_start();
                if let Some(value_part) = rest_trimmed.strip_prefix('=') {
                    let value_part = value_part.trim();
                    let quote = value_part.chars().next().filter(|c| *c == '"' || *c == '\'');
                    if let Some(quote) = quote {
                        let inner = &value_part[1..];
                        if let Some(end) = inner.find(quote) {
                            let raw = &inner[..end];
                            let existing = if quote == '"' {
                                serde_json::from_str::<String>(&format!("\"{raw}\""))
                                    .unwrap_or_else(|_| raw.to_string())
                            } else {
                                raw.to_string()
                            };
                            if let Some(target) = choose(&existing)
                                && !same_command_path(&existing, &target)
                            {
                                let indent = &body[..body.len() - trimmed.len()];
                                let literal = if quote == '"' {
                                    json_string_literal(&target)
                                } else {
                                    format!("'{target}'")
                                };
                                let tail_start = body.len() - trimmed.len()
                                    + (trimmed.len() - value_part.len())
                                    + 1
                                    + end
                                    + 1;
                                out.push_str(indent);
                                out.push_str("command = ");
                                out.push_str(&literal);
                                out.push_str(&body[tail_start.min(body.len())..]);
                                out.push_str(&line[body.len()..]);
                                changed = true;
                                continue;
                            }
                        }
                    }
                }
            }
        }
        out.push_str(line);
    }
    changed.then_some(out)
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
            "gteam-onboarding-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn assert_zero_plaintext_token(text: &str, context: &str) {
        let fake_token = ["secret", "-", "token", "-", "value"].join("");
        let forbidden = ["gteam", "-", "cpui"].join("");
        assert!(
            text.contains("${GTEAM_TOKEN}"),
            "{context}: missing env placeholder: {text}"
        );
        assert!(
            !text.contains(&fake_token),
            "{context}: embeds a plaintext token: {text}"
        );
        assert!(
            !text.contains("Bearer "),
            "{context}: embeds a bearer header: {text}"
        );
        assert!(
            !text.contains(&forbidden),
            "{context}: leaks legacy app name"
        );
        let loopback = ["http://local", "host:3000"].join("");
        assert!(
            !text.contains(&loopback),
            "{context}: hardcodes localhost: {text}"
        );
    }

    #[test]
    fn auto_open_respects_completion_dismissal_and_legacy_migration() {
        let fresh = AppSettings::default();
        assert!(should_auto_open(&fresh));

        let mut completed = AppSettings::default();
        completed.tutorial_completed = true;
        assert!(!should_auto_open(&completed));

        let mut dismissed = AppSettings::default();
        dismissed.tutorial_dismissed = true;
        assert!(!should_auto_open(&dismissed));

        let mut migrated = AppSettings::default();
        migrated.migrated_from_v038 = true;
        assert!(!should_auto_open(&migrated));
    }

    #[test]
    fn tutorial_steps_navigate_and_clamp() {
        assert_eq!(TutorialStep::COUNT, 4);
        assert_eq!(TutorialStep::Workspace.step_index(), 1);
        assert_eq!(TutorialStep::Workspace.prev(), TutorialStep::Workspace);
        let step = TutorialStep::Workspace
            .next()
            .next()
            .next()
            .next();
        assert_eq!(step, TutorialStep::DocsAndTips);
        assert_eq!(step.step_index(), 4);
        assert_eq!(step.next(), TutorialStep::DocsAndTips);
        assert_eq!(step.prev(), TutorialStep::McpAndRules);
    }

    #[test]
    fn all_eight_mcp_clients_have_labels_hints_and_snippets() {
        assert_eq!(McpClient::ALL.len(), 8);
        let labels: Vec<&str> = McpClient::ALL.iter().map(|client| client.label()).collect();
        assert_eq!(
            labels,
            vec![
                "Claude Code",
                "CodeBuddy CLI",
                "OpenCode",
                "Cursor",
                "Codex CLI",
                "Cline",
                "Windsurf",
                "Gemini CLI"
            ]
        );
        let hints: Vec<&str> = McpClient::ALL.iter().map(|client| client.hint()).collect();
        assert_eq!(
            hints,
            vec![
                "claude mcp add gteam ...",
                "~/.codebuddy/mcp.json",
                "~/.config/opencode/opencode.json",
                "~/.cursor/mcp.json",
                "~/.codex/config.toml",
                "~/.cline/data/settings/cline_mcp_settings.json",
                "~/.codeium/windsurf/mcp_config.json",
                "~/.gemini/settings.json",
            ]
        );
    }

    #[test]
    fn mcp_snippets_use_server_url_and_placeholder_without_secrets() {
        let server_url = "https://team.example.com/";
        for client in McpClient::ALL {
            let snippet = mcp_config_snippet(client, server_url);
            assert!(
                snippet.contains("https://team.example.com"),
                "{client:?} snippet missing server url: {snippet}"
            );
            assert_zero_plaintext_token(&snippet, &format!("{client:?} snippet"));
        }
    }

    #[test]
    fn mcp_snippets_have_client_specific_shapes() {
        let claude = mcp_snippet_claude_code("https://team.example.com");
        assert!(claude.contains("claude mcp add gteam"));
        assert!(claude.contains("GTEAM_TOKEN"));
        assert!(claude.contains("gteam-mcp"));
        assert!(!claude.contains("GTEAM_MCP_CHANNEL"));

        let claude_json = mcp_snippet_claude_code_json("https://team.example.com", false);
        let parsed: Value = serde_json::from_str(&claude_json).unwrap();
        assert_eq!(
            parsed["mcpServers"]["gteam"]["env"]["GTEAM_TOKEN"],
            json!("${GTEAM_TOKEN}")
        );
        assert!(
            parsed["mcpServers"]["gteam"]["env"]
                .get("GTEAM_MCP_CHANNEL")
                .is_none()
        );

        let cursor = mcp_snippet_cursor("https://team.example.com");
        assert!(cursor.contains("\"mcpServers\""));
        assert!(cursor.contains("\"gteam\""));
        let cursor_parsed: Value = serde_json::from_str(&cursor).unwrap();
        assert_eq!(
            cursor_parsed["mcpServers"]["gteam"]["env"]["GTEAM_TOKEN"],
            json!("${GTEAM_TOKEN}")
        );
        assert_eq!(
            cursor_parsed["mcpServers"]["gteam"]["env"]["GTEAM_SERVER_URL"],
            json!("https://team.example.com")
        );

        let opencode = mcp_config_snippet(McpClient::OpenCode, "https://team.example.com");
        let opencode_parsed: Value = serde_json::from_str(&opencode).unwrap();
        assert!(opencode_parsed.get("mcp").is_some());
        assert_eq!(
            opencode_parsed["mcp"]["gteam"]["environment"]["GTEAM_TOKEN"],
            json!("${GTEAM_TOKEN}")
        );
        assert_eq!(opencode_parsed["mcp"]["gteam"]["command"], json!(["gteam-mcp"]));

        for client in [
            McpClient::CodeBuddyCli,
            McpClient::Cline,
            McpClient::Windsurf,
            McpClient::GeminiCli,
        ] {
            let snippet = mcp_config_snippet(client, "https://team.example.com");
            let parsed: Value = serde_json::from_str(&snippet).unwrap();
            assert_eq!(
                parsed["mcpServers"]["gteam"]["env"]["GTEAM_TOKEN"],
                json!("${GTEAM_TOKEN}"),
                "{client:?}"
            );
        }

        let codex = mcp_snippet_codex("https://team.example.com");
        assert!(codex.contains("[mcp_servers.gteam]"));
        assert!(codex.contains("GTEAM_SERVER_URL = \"https://team.example.com\""));
        assert!(codex.contains("GTEAM_TOKEN = \"${GTEAM_TOKEN}\""));
    }

    #[test]
    fn claude_code_channel_option_toggles_cli_and_json_env() {
        let cli_off = mcp_snippet_claude_code_with_channel("https://team.example.com", false);
        assert!(!cli_off.contains("GTEAM_MCP_CHANNEL"));
        assert!(!cli_off.contains("实时通道"));

        let cli_on = mcp_snippet_claude_code_with_channel("https://team.example.com", true);
        assert!(cli_on.contains("--env GTEAM_MCP_CHANNEL=1"), "{cli_on}");
        assert!(cli_on.contains("实时通道/事件推送"), "{cli_on}");
        assert!(cli_on.contains("events"), "{cli_on}");
        assert_zero_plaintext_token(&cli_on, "claude channel cli");

        let json_off = mcp_snippet_claude_code_json("https://team.example.com", false);
        let parsed_off: Value = serde_json::from_str(&json_off).unwrap();
        assert!(
            parsed_off["mcpServers"]["gteam"]["env"]
                .get("GTEAM_MCP_CHANNEL")
                .is_none()
        );

        let json_on = mcp_snippet_claude_code_json("https://team.example.com", true);
        let parsed_on: Value = serde_json::from_str(&json_on).unwrap();
        assert_eq!(
            parsed_on["mcpServers"]["gteam"]["env"]["GTEAM_MCP_CHANNEL"],
            json!("1")
        );
        assert_zero_plaintext_token(&json_on, "claude channel json");

        // Other clients ignore the Claude-only channel toggle.
        for client in McpClient::ALL.into_iter().filter(|c| *c != McpClient::ClaudeCode) {
            let snippet = mcp_config_snippet_with_options(client, "https://team.example.com", true);
            assert!(
                !snippet.contains("GTEAM_MCP_CHANNEL"),
                "{client:?} should not enable the Claude channel option"
            );
        }
    }

    #[test]
    fn empty_server_url_falls_back_to_example_placeholder() {
        let snippet = mcp_snippet_cursor("");
        assert!(snippet.contains("https://gteam.example.com"));
        assert!(!snippet.contains("localhost"));
    }

    #[test]
    fn windows_paths_convert_to_wsl_mount_paths() {
        assert_eq!(
            windows_path_to_wsl(r"C:\Users\Ada\AppData\Local\gteam\gteam-mcp.exe"),
            "/mnt/c/Users/Ada/AppData/Local/gteam/gteam-mcp.exe"
        );
        assert_eq!(
            windows_path_to_wsl("D:/work/gteam-mcp"),
            "/mnt/d/work/gteam-mcp"
        );
        assert_eq!(windows_path_to_wsl(r"\\?\C:\Program Files\GTeam"), "/mnt/c/Program Files/GTeam");
        assert_eq!(windows_path_to_wsl("C:"), "/mnt/c");
        assert_eq!(windows_path_to_wsl("/usr/local/bin/gteam-mcp"), "/usr/local/bin/gteam-mcp");
        assert_eq!(windows_path_to_wsl(r"\\wsl$\Ubuntu\home\ada\repo"), "/home/ada/repo");
        assert_eq!(windows_path_to_wsl("  "), "");
    }

    #[test]
    fn binary_detection_checks_expected_candidates_and_falls_back() {
        let dir = temp_dir("binary");
        assert_eq!(detect_gteam_mcp_binary_in(&dir, McpPathMode::Native), "gteam-mcp");
        assert_eq!(detect_gteam_mcp_binary_in(&dir, McpPathMode::WslLinux), "gteam-mcp");

        let native_bin = dir.join("gteam-mcp.exe");
        std::fs::write(&native_bin, b"stub").unwrap();
        assert_eq!(
            detect_gteam_mcp_binary_in(&dir, McpPathMode::Native),
            native_bin.to_string_lossy()
        );
        std::fs::remove_file(&native_bin).unwrap();

        let bin_dir = dir.join("binaries");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let wsl_bin = bin_dir.join("gteam-mcp-x86_64-unknown-linux-gnu");
        std::fs::write(&wsl_bin, b"stub").unwrap();
        assert_eq!(
            detect_gteam_mcp_binary_in(&dir, McpPathMode::WslLinux),
            wsl_bin.to_string_lossy()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn agent_config_paths_match_standard_locations_in_both_modes() {
        let home = Path::new("/home/ada");
        let expected = [
            (McpClient::ClaudeCode, ".claude.json"),
            (McpClient::CodeBuddyCli, ".codebuddy/mcp.json"),
            (McpClient::OpenCode, ".config/opencode/opencode.json"),
            (McpClient::Cursor, ".cursor/mcp.json"),
            (McpClient::CodexCli, ".codex/config.toml"),
            (
                McpClient::Cline,
                ".cline/data/settings/cline_mcp_settings.json",
            ),
            (McpClient::Windsurf, ".codeium/windsurf/mcp_config.json"),
            (McpClient::GeminiCli, ".gemini/settings.json"),
        ];
        assert_eq!(expected.len(), McpClient::ALL.len());
        for (client, relative) in expected {
            let resolved = agent_config_path_in_home(client, home);
            assert_eq!(resolved, home.join(relative), "{client:?}");
        }
        for mode in [McpPathMode::Native, McpPathMode::WslLinux] {
            for client in McpClient::ALL {
                let path = agent_config_path(client, mode);
                assert!(path.is_absolute() || path.starts_with("."), "{client:?}: {path:?}");
                if mode == McpPathMode::WslLinux {
                    let expected_path = agent_config_path_in_home(client, &home_dir(mode));
                    assert_eq!(path, expected_path);
                }
            }
        }
    }

    #[test]
    fn merge_json_preserves_other_keys_and_servers() {
        let existing = r#"{
            "theme": "dark",
            "mcpServers": {
                "other": { "command": "other-mcp", "args": ["--serve"] }
            }
        }"#;
        let entry = json!({
            "command": "gteam-mcp",
            "args": [],
            "env": {
                "GTEAM_SERVER_URL": "https://team.example.com",
                "GTEAM_TOKEN": "${GTEAM_TOKEN}"
            }
        });
        let merged = merge_mcp_json_config(
            Some(existing),
            "mcpServers",
            "gteam",
            &entry,
        )
        .unwrap();
        let parsed: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(parsed["theme"], json!("dark"));
        assert_eq!(parsed["mcpServers"]["other"]["command"], json!("other-mcp"));
        assert_eq!(
            parsed["mcpServers"]["gteam"]["env"]["GTEAM_TOKEN"],
            json!("${GTEAM_TOKEN}")
        );
        assert_zero_plaintext_token(&merged, "merged json");

        // OpenCode uses the `mcp` root key.
        let opencode_existing = r#"{"model":"gpt","mcp":{"other":{"type":"local"}}}"#;
        let merged = merge_mcp_json_config(Some(opencode_existing), "mcp", "gteam", &entry).unwrap();
        let parsed: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(parsed["model"], json!("gpt"));
        assert_eq!(parsed["mcp"]["other"]["type"], json!("local"));
        assert_eq!(parsed["mcp"]["gteam"]["command"], json!("gteam-mcp"));

        // None / empty existing configs start cleanly.
        let fresh = merge_mcp_json_config(None, "mcpServers", "gteam", &entry).unwrap();
        let parsed: Value = serde_json::from_str(&fresh).unwrap();
        assert_eq!(parsed["mcpServers"]["gteam"]["command"], json!("gteam-mcp"));

        // Invalid JSON is reported as an error rather than overwritten.
        assert!(merge_mcp_json_config(Some("{not json"), "mcpServers", "gteam", &entry).is_err());
    }

    #[test]
    fn merge_toml_replaces_gteam_section_and_preserves_other_sections() {
        let existing = r#"model = "gpt-5"

[mcp_servers.other]
command = "other-mcp"
args = ["--serve"]

[mcp_servers.gteam]
command = "old-gteam"
args = ["--old"]

[mcp_servers.gteam.env]
GTEAM_SERVER_URL = "https://old.example.com"
GTEAM_TOKEN = "old"

[profiles.fast]
model = "o4-mini"
"#;
        let merged = merge_mcp_toml_config(
            Some(existing),
            "gteam",
            "/usr/local/bin/gteam-mcp",
            "https://team.example.com/",
            true,
        )
        .unwrap();
        assert!(merged.contains("model = \"gpt-5\""), "{merged}");
        assert!(merged.contains("[mcp_servers.other]"), "{merged}");
        assert!(merged.contains("command = \"other-mcp\""), "{merged}");
        assert!(merged.contains("[profiles.fast]"), "{merged}");
        assert!(merged.contains("model = \"o4-mini\""), "{merged}");
        assert!(!merged.contains("old-gteam"), "{merged}");
        assert!(!merged.contains("https://old.example.com"), "{merged}");
        assert_eq!(merged.matches("[mcp_servers.gteam]").count(), 1, "{merged}");
        assert_eq!(merged.matches("[mcp_servers.gteam.env]").count(), 1, "{merged}");
        assert!(
            merged.contains("command = \"/usr/local/bin/gteam-mcp\""),
            "{merged}"
        );
        assert!(
            merged.contains("GTEAM_SERVER_URL = \"https://team.example.com\""),
            "{merged}"
        );
        assert!(merged.contains("GTEAM_TOKEN = \"${GTEAM_TOKEN}\""), "{merged}");
        assert!(merged.contains("GTEAM_MCP_CHANNEL = \"1\""), "{merged}");
        assert_zero_plaintext_token(&merged, "merged toml");

        let without_channel = merge_mcp_toml_config(
            None,
            "gteam",
            "gteam-mcp",
            "https://team.example.com",
            false,
        )
        .unwrap();
        assert!(!without_channel.contains("GTEAM_MCP_CHANNEL"));
        assert!(without_channel.starts_with("[mcp_servers.gteam]"));
        assert!(merge_mcp_toml_config(None, "bad name", "x", "y", false).is_err());
    }

    #[test]
    fn write_mcp_config_creates_dirs_merges_and_writes_atomically() {
        let dir = temp_dir("write");
        let cursor_path = dir.join("nested").join(".cursor").join("mcp.json");
        std::fs::create_dir_all(cursor_path.parent().unwrap()).unwrap();
        std::fs::write(
            &cursor_path,
            r#"{"mcpServers":{"other":{"command":"other-mcp"}},"theme":"dark"}"#,
        )
        .unwrap();

        let opts = McpConfigOptions::new("https://team.example.com").with_mode(McpPathMode::Native);
        let written = write_mcp_config_to_path(&cursor_path, McpClient::Cursor, &opts).unwrap();
        assert_eq!(written, cursor_path);
        let text = std::fs::read_to_string(&cursor_path).unwrap();
        assert_zero_plaintext_token(&text, "written cursor config");
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed["theme"], json!("dark"));
        assert_eq!(parsed["mcpServers"]["other"]["command"], json!("other-mcp"));
        assert_eq!(
            parsed["mcpServers"]["gteam"]["env"]["GTEAM_TOKEN"],
            json!("${GTEAM_TOKEN}")
        );

        // Rewriting updates in place without clobbering sibling entries.
        let written = write_mcp_config_to_path(&cursor_path, McpClient::Cursor, &opts).unwrap();
        assert_eq!(written, cursor_path);
        let parsed: Value =
            serde_json::from_str(&std::fs::read_to_string(&cursor_path).unwrap()).unwrap();
        assert_eq!(parsed["mcpServers"]["other"]["command"], json!("other-mcp"));

        // Claude Code channel option lands in JSON env via write path too.
        let claude_path = dir.join(".claude.json");
        let claude_opts = McpConfigOptions::new("https://team.example.com").with_channel(true);
        write_mcp_config_to_path(&claude_path, McpClient::ClaudeCode, &claude_opts).unwrap();
        let parsed: Value =
            serde_json::from_str(&std::fs::read_to_string(&claude_path).unwrap()).unwrap();
        assert_eq!(
            parsed["mcpServers"]["gteam"]["env"]["GTEAM_MCP_CHANNEL"],
            json!("1")
        );

        // Codex TOML config preserves other sections.
        let codex_path = dir.join(".codex").join("config.toml");
        std::fs::create_dir_all(codex_path.parent().unwrap()).unwrap();
        std::fs::write(&codex_path, "model = \"gpt-5\"\n\n[mcp_servers.other]\ncommand = \"x\"\n")
            .unwrap();
        write_mcp_config_to_path(&codex_path, McpClient::CodexCli, &opts).unwrap();
        let text = std::fs::read_to_string(&codex_path).unwrap();
        assert!(text.contains("model = \"gpt-5\""));
        assert!(text.contains("[mcp_servers.other]"));
        assert!(text.contains("[mcp_servers.gteam]"));
        assert_zero_plaintext_token(&text, "written codex config");

        // No temp files left behind.
        let names: Vec<String> = std::fs::read_dir(cursor_path.parent().unwrap())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["mcp.json".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}


#[cfg(test)]
mod mcp_sync_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_home(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("gteam-mcp-sync-{tag}-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const NEW: &str = "/opt/gteam/gteam-mcp";

    #[test]
    fn stale_cursor_path_updated_and_env_and_other_servers_preserved() {
        let home = temp_home("cursor");
        let path = home.join(".cursor").join("mcp.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let original = r#"{
  "mcpServers": {
    "other": { "command": "/old/zip/gteam-mcp", "env": { "X": "1" } },
    "gteam": {
      "command": "/old/zip/gteam-mcp",
      "args": ["--flag"],
      "env": {
        "GTEAM_SERVER_URL": "https://s5.example.com:18443",
        "GTEAM_TOKEN": "secret-token-value",
        "EXTRA": "keep"
      }
    }
  },
  "otherRoot": true
}
"#;
        std::fs::write(&path, original).unwrap();
        let report = sync_stale_mcp_paths_in_home(&home, NEW, "gteam-mcp");
        assert_eq!(report.updated, vec!["Cursor".to_string()]);
        let text = std::fs::read_to_string(&path).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["mcpServers"]["gteam"]["command"], NEW);
        assert_eq!(value["mcpServers"]["other"]["command"], "/old/zip/gteam-mcp");
        assert_eq!(value["mcpServers"]["gteam"]["env"]["GTEAM_TOKEN"], "secret-token-value");
        assert_eq!(value["mcpServers"]["gteam"]["env"]["EXTRA"], "keep");
        assert_eq!(value["mcpServers"]["gteam"]["args"][0], "--flag");
        assert_eq!(value["otherRoot"], true);
        assert_eq!(
            text,
            original.replace(
                "\"command\": \"/old/zip/gteam-mcp\",\n      \"args\"",
                &format!("\"command\": \"{NEW}\",\n      \"args\"")
            )
        );
        assert!(report.notice().unwrap().contains("Cursor"));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn missing_files_are_not_created_and_configs_without_gteam_untouched() {
        let home = temp_home("missing");
        let codex = home.join(".codex").join("config.toml");
        std::fs::create_dir_all(codex.parent().unwrap()).unwrap();
        let toml = "[mcp_servers.other]\ncommand = \"/old/gteam-mcp\"\n";
        std::fs::write(&codex, toml).unwrap();
        let claude = home.join(".claude.json");
        let claude_text = r#"{"mcpServers":{"github":{"command":"gh-mcp"}},"projects":{"/a":{"mcpServers":{}}}}"#;
        std::fs::write(&claude, claude_text).unwrap();
        let report = sync_stale_mcp_paths_in_home(&home, NEW, NEW);
        assert!(report.updated.is_empty());
        assert!(report.notice().is_none());
        assert!(!home.join(".cursor").join("mcp.json").exists());
        assert!(!home.join(".config").exists());
        assert_eq!(std::fs::read_to_string(&codex).unwrap(), toml);
        assert_eq!(std::fs::read_to_string(&claude).unwrap(), claude_text);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn bare_bundled_name_never_rewrites_and_current_path_is_noop() {
        let home = temp_home("noop");
        let path = home.join(".cursor").join("mcp.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let stale = r#"{"mcpServers":{"gteam":{"command":"/old/gteam-mcp"}}}"#;
        std::fs::write(&path, stale).unwrap();
        let report = sync_stale_mcp_paths_in_home(&home, "gteam-mcp", "gteam-mcp");
        assert!(report.updated.is_empty());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), stale);
        std::fs::write(&path, format!(r#"{{"mcpServers":{{"gteam":{{"command":"{NEW}"}}}}}}"#)).unwrap();
        let report = sync_stale_mcp_paths_in_home(&home, NEW, NEW);
        assert!(report.updated.is_empty());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn codex_toml_opencode_array_and_claude_project_entries_are_synced() {
        let home = temp_home("multi");
        let codex = home.join(".codex").join("config.toml");
        std::fs::create_dir_all(codex.parent().unwrap()).unwrap();
        std::fs::write(
            &codex,
            "model = \"x\"\n\n[mcp_servers.gteam]\ncommand = \"C:/old/gteam-mcp.exe\" # keep\nargs = []\n\n[mcp_servers.gteam.env]\nGTEAM_TOKEN = \"placeholder\"\n\n[mcp_servers.other]\ncommand = \"zzz\"\n",
        )
        .unwrap();
        let opencode = home.join(".config").join("opencode").join("opencode.json");
        std::fs::create_dir_all(opencode.parent().unwrap()).unwrap();
        std::fs::write(
            &opencode,
            "{\n  // comment\n  \"mcp\": { \"gteam\": { \"type\": \"local\", \"command\": [\"/old/gteam-mcp\", \"--x\"], \"environment\": { \"GTEAM_TOKEN\": \"placeholder\" } } }\n}\n",
        )
        .unwrap();
        let claude = home.join(".claude.json");
        std::fs::write(
            &claude,
            r#"{"projects":{"/work":{"mcpServers":{"gteam":{"command":"/old/claude/gteam-mcp","env":{"GTEAM_SERVER_URL":"https://a"}}}}}}"#,
        )
        .unwrap();
        let report = sync_stale_mcp_paths_in_home(&home, NEW, "gteam-mcp");
        assert_eq!(report.updated.len(), 3, "{report:?}");
        let toml = std::fs::read_to_string(&codex).unwrap();
        assert!(toml.contains(&format!("command = \"{NEW}\" # keep")), "{toml}");
        assert!(toml.contains("command = \"zzz\""));
        assert!(toml.contains("GTEAM_TOKEN = \"placeholder\""));
        let oc = std::fs::read_to_string(&opencode).unwrap();
        assert!(oc.contains(&format!("\"command\": [\"{NEW}\", \"--x\"]")), "{oc}");
        assert!(oc.contains("// comment"));
        let cl = std::fs::read_to_string(&claude).unwrap();
        assert!(cl.contains(&format!("\"command\":\"{NEW}\"")), "{cl}");
        assert!(cl.contains("\"GTEAM_SERVER_URL\":\"https://a\""));
        let _ = std::fs::remove_dir_all(&home);
    }
}
