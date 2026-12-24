//! Independent Rust DTOs matching the GTeam M1-0 server REST and WebSocket contracts.
//!
//! These types intentionally do not depend on any TypeScript or shared package code; they are
//! the native client side of the wire contracts defined by the server's chat/runner routes and
//! WebSocket gateway.

use serde::{Deserialize, Serialize};
use serde_json::Value;

// WebSocket event type strings.
pub const WS_AUTH: &str = "auth";
pub const WS_AUTH_SUCCESS: &str = "auth_success";
pub const WS_AUTH_ERROR: &str = "auth_error";
pub const WS_RUNNER_HELLO: &str = "runner:hello";
pub const WS_RUNNER_TASK_STATUS: &str = "runner:task_status";
pub const WS_RUNNER_TASK_ASSIGNED: &str = "runner:task_assigned";
pub const WS_RUNNER_TASK_UPDATED: &str = "runner:task_updated";
pub const WS_RUNNER_CANCEL: &str = "runner:cancel";
pub const WS_CHAT_MESSAGE_CREATED: &str = "chat:message_created";
pub const WS_AGENT_SEAT_PRESENCE: &str = "agent_seat:presence";

/// The common `{ success, data?, error?, message? }` response envelope.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ApiEnvelope<T> {
    #[serde(default)]
    pub success: bool,
    pub data: Option<T>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

/// One team membership (with role and admin flag) attached to a [`User`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserTeamRole {
    #[serde(default)]
    pub team_id: String,
    #[serde(default)]
    pub team_name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub is_admin: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, alias = "avatar_url")]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub teams: Vec<UserTeamRole>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
}

/// `data` of `POST /api/auth/login`.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResponse {
    pub user: User,
    pub token: String,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub team_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub git_repo_url: Option<String>,
    #[serde(default)]
    pub linked_project_ids: Vec<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub archived_at: Option<String>,
}

/// Accepts JSON `null` for a defaultable field (e.g. server sends `thumbUrl: null` for audio/video).
fn null_to_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + serde::Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachment {
    #[serde(
        default,
        alias = "attachment_id",
        alias = "attachmentId",
        deserialize_with = "null_to_default"
    )]
    pub id: String,
    #[serde(
        default,
        alias = "fileName",
        alias = "file_name",
        deserialize_with = "null_to_default"
    )]
    pub filename: String,
    #[serde(
        default,
        alias = "mime_type",
        deserialize_with = "null_to_default"
    )]
    pub mime_type: String,
    #[serde(
        default,
        alias = "media_kind",
        deserialize_with = "null_to_default"
    )]
    pub media_kind: String,
    #[serde(
        default,
        alias = "size_bytes",
        alias = "size",
        alias = "fileSize",
        alias = "file_size",
        deserialize_with = "null_to_default"
    )]
    pub size_bytes: u64,
    #[serde(
        default,
        alias = "downloadUrl",
        alias = "download_url",
        deserialize_with = "null_to_default"
    )]
    pub url: String,
    #[serde(
        default,
        alias = "thumb_url",
        deserialize_with = "null_to_default"
    )]
    pub thumb_url: String,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatReplyPreview {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub sender_name: String,
    #[serde(default)]
    pub sender_type: String,
    #[serde(default)]
    pub excerpt: String,
    #[serde(default)]
    pub has_attachments: bool,
}

/// Structured mention sent with a chat message (`mentions[]`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMention {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub label: String,
}

impl ChatMention {
    pub fn agent_seat(id: impl Into<String>, label: impl Into<String>) -> Self {
        Self {
            kind: "agent_seat".to_string(),
            id: id.into(),
            label: label.into(),
        }
    }

    /// Human-user mention. The server treats any non-`agent` mention kind as a non-agent
    /// mention, so a human mention carries `kind = "user"`, the user's id and display label.
    #[allow(dead_code)]
    pub fn user(user_id: impl Into<String>, display_name: impl Into<String>) -> Self {
        Self {
            kind: "user".to_string(),
            id: user_id.into(),
            label: display_name.into(),
        }
    }
}

// ---------------------------------------------------------------------------
// Batch 2 REST DTOs (team members / library folders & documents / work roles)
// ---------------------------------------------------------------------------

/// `GET /api/teams/:teamId/members` entry (`mapTeamMember`).
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMember {
    #[serde(default, alias = "user_id", alias = "id", deserialize_with = "null_to_default")]
    pub user_id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub name: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub mention: Option<String>,
    #[serde(default, alias = "is_admin")]
    pub is_admin: bool,
    #[serde(default, alias = "is_owner")]
    pub is_owner: bool,
    #[serde(default, alias = "is_agent")]
    pub is_agent: bool,
    #[serde(default, alias = "avatar_url")]
    pub avatar_url: Option<String>,
    #[serde(default, alias = "can_be_mentioned")]
    pub can_be_mentioned: bool,
    #[serde(default, alias = "can_be_assigned")]
    pub can_be_assigned: bool,
    #[serde(default, alias = "can_reset_password")]
    pub can_reset_password: bool,
}

/// `GET /api/projects/:projectId/folders` entry (`mapProjectFolder`).
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFolder {
    #[serde(default, deserialize_with = "null_to_default")]
    pub id: String,
    #[serde(default, alias = "project_id", deserialize_with = "null_to_default")]
    pub project_id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub name: String,
    #[serde(default, alias = "parent_type")]
    pub parent_type: Option<String>,
    #[serde(default, alias = "parent_id")]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub stage: Option<String>,
}

/// `GET /api/documents` entry (`mapDocument`).
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDocument {
    #[serde(default, deserialize_with = "null_to_default")]
    pub id: String,
    #[serde(default, alias = "project_id", deserialize_with = "null_to_default")]
    pub project_id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub title: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub content: String,
    #[serde(default)]
    pub partition: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default, alias = "parent_type")]
    pub parent_type: Option<String>,
    #[serde(default, alias = "parent_id")]
    pub parent_id: Option<String>,
    #[serde(default, alias = "file_name")]
    pub file_name: Option<String>,
    #[serde(default, alias = "mime_type")]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default, alias = "updated_at", deserialize_with = "null_to_default")]
    pub updated_at: String,
    #[serde(default, alias = "content_url")]
    pub content_url: Option<String>,
}

impl ProjectDocument {
    /// Whether this document is a stored library file (binary content) rather than text.
    #[allow(dead_code)]
    pub fn is_file(&self) -> bool {
        self.kind.as_deref() == Some("file")
    }
}

