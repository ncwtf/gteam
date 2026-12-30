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
pub const WS_CHAT_REACTION_UPDATED: &str = "chat:reaction_updated";
pub const WS_CHAT_TYPING_UPDATED: &str = "chat:typing_updated";
pub const WS_CHAT_TYPING_START: &str = "chat:typing_start";
pub const WS_CHAT_TYPING_STOP: &str = "chat:typing_stop";
pub const WS_AGENT_SEAT_PRESENCE: &str = "agent_seat:presence";
pub const WS_PROJECT_CREATED: &str = "project:created";
pub const WS_PROJECT_UPDATED: &str = "project:updated";
pub const WS_PROJECT_DELETED: &str = "project:deleted";
pub const WS_FOLDER_CREATED: &str = "folder:created";
pub const WS_FOLDER_UPDATED: &str = "folder:updated";
pub const WS_FOLDER_DELETED: &str = "folder:deleted";
pub const WS_DOCUMENT_CREATED: &str = "document:created";
pub const WS_DOCUMENT_UPDATED: &str = "document:updated";
pub const WS_DOCUMENT_DELETED: &str = "document:deleted";
pub const WS_USER_UPDATED: &str = "user:updated";
/// Dot-separated alias some servers may emit.
pub const WS_USER_UPDATED_DOT: &str = "user.updated";
pub const WS_USER_LEFT: &str = "user:left";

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
    #[serde(default, alias = "accent_color")]
    pub accent_color: Option<String>,
    #[serde(default)]
    pub linked_project_ids: Vec<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub archived_at: Option<String>,
    /// Creator of the project (v0.6.6+ servers). Optional for older servers.
    #[serde(default, alias = "owner_id")]
    pub owner_id: Option<String>,
}

impl Project {
    /// Returns `true` when this project has been archived on the server.
    pub fn is_archived(&self) -> bool {
        self.archived_at
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
    }
}

/// Payload of a `project:deleted` WebSocket event.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDeletedPayload {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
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
    #[serde(default, alias = "sender_user_id")]
    pub sender_user_id: Option<String>,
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
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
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
    /// Creator of the folder (v0.6.6+ servers). Optional for older servers.
    ///
    /// Deserialized by hand (see below): v0.6.6 servers emit BOTH `ownerId` and
    /// `createdBy` on every folder, and mapping both onto one field through serde
    /// aliases fails with `duplicate field`. `ownerId`/`owner_id` wins when present
    /// and non-empty; otherwise `createdBy`/`created_by` is used.
    #[serde(default)]
    pub owner_id: Option<String>,
}

/// Wire shape of [`ProjectFolder`] that keeps `ownerId` and `createdBy` as separate
/// fields so a payload carrying both never trips serde's duplicate-field check.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectFolderWire {
    #[serde(default, deserialize_with = "null_to_default")]
    id: String,
    #[serde(default, alias = "project_id", deserialize_with = "null_to_default")]
    project_id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    name: String,
    #[serde(default, alias = "parent_type")]
    parent_type: Option<String>,
    #[serde(default, alias = "parent_id")]
    parent_id: Option<String>,
    #[serde(default)]
    stage: Option<String>,
    #[serde(default, alias = "owner_id")]
    owner_id: Option<String>,
    #[serde(default, alias = "created_by")]
    created_by: Option<String>,
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.trim().is_empty())
}

impl<'de> Deserialize<'de> for ProjectFolder {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = ProjectFolderWire::deserialize(deserializer)?;
        let owner_id = non_empty(wire.owner_id).or_else(|| non_empty(wire.created_by));
        Ok(ProjectFolder {
            id: wire.id,
            project_id: wire.project_id,
            name: wire.name,
            parent_type: wire.parent_type,
            parent_id: wire.parent_id,
            stage: wire.stage,
            owner_id,
        })
    }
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
    #[serde(default, alias = "project_accent_color")]
    pub project_accent_color: Option<String>,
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
    /// Downloadable files attached to the release (filled from GitHub assets).
    #[serde(default)]
    pub assets: Vec<crate::update::ReleaseAsset>,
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

/// A single emoji reaction attached to a chat message.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageReaction {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub message_id: String,
    #[serde(default)]
    pub emoji: String,
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub actor_type: String,
    #[serde(default)]
    pub actor_user_id: Option<String>,
    #[serde(default)]
    pub actor_seat_id: Option<String>,
    #[serde(default)]
    pub actor_name: String,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
}

/// A chat topic (`GET /api/projects/:projectId/chat/topics` and message topics).
///
/// Deserializes from either the server's object shape (`{ id, projectId, name, ... }`) or a
/// bare string topic name.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatTopic {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub message_count: Option<u64>,
    #[serde(default)]
    pub last_used_at: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatTopicObject {
    #[serde(default, deserialize_with = "null_to_default")]
    id: String,
    #[serde(default, alias = "project_id", deserialize_with = "null_to_default")]
    project_id: String,
    #[serde(
        default,
        alias = "topic",
        alias = "label",
        deserialize_with = "null_to_default"
    )]
    name: String,
    #[serde(default, alias = "message_count")]
    message_count: Option<u64>,
    #[serde(default, alias = "last_used_at")]
    last_used_at: Option<String>,
    #[serde(default, alias = "created_at")]
    created_at: Option<String>,
}

impl ChatTopicObject {
    fn into_topic(self) -> ChatTopic {
        ChatTopic {
            id: self.id,
            project_id: self.project_id,
            name: self.name.trim().to_string(),
            message_count: self.message_count,
            last_used_at: self.last_used_at,
            created_at: self.created_at,
        }
    }
}

