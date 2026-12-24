//! First-login tutorial (4 steps) and zero-plaintext-token MCP configuration snippets.
//!
//! Persistence lives in [`session_store::AppSettings`] (`tutorial_completed`,
//! `tutorial_dismissed`, `migrated_from_v038`). No secrets are ever written to settings or
//! embedded into the generated MCP snippets: snippets always reference the `${GTEAM_TOKEN}`
//! environment variable placeholder.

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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpClient {
    ClaudeCode,
    Cursor,
    Codex,
}

impl McpClient {
    pub const ALL: [McpClient; 3] = [McpClient::ClaudeCode, McpClient::Cursor, McpClient::Codex];

    pub fn label(self) -> &'static str {
        match self {
            McpClient::ClaudeCode => "Claude Code",
            McpClient::Cursor => "Cursor",
            McpClient::Codex => "Codex",
        }
    }

    /// Where the configuration snippet is applied.
    pub fn hint(self) -> &'static str {
        match self {
            McpClient::ClaudeCode => "claude mcp add gteam ...",
            McpClient::Cursor => ".cursor/mcp.json",
            McpClient::Codex => "~/.codex/config.toml",
        }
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

fn escape_json(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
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

/// Zero-plaintext-token MCP snippet for Claude Code (`claude mcp add gteam ...`).
pub fn mcp_snippet_claude_code(server_url: &str) -> String {
    let url = normalized_server_url(server_url);
    format!(
        "claude mcp add gteam \\\n  --env GTEAM_SERVER_URL=\"{}\" \\\n  --env GTEAM_TOKEN='${{GTEAM_TOKEN}}' \\\n  -- gteam-mcp",
        escape_shell_double_quoted(&url)
    )
}

/// Zero-plaintext-token MCP snippet for Cursor (`.cursor/mcp.json`).
pub fn mcp_snippet_cursor(server_url: &str) -> String {
    let url = normalized_server_url(server_url);
    format!(
        "{{\n  \"mcpServers\": {{\n    \"gteam\": {{\n      \"command\": \"gteam-mcp\",\n      \"args\": [],\n      \"env\": {{\n        \"GTEAM_SERVER_URL\": {url},\n        \"GTEAM_TOKEN\": \"${{GTEAM_TOKEN}}\"\n      }}\n    }}\n  }}\n}}",
        url = escape_json(&url)
    )
}

/// Zero-plaintext-token MCP snippet for Codex (`~/.codex/config.toml`).
pub fn mcp_snippet_codex(server_url: &str) -> String {
    let url = normalized_server_url(server_url);
    format!(
        "[mcp_servers.gteam]\ncommand = \"gteam-mcp\"\nargs = []\n\n[mcp_servers.gteam.env]\nGTEAM_SERVER_URL = \"{}\"\nGTEAM_TOKEN = \"${{GTEAM_TOKEN}}\"",
        escape_toml_string(&url)
    )
}

/// Short alias for [`mcp_config_snippet`].
#[allow(dead_code)]
pub fn mcp_snippet(client: McpClient, server_url: &str) -> String {
    mcp_config_snippet(client, server_url)
}

/// Returns the zero-plaintext-token MCP configuration snippet for `client`.
pub fn mcp_config_snippet(client: McpClient, server_url: &str) -> String {
    match client {
        McpClient::ClaudeCode => mcp_snippet_claude_code(server_url),
        McpClient::Cursor => mcp_snippet_cursor(server_url),
        McpClient::Codex => mcp_snippet_codex(server_url),
    }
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

#[cfg(test)]
mod tests {
    use super::*;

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
    fn mcp_snippets_use_server_url_and_placeholder_without_secrets() {
        let server_url = "https://team.example.com/";
        let forbidden = ["gteam", "-", "cpui"].join("");
        let fake_token = ["secret", "-", "token", "-", "value"].join("");
        for client in McpClient::ALL {
            let snippet = mcp_config_snippet(client, server_url);
            assert!(
                snippet.contains("https://team.example.com"),
                "{client:?} snippet missing server url: {snippet}"
            );
            assert!(
                snippet.contains("${GTEAM_TOKEN}"),
                "{client:?} snippet missing env placeholder: {snippet}"
            );
            assert!(
                !snippet.contains(&forbidden),
                "{client:?} snippet leaks legacy app name"
            );
            assert!(
                !snippet.contains(&fake_token),
                "{client:?} snippet embeds a plaintext token"
            );
            let loopback = ["http://local", "host:3000"].join("");
            assert!(
                !snippet.contains(&loopback),
                "{client:?} snippet hardcodes localhost"
            );
            assert!(
                !snippet.contains("Bearer "),
                "{client:?} snippet embeds a bearer header"
            );
        }
    }

    #[test]
    fn mcp_snippets_have_client_specific_shapes() {
        let claude = mcp_snippet_claude_code("https://team.example.com");
        assert!(claude.contains("claude mcp add gteam"));
        assert!(claude.contains("GTEAM_TOKEN"));
        assert!(claude.contains("gteam-mcp"));

        let cursor = mcp_snippet_cursor("https://team.example.com");
        assert!(cursor.contains("\"mcpServers\""));
        assert!(cursor.contains("\"gteam\""));
        assert!(cursor.contains("\"GTEAM_SERVER_URL\": \"https://team.example.com\""));
        let parsed: serde_json::Value = serde_json::from_str(&cursor).unwrap();
        assert_eq!(
            parsed["mcpServers"]["gteam"]["env"]["GTEAM_TOKEN"],
            serde_json::json!("${GTEAM_TOKEN}")
        );

        let codex = mcp_snippet_codex("https://team.example.com");
        assert!(codex.contains("[mcp_servers.gteam]"));
        assert!(codex.contains("GTEAM_SERVER_URL = \"https://team.example.com\""));
        assert!(codex.contains("GTEAM_TOKEN = \"${GTEAM_TOKEN}\""));
    }

    #[test]
    fn empty_server_url_falls_back_to_example_placeholder() {
        let snippet = mcp_snippet_cursor("");
        assert!(snippet.contains("https://gteam.example.com"));
        assert!(!snippet.contains("localhost"));
    }
}