/// Team invite entry returned by `POST /api/auth/create-invite` and
/// `GET /api/auth/invites`. Accepts both camelCase and snake_case wire shapes.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamInvite {
    #[serde(default, deserialize_with = "null_to_default")]
    pub id: String,
    #[serde(default, alias = "team_id", deserialize_with = "null_to_default")]
    pub team_id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub code: String,
    #[serde(default, alias = "created_by", deserialize_with = "null_to_default")]
    pub created_by: String,
    #[serde(default, alias = "created_by_name", deserialize_with = "null_to_default")]
    pub created_by_name: String,
    #[serde(default, alias = "team_name", deserialize_with = "null_to_default")]
    pub team_name: String,
    #[serde(default, alias = "expires_at")]
    pub expires_at: Option<String>,
    #[serde(default, alias = "max_uses")]
    pub max_uses: Option<u32>,
    #[serde(default, alias = "current_uses", deserialize_with = "null_to_default")]
    pub current_uses: u32,
    #[serde(default, alias = "created_at")]
    pub created_at: Option<String>,
    #[serde(default, alias = "invite_url", deserialize_with = "null_to_default")]
    pub invite_url: String,
    #[serde(default, alias = "is_expired", deserialize_with = "null_to_default")]
    pub is_expired: bool,
    #[serde(default, alias = "is_exhausted", deserialize_with = "null_to_default")]
    pub is_exhausted: bool,
    #[serde(default, alias = "is_active", deserialize_with = "null_to_default")]
    pub is_active: bool,
}

impl TeamInvite {
    /// Whether the invite can still be redeemed (not expired and not exhausted).
    #[allow(dead_code)]
    pub fn is_usable(&self) -> bool {
        self.is_active && !self.is_expired && !self.is_exhausted
    }
}

/// `data` of `POST /api/auth/join-invite`.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinInviteResponse {
    #[serde(default)]
    pub user: User,
    #[serde(default, deserialize_with = "null_to_default")]
    pub token: String,
    #[serde(default, alias = "team_id", deserialize_with = "null_to_default")]
    pub team_id: String,
    #[serde(default, alias = "team_name", deserialize_with = "null_to_default")]
    pub team_name: String,
    #[serde(default, alias = "is_admin", deserialize_with = "null_to_default")]
    pub is_admin: bool,
}

/// Parses a GTeam invite link or a bare invite code into `(server_url, invite_code)`.
///
/// Accepted forms:
/// - `gteam://join?server=<url>&invite=<code>` (URL-decoded, returns `Some((Some(server), code))`)
/// - `https://host/join?server=<url>&invite=<code>` (same query contract, also accepts an
///   explicit `http://` join link)
/// - a plain invite code (trimmed, non-empty, no whitespace) returning `Some((None, code))`
///
/// Any other scheme (for example `javascript:` or `data:`) and malformed links are rejected.
#[allow(dead_code)]
pub fn parse_gteam_invite_link(raw: &str) -> Option<(Option<String>, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(url) = url::Url::parse(trimmed) {
        let scheme = url.scheme().to_ascii_lowercase();
        if scheme != "gteam" && scheme != "http" && scheme != "https" {
            return None;
        }
        let path_matches_join = url
            .path()
            .trim_matches('/')
            .eq_ignore_ascii_case("join");
        let is_join = if scheme == "gteam" {
            url.host_str()
                .is_some_and(|host| host.eq_ignore_ascii_case("join"))
                || path_matches_join
        } else {
            path_matches_join
        };
        let mut server: Option<String> = None;
        let mut invite: Option<String> = None;
        for (key, value) in url.query_pairs() {
            match key.as_ref() {
                "invite" | "code" if invite.is_none() => invite = Some(value.into_owned()),
                "server" if server.is_none() => server = Some(value.into_owned()),
                _ => {}
            }
        }
        if !is_join {
            return None;
        }
        let code = invite?.trim().to_string();
        if code.is_empty() || code.chars().any(char::is_whitespace) {
            return None;
        }
        let server = server
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        return Some((server, code));
    }
    // A bare invite code: no whitespace and no URL-ish punctuation.
    if trimmed.chars().any(char::is_whitespace)
        || trimmed.contains("://")
        || trimmed.contains(['/', '?', '#', '=', '&'])
    {
        return None;
    }
    Some((None, trimmed.to_string()))
}

/// `GET /api/teams/:teamId/work-roles` role entry.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkRole {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default, alias = "team_id")]
    pub team_id: Option<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    pub name: String,
    #[serde(default, alias = "sort_order")]
    pub sort_order: Option<i32>,
}

/// `data` of `GET /api/teams/:teamId/work-roles`.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkRolesPayload {
    #[serde(default)]
    pub custom: bool,
    #[serde(default)]
    pub roles: Vec<WorkRole>,
}

/// `data` of `GET`/`PUT /api/auth/member-role`.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberRolePayload {
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default, alias = "team_id")]
    pub team_id: Option<String>,
    #[serde(default, alias = "is_admin")]
    pub is_admin: bool,
}

/// `data` of `GET /api/projects/:projectId/role-prompt`.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RolePromptResponse {
    #[serde(default, deserialize_with = "null_to_default")]
    pub prompt: String,
}

/// `data` of `GET /api/projects/:projectId/agent-rules`.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRulesResponse {
    #[serde(default, alias = "project_id")]
    pub project_id: Option<String>,
    #[serde(default, alias = "project_name")]
    pub project_name: Option<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    pub version: String,
    #[serde(default)]
    pub targets: Vec<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    pub markdown: String,
}

/// Result of checking GitHub releases for a newer desktop build.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(default)]
pub struct UpdateCheckInfo {
    #[serde(alias = "latestVersion")]
    pub latest_version: String,
    #[serde(alias = "releaseUrl")]
    pub release_url: String,
    pub notes: String,
}

/// `data` of `POST /api/projects/:projectId/chat/attachments`.
///
/// The M1 server returns a single attachment object directly in `data` (`{ id, filename, ... }`);
/// `attachment`, `attachments`, and `attachmentIds` are also accepted for forward compatibility.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentUploadResponse {
    #[serde(default, alias = "attachment_id", alias = "attachmentId")]
    pub id: Option<String>,
    #[serde(default)]
    pub attachment: Option<ChatAttachment>,
    #[serde(default)]
    pub attachments: Vec<ChatAttachment>,
    #[serde(default, alias = "attachment_ids")]
    pub attachment_ids: Vec<String>,
}