impl<'de> Deserialize<'de> for ChatTopic {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        Ok(match value {
            Value::String(name) => ChatTopic {
                name: name.trim().to_string(),
                ..ChatTopic::default()
            },
            Value::Object(_) => serde_json::from_value::<ChatTopicObject>(value)
                .map(ChatTopicObject::into_topic)
                .unwrap_or_default(),
            _ => ChatTopic::default(),
        })
    }
}

/// Parses a topic list payload from an array of objects/strings or a `{ topics/items/data }`
/// container.
#[allow(dead_code)]
pub fn parse_chat_topics_value(val: &Value) -> Vec<ChatTopic> {
    fn container_items(candidate: &Value) -> Option<&Vec<Value>> {
        match candidate {
            Value::Array(items) => Some(items),
            Value::Object(inner) => inner
                .get("topics")
                .and_then(Value::as_array)
                .or_else(|| inner.get("items").and_then(Value::as_array)),
            _ => None,
        }
    }
    let items: Option<&Vec<Value>> = match val {
        Value::Array(items) => Some(items),
        Value::Object(map) => map
            .get("topics")
            .and_then(Value::as_array)
            .or_else(|| map.get("items").and_then(Value::as_array))
            .or_else(|| map.get("data").and_then(container_items)),
        _ => None,
    };
    let Some(items) = items else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| match item {
            Value::String(name) => {
                let name = name.trim();
                if name.is_empty() {
                    None
                } else {
                    Some(ChatTopic {
                        name: name.to_string(),
                        ..ChatTopic::default()
                    })
                }
            }
            Value::Object(_) => {
                let topic = serde_json::from_value::<ChatTopicObject>(item.clone())
                    .map(ChatTopicObject::into_topic)
                    .ok()?;
                if topic.name.is_empty() {
                    None
                } else {
                    Some(topic)
                }
            }
            _ => None,
        })
        .collect()
}

/// A personal-bot (AI assistant) task exposed by `/api/me/bot-tasks` and the project
/// `runner-tasks` claim/complete/decision endpoints.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalBotTask {
    #[serde(default, deserialize_with = "null_to_default")]
    pub id: String,
    #[serde(
        default,
        alias = "task_id",
        deserialize_with = "null_to_default"
    )]
    pub task_id: String,
    #[serde(
        default,
        alias = "project_id",
        deserialize_with = "null_to_default"
    )]
    pub project_id: String,
    #[serde(default, alias = "project_name")]
    pub project_name: Option<String>,
    #[serde(default, alias = "project_accent_color")]
    pub project_accent_color: Option<String>,
    #[serde(default, alias = "team_id", deserialize_with = "null_to_default")]
    pub team_id: String,
    #[serde(default, alias = "seat_id", deserialize_with = "null_to_default")]
    pub seat_id: String,
    #[serde(
        default,
        alias = "seatName",
        alias = "seat_name",
        alias = "seat_display_name"
    )]
    pub seat_display_name: Option<String>,
    #[serde(default, alias = "seat_handle")]
    pub seat_handle: Option<String>,
    #[serde(
        default,
        alias = "owner_user_id",
        deserialize_with = "null_to_default"
    )]
    pub owner_user_id: String,
    #[serde(
        default,
        alias = "messageId",
        alias = "trigger_message_id",
        deserialize_with = "null_to_default"
    )]
    pub trigger_message_id: String,
    #[serde(
        default,
        alias = "sourceExcerpt",
        alias = "source_excerpt",
        alias = "prompt",
        alias = "content",
        alias = "trigger_content"
    )]
    pub trigger_content: Option<String>,
    #[serde(default, alias = "trigger_sender_name")]
    pub trigger_sender_name: Option<String>,
    #[serde(
        default,
        alias = "topics",
        alias = "trigger_topics",
        deserialize_with = "null_to_default"
    )]
    pub trigger_topics: Vec<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    pub status: String,
    #[serde(
        default,
        alias = "decision_status",
        deserialize_with = "null_to_default"
    )]
    pub decision_status: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default, alias = "result_markdown")]
    pub result_markdown: Option<String>,
    #[serde(default, alias = "result_doc_id")]
    pub result_doc_id: Option<String>,
    #[serde(default, alias = "claimed_by")]
    pub claimed_by: Option<String>,
    #[serde(default, alias = "claimed_at")]
    pub claimed_at: Option<String>,
    #[serde(default, alias = "created_at")]
    pub created_at: Option<String>,
    #[serde(default, alias = "updated_at")]
    pub updated_at: Option<String>,
    #[serde(default, alias = "completed_at")]
    pub completed_at: Option<String>,
}

fn normalize_personal_bot_task(task: &mut PersonalBotTask) {
    if task.task_id.trim().is_empty() && !task.id.trim().is_empty() {
        task.task_id = task.id.clone();
    }
    if task.id.trim().is_empty() && !task.task_id.trim().is_empty() {
        task.id = task.task_id.clone();
    }
}

