//! First-login tutorial (4 steps) and zero-plaintext-token MCP configuration snippets.
//!
//! Persistence lives in [`session_store::AppSettings`] (`tutorial_completed`,
//! `tutorial_dismissed`, `migrated_from_v038`). No secrets are ever written to settings or
//! embedded into the generated MCP snippets: snippets use the legacy-compatible
//! `GTEAM_TEAMS` (serverUrl + teamName only) + `GTEAM_CRED_HELPER` format, and the MCP
//! server reads the token from the OS credential store through `gteam-cred`.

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
    /// Team name written into `GTEAM_TEAMS[].teamName` and `GTEAM_DEFAULT_TEAM` (optional).
    pub team_name: String,
}

impl Default for McpConfigOptions {
    fn default() -> Self {
        Self {
            server_url: String::new(),
            enable_channel: false,
            mode: McpPathMode::Native,
            team_name: String::new(),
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

    pub fn with_team_name(mut self, team_name: impl Into<String>) -> Self {
        self.team_name = team_name.into();
        self
    }
}

/// Environment variables of one generated `gteam` MCP entry (never contains a token).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpEnvSpec {
    pub server_url: String,
    pub team_name: String,
    /// Absolute path of `gteam-cred` / `gteam-cred.exe` (WSL: `/mnt/<drive>/...`).
    pub cred_helper: String,
    pub enable_channel: bool,
}

impl McpEnvSpec {
    /// Spec for `server_url` using the credential helper detected next to the running client.
    pub fn detect(server_url: &str, team_name: &str, mode: McpPathMode, enable_channel: bool) -> Self {
        Self {
            server_url: normalized_server_url(server_url),
            team_name: team_name.trim().to_string(),
            cred_helper: detect_gteam_cred_helper(mode),
            enable_channel,
        }
    }

    fn from_options(opts: &McpConfigOptions) -> Self {
        Self::detect(
            &opts.server_url,
            &opts.team_name,
            opts.mode,
            opts.enable_channel,
        )
    }

    /// `GTEAM_TEAMS` value: `[{"serverUrl":"...","teamName":"..."}]` (no token field).
    pub fn teams_json(&self) -> String {
        teams_json_for(&self.server_url, &self.team_name)
    }