impl AttachmentUploadResponse {
    /// Returns the uploaded attachment ids from single-object or list response shapes.
    pub fn ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .attachment_ids
            .iter()
            .filter(|id| !id.is_empty())
            .cloned()
            .collect();
        if ids.is_empty() {
            ids.extend(
                self.attachments
                    .iter()
                    .map(|attachment| attachment.id.clone())
                    .filter(|id| !id.is_empty()),
            );
        }
        if ids.is_empty() {
            if let Some(id) = self.id.as_deref().filter(|id| !id.is_empty()) {
                ids.push(id.to_string());
            } else if let Some(att) = self.attachment.as_ref().filter(|a| !a.id.is_empty()) {
                ids.push(att.id.clone());
            }
        }
        ids
    }
}

fn default_message_kind() -> String {
    "chat".to_string()
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub sender_user_id: Option<String>,
    #[serde(default)]
    pub sender_type: String,
    #[serde(default)]
    pub sender_agent_seat_id: Option<String>,
    #[serde(default)]
    pub sender_name: String,
    #[serde(
        default,
        alias = "sender_avatar_url",
        alias = "avatarUrl",
        alias = "avatar_url"
    )]
    pub sender_avatar_url: Option<String>,
    #[serde(default)]
    pub content: String,
    #[serde(default = "default_message_kind")]
    pub message_kind: String,
    #[serde(default)]
    pub reply_to: Option<ChatReplyPreview>,
    #[serde(default)]
    pub mentions: Vec<Value>,
    #[serde(default)]
    pub attachments: Vec<ChatAttachment>,
    #[serde(default)]
    pub root_thread_id: Option<String>,
    #[serde(default)]
    pub round: u32,
    #[serde(default)]
    pub created_at: Option<String>,
}