/// Parses a personal-bot task list from a direct array or a `{ tasks/items/data }` container.
#[allow(dead_code)]
pub fn parse_personal_bot_tasks_value(val: &Value) -> Vec<PersonalBotTask> {
    fn find_items(value: &Value) -> Option<&Vec<Value>> {
        match value {
            Value::Array(items) => Some(items),
            Value::Object(map) => {
                for key in ["tasks", "items", "data"] {
                    if let Some(found) = map.get(key) {
                        match found {
                            Value::Array(items) => return Some(items),
                            Value::Object(_) => {
                                if let Some(items) = find_items(found) {
                                    return Some(items);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                None
            }
            _ => None,
        }
    }

    let Some(items) = find_items(val) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let mut task: PersonalBotTask = serde_json::from_value(item.clone()).ok()?;
            normalize_personal_bot_task(&mut task);
            Some(task)
        })
        .collect()
}

/// `data` of `POST /api/projects/:projectId/runner-tasks/:taskId/decision`.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotTaskDecisionResult {
    #[serde(default)]
    pub task: Option<PersonalBotTask>,
    #[serde(
        default,
        alias = "published_message",
        alias = "message"
    )]
    pub published_message: Option<ChatMessage>,
}

/// Payload of the server's `chat:reaction_updated` WebSocket event.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatReactionUpdatedPayload {
    #[serde(default, alias = "project_id")]
    pub project_id: String,
    #[serde(default, alias = "message_id")]
    pub message_id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub reactions: Vec<ChatMessageReaction>,
}

/// Extracts `#topic` tags from chat message text.
///
/// Topic names contain CJK/alphanumeric characters plus `_`, `-` and `.`, and are 1..=40
/// characters long. Fenced code blocks, inline code spans, URL fragments and CSS hex colors
/// are ignored. Results are deduplicated case-insensitively while preserving first-seen order.
#[allow(dead_code)]
pub fn extract_chat_topics(text: &str) -> Vec<String> {
    fn is_topic_char(ch: char) -> bool {
        ch.is_alphanumeric() || matches!(ch, '_' | '-' | '.')
    }

    fn is_boundary(prev: char) -> bool {
        prev.is_whitespace()
            || matches!(
                prev,
                '(' | '（'
                    | '['
                    | '【'
                    | '{'
                    | '「'
                    | '『'
                    | '《'
                    | '〈'
                    | '，'
                    | ','
                    | '。'
                    | '：'
                    | '、'
                    | '!'
                    | '！'
                    | '？'
                    | '；'
                    | ';'
                    | '“'
                    | '"'
                    | '\''
            )
    }

    fn is_hex_color(topic: &str) -> bool {
        let len = topic.chars().count();
        matches!(len, 3 | 4 | 6 | 8) && topic.chars().all(|ch| ch.is_ascii_hexdigit())
    }

    let mut topics: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut in_fence = false;

    for line in text.split('\n') {
        let trimmed_start = line.trim_start();
        if trimmed_start.starts_with("```") || trimmed_start.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            if chars[i] == '`' {
                // Skip an inline code span delimited by a matching run of backticks.
                let run = chars[i..].iter().take_while(|ch| **ch == '`').count();
                let mut search = i + run;
                let mut closing: Option<usize> = None;
                while search < chars.len() {
                    if chars[search] == '`' {
                        let close_run = chars[search..]
                            .iter()
                            .take_while(|ch| **ch == '`')
                            .count();
                        if close_run == run {
                            closing = Some(search + close_run);
                            break;
                        }
                        search += close_run;
                    } else {
                        search += 1;
                    }
                }
                match closing {
                    Some(next) => i = next,
                    None => i += run,
                }
                continue;
            }
            if chars[i] != '#' {
                i += 1;
                continue;
            }
            let boundary_ok = i == 0 || is_boundary(chars[i - 1]);
            if !boundary_ok {
                i += 1;
                continue;
            }
            let mut end = i + 1;
            while end < chars.len() && is_topic_char(chars[end]) {
                end += 1;
            }
            let len = end - (i + 1);
            if len == 0 || len > 40 {
                i = if end > i + 1 { end } else { i + 1 };
                continue;
            }
            let topic: String = chars[i + 1..end].iter().collect();
            if !is_hex_color(&topic) {
                let key = topic.to_lowercase();
                if seen.insert(key) {
                    topics.push(topic);
                }
            }
            i = end;
        }
    }
    topics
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
    #[serde(default, deserialize_with = "null_to_default")]
    #[allow(dead_code)]
    pub reactions: Vec<ChatMessageReaction>,
    #[serde(default, deserialize_with = "null_to_default")]
    #[allow(dead_code)]
    pub topics: Vec<String>,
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

/// An active human or AI/Agent actor currently replying in a project chat.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatTypingActor {
    #[serde(default)]
    pub actor_key: String,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub is_agent: bool,
    #[serde(default)]
    pub agent_seat_id: Option<String>,
    #[serde(default)]
    pub status_text: Option<String>,
    #[serde(default)]
    pub reply_to_message_id: Option<String>,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub expires_at: String,
}