    /// Ordered env pairs for this spec.
    fn pairs(&self, _client: McpClient) -> Vec<(&'static str, String)> {
        let mut pairs = vec![("GTEAM_TEAMS", self.teams_json())];
        if !self.team_name.is_empty() {
            pairs.push(("GTEAM_DEFAULT_TEAM", self.team_name.clone()));
        }
        if !self.cred_helper.trim().is_empty() {
            pairs.push(("GTEAM_CRED_HELPER", self.cred_helper.clone()));
        }
        if self.enable_channel {
            pairs.push(("GTEAM_MCP_CHANNEL", "1".to_string()));
        }
        pairs
    }
}

/// Builds the `GTEAM_TEAMS` JSON string for a single team. Never includes a token.
pub fn teams_json_for(server_url: &str, team_name: &str) -> String {
    let url = normalized_server_url(server_url);
    serde_json::to_string(&json!([{ "serverUrl": url, "teamName": team_name.trim() }]))
        .unwrap_or_else(|_| "[]".to_string())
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
// ---------------------------------------------------------------------------
// Snippet generation (zero plaintext tokens; GTEAM_TEAMS + GTEAM_CRED_HELPER)
// ---------------------------------------------------------------------------

/// Zero-plaintext-token MCP snippet for Claude Code (`claude mcp add gteam ...`).
#[allow(dead_code)]
pub fn mcp_snippet_claude_code(server_url: &str) -> String {
    mcp_snippet_claude_code_with_channel(server_url, false)
}

/// Claude Code CLI snippet with an optional real-time channel/events push toggle.
pub fn mcp_snippet_claude_code_with_channel(server_url: &str, enable_channel: bool) -> String {
    let spec = McpEnvSpec::detect(server_url, "", McpPathMode::Native, enable_channel);
    claude_cli_snippet(&spec, "gteam-mcp")
}

fn claude_cli_snippet(spec: &McpEnvSpec, command: &str) -> String {
    let channel_line = if spec.enable_channel {
        " \\\n  --env GTEAM_MCP_CHANNEL=1"
    } else {
        ""
    };
    let note = if spec.enable_channel {
        "\n# 已启用实时通道/事件推送（channel/events push）"
    } else {
        ""
    };
    let mut env_lines = String::new();
    for (key, value) in spec.pairs(McpClient::ClaudeCode) {
        if key == "GTEAM_MCP_CHANNEL" {
            continue;
        }
        env_lines.push_str(&format!(
            " \\\n  --env {key}=\"{}\"",
            escape_shell_double_quoted(&value)
        ));
    }
    format!(
        "claude mcp add gteam{env_lines}{channel_line} \\\n  -- {}{note}",
        if command.contains(' ') {
            format!("\"{}\"", escape_shell_double_quoted(command))
        } else {
            command.to_string()
        }
    )
}

/// Zero-plaintext-token MCP JSON snippet for Claude Code's `~/.claude.json` entry.
#[allow(dead_code)]
pub fn mcp_snippet_claude_code_json(server_url: &str, enable_channel: bool) -> String {
    let spec = McpEnvSpec::detect(server_url, "", McpPathMode::Native, enable_channel);
    let entry = mcp_json_entry_value(McpClient::ClaudeCode, "gteam-mcp", &spec);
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
    let spec = McpEnvSpec::detect(server_url, "", McpPathMode::Native, enable_channel);
    toml_entry_text("gteam", "gteam-mcp", &spec, McpClient::CodexCli)
}

fn toml_entry_text(server_name: &str, command: &str, spec: &McpEnvSpec, client: McpClient) -> String {
    let mut out = format!(
        "[mcp_servers.{server_name}]\ncommand = \"{}\"\nargs = []\n\n[mcp_servers.{server_name}.env]",
        escape_toml_string(command)
    );
    for (key, value) in spec.pairs(client) {
        out.push_str(&format!("\n{key} = \"{}\"", escape_toml_string(&value)));
    }
    out
}

fn env_object(client: McpClient, spec: &McpEnvSpec) -> Value {
    let mut env = serde_json::Map::new();
    for (key, value) in spec.pairs(client) {
        env.insert(key.to_string(), json!(value));
    }
    Value::Object(env)
}

fn mcp_json_entry_value(client: McpClient, command: &str, spec: &McpEnvSpec) -> Value {
    if client == McpClient::OpenCode {
        return json!({
            "type": "local",
            "command": [command],
            "environment": env_object(client, spec),
            "enabled": true
        });
    }
    json!({
        "command": command,
        "args": [],
        "env": env_object(client, spec)
    })
}

fn mcp_json_snippet(client: McpClient, server_url: &str, enable_channel: bool) -> String {
    let spec = McpEnvSpec::detect(server_url, "", McpPathMode::Native, enable_channel);
    json_snippet_for(client, "gteam-mcp", &spec)
}

fn json_snippet_for(client: McpClient, command: &str, spec: &McpEnvSpec) -> String {
    let entry = mcp_json_entry_value(client, command, spec);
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
    let opts = McpConfigOptions::new(server_url).with_channel(enable_channel);
    mcp_config_snippet_for_options(client, &opts)
}

/// Snippet honouring the path mode (native / WSL) and team name in `opts`, with the detected
/// bundled `gteam-mcp` command and `gteam-cred` helper path.
pub fn mcp_config_snippet_for_options(client: McpClient, opts: &McpConfigOptions) -> String {
    let mut spec = McpEnvSpec::from_options(opts);
    spec.enable_channel = opts.enable_channel && client == McpClient::ClaudeCode;
    let command = detect_gteam_mcp_binary(opts.mode);
    match client {
        McpClient::ClaudeCode => claude_cli_snippet(&spec, &command),
        McpClient::CodexCli => toml_entry_text("gteam", &command, &spec, client),
        _ => json_snippet_for(client, &command, &spec),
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
            "gteam-mcp-x86_64-unknown-linux-gnu",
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

/// Strips the Windows verbatim prefix that canonicalize / current_exe may add.
fn strip_verbatim_prefix(path: &str) -> String {
    path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
}

/// Detects the gteam-cred credential helper installed next to the desktop binary.
///
/// - Native: gteam-cred.exe (Windows) / gteam-cred (macOS, Linux) beside gteam.
/// - WslLinux: the Windows gteam-cred.exe beside gteam.exe, converted to /mnt/<drive>/...,
///   because the Linux gteam-mcp inside WSL must read the Windows credential store.
///
/// When the helper is not present (e.g. running from a dev build) the expected install path next
/// to the client is returned, so a later install / upgrade makes the config work.
pub fn detect_gteam_cred_helper(mode: McpPathMode) -> String {
    match std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
    {
        Some(dir) => detect_gteam_cred_helper_in(&dir, mode),
        None => match mode {
            McpPathMode::WslLinux => "gteam-cred.exe".to_string(),
            McpPathMode::Native if cfg!(windows) => "gteam-cred.exe".to_string(),
            McpPathMode::Native => "gteam-cred".to_string(),
        },
    }
}

/// Same as detect_gteam_cred_helper but rooted at an explicit directory (testable).
pub fn detect_gteam_cred_helper_in(dir: &Path, mode: McpPathMode) -> String {
    let candidates: &[&str] = match mode {
        McpPathMode::WslLinux => &["gteam-cred.exe", "gteam-cred"],
        McpPathMode::Native if cfg!(windows) => &["gteam-cred.exe", "gteam-cred"],
        McpPathMode::Native => &["gteam-cred", "gteam-cred.exe"],
    };
    let chosen = candidates
        .iter()
        .map(|name| dir.join(name))
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| dir.join(candidates[0]));
    let text = strip_verbatim_prefix(&chosen.to_string_lossy());
    match mode {
        McpPathMode::Native => text,
        McpPathMode::WslLinux => windows_path_to_wsl(&text),
    }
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

fn canonical_url_key(url: &str) -> String {
    url.trim().trim_end_matches('/').trim().to_string()
}

/// Merges the current team into an existing GTEAM_TEAMS JSON array, keeping every other team
/// (multi-team configs written by the legacy client are preserved). Token fields are always
/// dropped so no token is ever written to a config file. Returns None when nothing changes.
fn merge_teams_json(existing: &str, server_url: &str, team_name: &str) -> String {
    let url = normalized_server_url(server_url);
    let name = team_name.trim();
    let mut teams: Vec<Value> = match serde_json::from_str::<Value>(existing.trim()) {
        Ok(Value::Array(items)) => items,
        _ => Vec::new(),
    };
    let mut found = false;
    let mut out: Vec<Value> = Vec::new();
    for team in teams.drain(..) {
        let Value::Object(mut obj) = team else { continue };
        obj.remove("token");
        let same = obj
            .get("serverUrl")
            .and_then(Value::as_str)
            .map(|u| canonical_url_key(u) == canonical_url_key(&url))
            .unwrap_or(false);
        if same {
            if found {
                continue;
            }
            found = true;
            obj.insert("serverUrl".to_string(), json!(url));
            let existing_name = obj
                .get("teamName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if !name.is_empty() || existing_name.is_empty() {
                obj.insert("teamName".to_string(), json!(name));
            }
        }
        out.push(Value::Object(obj));
    }
    if !found {
        out.push(json!({ "serverUrl": url, "teamName": name }));
    }
    serde_json::to_string(&Value::Array(out)).unwrap_or_else(|_| teams_json_for(&url, name))
}

/// Reads GTEAM_TEAMS from the gteam sections of a Codex TOML config.
fn existing_toml_teams(text: &str) -> Option<String> {
    let mut in_gteam = false;
    for line in text.lines() {
        if let Some(parts) = toml_section_parts(line) {
            in_gteam = is_target_toml_section(&parts, "gteam");
            continue;
        }
        if !in_gteam {
            continue;
        }
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed.strip_prefix("GTEAM_TEAMS") {
            let rest = rest.trim_start();
            if let Some(value) = rest.strip_prefix('=') {
                let value = value.trim();
                if let Some(inner) = value.strip_prefix('"') {
                    if let Ok(parsed) = serde_json::from_str::<String>(&format!(
                        "\"{}\"",
                        inner.rsplit_once('"').map(|(a, _)| a).unwrap_or(inner)
                    )) {
                        return Some(parsed);
                    }
                } else if let Some(inner) = value.strip_prefix('\'') {
                    return Some(inner.rsplit_once('\'').map(|(a, _)| a).unwrap_or(inner).to_string());
                }
            }
        }
    }
    None
}

/// Existing gteam entry env (env or environment) of a JSON config.
fn existing_json_gteam_env<'a>(root: &'a Value, root_key: &str) -> Option<&'a serde_json::Map<String, Value>> {
    let entry = root.get(root_key)?.get("gteam")?;
    entry
        .get("env")
        .or_else(|| entry.get("environment"))
        .and_then(Value::as_object)
}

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
#[cfg_attr(not(test), allow(dead_code))]
pub fn merge_mcp_toml_config(
    existing: Option<&str>,
    server_name: &str,
    command: &str,
    server_url: &str,
    enable_channel: bool,
) -> Result<String, String> {
    let mut spec = McpEnvSpec::detect(server_url, "", McpPathMode::Native, enable_channel);
    spec.enable_channel = enable_channel;
    merge_mcp_toml_config_with_spec(existing, server_name, command, &spec)
}

/// Like merge_mcp_toml_config but with an explicit env spec (team name, cred helper, mode).
/// Existing teams already listed in the old GTEAM_TEAMS are preserved (their tokens stripped).
pub fn merge_mcp_toml_config_with_spec(
    existing: Option<&str>,
    server_name: &str,
    command: &str,
    spec: &McpEnvSpec,
) -> Result<String, String> {
    let server_name = server_name.trim();
    if server_name.is_empty()
        || server_name
            .chars()
            .any(|ch| ch.is_whitespace() || matches!(ch, '[' | ']' | '.' | '"' | '\''))
    {
        return Err("MCP 服务名无效".to_string());
    }
    let mut spec = spec.clone();
    spec.server_url = normalized_server_url(&spec.server_url);
    let previous_teams = existing.and_then(existing_toml_teams);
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
    let mut entry = toml_entry_text(server_name, command, &spec, McpClient::CodexCli);
    if let Some(previous) = previous_teams {
        let merged = merge_teams_json(&previous, &spec.server_url, &spec.team_name);
        let fresh = spec.teams_json();
        entry = entry.replacen(
            &format!("GTEAM_TEAMS = \"{}\"", escape_toml_string(&fresh)),
            &format!("GTEAM_TEAMS = \"{}\"", escape_toml_string(&merged)),
            1,
        );
    }
    out.push_str(&entry);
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
    let mut spec = McpEnvSpec::from_options(opts);
    spec.server_url = url.clone();
    spec.enable_channel = channel;
    let content = if client.is_toml_config() {
        merge_mcp_toml_config_with_spec(existing.as_deref(), "gteam", &command, &spec)?
    } else {
        let mut entry = mcp_json_entry_value(client, &command, &spec);
        // Preserve other teams already configured in GTEAM_TEAMS (never keep their tokens).
        if let Some(previous) = existing
            .as_deref()
            .and_then(|text| serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')).ok())
            .as_ref()
            .and_then(|root| existing_json_gteam_env(root, client.json_root_key()))
            .and_then(|env| env.get("GTEAM_TEAMS"))
            .and_then(Value::as_str)
            .map(str::to_string)
        {
            let merged = merge_teams_json(&previous, &url, &spec.team_name);
            let env_key = if client == McpClient::OpenCode { "environment" } else { "env" };
            if let Some(env) = entry.get_mut(env_key).and_then(Value::as_object_mut) {
                env.insert("GTEAM_TEAMS".to_string(), json!(merged));
            }
        }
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
    let native_cred = detect_gteam_cred_helper(McpPathMode::Native);
    let wsl_cred = detect_gteam_cred_helper(McpPathMode::WslLinux);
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
            let rewritten = if !native_ok && !wsl_ok {
                None
            } else if client.is_toml_config() {
                rewrite_toml_gteam_command(&text, &choose)
            } else {
                rewrite_json_gteam_command(&text, &choose)
            };
            // Repair legacy cpui entries (GTEAM_SERVER_URL + placeholder GTEAM_TOKEN) into
            // GTEAM_TEAMS + GTEAM_CRED_HELPER; existing GTEAM_TEAMS configs are left alone.
            let base = rewritten.clone().unwrap_or_else(|| text.clone());
            let cred_for_command = |command: &str| -> String {
                if looks_like_wsl_command(command) {
                    wsl_cred.clone()
                } else {
                    native_cred.clone()
                }
            };
            let repaired = if client.is_toml_config() {
                repair_toml_gteam_env(&base, &cred_for_command)
            } else {
                repair_json_gteam_env(&base, &cred_for_command)
            };
            let rewritten = repaired.or(rewritten);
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
    let report = sync_stale_mcp_paths_in_home(&home, &native, &wsl);
    #[cfg(windows)]
    let report = crate::wsl_cursor::sync_running(&wsl, report);
    report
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


// ---------------------------------------------------------------------------
// Repair legacy cpui-generated entries (GTEAM_SERVER_URL + GTEAM_TOKEN placeholder)
// ---------------------------------------------------------------------------

/// Placeholder tokens such as the literal placeholder written by v0.6.6 / v0.6.7 cpui.
fn is_placeholder_token(value: &str) -> bool {
    let token = value.trim().trim_matches(|c| c == '"' || c == '\'').trim();
    if token.is_empty() {
        return true;
    }
    let inner = token
        .strip_prefix("${")
        .and_then(|rest| rest.strip_suffix('}'))
        .or_else(|| token.strip_prefix('$'))
        .or_else(|| token.strip_prefix('%').and_then(|rest| rest.strip_suffix('%')));
    matches!(inner, Some(name) if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
}

/// Decides the repaired env for a legacy entry. Returns None when the entry is not a broken
/// cpui-generated entry (already has GTEAM_TEAMS, or has no GTEAM_SERVER_URL).
fn repaired_env_pairs(
    env: &[(String, String)],
    cred_helper: &str,
) -> Option<Vec<(String, String)>> {
    let get = |key: &str| {
        env.iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.trim().to_string())
    };
    if get("GTEAM_TEAMS").is_some_and(|teams| !teams.is_empty()) {
        return None;
    }
    // A real inline token means the user configured it deliberately: leave it untouched.
    if get("GTEAM_TOKEN").is_some_and(|token| !is_placeholder_token(&token)) {
        return None;
    }
    let url = get("GTEAM_SERVER_URL").filter(|url| !url.is_empty())?;
    let url = normalized_server_url(&url);
    let mut out: Vec<(String, String)> = vec![("GTEAM_TEAMS".to_string(), teams_json_for(&url, ""))];
    if let Some(default_team) = get("GTEAM_DEFAULT_TEAM").filter(|v| !v.is_empty()) {
        out.push(("GTEAM_DEFAULT_TEAM".to_string(), default_team));
    }
    let helper = get("GTEAM_CRED_HELPER").filter(|v| !v.is_empty());
    match helper {
        Some(existing) => out.push(("GTEAM_CRED_HELPER".to_string(), existing)),
        None if !cred_helper.trim().is_empty() => {
            out.push(("GTEAM_CRED_HELPER".to_string(), cred_helper.to_string()))
        }
        None => {}
    }
    for (key, value) in env {
        if matches!(
            key.as_str(),
            "GTEAM_TEAMS" | "GTEAM_SERVER_URL" | "GTEAM_DEFAULT_TEAM" | "GTEAM_CRED_HELPER"
        ) {
            continue;
        }
        if key == "GTEAM_TOKEN" && is_placeholder_token(value) {
            continue;
        }
        out.push((key.clone(), value.clone()));
    }
    Some(out)
}

/// Direct string children (key, value, key span, value span) of the object opened at open.
fn object_string_children(
    tokens: &[JsonToken],
    open: usize,
    close: usize,
) -> Vec<(String, String, usize, usize)> {
    let mut out = Vec::new();
    let mut cursor = open + 1;
    while cursor < close {
        if let JsonTokenKind::Str(key) = &tokens[cursor].kind
            && tokens.get(cursor + 1).map(|t| &t.kind) == Some(&JsonTokenKind::Colon)
            && let Some(JsonToken {
                kind: JsonTokenKind::Str(value),
                ..
            }) = tokens.get(cursor + 2)
        {
            out.push((key.clone(), value.clone(), cursor, cursor + 2));
            cursor += 3;
            continue;
        }
        if tokens[cursor].kind == JsonTokenKind::Open {
            match matching_close(tokens, cursor) {
                Some(end) => cursor = end + 1,
                None => break,
            }
        } else {
            cursor += 1;
        }
    }
    out
}

fn apply_replacements(text: &str, mut replacements: Vec<(usize, usize, String)>) -> Option<String> {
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

/// Rewrites legacy cpui-generated gteam JSON entries (GTEAM_SERVER_URL + placeholder
/// GTEAM_TOKEN, no GTEAM_TEAMS) into the GTEAM_TEAMS + GTEAM_CRED_HELPER format.
/// Entries that already define GTEAM_TEAMS (including multi-team configs) are never touched.
/// cred_for_command(command) returns the credential helper path for that entry.
pub fn repair_json_gteam_env(
    text: &str,
    cred_for_command: &dyn Fn(&str) -> String,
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
                if let Some(rep) =
                    gteam_env_repair(&tokens, text, entry_open, entry_close, cred_for_command)
                {
                    replacements.push(rep);
                }
                cursor = entry_close + 1;
                continue;
            }
            if tokens[cursor].kind == JsonTokenKind::Open {
                cursor = matching_close(&tokens, cursor)? + 1;
            } else {
                cursor += 1;
            }
        }
    }
    apply_replacements(text, replacements)
}

fn entry_command(tokens: &[JsonToken], text: &str, entry_open: usize, entry_close: usize) -> String {
    let mut cursor = entry_open + 1;
    while cursor < entry_close {
        let is_command = matches!(&tokens[cursor].kind, JsonTokenKind::Str(k) if k == "command")
            && tokens.get(cursor + 1).map(|t| &t.kind) == Some(&JsonTokenKind::Colon);
        if is_command {
            let value_index = cursor + 2;
            match tokens.get(value_index).map(|t| &t.kind) {
                Some(JsonTokenKind::Str(existing)) => return existing.clone(),
                Some(JsonTokenKind::Open) if text.as_bytes()[tokens[value_index].start] == b'[' => {
                    if let Some(JsonTokenKind::Str(existing)) =
                        tokens.get(value_index + 1).map(|t| &t.kind)
                    {
                        return existing.clone();
                    }
                    return String::new();
                }
                _ => return String::new(),
            }
        }
        if tokens[cursor].kind == JsonTokenKind::Open {
            match matching_close(tokens, cursor) {
                Some(end) => cursor = end + 1,
                None => break,
            }
        } else {
            cursor += 1;
        }
    }
    String::new()
}

fn gteam_env_repair(
    tokens: &[JsonToken],
    text: &str,
    entry_open: usize,
    entry_close: usize,
    cred_for_command: &dyn Fn(&str) -> String,
) -> Option<(usize, usize, String)> {
    let mut cursor = entry_open + 1;
    while cursor < entry_close {
        let is_env = matches!(&tokens[cursor].kind, JsonTokenKind::Str(k) if k == "env" || k == "environment")
            && tokens.get(cursor + 1).map(|t| &t.kind) == Some(&JsonTokenKind::Colon)
            && tokens.get(cursor + 2).is_some_and(|t| {
                t.kind == JsonTokenKind::Open && text.as_bytes()[t.start] == b'{'
            });
        if is_env {
            let env_open = cursor + 2;
            let env_close = matching_close(tokens, env_open)?;
            let children = object_string_children(tokens, env_open, env_close);
            let pairs: Vec<(String, String)> = children
                .iter()
                .map(|(k, v, _, _)| (k.clone(), v.clone()))
                .collect();
            let command = entry_command(tokens, text, entry_open, entry_close);
            let repaired = repaired_env_pairs(&pairs, &cred_for_command(&command))?;
            let body = repaired
                .iter()
                .map(|(k, v)| format!("{}: {}", json_string_literal(k), json_string_literal(v)))
                .collect::<Vec<_>>()
                .join(", ");
            let replacement = if repaired.is_empty() {
                "{}".to_string()
            } else {
                format!("{{ {body} }}")
            };
            return Some((tokens[env_open].start, tokens[env_close].end, replacement));
        }
        if tokens[cursor].kind == JsonTokenKind::Open {
            cursor = matching_close(tokens, cursor)? + 1;
        } else {
            cursor += 1;
        }
    }
    None
}

fn toml_unquote(value: &str) -> Option<String> {
    let value = value.trim();
    if let Some(inner) = value.strip_prefix('"') {
        let end = inner.rfind('"')?;
        return serde_json::from_str::<String>(&format!("\"{}\"", &inner[..end]))
            .ok()
            .or_else(|| Some(inner[..end].to_string()));
    }
    if let Some(inner) = value.strip_prefix('\'') {
        let end = inner.rfind('\'')?;
        return Some(inner[..end].to_string());
    }
    None
}

/// TOML counterpart of repair_json_gteam_env for [mcp_servers.gteam.env].
pub fn repair_toml_gteam_env(
    text: &str,
    cred_for_command: &dyn Fn(&str) -> String,
) -> Option<String> {
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    let mut command = String::new();
    let mut section: Vec<String> = Vec::new();
    let mut env_lines: Vec<(String, String)> = Vec::new();
    let mut env_range: Option<(usize, usize)> = None;
    for (i, line) in lines.iter().enumerate() {
        let body = line.trim_end_matches(['\n', '\r']);
        if let Some(parts) = toml_section_parts(body) {
            if let Some((start, end)) = env_range
                && end == usize::MAX
            {
                env_range = Some((start, i));
            }
            section = parts;
            if section == ["mcp_servers", "gteam", "env"] {
                env_range = Some((i + 1, usize::MAX));
            }
            continue;
        }
        if section == ["mcp_servers", "gteam"] {
            let trimmed = body.trim_start();
            if let Some(rest) = trimmed.strip_prefix("command")
                && let Some(value) = rest.trim_start().strip_prefix('=')
                && let Some(parsed) = toml_unquote(value)
            {
                command = parsed;
            }
        }
        if section == ["mcp_servers", "gteam", "env"] {
            let trimmed = body.trim_start();
            if let Some(eq) = trimmed.find('=') {
                let key = trimmed[..eq].trim().trim_matches('"').to_string();
                if let Some(value) = toml_unquote(&trimmed[eq + 1..]) {
                    env_lines.push((key, value));
                }
            }
        }
    }
    let (start, end) = env_range?;
    let end = if end == usize::MAX { lines.len() } else { end };
    let repaired = repaired_env_pairs(&env_lines, &cred_for_command(&command))?;
    let mut out = String::new();
    for line in &lines[..start] {
        out.push_str(line);
    }
    for (key, value) in &repaired {
        out.push_str(&format!("{key} = {}\n", json_string_literal(value)));
    }
    for line in &lines[start..end] {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            out.push_str(line);
        }
    }
    for line in &lines[end..] {
        out.push_str(line);
    }
    (out != text).then_some(out)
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
            text.contains("GTEAM_TEAMS"),
            "{context}: missing GTEAM_TEAMS: {text}"
        );
        assert!(
            text.contains("GTEAM_CRED_HELPER"),
            "{context}: missing GTEAM_CRED_HELPER: {text}"
        );
        assert!(
            !text.contains("GTEAM_TOKEN"),
            "{context}: mentions GTEAM_TOKEN: {text}"
        );
        assert!(
            !text.contains("GTEAM_SERVER_URL"),
            "{context}: uses legacy GTEAM_SERVER_URL: {text}"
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
        assert!(claude.contains("GTEAM_TEAMS"));
        assert!(claude.contains("GTEAM_CRED_HELPER"));
        assert!(claude.contains("gteam-mcp"));
        assert!(!claude.contains("GTEAM_MCP_CHANNEL"));

        let claude_json = mcp_snippet_claude_code_json("https://team.example.com", false);
        let parsed: Value = serde_json::from_str(&claude_json).unwrap();
        assert_eq!(
            parsed["mcpServers"]["gteam"]["env"]["GTEAM_TEAMS"],
            json!(r#"[{"serverUrl":"https://team.example.com","teamName":""}]"#)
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
            cursor_parsed["mcpServers"]["gteam"]["env"]["GTEAM_TEAMS"],
            json!(r#"[{"serverUrl":"https://team.example.com","teamName":""}]"#)
        );
        assert!(
            cursor_parsed["mcpServers"]["gteam"]["env"]["GTEAM_CRED_HELPER"]
                .as_str()
                .is_some_and(|p| p.contains("gteam-cred"))
        );

        let opencode = mcp_config_snippet(McpClient::OpenCode, "https://team.example.com");
        let opencode_parsed: Value = serde_json::from_str(&opencode).unwrap();
        assert!(opencode_parsed.get("mcp").is_some());
        assert_eq!(
            opencode_parsed["mcp"]["gteam"]["environment"]["GTEAM_TEAMS"],
            json!(r#"[{"serverUrl":"https://team.example.com","teamName":""}]"#)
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
                parsed["mcpServers"]["gteam"]["env"]["GTEAM_TEAMS"],
                json!(r#"[{"serverUrl":"https://team.example.com","teamName":""}]"#),
                "{client:?}"
            );
        }

        let codex = mcp_snippet_codex("https://team.example.com");
        assert!(codex.contains("[mcp_servers.gteam]"));
        assert!(codex.contains(r#"GTEAM_TEAMS = "[{\"serverUrl\":\"https://team.example.com\",\"teamName\":\"\"}]""#), "{codex}");
        assert!(codex.contains("GTEAM_CRED_HELPER = "), "{codex}");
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

        let portable = dir.join("gteam-mcp-x86_64-unknown-linux-gnu");
        std::fs::write(&portable, b"stub").unwrap();
        assert_eq!(
            detect_gteam_mcp_binary_in(&dir, McpPathMode::WslLinux),
            windows_path_to_wsl(&portable.to_string_lossy())
        );

        let bin_dir = dir.join("binaries");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let wsl_bin = bin_dir.join("gteam-mcp-x86_64-unknown-linux-gnu");
        std::fs::write(&wsl_bin, b"stub").unwrap();
        assert_eq!(
            detect_gteam_mcp_binary_in(&dir, McpPathMode::WslLinux),
            windows_path_to_wsl(&wsl_bin.to_string_lossy())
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
                // WSL paths can be rooted at /home even when the test itself runs on Windows.
                let absolute = match mode {
                    McpPathMode::Native => path.is_absolute(),
                    McpPathMode::WslLinux => windows_path_to_wsl(&path.to_string_lossy()).starts_with('/'),
                };
                assert!(absolute || path.starts_with("."), "{client:?}: {path:?}");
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
                "GTEAM_TEAMS": "[{\"serverUrl\":\"https://team.example.com\",\"teamName\":\"\"}]",
                "GTEAM_CRED_HELPER": "/opt/gteam/gteam-cred"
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
            parsed["mcpServers"]["gteam"]["env"]["GTEAM_CRED_HELPER"],
            json!("/opt/gteam/gteam-cred")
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
            merged.contains(r#"GTEAM_TEAMS = "[{\"serverUrl\":\"https://team.example.com\",\"teamName\":\"\"}]""#),
            "{merged}"
        );
        assert!(merged.contains("GTEAM_CRED_HELPER = "), "{merged}");
        assert!(!merged.contains("GTEAM_TOKEN"), "{merged}");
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
            parsed["mcpServers"]["gteam"]["env"]["GTEAM_TEAMS"],
            json!(r#"[{"serverUrl":"https://team.example.com","teamName":""}]"#)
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
        assert!(cl.contains("GTEAM_TEAMS"), "{cl}");
        assert!(cl.contains("https://a"), "{cl}");
        assert!(!cl.contains("GTEAM_SERVER_URL"), "{cl}");
        let _ = std::fs::remove_dir_all(&home);
    }
}


#[cfg(test)]
mod mcp_teams_format_tests {
    use super::*;

    const TEAMS: &str = r#"[{"serverUrl":"https://s5.example.com:18443","teamName":"企康团队"}]"#;

    fn parsed_teams(value: &Value) -> Value {
        serde_json::from_str(value.as_str().expect("GTEAM_TEAMS string")).unwrap()
    }

    fn placeholder() -> String {
        ["$", "{GTEAM_TOKEN}"].concat()
    }

    #[test]
    fn generated_configs_use_teams_and_cred_helper_without_tokens() {
        let opts = McpConfigOptions::new("https://s5.example.com:18443/")
            .with_team_name("企康团队")
            .with_mode(McpPathMode::Native);
        for client in McpClient::ALL {
            let snippet = mcp_config_snippet_for_options(client, &opts);
            assert!(snippet.contains("GTEAM_TEAMS"), "{client:?}: {snippet}");
            assert!(snippet.contains("GTEAM_CRED_HELPER"), "{client:?}: {snippet}");
            assert!(snippet.contains("GTEAM_DEFAULT_TEAM"), "{client:?}: {snippet}");
            assert!(snippet.contains("企康团队"), "{client:?}: {snippet}");
            assert!(!snippet.contains("GTEAM_TOKEN"), "{client:?}: {snippet}");
            assert!(!snippet.contains("GTEAM_SERVER_URL"), "{client:?}: {snippet}");
        }
        let cursor = mcp_config_snippet_for_options(McpClient::Cursor, &opts);
        let parsed: Value = serde_json::from_str(&cursor).unwrap();
        assert_eq!(
            parsed_teams(&parsed["mcpServers"]["gteam"]["env"]["GTEAM_TEAMS"]),
            serde_json::from_str::<Value>(TEAMS).unwrap()
        );
        assert_eq!(
            parsed["mcpServers"]["gteam"]["env"]["GTEAM_DEFAULT_TEAM"],
            json!("企康团队")
        );
    }

    #[test]
    fn cred_helper_detection_prefers_installed_helper_and_converts_for_wsl() {
        let dir = std::env::temp_dir().join(format!("gteam-cred-detect-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let native_name = if cfg!(windows) { "gteam-cred.exe" } else { "gteam-cred" };
        std::fs::write(dir.join(native_name), b"x").unwrap();
        let native = detect_gteam_cred_helper_in(&dir, McpPathMode::Native);
        assert!(native.ends_with(native_name), "{native}");
        assert!(!native.starts_with(r"\\?\"), "{native}");
        let empty = dir.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert!(detect_gteam_cred_helper_in(&empty, McpPathMode::Native).ends_with(native_name));
        std::fs::write(dir.join("gteam-cred.exe"), b"x").unwrap();
        let wsl = detect_gteam_cred_helper_in(&dir, McpPathMode::WslLinux);
        assert!(wsl.ends_with("gteam-cred.exe"), "{wsl}");
        assert!(!wsl.contains('\\'), "{wsl}");
        assert_eq!(
            windows_path_to_wsl(r"\\?\C:\Users\hunter\AppData\Local\gteam\gteam-cred.exe"),
            "/mnt/c/Users/hunter/AppData/Local/gteam/gteam-cred.exe"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn one_click_write_preserves_other_teams_and_strips_tokens() {
        let dir = std::env::temp_dir().join(format!("gteam-teams-merge-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("mcp.json");
        std::fs::write(
            &path,
            r#"{"mcpServers":{"gteam":{"command":"gteam-mcp","env":{"GTEAM_TEAMS":"[{\"serverUrl\":\"https://other.example.com\",\"teamName\":\"其他\",\"token\":\"legacy-secret\"}]"}}}}"#,
        )
        .unwrap();
        let opts = McpConfigOptions::new("https://s5.example.com:18443").with_team_name("企康团队");
        write_mcp_config_to_path(&path, McpClient::Cursor, &opts).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("legacy-secret"), "{text}");
        assert!(!text.contains("token"), "{text}");
        let parsed: Value = serde_json::from_str(&text).unwrap();
        let teams = parsed_teams(&parsed["mcpServers"]["gteam"]["env"]["GTEAM_TEAMS"]);
        assert_eq!(teams.as_array().unwrap().len(), 2, "{text}");
        assert_eq!(teams[0]["serverUrl"], json!("https://other.example.com"));
        assert_eq!(teams[1]["teamName"], json!("企康团队"));

        let toml_path = dir.join("config.toml");
        std::fs::write(
            &toml_path,
            "[mcp_servers.gteam]\ncommand = \"gteam-mcp\"\n\n[mcp_servers.gteam.env]\nGTEAM_TEAMS = '[{\"serverUrl\":\"https://other.example.com\",\"teamName\":\"其他\"}]'\n",
        )
        .unwrap();
        write_mcp_config_to_path(&toml_path, McpClient::CodexCli, &opts).unwrap();
        let text = std::fs::read_to_string(&toml_path).unwrap();
        assert!(text.contains("https://other.example.com"), "{text}");
        assert!(text.contains("https://s5.example.com:18443"), "{text}");
        assert!(text.contains("GTEAM_CRED_HELPER"), "{text}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_repairs_legacy_cpui_entries_but_keeps_existing_teams_and_real_tokens() {
        let cred = |_: &str| "/opt/gteam/gteam-cred".to_string();
        let legacy = r#"{
  "mcpServers": {
    "gteam": { "command": "/opt/gteam/gteam-mcp", "args": [], "env": { "GTEAM_SERVER_URL": "https://s5.example.com:18443/", "GTEAM_TOKEN": "PLACEHOLDER", "GTEAM_MCP_CHANNEL": "1" } },
    "other": { "command": "x" }
  }
}
"#
        .replace("PLACEHOLDER", &placeholder());
        let fixed = repair_json_gteam_env(&legacy, &cred).expect("repaired");
        let parsed: Value = serde_json::from_str(&fixed).unwrap();
        let env = &parsed["mcpServers"]["gteam"]["env"];
        assert_eq!(
            parsed_teams(&env["GTEAM_TEAMS"]),
            json!([{ "serverUrl": "https://s5.example.com:18443", "teamName": "" }])
        );
        assert_eq!(env["GTEAM_CRED_HELPER"], json!("/opt/gteam/gteam-cred"));
        assert_eq!(env["GTEAM_MCP_CHANNEL"], json!("1"));
        assert!(env.get("GTEAM_TOKEN").is_none(), "{fixed}");
        assert!(env.get("GTEAM_SERVER_URL").is_none(), "{fixed}");
        assert_eq!(parsed["mcpServers"]["other"]["command"], json!("x"));
        assert!(repair_json_gteam_env(&fixed, &cred).is_none());

        let multi = r#"{"mcpServers":{"gteam":{"command":"gteam-mcp","env":{"GTEAM_TEAMS":"[{\"serverUrl\":\"https://a\"},{\"serverUrl\":\"https://b\"}]","GTEAM_SERVER_URL":"https://c"}}}}"#;
        assert!(repair_json_gteam_env(multi, &cred).is_none());

        let real = r#"{"mcpServers":{"gteam":{"command":"gteam-mcp","env":{"GTEAM_SERVER_URL":"https://a","GTEAM_TOKEN":"real-token"}}}}"#;
        assert!(repair_json_gteam_env(real, &cred).is_none());

        let oc = "{\n  // comment\n  \"mcp\": { \"gteam\": { \"type\": \"local\", \"command\": [\"/mnt/c/gteam/binaries/gteam-mcp-x86_64-unknown-linux-gnu\"], \"environment\": { \"GTEAM_SERVER_URL\": \"https://a\", \"GTEAM_TOKEN\": \"PLACEHOLDER\" } } }\n}\n"
            .replace("PLACEHOLDER", &placeholder());
        let fixed = repair_json_gteam_env(&oc, &|cmd: &str| format!("cred-for:{cmd}"))
            .expect("opencode repaired");
        assert!(fixed.contains("// comment"), "{fixed}");
        assert!(
            fixed.contains("cred-for:/mnt/c/gteam/binaries/gteam-mcp-x86_64-unknown-linux-gnu"),
            "{fixed}"
        );

        let toml = "model = \"x\"\n\n[mcp_servers.gteam]\ncommand = \"C:/gteam/gteam-mcp.exe\" # keep\nargs = []\n\n[mcp_servers.gteam.env]\nGTEAM_SERVER_URL = \"https://a/\"\nGTEAM_TOKEN = \"PLACEHOLDER\"\n\n[mcp_servers.other]\ncommand = \"zzz\"\n"
            .replace("PLACEHOLDER", &placeholder());
        let fixed = repair_toml_gteam_env(&toml, &cred).expect("toml repaired");
        assert!(
            fixed.contains("command = \"C:/gteam/gteam-mcp.exe\" # keep"),
            "{fixed}"
        );
        assert!(
            fixed.contains(r#"GTEAM_TEAMS = "[{\"serverUrl\":\"https://a\",\"teamName\":\"\"}]""#),
            "{fixed}"
        );
        assert!(
            fixed.contains("GTEAM_CRED_HELPER = \"/opt/gteam/gteam-cred\""),
            "{fixed}"
        );
        assert!(!fixed.contains("GTEAM_TOKEN"), "{fixed}");
        assert!(fixed.contains("[mcp_servers.other]"), "{fixed}");
        assert!(repair_toml_gteam_env(&fixed, &cred).is_none());
    }
}