impl ChatMessage {
    pub fn is_agent(&self) -> bool {
        self.sender_type == "agent"
    }
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagesData {
    #[serde(default)]
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub has_more: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSeat {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub team_id: String,
    #[serde(default)]
    pub owner_user_id: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub role_label: String,
    #[serde(default)]
    pub runner_mode: String,
    #[serde(default, alias = "adapter_name")]
    pub adapter_name: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub last_seen_at: Option<String>,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub owner_name: Option<String>,
    #[serde(default)]
    pub owner_email: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSeatRequest {
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub role_label: String,
    #[serde(default = "default_runner_mode")]
    pub runner_mode: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_runner_mode() -> String {
    "builtin_readonly".to_string()
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerTask {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub idempotency_key: String,
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub team_id: String,
    #[serde(default)]
    pub seat_id: String,
    #[serde(default)]
    pub owner_user_id: String,
    #[serde(default)]
    pub trigger_message_id: String,
    #[serde(default)]
    pub reply_to_message_id: Option<String>,
    #[serde(default)]
    pub root_thread_id: Option<String>,
    #[serde(default)]
    pub round: u32,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub completed_at: Option<String>,
}

impl RunnerTask {
    pub fn is_active(&self) -> bool {
        matches!(self.status.as_str(), "queued" | "dispatched" | "running")
    }
}

/// Payload of the server's `runner:task_assigned` event.
///
/// The server task mapping may expose the id as either `id` (from `mapRunnerTask`) or `taskId`
/// (the runner-facing alias); both are accepted. `messages`, `contextSummary` and `maxRounds`
/// are optional context attached by newer server builds.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerTaskAssignedPayload {
    #[serde(flatten)]
    pub task: RunnerTask,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub context_summary: Option<String>,
    #[serde(default)]
    pub max_rounds: Option<u32>,
}

impl RunnerTaskAssignedPayload {
    pub fn task_id(&self) -> &str {
        self.task_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .unwrap_or(&self.task.id)
    }

    pub fn project_id(&self) -> &str {
        &self.task.project_id
    }

    pub fn seat_id(&self) -> &str {
        &self.task.seat_id
    }

    pub fn reply_to_message_id(&self) -> Option<&str> {
        (!self.task.trigger_message_id.is_empty())
            .then_some(self.task.trigger_message_id.as_str())
            .or_else(|| {
                self.task
                    .reply_to_message_id
                    .as_deref()
                    .filter(|id| !id.is_empty())
            })
    }
}

/// Payload of the server's `runner:cancel` event.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerCancelPayload {
    #[serde(default)]
    pub task_id: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub reason: Option<String>,
}

impl RunnerCancelPayload {
    pub fn task_id(&self) -> &str {
        if !self.task_id.is_empty() {
            &self.task_id
        } else {
            &self.id
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSeatPresencePayload {
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub seat_id: Option<String>,
    #[serde(default)]
    pub online: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageRequest {
    pub content: String,
    #[serde(default = "default_message_kind")]
    pub message_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_agent_seat_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<ChatMention>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachment_ids: Vec<String>,
}

/// A server-to-client WebSocket envelope.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
pub struct WsServerEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub payload: Value,
    #[serde(default)]
    pub timestamp: Option<Value>,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

impl WsServerEvent {
    pub fn payload_as<T: serde::de::DeserializeOwned>(&self) -> Result<T, serde_json::Error> {
        serde_json::from_value(self.payload.clone())
    }
}

/// Client-to-server WebSocket: `{ "type": "auth", "token": ... }`.
pub fn auth_message(token: &str) -> String {
    serde_json::json!({ "type": WS_AUTH, "token": token }).to_string()
}

/// Client-to-server WebSocket: declare the local repos the runner is online for, including the
/// active runner mode (`builtin_readonly` or `cli`) and optional CLI adapter name.
pub fn runner_hello_message_with_mode(
    project_ids: &[String],
    runner_mode: &str,
    adapter_name: Option<&str>,
) -> String {
    let runner_mode = match runner_mode.trim() {
        "cli" | "external_cli" | "external-cli" => "cli",
        _ => "builtin_readonly",
    };
    let mut value = serde_json::json!({
        "type": WS_RUNNER_HELLO,
        "projectIds": project_ids,
        "runnerMode": runner_mode,
    });
    if let Some(name) = adapter_name.map(str::trim).filter(|name| !name.is_empty()) {
        value["adapterName"] = Value::String(name.to_string());
    }
    value.to_string()
}

/// Client-to-server WebSocket: declare the local repos the runner is online for.
#[allow(dead_code)]
pub fn runner_hello_message(project_ids: &[String]) -> String {
    runner_hello_message_with_mode(project_ids, "builtin_readonly", None)
}

/// Client-to-server WebSocket: report a runner task state transition.
pub fn runner_task_status_message(task_id: &str, status: &str, error: Option<&str>) -> String {
    let mut value = serde_json::json!({
        "type": WS_RUNNER_TASK_STATUS,
        "taskId": task_id,
        "status": status,
    });
    if let Some(error) = error {
        value["error"] = Value::String(error.to_string());
    }
    value.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_envelope_parses_server_shape() {
        let raw = r#"{
            "success": true,
            "data": {
                "user": { "id": "u1", "email": "a@b.c", "name": "Ada", "createdAt": "2026-01-01T00:00:00.000Z" },
                "token": "tok"
            }
        }"#;
        let env: ApiEnvelope<LoginResponse> = serde_json::from_str(raw).unwrap();
        assert!(env.success);
        let login = env.data.unwrap();
        assert_eq!(login.token, "tok");
        assert_eq!(login.user.name, "Ada");
    }

    #[test]
    fn chat_message_parses_camel_case_and_defaults() {
        let raw = r#"{
            "id": "m1",
            "projectId": "p1",
            "senderType": "agent",
            "senderName": "Agent",
            "content": "hello",
            "messageKind": "chat",
            "replyTo": { "id": "m0", "senderName": "Ada", "senderType": "user", "excerpt": "hi", "hasAttachments": true },
            "mentions": [],
            "attachments": [{
                "id": "a1", "filename": "shot.png", "mimeType": "image/png",
                "mediaKind": "image", "sizeBytes": 42, "url": "/x", "thumbUrl": "/x"
            }],
            "rootThreadId": null,
            "round": 1,
            "createdAt": "2026-01-01T00:00:00.000Z"
        }"#;
        let msg: ChatMessage = serde_json::from_str(raw).unwrap();
        assert_eq!(msg.id, "m1");
        assert!(msg.is_agent());
        assert_eq!(msg.attachments[0].filename, "shot.png");
        assert_eq!(msg.reply_to.unwrap().excerpt, "hi");
    }

    #[test]
    fn runner_task_assigned_accepts_id_or_task_id() {
        let with_id = r#"{
            "id": "t1", "projectId": "p1", "seatId": "s1", "round": 2, "status": "dispatched",
            "triggerMessageId": "m1", "idempotencyKey": "k1",
            "messages": [{ "id": "m1", "content": "please inspect", "senderName": "Ada", "senderType": "user" }],
            "contextSummary": "ctx",
            "maxRounds": 3
        }"#;
        let payload: RunnerTaskAssignedPayload = serde_json::from_str(with_id).unwrap();
        assert_eq!(payload.task_id(), "t1");
        assert_eq!(payload.project_id(), "p1");
        assert_eq!(payload.seat_id(), "s1");
        assert_eq!(payload.messages.len(), 1);
        assert_eq!(payload.context_summary.as_deref(), Some("ctx"));
        assert_eq!(payload.max_rounds, Some(3));

        let with_task_id = r#"{ "taskId": "t2", "projectId": "p2", "seatId": "s2" }"#;
        let payload: RunnerTaskAssignedPayload = serde_json::from_str(with_task_id).unwrap();
        assert_eq!(payload.task_id(), "t2");
    }

    #[test]
    fn cancel_payload_accepts_task_object_shapes() {
        let a: RunnerCancelPayload = serde_json::from_str(r#"{"taskId":"t1","reason":"stop"}"#).unwrap();
        assert_eq!(a.task_id(), "t1");
        assert_eq!(a.reason.as_deref(), Some("stop"));
        let b: RunnerCancelPayload = serde_json::from_str(r#"{"id":"t2","status":"canceled"}"#).unwrap();
        assert_eq!(b.task_id(), "t2");
    }

    #[test]
    fn ws_helpers_emit_expected_json() {
        let hello: Value = serde_json::from_str(&runner_hello_message(&["p1".into()])).unwrap();
        assert_eq!(hello["type"], "runner:hello");
        assert_eq!(hello["projectIds"][0], "p1");
        assert_eq!(hello["runnerMode"], "builtin_readonly");

        let status: Value =
            serde_json::from_str(&runner_task_status_message("t1", "failed", Some("boom"))).unwrap();
        assert_eq!(status["type"], "runner:task_status");
        assert_eq!(status["taskId"], "t1");
        assert_eq!(status["status"], "failed");
        assert_eq!(status["error"], "boom");

        let auth: Value = serde_json::from_str(&auth_message("tok")).unwrap();
        assert_eq!(auth["type"], "auth");
        assert_eq!(auth["token"], "tok");
    }

    #[test]
    fn ws_event_payload_decodes() {
        let event: WsServerEvent = serde_json::from_str(
            r#"{"type":"agent_seat:presence","teamId":"team","projectId":"p1","payload":{"projectId":"p1","seatId":"s1","online":true},"timestamp":"2026-01-01T00:00:00Z"}"#,
        )
        .unwrap();
        assert_eq!(event.event_type, WS_AGENT_SEAT_PRESENCE);
        let payload: AgentSeatPresencePayload = event.payload_as().unwrap();
        assert_eq!(payload.seat_id.as_deref(), Some("s1"));
        assert!(payload.online);
    }

    #[test]
    fn attachment_upload_response_parses_single_object_and_list_shapes() {
        let single_envelope: ApiEnvelope<AttachmentUploadResponse> = serde_json::from_str(
            r#"{
                "success": true,
                "data": {
                    "id": "att-single-1",
                    "filename": "shot.png",
                    "mimeType": "image/png",
                    "mediaKind": "image",
                    "sizeBytes": 1024,
                    "url": "/api/projects/p1/chat/attachments/att-single-1",
                    "thumbUrl": "/api/projects/p1/chat/attachments/att-single-1"
                }
            }"#,
        )
        .unwrap();
        assert_eq!(single_envelope.data.unwrap().ids(), vec!["att-single-1"]);

        let list_shape: AttachmentUploadResponse = serde_json::from_str(
            r#"{"attachments":[{"id":"att-2","filename":"a.png"}]}"#,
        )
        .unwrap();
        assert_eq!(list_shape.ids(), vec!["att-2"]);

        let ids_shape: AttachmentUploadResponse = serde_json::from_str(
            r#"{"attachmentIds":["att-3","att-4"]}"#,
        )
        .unwrap();
        assert_eq!(ids_shape.ids(), vec!["att-3", "att-4"]);
    }

    #[test]
    fn runner_hello_serializes_mode_and_optional_adapter_name() {
        let builtin = runner_hello_message_with_mode(&["p1".into()], "builtin_readonly", None);
        let value: Value = serde_json::from_str(&builtin).unwrap();
        assert_eq!(value["type"], "runner:hello");
        assert_eq!(value["runnerMode"], "builtin_readonly");
        assert!(value.get("adapterName").is_none());

        let cli = runner_hello_message_with_mode(&["p1".into(), "p2".into()], "cli", Some("claude-code"));
        let value: Value = serde_json::from_str(&cli).unwrap();
        assert_eq!(value["runnerMode"], "cli");
        assert_eq!(value["adapterName"], "claude-code");
        assert_eq!(value["projectIds"][1], "p2");

        let unknown = runner_hello_message_with_mode(&[], "weird", Some("  "));
        let value: Value = serde_json::from_str(&unknown).unwrap();
        assert_eq!(value["runnerMode"], "builtin_readonly");
        assert!(value.get("adapterName").is_none());
    }

    #[test]
    fn agent_seat_parses_adapter_name_camel_and_snake() {
        let camel: AgentSeat = serde_json::from_str(
            r#"{"id":"s1","projectId":"p1","runnerMode":"cli","adapterName":"claude-code"}"#,
        )
        .unwrap();
        assert_eq!(camel.adapter_name.as_deref(), Some("claude-code"));
        assert_eq!(camel.runner_mode, "cli");

        let snake: AgentSeat = serde_json::from_str(
            r#"{"id":"s2","adapter_name":"codex","enabled":true}"#,
        )
        .unwrap();
        assert_eq!(snake.adapter_name.as_deref(), Some("codex"));
        assert!(snake.enabled);

        let legacy: AgentSeat = serde_json::from_str(r#"{"id":"s3"}"#).unwrap();
        assert_eq!(legacy.adapter_name, None);
    }

    #[test]
    fn runner_reply_prefers_trigger_message_over_quoted_parent() {
        let payload: RunnerTaskAssignedPayload = serde_json::from_str(
            r#"{
                "id": "task-l2",
                "projectId": "p1",
                "seatId": "s1",
                "triggerMessageId": "msg-trigger",
                "replyToMessageId": "msg-older-quote"
            }"#,
        )
        .unwrap();
        assert_eq!(payload.reply_to_message_id(), Some("msg-trigger"));
    }

    #[test]
    fn chat_attachment_and_message_list_accept_null_thumb_url() {
        let json = r#"{
            "success": true,
            "data": {
                "messages": [
                    {
                        "id": "m-audio",
                        "projectId": "p1",
                        "senderName": "Alice",
                        "content": "voice note",
                        "attachments": [
                            {
                                "id": "att-audio",
                                "filename": "clip.mp3",
                                "mimeType": "audio/mpeg",
                                "mediaKind": "audio",
                                "sizeBytes": 12345,
                                "url": "/api/projects/p1/chat/attachments/att-audio",
                                "thumbUrl": null
                            }
                        ]
                    },
                    {
                        "id": "m-video",
                        "projectId": "p1",
                        "senderName": "Bob",
                        "content": "demo video",
                        "attachments": [
                            {
                                "id": "att-video",
                                "filename": "demo.mp4",
                                "mimeType": "video/mp4",
                                "mediaKind": "video",
                                "sizeBytes": 54321,
                                "url": "/api/projects/p1/chat/attachments/att-video",
                                "thumbUrl": null
                            }
                        ]
                    }
                ],
                "hasMore": false
            }
        }"#;
        let env: ApiEnvelope<MessagesData> = serde_json::from_str(json).unwrap();
        assert!(env.success);
        let data = env.data.unwrap();
        assert_eq!(data.messages.len(), 2);
        assert_eq!(data.messages[0].attachments[0].media_kind, "audio");
        assert_eq!(data.messages[0].attachments[0].thumb_url, "");
        assert_eq!(data.messages[1].attachments[0].media_kind, "video");
        assert_eq!(data.messages[1].attachments[0].thumb_url, "");
    }

    #[test]
    fn team_member_parses_camel_snake_and_legacy_id() {
        let server = r#"{
            "userId": "u1", "name": "Ada", "role": "产品", "kind": "human",
            "isAdmin": true, "isAgent": false, "email": "ada@example.com"
        }"#;
        let member: TeamMember = serde_json::from_str(server).unwrap();
        assert_eq!(member.user_id, "u1");
        assert_eq!(member.name, "Ada");
        assert_eq!(member.email.as_deref(), Some("ada@example.com"));
        assert_eq!(member.role.as_deref(), Some("产品"));
        assert_eq!(member.kind.as_deref(), Some("human"));
        assert!(member.is_admin);
        assert!(!member.is_agent);

        let snake = r#"{"user_id":"u2","is_admin":true,"is_agent":true,"kind":"agent"}"#;
        let member: TeamMember = serde_json::from_str(snake).unwrap();
        assert_eq!(member.user_id, "u2");
        assert!(member.is_admin);
        assert!(member.is_agent);

        let legacy: TeamMember = serde_json::from_str(r#"{"id":"u3","name":"Bob"}"#).unwrap();
        assert_eq!(legacy.user_id, "u3");
        assert_eq!(legacy.name, "Bob");
    }

    #[test]
    fn project_folder_parses_server_camel_case_and_snake_case() {
        let camel: ProjectFolder = serde_json::from_str(
            r#"{"id":"f1","projectId":"p1","name":"文档","parentType":"project","parentId":null,"stage":null}"#,
        )
        .unwrap();
        assert_eq!(camel.id, "f1");
        assert_eq!(camel.project_id, "p1");
        assert_eq!(camel.parent_type.as_deref(), Some("project"));
        assert_eq!(camel.parent_id, None);
        assert_eq!(camel.stage, None);

        let snake: ProjectFolder = serde_json::from_str(
            r#"{"id":"f2","project_id":"p2","name":"阶段","parent_type":"stage","parent_id":"s1","stage":"需求"}"#,
        )
        .unwrap();
        assert_eq!(snake.parent_type.as_deref(), Some("stage"));
        assert_eq!(snake.parent_id.as_deref(), Some("s1"));
        assert_eq!(snake.stage.as_deref(), Some("需求"));
    }

    #[test]
    fn project_folder_and_document_preserve_camel_case_parent_ids() {
        let folder: ProjectFolder = serde_json::from_str(
            r#"{"id":"f1","projectId":"p1","name":"子目录","parentType":"folder","parentId":"f0"}"#,
        )
        .unwrap();
        assert_eq!(folder.parent_type.as_deref(), Some("folder"));
        assert_eq!(folder.parent_id.as_deref(), Some("f0"));
        let folder_value = serde_json::to_value(&folder).unwrap();
        assert_eq!(folder_value["parentType"], "folder");
        assert_eq!(folder_value["parentId"], "f0");

        let doc: ProjectDocument = serde_json::from_str(
            r#"{"id":"d1","projectId":"p1","title":"main.py","parentType":"folder","parentId":"f1"}"#,
        )
        .unwrap();
        assert_eq!(doc.parent_type.as_deref(), Some("folder"));
        assert_eq!(doc.parent_id.as_deref(), Some("f1"));
        let doc_value = serde_json::to_value(&doc).unwrap();
        assert_eq!(doc_value["parentType"], "folder");
        assert_eq!(doc_value["parentId"], "f1");
    }

    #[test]
    fn project_document_parses_text_and_file_shapes() {
        let text: ProjectDocument = serde_json::from_str(
            r##"{
                "id": "d1", "projectId": "p1", "title": "方案", "content": "# hello",
                "partition": "docs", "kind": "text", "parentType": "folder", "parentId": "f1",
                "fileName": null, "mimeType": null, "size": null,
                "updatedAt": "2026-01-01T00:00:00.000Z", "contentUrl": "/api/documents/d1/content"
            }"##,
        )
        .unwrap();
        assert_eq!(text.id, "d1");
        assert_eq!(text.project_id, "p1");
        assert_eq!(text.title, "方案");
        assert_eq!(text.content, "# hello");
        assert_eq!(text.kind.as_deref(), Some("text"));
        assert_eq!(text.parent_type.as_deref(), Some("folder"));
        assert_eq!(text.parent_id.as_deref(), Some("f1"));
        assert_eq!(text.file_name, None);
        assert_eq!(text.mime_type, None);
        assert_eq!(text.size, None);
        assert_eq!(text.updated_at, "2026-01-01T00:00:00.000Z");
        assert_eq!(text.content_url.as_deref(), Some("/api/documents/d1/content"));

        let file: ProjectDocument = serde_json::from_str(
            r#"{
                "id": "d2", "project_id": "p2", "title": "report.pdf", "kind": "file",
                "parent_type": "project", "parent_id": "p2", "file_name": "report.pdf",
                "mime_type": "application/pdf", "size": 2048, "updated_at": "2026-02-02",
                "content_url": "/api/documents/d2/content"
            }"#,
        )
        .unwrap();
        assert_eq!(file.content, "");
        assert_eq!(file.kind.as_deref(), Some("file"));
        assert_eq!(file.file_name.as_deref(), Some("report.pdf"));
        assert_eq!(file.mime_type.as_deref(), Some("application/pdf"));
        assert_eq!(file.size, Some(2048));
        assert_eq!(file.content_url.as_deref(), Some("/api/documents/d2/content"));
    }

    #[test]
    fn work_roles_payload_parses_default_and_custom_shapes() {
        let default_payload: WorkRolesPayload = serde_json::from_str(
            r#"{"custom":false,"roles":[{"id":null,"teamId":"t1","name":"管理员","sortOrder":0}]}"#,
        )
        .unwrap();
        assert!(!default_payload.custom);
        assert_eq!(default_payload.roles.len(), 1);
        assert_eq!(default_payload.roles[0].id, None);
        assert_eq!(default_payload.roles[0].team_id.as_deref(), Some("t1"));
        assert_eq!(default_payload.roles[0].name, "管理员");
        assert_eq!(default_payload.roles[0].sort_order, Some(0));

        let snake: WorkRolesPayload = serde_json::from_str(
            r#"{"custom":true,"roles":[{"id":"r1","team_id":"t1","name":"研发","sort_order":2}]}"#,
        )
        .unwrap();
        assert!(snake.custom);
        assert_eq!(snake.roles[0].sort_order, Some(2));
    }

    #[test]
    fn agent_rules_response_parses_server_shape() {
        let rules: AgentRulesResponse = serde_json::from_str(
            r##"{
                "projectId": "p1", "projectName": "GTeam", "version": "v0.6-m2",
                "targets": ["AGENTS.md", "CLAUDE.md"], "markdown": "# Rules"
            }"##,
        )
        .unwrap();
        assert_eq!(rules.project_id.as_deref(), Some("p1"));
        assert_eq!(rules.project_name.as_deref(), Some("GTeam"));
        assert_eq!(rules.version, "v0.6-m2");
        assert_eq!(rules.targets, vec!["AGENTS.md", "CLAUDE.md"]);
        assert_eq!(rules.markdown, "# Rules");

        let alias: AgentRulesResponse = serde_json::from_str(
            r#"{"project_id":"p2","project_name":"X","version":"v1","targets":[],"markdown":"m"}"#,
        )
        .unwrap();
        assert_eq!(alias.project_id.as_deref(), Some("p2"));
        assert_eq!(alias.project_name.as_deref(), Some("X"));
    }

    #[test]
    fn team_member_parses_admin_owner_agent_and_capability_flags() {
        let camel: TeamMember = serde_json::from_str(
            r#"{
                "userId": "u1", "name": "Ada", "role": "owner", "kind": "human",
                "mention": "@Ada", "isAdmin": true, "isOwner": true, "isAgent": false,
                "canBeMentioned": true, "canBeAssigned": true, "canResetPassword": true
            }"#,
        )
        .unwrap();
        assert_eq!(camel.user_id, "u1");
        assert_eq!(camel.name, "Ada");
        assert_eq!(camel.role.as_deref(), Some("owner"));
        assert_eq!(camel.kind.as_deref(), Some("human"));
        assert_eq!(camel.mention.as_deref(), Some("@Ada"));
        assert!(camel.is_admin);
        assert!(camel.is_owner);
        assert!(!camel.is_agent);
        assert!(camel.can_be_mentioned);
        assert!(camel.can_be_assigned);
        assert!(camel.can_reset_password);

        let snake: TeamMember = serde_json::from_str(
            r#"{
                "user_id": "a1", "name": "Bot", "kind": "agent", "is_agent": true,
                "is_admin": false, "can_be_mentioned": true, "can_be_assigned": false,
                "can_reset_password": false
            }"#,
        )
        .unwrap();
        assert_eq!(snake.user_id, "a1");
        assert_eq!(snake.kind.as_deref(), Some("agent"));
        assert!(snake.is_agent);
        assert!(!snake.is_admin);
        assert!(!snake.is_owner);
        assert!(snake.can_be_mentioned);
        assert!(!snake.can_be_assigned);
        assert!(!snake.can_reset_password);