/// Payload of the server's `chat:typing_updated` WebSocket event.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatTypingUpdatePayload {
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub actors: Vec<ChatTypingActor>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagesData {
    #[serde(default)]
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default)]
    pub typing_actors: Vec<ChatTypingActor>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSeat {
    #[serde(default, alias = "receives_unaddressed")]
    pub receives_unaddressed: bool,
    #[serde(default, alias = "avatar_url")]
    pub avatar_url: Option<String>,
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
    #[serde(default, alias = "owner_avatar_url")]
    pub owner_avatar_url: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub is_personal_bot: bool,
    #[serde(default)]
    #[allow(dead_code)]
    pub handle: String,
    #[serde(default = "default_bot_identity_mode", alias = "display_identity_mode")]
    pub display_identity_mode: String,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

fn default_bot_identity_mode() -> String {
    "bot".to_string()
}

impl AgentSeat {
    pub fn display_avatar(&self) -> Option<&str> {
        if self.uses_bound_account_identity() {
            self.owner_avatar_url.as_deref()
        } else {
            self.avatar_url.as_deref()
        }
    }

    pub fn uses_bound_account_identity(&self) -> bool {
        self.is_personal_bot && self.display_identity_mode.trim().eq_ignore_ascii_case("account")
    }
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub topics: Vec<String>,
}

/// A server-to-client WebSocket envelope.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
pub struct WsServerEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(default, alias = "teamId")]
    pub team_id: Option<String>,
    #[serde(default, alias = "projectId")]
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
/// Client-to-server WebSocket: declare that the current user is actively typing/replying.
pub fn chat_typing_start_message(project_id: &str, reply_to_message_id: Option<&str>) -> String {
    let mut obj = serde_json::json!({
        "type": WS_CHAT_TYPING_START,
        "projectId": project_id,
    });
    if let Some(reply_id) = reply_to_message_id
        && !reply_id.trim().is_empty()
    {
        obj["replyToMessageId"] = serde_json::Value::String(reply_id.to_string());
    }
    obj.to_string()
}

/// Client-to-server WebSocket: clear the current user's typing/replying indicator.
pub fn chat_typing_stop_message(project_id: &str) -> String {
    serde_json::json!({
        "type": WS_CHAT_TYPING_STOP,
        "projectId": project_id,
    })
    .to_string()
}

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

/// The signed-in user's personal Bot summary returned by GET /api/me/bot-webhooks.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalBotSummary {
    #[serde(default, deserialize_with = "null_to_default")]
    pub handle: String,
    #[serde(default, alias = "display_name", deserialize_with = "null_to_default")]
    pub display_name: String,
    #[serde(default = "default_bot_identity_mode", alias = "display_identity_mode", deserialize_with = "null_to_default")]
    pub display_identity_mode: String,
    #[serde(default, alias = "owner_user_id", deserialize_with = "null_to_default")]
    pub owner_user_id: String,
    #[serde(default, alias = "owner_name", deserialize_with = "null_to_default")]
    pub owner_name: String,
    #[serde(default, alias = "owner_avatar_url")]
    pub owner_avatar_url: Option<String>,
}

impl PersonalBotSummary {
    pub fn uses_bound_account_identity(&self) -> bool {
        self.display_identity_mode.trim().eq_ignore_ascii_case("account")
    }
}

/// A project option a personal Bot Webhook rule can be scoped to.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWebhookProjectOption {
    #[serde(default, deserialize_with = "null_to_default")]
    pub id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub name: String,
}

/// One outgoing Webhook rule bound to the signed-in user's personal Bot
/// (public view: the secret is never echoed, only hasSecret + secretMask).
#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWebhook {
    #[serde(default, deserialize_with = "null_to_default")]
    pub id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub name: String,
    #[serde(default, alias = "target_type", deserialize_with = "null_to_default")]
    pub target_type: String,
    #[serde(default, alias = "target_bot_handle")]
    pub target_bot_handle: Option<String>,
    #[serde(default, alias = "project_id")]
    pub project_id: Option<String>,
    #[serde(default, alias = "project_name")]
    pub project_name: Option<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    pub url: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub events: Vec<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, alias = "has_secret")]
    pub has_secret: bool,
    #[serde(default, alias = "secret_mask")]
    pub secret_mask: Option<String>,
    #[serde(default, alias = "last_delivered_at")]
    pub last_delivered_at: Option<String>,
    #[serde(default, alias = "last_status_code")]
    pub last_status_code: Option<i64>,
    #[serde(default, alias = "last_latency_ms")]
    pub last_latency_ms: Option<i64>,
    #[serde(default, alias = "last_error")]
    pub last_error: Option<String>,
}

/// Payload of GET /api/me/bot-webhooks.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWebhooksData {
    #[serde(default, alias = "personal_bot")]
    pub personal_bot: PersonalBotSummary,
    #[serde(default, deserialize_with = "null_to_default")]
    pub webhooks: Vec<BotWebhook>,
    #[serde(default, deserialize_with = "null_to_default")]
    pub projects: Vec<BotWebhookProjectOption>,
}

/// Result of POST /api/me/bot-webhooks/:webhookId/test.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWebhookTestResult {
    #[serde(default)]
    pub ok: bool,
    #[serde(default, alias = "status_code")]
    pub status_code: Option<i64>,
    #[serde(default, alias = "latency_ms", deserialize_with = "null_to_default")]
    pub latency_ms: i64,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default, alias = "delivered_at")]
    pub delivered_at: Option<String>,
    #[serde(default, deserialize_with = "null_to_default")]
    pub attempts: i64,
}

/// Result of DELETE /api/me/bot-webhooks/:webhookId.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct BotWebhookDeleted {
    #[serde(default, deserialize_with = "null_to_default")]
    pub id: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
    fn default_bot_requires_explicit_opt_in() {
        for json in [r#"{"receivesUnaddressed":true}"#, r#"{"receives_unaddressed":true}"#] {
            let seat: AgentSeat = serde_json::from_str(json).unwrap();
            assert!(seat.receives_unaddressed);
        }
        let legacy: AgentSeat = serde_json::from_str(r#"{"id":"s3"}"#).unwrap();
        assert!(!legacy.receives_unaddressed);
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

    #[test]
    fn agent_seat_parses_personal_bot_and_handle_fields() {
        let seat: AgentSeat = serde_json::from_str(
            r#"{
                "id": "s1", "projectId": "p1", "displayName": "小助手",
                "isPersonalBot": true, "handle": "assistant"
            }"#,
        )
        .unwrap();
        assert!(seat.is_personal_bot);
        assert_eq!(seat.handle, "assistant");

        let legacy: AgentSeat = serde_json::from_str(r#"{"id":"s2"}"#).unwrap();
        assert!(!legacy.is_personal_bot);
        assert!(legacy.handle.is_empty());
    }

    #[test]
    fn chat_message_reaction_and_ws_event_deserialize() {
        let reaction: ChatMessageReaction = serde_json::from_str(
            r#"{
                "id": "r1", "messageId": "m1", "emoji": "👍", "code": "+1",
                "label": "赞", "actorType": "agent", "actorSeatId": "s1",
                "actorName": "小助手", "taskId": "t1", "createdAt": "2026-01-01T00:00:00Z"
            }"#,
        )
        .unwrap();
        assert_eq!(reaction.message_id, "m1");
        assert_eq!(reaction.emoji, "👍");
        assert_eq!(reaction.code, "+1");
        assert_eq!(reaction.actor_type, "agent");
        assert_eq!(reaction.actor_seat_id.as_deref(), Some("s1"));
        assert_eq!(reaction.actor_user_id, None);

        let message: ChatMessage = serde_json::from_str(
            r##"{
                "id": "m1", "projectId": "p1", "content": "#发版清单",
                "topics": ["发版清单"],
                "reactions": [
                    { "id": "r1", "messageId": "m1", "emoji": "👍", "code": "+1", "label": "赞" }
                ]
            }"##,
        )
        .unwrap();
        assert_eq!(message.topics, vec!["发版清单"]);
        assert_eq!(message.reactions.len(), 1);
        assert_eq!(message.reactions[0].code, "+1");

        let event: WsServerEvent = serde_json::from_str(
            r#"{
                "type": "chat:reaction_updated",
                "projectId": "p1",
                "payload": {
                    "projectId": "p1",
                    "messageId": "m1",
                    "reactions": [
                        { "id": "r2", "messageId": "m1", "emoji": "🎉", "code": "tada", "label": "庆祝", "actorType": "user", "actorUserId": "u1", "actorName": "Ada" }
                    ]
                }
            }"#,
        )
        .unwrap();
        assert_eq!(event.event_type, WS_CHAT_REACTION_UPDATED);
        let payload: ChatReactionUpdatedPayload = event.payload_as().unwrap();
        assert_eq!(payload.project_id, "p1");
        assert_eq!(payload.message_id, "m1");
        assert_eq!(payload.reactions.len(), 1);
        assert_eq!(payload.reactions[0].emoji, "🎉");
        assert_eq!(payload.reactions[0].actor_user_id.as_deref(), Some("u1"));
    }

    #[test]
    fn chat_topic_parses_object_and_plain_string_shapes() {
        let object: ChatTopic = serde_json::from_str(
            r#"{
                "id": "tp1", "projectId": "p1", "name": "发版清单",
                "messageCount": 12, "lastUsedAt": "2026-01-02T00:00:00Z",
                "createdAt": "2026-01-01T00:00:00Z"
            }"#,
        )
        .unwrap();
        assert_eq!(object.id, "tp1");
        assert_eq!(object.project_id, "p1");
        assert_eq!(object.name, "发版清单");
        assert_eq!(object.message_count, Some(12));
        assert_eq!(object.last_used_at.as_deref(), Some("2026-01-02T00:00:00Z"));

        let plain: ChatTopic = serde_json::from_str(r##""#接口对齐""##).unwrap();
        assert_eq!(plain.name, "#接口对齐");
        assert!(plain.id.is_empty());

        let topics = parse_chat_topics_value(&json!([
            { "id": "tp1", "projectId": "p1", "name": "发版清单" },
            "#接口对齐",
            { "id": "tp3", "name": "" }
        ]));
        assert_eq!(topics.len(), 2);
        assert_eq!(topics[0].name, "发版清单");
        assert_eq!(topics[1].name, "#接口对齐");

        let wrapped = parse_chat_topics_value(&json!({
            "topics": [ { "name": "alpha" }, "beta" ]
        }));
        assert_eq!(
            wrapped.iter().map(|topic| topic.name.as_str()).collect::<Vec<_>>(),
            vec!["alpha", "beta"]
        );
        let items = parse_chat_topics_value(&json!({ "items": ["gamma"] }));
        assert_eq!(items[0].name, "gamma");
        let data = parse_chat_topics_value(&json!({ "data": [ { "id": "t4", "name": "delta" } ] }));
        assert_eq!(data[0].id, "t4");
        assert_eq!(data[0].name, "delta");
        assert!(parse_chat_topics_value(&json!(null)).is_empty());
    }

    #[test]
    fn personal_bot_task_parses_full_and_default_shapes() {
        let full: PersonalBotTask = serde_json::from_str(
            r##"{
                "id": "task-1", "taskId": "task-1", "projectId": "p1",
                "projectName": "GTeam", "teamId": "t1", "seatId": "s1",
                "seatDisplayName": "小助手", "seatHandle": "assistant",
                "ownerUserId": "u1", "triggerMessageId": "m1",
                "triggerContent": "帮我整理发版说明", "triggerSenderName": "Ada",
                "triggerTopics": ["发版清单"], "status": "pending",
                "decisionStatus": "none", "summary": "摘要",
                "resultMarkdown": "# 结果", "resultDocId": "d1",
                "claimedBy": "terminal-1", "claimedAt": "2026-01-01T00:00:01Z",
                "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:02Z",
                "completedAt": "2026-01-01T00:00:03Z"
            }"##,
        )
        .unwrap();
        assert_eq!(full.id, "task-1");
        assert_eq!(full.project_name.as_deref(), Some("GTeam"));
        assert_eq!(full.seat_display_name.as_deref(), Some("小助手"));
        assert_eq!(full.seat_handle.as_deref(), Some("assistant"));
        assert_eq!(full.trigger_message_id, "m1");
        assert_eq!(full.trigger_content.as_deref(), Some("帮我整理发版说明"));
        assert_eq!(full.trigger_topics, vec!["发版清单"]);
        assert_eq!(full.decision_status, "none");
        assert_eq!(full.result_doc_id.as_deref(), Some("d1"));
        assert_eq!(full.claimed_by.as_deref(), Some("terminal-1"));
        assert_eq!(full.completed_at.as_deref(), Some("2026-01-01T00:00:03Z"));

        let defaults: PersonalBotTask = serde_json::from_str(r#"{"taskId":"only-task"}"#).unwrap();
        assert!(defaults.id.is_empty());
        assert!(defaults.status.is_empty());
        assert!(defaults.trigger_topics.is_empty());
        assert_eq!(defaults.project_name, None);

        let aliases: PersonalBotTask = serde_json::from_str(
            r#"{
                "task_id": "t-alias", "project_id": "p2", "seatName": "别名助手",
                "messageId": "m2", "sourceExcerpt": "别名内容", "topics": ["话题"],
                "decisionStatus": "approved"
            }"#,
        )
        .unwrap();
        assert_eq!(aliases.task_id, "t-alias");
        assert_eq!(aliases.project_id, "p2");
        assert_eq!(aliases.seat_display_name.as_deref(), Some("别名助手"));
        assert_eq!(aliases.trigger_message_id, "m2");
        assert_eq!(aliases.trigger_content.as_deref(), Some("别名内容"));
        assert_eq!(aliases.trigger_topics, vec!["话题"]);
        assert_eq!(aliases.decision_status, "approved");

        let empty: PersonalBotTask = serde_json::from_str(r#"{}"#).unwrap();
        assert_eq!(empty, PersonalBotTask::default());
    }

    #[test]
    fn parse_personal_bot_tasks_value_accepts_array_and_wrapped_shapes() {
        let direct = parse_personal_bot_tasks_value(&json!([
            { "id": "t1", "status": "pending" },
            { "taskId": "t2", "status": "claimed" }
        ]));
        assert_eq!(direct.len(), 2);
        assert_eq!(direct[0].id, "t1");
        assert_eq!(direct[0].task_id, "t1");
        assert_eq!(direct[1].id, "t2");
        assert_eq!(direct[1].status, "claimed");

        let tasks = parse_personal_bot_tasks_value(&json!({
            "tasks": [ { "id": "t3", "triggerTopics": ["a"] } ]
        }));
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].trigger_topics, vec!["a"]);

        let items = parse_personal_bot_tasks_value(&json!({
            "items": [ { "id": "t4" } ]
        }));
        assert_eq!(items[0].id, "t4");

        let data = parse_personal_bot_tasks_value(&json!({
            "data": [ { "id": "t5" } ]
        }));
        assert_eq!(data[0].id, "t5");

        let nested = parse_personal_bot_tasks_value(&json!({
            "data": { "tasks": [ { "id": "t6" } ] }
        }));
        assert_eq!(nested[0].id, "t6");

        assert!(parse_personal_bot_tasks_value(&json!({})).is_empty());
    }

    #[test]
    fn extract_chat_topics_handles_cjk_english_version_and_dedupe() {
        let topics = extract_chat_topics("今天讨论 #发版清单 和 #接口对齐，版本 #v0.6.2-beta。");
        assert_eq!(topics, vec!["发版清单", "接口对齐", "v0.6.2-beta"]);

        let deduped = extract_chat_topics("#Release #release text #RELEASE and #Other");
        assert_eq!(deduped, vec!["Release", "Other"]);

        let punctuated = extract_chat_topics("(#alpha) （#中文话题）、#beta，done");
        assert_eq!(punctuated, vec!["alpha", "中文话题", "beta"]);

        let at_start = extract_chat_topics("#首行话题");
        assert_eq!(at_start, vec!["首行话题"]);

        let markdown_headings = extract_chat_topics("# 标题\n## 二级标题\n正文 #tag");
        assert_eq!(markdown_headings, vec!["tag"]);

        let too_long = extract_chat_topics(&format!("#{}", "a".repeat(41)));
        assert!(too_long.is_empty());
        let at_limit = extract_chat_topics(&format!("#{}", "a".repeat(40)));
        assert_eq!(at_limit.len(), 1);
        assert_eq!(at_limit[0].chars().count(), 40);
    }

    #[test]
    fn extract_chat_topics_excludes_code_urls_and_hex_colors() {
        let fenced = "前置 #real\n```rust\n// #in_fence\n#also_fenced\n```\n后置 #after";
        assert_eq!(extract_chat_topics(fenced), vec!["real", "after"]);

        let inline = "看 `#not_a_tag` 和 ``#also_not`` 但 #visible 保留";
        assert_eq!(extract_chat_topics(inline), vec!["visible"]);

        let urls = "https://example.com/page#anchor http://x.com/#frag https://x.com?a=1#q foo#bar ?q=#eq #ok";
        assert_eq!(extract_chat_topics(urls), vec!["ok"]);

        let colors = "颜色 #fff #123456 #aabbccdd #abcd #FFFF 不是 #color";
        assert_eq!(extract_chat_topics(colors), vec!["color"]);

        let empty = "no tags here # ### # ";
        assert!(extract_chat_topics(empty).is_empty());
    }

    #[test]
    fn send_message_request_serializes_topics_only_when_present() {
        let without_topics = SendMessageRequest {
            content: "hello".into(),
            message_kind: "chat".into(),
            reply_to_message_id: None,
            as_agent_seat_id: None,
            runner_task_id: None,
            mentions: vec![],
            attachment_ids: vec![],
            topics: vec![],
        };
        let value = serde_json::to_value(&without_topics).unwrap();
        assert!(value.get("topics").is_none());

        let with_topics = SendMessageRequest {
            topics: vec!["发版清单".into()],
            ..without_topics
        };
        let value = serde_json::to_value(&with_topics).unwrap();
        assert_eq!(value["topics"][0], "发版清单");
    }

    #[test]
    fn project_is_archived_and_ws_deleted_payload_deserialize() {
        let mut project = Project {
            id: "p1".into(),
            team_id: "t1".into(),
            name: "测试项目".into(),
            ..Project::default()
        };
        assert!(!project.is_archived());
        project.archived_at = Some("2026-12-25T10:00:00Z".into());
        assert!(project.is_archived());

        let event: WsServerEvent = serde_json::from_value(serde_json::json!({
            "type": WS_PROJECT_DELETED,
            "projectId": "p1",
            "payload": { "id": "p1", "name": "测试项目" }
        }))
        .expect("parse ws project:deleted");
        assert_eq!(event.event_type, "project:deleted");
        let payload: ProjectDeletedPayload = event.payload_as().expect("decode payload");
        assert_eq!(payload.id, "p1");
        assert_eq!(payload.name.as_deref(), Some("测试项目"));
    }

    #[test]
    fn project_folder_accepts_both_owner_id_and_created_by() {
        // v0.6.6 servers emit both `ownerId` and `createdBy` on every folder.
        let folder: ProjectFolder = serde_json::from_value(json!({
            "id": "f1", "projectId": "p1", "name": "全局",
            "createdBy": "creator", "ownerId": "owner"
        }))
        .expect("both ownerId and createdBy must parse");
        assert_eq!(folder.owner_id.as_deref(), Some("owner"));

        // snake_case spellings of both keys together.
        let snake: ProjectFolder = serde_json::from_value(json!({
            "id": "f1", "project_id": "p1", "name": "全局",
            "created_by": "creator", "owner_id": "owner"
        }))
        .expect("both owner_id and created_by must parse");
        assert_eq!(snake.owner_id.as_deref(), Some("owner"));

        // Mixed spellings.
        let mixed: ProjectFolder = serde_json::from_value(json!({
            "id": "f1", "created_by": "creator", "ownerId": "owner"
        }))
        .unwrap();
        assert_eq!(mixed.owner_id.as_deref(), Some("owner"));

        // Empty / null owner falls back to the creator.
        let empty_owner: ProjectFolder = serde_json::from_value(json!({
            "id": "f1", "createdBy": "creator", "ownerId": null
        }))
        .unwrap();
        assert_eq!(empty_owner.owner_id.as_deref(), Some("creator"));
        let blank_owner: ProjectFolder = serde_json::from_value(json!({
            "id": "f1", "createdBy": "creator", "ownerId": ""
        }))
        .unwrap();
        assert_eq!(blank_owner.owner_id.as_deref(), Some("creator"));
    }

    #[test]
    fn project_folder_falls_back_to_created_by_and_accepts_owner_only() {
        let created_only: ProjectFolder = serde_json::from_value(json!({
            "id": "f2", "projectId": "p1", "name": "旧目录", "createdBy": "creator"
        }))
        .unwrap();
        assert_eq!(created_only.owner_id.as_deref(), Some("creator"));
        let created_only_snake: ProjectFolder = serde_json::from_value(json!({
            "id": "f2", "created_by": "creator"
        }))
        .unwrap();
        assert_eq!(created_only_snake.owner_id.as_deref(), Some("creator"));

        let owner_only: ProjectFolder = serde_json::from_value(json!({
            "id": "f3", "projectId": "p1", "name": "目录", "ownerId": "owner"
        }))
        .unwrap();
        assert_eq!(owner_only.owner_id.as_deref(), Some("owner"));
        let owner_only_snake: ProjectFolder =
            serde_json::from_value(json!({ "id": "f3", "owner_id": "owner" })).unwrap();
        assert_eq!(owner_only_snake.owner_id.as_deref(), Some("owner"));

        let none: ProjectFolder = serde_json::from_value(json!({ "id": "f4" })).unwrap();
        assert_eq!(none.owner_id, None);
    }

    #[test]
    fn project_folder_parses_real_s5_response_shape() {
        // Captured from s5 (v0.6.6) `GET /api/projects/:id/folders`.
        let raw = r#"{"success":true,"data":[{"id":"6beaa6d6-a87b-44d1-aa9d-2844408337aa","projectId":"a8ac31ab-8d59-46f9-915a-8f7396fea67b","name":"全局","parentType":"project","parentId":null,"stage":null,"createdBy":"3cd25fa8-be50-486f-b6f8-48d355109025","ownerId":"3cd25fa8-be50-486f-b6f8-48d355109025","accessMode":"team","createdAt":"2026-12-25T07:10:22.086Z","updatedAt":"2026-12-25T07:10:22.086Z"},{"id":"70c5dbdb-6bd6-4d79-ae33-67e7c553b64a","projectId":"a8ac31ab-8d59-46f9-915a-8f7396fea67b","name":"运营后台","parentType":"folder","parentId":"6beaa6d6-a87b-44d1-aa9d-2844408337aa","stage":null,"createdBy":"3cd25fa8-be50-486f-b6f8-48d355109025","ownerId":"3cd25fa8-be50-486f-b6f8-48d355109025","accessMode":"team","createdAt":"2026-12-25T07:10:44.233Z","updatedAt":"2026-12-25T07:10:44.233Z"}]}"#;
        let env: ApiEnvelope<Vec<ProjectFolder>> =
            serde_json::from_str(raw).expect("s5 folder list must parse");
        let folders = env.data.expect("data");
        assert_eq!(folders.len(), 2);
        assert_eq!(folders[0].name, "全局");
        assert_eq!(folders[1].parent_id.as_deref(), Some("6beaa6d6-a87b-44d1-aa9d-2844408337aa"));
        for folder in &folders {
            assert_eq!(
                folder.owner_id.as_deref(),
                Some("3cd25fa8-be50-486f-b6f8-48d355109025")
            );
        }
        // Single folder returned by create / rename.
        let single: ProjectFolder = serde_json::from_value(json!({
            "id": "n1", "projectId": "p1", "name": "新文件夹", "parentType": "project",
            "parentId": null, "stage": null,
            "createdBy": "u1", "ownerId": "u1", "accessMode": "team"
        }))
        .expect("created folder must parse");
        assert_eq!(single.owner_id.as_deref(), Some("u1"));
    }

    #[test]
    fn other_owner_structs_accept_owner_and_creator_keys_together() {
        let project: Project = serde_json::from_value(json!({
            "id": "p1", "teamId": "t1", "name": "现代企业制度(江苏)",
            "ownerId": "u1", "createdBy": "u1", "accessMode": "team"
        }))
        .expect("project with ownerId + createdBy must parse");
        assert_eq!(project.owner_id.as_deref(), Some("u1"));

        let doc: ProjectDocument = serde_json::from_value(json!({
            "id": "d1", "projectId": "p1", "title": "接口文档.md", "content": "",
            "ownerId": "u1", "createdBy": "u1", "updatedAt": "2026-12-25T08:33:31.414Z"
        }))
        .expect("document with ownerId + createdBy must parse");
        assert_eq!(doc.id, "d1");

        let invite: TeamInvite = serde_json::from_value(json!({
            "id": "inv1", "teamId": "t1", "code": "abc", "createdBy": "u1"
        }))
        .unwrap();
        assert_eq!(invite.created_by, "u1");
    }

}