        // Older payloads omit the newer fields entirely and still deserialize cleanly.
        let legacy: TeamMember = serde_json::from_str(
            r#"{"userId":"u2","name":"Old","isAdmin":true,"isAgent":false}"#,
        )
        .unwrap();
        assert_eq!(legacy.user_id, "u2");
        assert!(legacy.is_admin);
        assert!(!legacy.is_owner);
        assert!(!legacy.can_reset_password);
    }

    #[test]
    fn chat_mention_user_marks_human_non_agent_mention() {
        let mention = ChatMention::user("u1", "Ada");
        assert_eq!(mention.kind, "user");
        assert_eq!(mention.id, "u1");
        assert_eq!(mention.label, "Ada");
        let value = serde_json::to_value(&mention).unwrap();
        assert_eq!(value["kind"], "user");
        assert_eq!(value["id"], "u1");
        assert_eq!(value["label"], "Ada");
    }

    #[test]
    fn user_and_member_avatars_parse_camel_snake_and_legacy() {
        let camel: User = serde_json::from_str(
            r#"{"id":"u1","email":"a@b.c","name":"Ada","avatarUrl":"/api/avatars/u1"}"#,
        )
        .unwrap();
        assert_eq!(camel.avatar_url.as_deref(), Some("/api/avatars/u1"));
        let snake: User = serde_json::from_str(
            r#"{"id":"u2","email":"b@b.c","name":"Bob","avatar_url":"https://x/a.png"}"#,
        )
        .unwrap();
        assert_eq!(snake.avatar_url.as_deref(), Some("https://x/a.png"));
        let legacy: User = serde_json::from_str(r#"{"id":"u3","email":"c@b.c","name":"Old"}"#).unwrap();
        assert_eq!(legacy.avatar_url, None);

        let member: TeamMember = serde_json::from_str(
            r#"{"userId":"u1","name":"Ada","avatarUrl":"/av/1","isAdmin":false}"#,
        )
        .unwrap();
        assert_eq!(member.avatar_url.as_deref(), Some("/av/1"));
        let member_snake: TeamMember =
            serde_json::from_str(r#"{"user_id":"u2","name":"Bob","avatar_url":"/av/2"}"#).unwrap();
        assert_eq!(member_snake.avatar_url.as_deref(), Some("/av/2"));
        let member_legacy: TeamMember =
            serde_json::from_str(r#"{"userId":"u3","name":"Old"}"#).unwrap();
        assert_eq!(member_legacy.avatar_url, None);
    }

    #[test]
    fn chat_message_sender_avatar_and_attachment_alias_shapes_parse() {
        let msg: ChatMessage = serde_json::from_str(
            r#"{
                "id":"m1","projectId":"p1","senderName":"Ada","senderUserId":"u1",
                "senderAvatarUrl":"/av/u1","content":"doc","senderType":"user"
            }"#,
        )
        .unwrap();
        assert_eq!(msg.sender_name, "Ada");
        assert_eq!(msg.sender_avatar_url.as_deref(), Some("/av/u1"));

        let msg_alias: ChatMessage = serde_json::from_str(
            r#"{
                "id":"m2","projectId":"p1","senderName":"Bob",
                "avatar_url":"/av/bob","content":"alias","senderType":"user",
                "attachments":[
                    {
                        "attachment_id":"a1","fileName":"报告.docx",
                        "mime_type":"application/octet-stream","size":2048,
                        "download_url":"/api/projects/p1/chat/attachments/a1"
                    },
                    {
                        "id":"a2","file_name":"notes","fileSize":12,
                        "mimeType":"application/octet-stream",
                        "downloadUrl":"/api/projects/p1/chat/attachments/a2"
                    }
                ]
            }"#,
        )
        .unwrap();
        assert_eq!(msg_alias.sender_avatar_url.as_deref(), Some("/av/bob"));
        assert_eq!(msg_alias.attachments.len(), 2);
        assert_eq!(msg_alias.attachments[0].id, "a1");
        assert_eq!(msg_alias.attachments[0].filename, "报告.docx");
        assert_eq!(msg_alias.attachments[0].mime_type, "application/octet-stream");
        assert_eq!(msg_alias.attachments[0].size_bytes, 2048);
        assert_eq!(
            msg_alias.attachments[0].url,
            "/api/projects/p1/chat/attachments/a1"
        );
        assert_eq!(msg_alias.attachments[1].filename, "notes");
        assert_eq!(msg_alias.attachments[1].size_bytes, 12);
        assert_eq!(
            msg_alias.attachments[1].url,
            "/api/projects/p1/chat/attachments/a2"
        );

        // Backward compatibility: legacy payload without avatar or new fields.
        let legacy: ChatMessage = serde_json::from_str(
            r#"{"id":"m3","projectId":"p1","senderName":"Old","content":"hi"}"#,
        )
        .unwrap();
        assert_eq!(legacy.sender_avatar_url, None);
        assert!(legacy.attachments.is_empty());
    }

    #[test]
    fn attachment_upload_response_accepts_snake_case_ids_and_attachment_id() {
        let snake: AttachmentUploadResponse =
            serde_json::from_str(r#"{"attachment_ids":["a1","a2"]}"#).unwrap();
        assert_eq!(snake.ids(), vec!["a1", "a2"]);
        let single: AttachmentUploadResponse =
            serde_json::from_str(r#"{"attachment_id":"a3"}"#).unwrap();
        assert_eq!(single.ids(), vec!["a3"]);
        let nested: AttachmentUploadResponse =
            serde_json::from_str(r#"{"attachment":{"id":"a4"}}"#).unwrap();
        assert_eq!(nested.ids(), vec!["a4"]);
    }

    #[test]
    fn parse_gteam_invite_link_accepts_links_and_plain_codes() {
        let (server, code) =
            parse_gteam_invite_link("gteam://join?server=https%3A%2F%2Fteam.example.com&invite=abc123")
                .unwrap();
        assert_eq!(server.as_deref(), Some("https://team.example.com"));
        assert_eq!(code, "abc123");

        // Query parameters are URL-decoded by the URL parser (server with port + path).
        let (server, code) = parse_gteam_invite_link(
            "gteam://join?server=https%3A%2F%2Fteam.example.com%3A8443%2Fgteam&invite=code%2Dxyz",
        )
        .unwrap();
        assert_eq!(server.as_deref(), Some("https://team.example.com:8443/gteam"));
        assert_eq!(code, "code-xyz");

        // Invite link without an explicit server parameter.
        let (server, code) =
            parse_gteam_invite_link("gteam://join?invite=onlycode").unwrap();
        assert_eq!(server, None);
        assert_eq!(code, "onlycode");

        // HTTPS join links share the same query contract.
        let (server, code) = parse_gteam_invite_link(
            "https://app.example.com/join?server=https%3A%2F%2Fapi.example.com&invite=https-code",
        )
        .unwrap();
        assert_eq!(server.as_deref(), Some("https://api.example.com"));
        assert_eq!(code, "https-code");

        // Plain invite code is trimmed.
        assert_eq!(
            parse_gteam_invite_link("  abc123  "),
            Some((None, "abc123".to_string()))
        );

        // Invalid/empty/unsafe inputs are rejected.
        assert_eq!(parse_gteam_invite_link(""), None);
        assert_eq!(parse_gteam_invite_link("   "), None);
        assert_eq!(parse_gteam_invite_link("two words"), None);
        assert_eq!(parse_gteam_invite_link("gteam://join?invite="), None);
        assert_eq!(parse_gteam_invite_link("gteam://join?server=https://x"), None);
        assert_eq!(parse_gteam_invite_link("javascript:alert(1)"), None);
        assert_eq!(parse_gteam_invite_link("data:text/html,<script>"), None);
        assert_eq!(parse_gteam_invite_link("https://example.com/other?invite=x"), None);
    }

    #[test]
    fn team_invite_parses_camel_snake_and_missing_fields() {
        let camel: TeamInvite = serde_json::from_str(
            r#"{
                "id": "inv1", "teamId": "t1", "code": "abc123", "createdBy": "u1",
                "createdByName": "Ada", "teamName": "GTeam", "expiresAt": "2026-02-01T00:00:00.000Z",
                "maxUses": 5, "currentUses": 2, "createdAt": "2026-01-01T00:00:00.000Z",
                "inviteUrl": "gteam://join?server=https%3A%2F%2Fx&invite=abc123",
                "isExpired": false, "isExhausted": false, "isActive": true
            }"#,
        )
        .unwrap();
        assert_eq!(camel.id, "inv1");
        assert_eq!(camel.team_id, "t1");
        assert_eq!(camel.code, "abc123");
        assert_eq!(camel.created_by, "u1");
        assert_eq!(camel.created_by_name, "Ada");
        assert_eq!(camel.team_name, "GTeam");
        assert_eq!(camel.max_uses, Some(5));
        assert_eq!(camel.current_uses, 2);
        assert_eq!(camel.expires_at.as_deref(), Some("2026-02-01T00:00:00.000Z"));
        assert_eq!(camel.invite_url, "gteam://join?server=https%3A%2F%2Fx&invite=abc123");
        assert!(!camel.is_expired);
        assert!(!camel.is_exhausted);
        assert!(camel.is_active);
        assert!(camel.is_usable());

        let snake: TeamInvite = serde_json::from_str(
            r#"{
                "id": "inv2", "team_id": "t2", "code": "s2", "created_by": "u2",
                "created_by_name": "Bob", "team_name": "Team", "expires_at": null,
                "max_uses": null, "current_uses": null, "created_at": null,
                "invite_url": "gteam://join?invite=s2",
                "is_expired": true, "is_exhausted": false, "is_active": true
            }"#,
        )
        .unwrap();
        assert_eq!(snake.team_id, "t2");
        assert_eq!(snake.created_by_name, "Bob");
        assert!(snake.is_expired);
        assert!(!snake.is_usable());
        assert!(!snake.code.is_empty());
    }

    #[test]
    fn join_invite_response_parses_envelope_data() {
        let env: ApiEnvelope<JoinInviteResponse> = serde_json::from_str(
            r#"{
                "success": true,
                "data": {
                    "user": { "id": "u1", "email": "a@b.c", "name": "Ada" },
                    "token": "tok",
                    "teamId": "t1",
                    "teamName": "GTeam",
                    "isAdmin": false
                }
            }"#,
        )
        .unwrap();
        let joined = env.data.unwrap();
        assert_eq!(joined.user.name, "Ada");
        assert_eq!(joined.token, "tok");
        assert_eq!(joined.team_id, "t1");
        assert_eq!(joined.team_name, "GTeam");
        assert!(!joined.is_admin);
    }

    #[test]
    fn project_document_without_content_is_treated_as_unloaded() {
        let doc: ProjectDocument = serde_json::from_str(
            r#"{"id":"d1","projectId":"p1","title":"notes","kind":"text"}"#,
        )
        .unwrap();
        assert_eq!(doc.content, "");
        assert!(!doc.is_file());
        let file: ProjectDocument = serde_json::from_str(
            r#"{"id":"d2","projectId":"p1","title":"a.pdf","kind":"file","content":null}"#,
        )
        .unwrap();
        assert_eq!(file.content, "");
        assert!(file.is_file());
    }

    #[test]
    fn user_parses_team_roles_and_defaults_missing_teams() {
        let raw = r#"{
            "id": "u1", "email": "ada@example.com", "name": "Ada",
            "teams": [
                {
                    "teamId": "t1", "teamName": "GTeam", "role": "管理员", "isAdmin": true
                },
                {
                    "teamId": "t2"
                }
            ]
        }"#;
        let user: User = serde_json::from_str(raw).unwrap();
        assert_eq!(user.teams.len(), 2);
        assert_eq!(user.teams[0].team_id, "t1");
        assert_eq!(user.teams[0].team_name, "GTeam");
        assert_eq!(user.teams[0].role, "管理员");
        assert!(user.teams[0].is_admin);
        assert_eq!(user.teams[1].team_id, "t2");
        assert_eq!(user.teams[1].team_name, "");
        assert!(!user.teams[1].is_admin);

        let legacy: User = serde_json::from_str(r#"{"id":"u2","name":"Old"}"#).unwrap();
        assert!(legacy.teams.is_empty());
        assert_eq!(UserTeamRole::default(), UserTeamRole::default());
        let serialized = serde_json::to_value(&user).unwrap();
        assert_eq!(serialized["teams"][0]["teamId"], "t1");
        assert_eq!(serialized["teams"][0]["isAdmin"], true);
    }
}