/// Personal bot summary carried by user:updated.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserUpdatedPersonalBot {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub handle: String,
    #[serde(default, alias = "display_name")]
    pub display_name: String,
    #[serde(default, alias = "display_identity_mode")]
    pub display_identity_mode: Option<String>,
}

/// Payload of the realtime user:updated event (nickname / avatar / personal bot changes).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct UserUpdatedPayload {
    pub user_id: String,
    pub name: Option<String>,
    pub email: Option<String>,
    /// Some(None) means the avatar was removed; None means the field was absent.
    pub avatar_url: Option<Option<String>>,
    pub role: Option<String>,
    pub personal_bot: Option<UserUpdatedPersonalBot>,
}

fn json_str(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Parses user:updated, accepting flat objects, { user: {...} } and id / userId aliases.
pub fn parse_user_updated_payload(payload: &Value) -> Option<UserUpdatedPayload> {
    let body = payload
        .get("user")
        .filter(|user| user.is_object())
        .unwrap_or(payload);
    let user_id = json_str(body, &["id", "userId", "user_id"])
        .or_else(|| json_str(payload, &["userId", "user_id", "id"]))?;
    let avatar_url = if body.get("avatarUrl").is_some() || body.get("avatar_url").is_some() {
        let raw = body
            .get("avatarUrl")
            .or_else(|| body.get("avatar_url"))
            .cloned()
            .unwrap_or(Value::Null);
        Some(
            raw.as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
        )
    } else {
        None
    };
    let bot_value = body
        .get("personalBot")
        .or_else(|| body.get("personal_bot"))
        .or_else(|| payload.get("personalBot"));
    let personal_bot = bot_value
        .filter(|bot| bot.is_object())
        .and_then(|bot| serde_json::from_value::<UserUpdatedPersonalBot>(bot.clone()).ok());
    Some(UserUpdatedPayload {
        user_id,
        name: json_str(body, &["name", "displayName", "nickname"]),
        email: json_str(body, &["email"]),
        avatar_url,
        role: json_str(body, &["role"]),
        personal_bot,
    })
}

/// Parses user:left and returns the id of the user who left / was removed.
pub fn parse_user_left_payload(payload: &Value, fallback_user_id: Option<&str>) -> Option<String> {
    let body = payload
        .get("user")
        .filter(|user| user.is_object())
        .unwrap_or(payload);
    json_str(body, &["id", "userId", "user_id"])
        .or_else(|| json_str(payload, &["userId", "user_id"]))
        .or_else(|| {
            fallback_user_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
}
