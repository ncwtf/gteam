//! Async client worker: REST calls, WebSocket realtime connection and Runner dispatch.
//!
//! The UI thread communicates with this worker only through `std::sync::mpsc` channels:
//! it sends [`ClientCommand`] values and receives [`ClientEvent`] values. Internally the worker
//! runs a Tokio multi-thread runtime; a small bridge thread forwards the std command receiver
//! into a Tokio channel. Every emitted event wakes the UI window through the [`Waker`].

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio_tungstenite::{connect_async, tungstenite::Message};

use crate::cli_adapter::{self, CliAdapterConfig, RunnerMode};
use crate::native_io;
use crate::protocol::{
    AgentRulesResponse, AgentSeat, AgentSeatPresencePayload, ApiEnvelope, AttachmentUploadResponse,
    BotTaskDecisionResult, ChatMention, ChatMessage, ChatMessageReaction, ChatReactionUpdatedPayload,
    ChatTypingActor, ChatTypingUpdatePayload,
    ChatTopic, JoinInviteResponse, LoginRequest, LoginResponse, MemberRolePayload, MessagesData,
    BotWebhook, BotWebhookDeleted, BotWebhookTestResult, PersonalBotSummary, BotWebhooksData, PersonalBotTask,
    Project, ProjectDocument, ProjectFolder, RolePromptResponse, RunnerCancelPayload,
    RunnerTask, RunnerTaskAssignedPayload, SendMessageRequest, TeamInvite, TeamMember,
    ProjectDeletedPayload, UpdateCheckInfo, UpdateSeatRequest, User, WorkRole, WorkRolesPayload,
    WS_AGENT_SEAT_PRESENCE, WS_AUTH_ERROR, WS_AUTH_SUCCESS, WS_CHAT_MESSAGE_CREATED,
    WS_CHAT_REACTION_UPDATED, WS_CHAT_TYPING_UPDATED, WS_DOCUMENT_CREATED, WS_DOCUMENT_DELETED, WS_DOCUMENT_UPDATED, WS_FOLDER_CREATED, WS_FOLDER_DELETED, WS_FOLDER_UPDATED, WS_PROJECT_CREATED, WS_PROJECT_DELETED, WS_PROJECT_UPDATED, WS_USER_LEFT, WS_USER_UPDATED, WS_USER_UPDATED_DOT,
    WS_RUNNER_CANCEL, WS_RUNNER_TASK_ASSIGNED, WS_RUNNER_TASK_UPDATED, WsServerEvent,
    auth_message, extract_chat_topics, parse_chat_topics_value, parse_personal_bot_tasks_value,
    chat_typing_start_message, chat_typing_stop_message, runner_hello_message_with_mode, runner_task_status_message,
};
use crate::preview;
use crate::runner_engine::{AgentRunnerEngine, RunnerConfig, RunnerProgress, redact_secrets};

#[derive(Debug, Clone, serde::Deserialize)]
pub struct MemberGrant {
    pub id: String,
    pub name: String,
    pub permission: String,
}

#[derive(Debug, Clone)]
pub enum ClientCommand {
    Login {
        server_url: String,
        email: String,
        password: String,
    },
    /// Restores a saved session by validating the stored Bearer token with `GET /api/auth/me`.
    #[allow(dead_code)]
    RestoreSession {
        server_url: String,
        token: String,
    },
    FetchProjects,
    /// Creates a new project (`POST /api/projects`).
    CreateProject {
        team_id: String,
        name: String,
        description: Option<String>,
        git_repo_url: Option<String>,
        accent_color: Option<String>,
    },
    /// Updates project metadata (`PUT /api/projects/:id`).
    UpdateProject {
        project_id: String,
        name: Option<String>,
        description: Option<String>,
        git_repo_url: Option<String>,
        accent_color: Option<String>,
    },
    /// Archives a project (`POST /api/projects/:id/archive`).
    ArchiveProject { project_id: String },
    /// Unarchives a project (`POST /api/projects/:id/unarchive`).
    UnarchiveProject { project_id: String },
    /// Permanently deletes a project (`DELETE /api/projects/:id`).
    DeleteProject { project_id: String },
    FetchMessages {
        project_id: String,
        filter: String,
        /// Monotonic generation echoed back on `MessagesLoaded` so the UI can drop stale replies.
        generation: u64,
    },
    SendMessage {
        project_id: String,
        content: String,
        message_kind: String,
        reply_to_message_id: Option<String>,
        as_agent_seat_id: Option<String>,
        runner_task_id: Option<String>,
        mentions: Vec<ChatMention>,
        attachment_ids: Vec<String>,
    },
    /// Uploads a local media/image file as a `multipart/form-data` chat attachment.
    #[allow(dead_code)]
    UploadAttachment {
        project_id: String,
        file_path: String,
    },
    /// Uploads in-memory attachment bytes (native file picker / clipboard PNG) using the same
    /// multipart/form-data endpoint and response parser.
    UploadAttachmentBytes {
        project_id: String,
        filename: String,
        mime_type: String,
        bytes: Vec<u8>,
    },
    /// Downloads an image attachment with the user's Bearer token (same-origin only).
    FetchAttachment {
        project_id: String,
        attachment_id: String,
        url: String,
    },
    /// Downloads an audio/video attachment with the user's Bearer token (same-origin only) so the
    /// UI can store it in the local media temp cache and open it with the system player.
    DownloadMediaToCache {
        project_id: String,
        attachment_id: String,
        filename: String,
        url: String,
    },
    /// Switches the runner between the built-in read-only Runner (default) and an external CLI.
    ConfigureRunnerMode {
        runner_mode: RunnerMode,
        cli_config: Option<CliAdapterConfig>,
    },
    FetchAgentSeats {
        project_id: String,
    },
    SetDefaultBot { project_id: String, enabled: bool },
    MemberGrants {
        project_id: String, kind: &'static str, id: String,
        update: Option<(String, String)>, request: u64,
    },
    UpdateSeat {
        project_id: String,
        display_name: String,
        role_label: String,
        runner_mode: String,
        enabled: bool,
    },
    CancelTask {
        project_id: String,
        task_id: String,
    },
    /// Bind (or unbind with `None`) a local repository for a project. The worker updates the
    /// Runner and announces `runner:hello` so the server can dispatch queued tasks.
    SetProjectRepoRoot {
        project_id: String,
        repo_root: Option<String>,
    },
    /// Clears the current in-memory session and stops the realtime connection.
    Logout,
    /// Marks which project the UI currently has open, used for reconnect catch-up.
    #[allow(dead_code)]
    SelectProject {
        project_id: String,
    },
    /// Loads an older page of chat messages before `before_id`.
    #[allow(dead_code)]
    FetchOlderMessages {
        project_id: String,
        before_id: String,
    },
    /// Reads a local attachment from disk asynchronously and uploads it.
    #[allow(dead_code)]
    UploadAttachmentFromPath {
        project_id: String,
        path: PathBuf,
    },
    /// Reads a local preview/document file asynchronously without blocking the UI thread.
    #[allow(dead_code)]
    ReadLocalFile {
        path: PathBuf,
    },
    #[allow(dead_code)]
    FetchTeamMembers {
        team_id: String,
    },
    #[allow(dead_code)]
    FetchProjectDocs {
        project_id: String,
    },
    #[allow(dead_code)]
    FetchDocumentContent {
        document: ProjectDocument,
    },
    #[allow(dead_code)]
    SaveDocumentContent {
        document: ProjectDocument,
        title: String,
        content: String,
    },
    /// Creates a folder under the project root or another folder.
    #[allow(dead_code)]
    CreateFolder {
        project_id: String,
        name: String,
        parent_type: Option<String>,
        parent_id: Option<String>,
    },
    /// Creates a text document (`POST /api/documents`).
    #[allow(dead_code)]
    CreateDocument {
        project_id: String,
        title: String,
        content: String,
        partition: String,
        parent_type: Option<String>,
        parent_id: Option<String>,
    },
    /// Renames a project folder (`PATCH /api/projects/:projectId/folders/:folderId`).
    RenameFolder {
        project_id: String,
        folder_id: String,
        name: String,
    },
    /// Deletes a project folder and its nested contents.
    DeleteFolder {
        project_id: String,
        folder_id: String,
    },
    /// Renames a document (`PUT /api/documents/:id` with `{ title }`).
    RenameDocument {
        project_id: String,
        document_id: String,
        title: String,
    },
    /// Moves a project folder (`PATCH /api/projects/:projectId/folders/:folderId`).
    MoveFolder {
        project_id: String,
        folder_id: String,
        parent_type: String,
        parent_id: Option<String>,
    },
    /// Moves a document (`PUT /api/documents/:id` with `{ parentType, parentId, stage }`).
    MoveDocument {
        project_id: String,
        document_id: String,
        parent_type: String,
        parent_id: Option<String>,
    },
    /// Deletes a document (`DELETE /api/documents/:id`).
    DeleteDocument {
        project_id: String,
        document_id: String,
    },
    /// Downloads an attachment's original bytes so the UI can offer a save-as dialog.
    DownloadAttachmentToSave {
        project_id: String,
        attachment_id: String,
        filename: String,
        url: String,
    },
    #[allow(dead_code)]
    FetchWorkRoles {
        team_id: String,
    },
    #[allow(dead_code)]
    FetchMemberRole {
        team_id: Option<String>,
    },
    #[allow(dead_code)]
    UpdateMemberRole {
        team_id: Option<String>,
        role: String,
    },
    #[allow(dead_code)]
    FetchRolePrompt {
        project_id: String,
        role: String,
    },
    #[allow(dead_code)]
    FetchAgentRules {
        project_id: String,
    },
    /// Checks the GitHub releases API for the latest desktop build.
    CheckForUpdates,
    /// Requests a 6-digit password reset verification code by email (no Bearer auth required).
    #[allow(dead_code)]
    RequestPasswordResetCode {
        server_url: String,
        email: String,
    },
    /// Submits the email verification code and a new password (no Bearer auth required).
    #[allow(dead_code)]
    SubmitPasswordReset {
        server_url: String,
        email: String,
        code: String,
        new_password: String,
    },
    /// Updates the signed-in user's display nickname (`PUT /api/auth/me`).
    UpdateNickname {
        name: String,
    },
    /// Uploads a new profile avatar (`POST /api/auth/me/avatar`, multipart field `file`).
    UploadAvatar {
        file_name: String,
        mime_type: String,
        bytes: Vec<u8>,
    },
    /// Removes the signed-in user's avatar (`DELETE /api/auth/me/avatar`).
    DeleteAvatar,
    /// Fetches an avatar image with the user's Bearer token.
    FetchAvatar {
        avatar_url: String,
    },
    /// Creates a team invite link (`POST /api/auth/create-invite`, admin only).
    #[allow(dead_code)]
    CreateInvite {
        team_id: String,
        expires_in_days: Option<u32>,
        max_uses: Option<u32>,
    },
    /// Lists a team's invite links (`GET /api/auth/invites?teamId=...`).
    #[allow(dead_code)]
    FetchInvites {
        team_id: String,
    },
    /// Revokes one invite link (`DELETE /api/auth/invites/:inviteId`).
    #[allow(dead_code)]
    DeleteInvite {
        invite_id: String,
    },
    /// Joins a team with an invite code (no Bearer token) and starts an authenticated session.
    #[allow(dead_code)]
    JoinInvite {
        server_url: String,
        invite_code: String,
        email: String,
        password: String,
        name: Option<String>,
    },
    /// Loads the signed-in user's personal-bot task queue (`GET /api/me/bot-tasks`).
    #[allow(dead_code)]
    FetchPersonalBotTasks {
        project_id: Option<String>,
        status: Option<String>,
    },
    /// Claims a runner task for this terminal (`POST .../runner-tasks/:taskId/claim`).
    #[allow(dead_code)]
    ClaimPersonalBotTask {
        project_id: String,
        task_id: String,
        claimed_by: String,
    },
    /// Completes a claimed task with an optional Markdown result or result document id.
    #[allow(dead_code)]
    CompletePersonalBotTask {
        project_id: String,
        task_id: String,
        result_markdown: Option<String>,
        result_doc_id: Option<String>,
    },
    /// Records a decision (`approve` / `dismiss` / `publish_to_chat`) on a bot task.
    #[allow(dead_code)]
    DecidePersonalBotTask {
        project_id: String,
        task_id: String,
        action: String,
    },
    /// Queries project chat topics for composer autocomplete.
    #[allow(dead_code)]
    FetchProjectTopics {
        project_id: String,
        query: String,
        limit: u32,
    },
    /// Loads chat messages filtered by topic (`GET .../chat/messages?topic=...`).
    #[allow(dead_code)]
    FetchMessagesByTopic {
        project_id: String,
        topic: String,
    },
    /// Loads the signed-in user's personal Bot Webhook rules (GET /api/me/bot-webhooks).
    FetchBotWebhooks,
    /// Creates (webhook_id = None, POST) or updates (PUT /api/me/bot-webhooks/:id) a rule.
    SaveBotWebhook {
        webhook_id: Option<String>,
        payload: Value,
    },
    /// Deletes a personal Bot Webhook rule (DELETE /api/me/bot-webhooks/:id).
    DeleteBotWebhook { webhook_id: String },
    /// Sends a signed test delivery (POST /api/me/bot-webhooks/:id/test).
    TestBotWebhook { webhook_id: String },
    /// Updates the signed-in user's personal Bot display identity mode (PUT /api/me/personal-bot/identity).
    UpdatePersonalBotIdentity { display_identity_mode: String },
    /// Downloads a release asset to a temp directory, streaming progress events.
    DownloadUpdate {
        url: String,
        file_name: String,
        version: String,
    },
    /// Uploads local files (and files inside dropped folders) into the project docs.
    UploadProjectDocFiles {
        project_id: String,
        /// Target folder; `None` uploads into the project root.
        folder_id: Option<String>,
        paths: Vec<PathBuf>,
    },
    /// Sends a WebSocket typing/replying start or stop signal for the given project chat.
    SetTyping {
        project_id: String,
        active: bool,
        reply_to_message_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsStatus {
    Disconnected,
    Connecting,
    Connected,
    Authenticated,
    Error(String),
}

impl WsStatus {
    pub fn label(&self) -> &str {
        match self {
            WsStatus::Disconnected => "未连接",
            WsStatus::Connecting => "连接中",
            WsStatus::Connected => "已连接",
            WsStatus::Authenticated => "实时在线",
            WsStatus::Error(message) => message,
        }
    }
}

#[derive(Debug, Clone)]
pub enum ClientEvent {
    LoginSuccess {
        user: User,
        #[allow(dead_code)]
        token: String,
        server_url: String,
    },
    LoginFailed(String),
    /// The server accepted a forgot-password request and started a resend cooldown.
    #[allow(dead_code)]
    PasswordResetCodeSent {
        message: String,
        cooldown_seconds: u64,
    },
    /// A forgot-password or reset-password request failed.
    #[allow(dead_code)]
    PasswordResetFailed {
        error: String,
        retry_after_seconds: Option<u64>,
    },
    /// The password was reset successfully and the user may log in with the new password.
    #[allow(dead_code)]
    PasswordResetSucceeded {
        message: String,
    },
    /// Emitted when the server rejects the current token (HTTP 401 or WS `auth_error`).
    #[allow(dead_code)]
    AuthExpired(String),
    ProjectsLoaded(Vec<Project>),
    ProjectCreated(Project),
    ProjectUpdated(Project),
    ProjectDeleted {
        project_id: String,
        name: Option<String>,
    },
    ProjectMutationFailed {
        action: String,
        error: String,
    },
    MessagesLoaded {
        project_id: String,
        filter: String,
        messages: Vec<ChatMessage>,
        #[allow(dead_code)]
        has_more: bool,
        generation: u64,
    },
    MessageCreated(ChatMessage),
    #[allow(dead_code)]
    MessageSent {
        project_id: String,
        message: ChatMessage,
    },
    #[allow(dead_code)]
    MessageSendFailed {
        project_id: String,
        error: String,
    },
    #[allow(dead_code)]
    OlderMessagesLoaded {
        project_id: String,
        messages: Vec<ChatMessage>,
        has_more: bool,
    },
    SeatsLoaded {
        project_id: String,
        seats: Vec<AgentSeat>,
    },
    SeatUpdated(AgentSeat),
    GrantsLoaded { request: u64, result: Result<Vec<MemberGrant>, String> },
    MemberPresence { team_id: String, users: Vec<String> },
    BotAvatar { project_id: String, seat_id: String, url: Option<String> },
    SeatPresence {
        project_id: String,
        seat_id: Option<String>,
        online: bool,
    },
    TaskUpdated(RunnerTask),
    TaskCanceled {
        task_id: String,
        ok: bool,
        error: Option<String>,
    },
    RepoBindingUpdated {
        project_id: String,
        repo_root: Option<String>,
        project_ids: Vec<String>,
    },
    AttachmentUploaded {
        project_id: String,
        attachment_ids: Vec<String>,
    },
    AttachmentUploadFailed {
        project_id: String,
        error: String,
    },
    MediaDownloaded {
        attachment_id: String,
        filename: String,
        bytes: Vec<u8>,
    },
    MediaDownloadFailed {
        attachment_id: String,
        error: String,
    },
    AttachmentFetched {
        project_id: String,
        attachment_id: String,
        bytes: Vec<u8>,
    },
    AttachmentFetchFailed {
        project_id: String,
        attachment_id: String,
        error: String,
    },
    #[allow(dead_code)]
    LocalFileRead {
        path: PathBuf,
        bytes: Vec<u8>,
    },
    #[allow(dead_code)]
    TeamMembersLoaded {
        team_id: String,
        members: Vec<TeamMember>,
    },
    #[allow(dead_code)]
    ProjectDocsLoaded {
        project_id: String,
        folders: Vec<ProjectFolder>,
        documents: Vec<ProjectDocument>,
    },
    /// Folder or document list fetch for the 「项目文档」 window failed.
    #[allow(dead_code)]
    ProjectDocsFailed {
        project_id: String,
        error: String,
    },
    #[allow(dead_code)]
    FolderCreated {
        project_id: String,
        folder: ProjectFolder,
    },
    #[allow(dead_code)]
    DocumentCreated {
        project_id: String,
        document: ProjectDocument,
    },
    #[allow(dead_code)]
    DocumentContentLoaded {
        document: ProjectDocument,
        content_bytes: Vec<u8>,
        text_content: Option<String>,
    },
    #[allow(dead_code)]
    DocumentContentFailed {
        document_id: String,
        error: String,
    },
    #[allow(dead_code)]
    DocumentSaved {
        document: ProjectDocument,
        /// Old document id when a file was replaced through upload + delete + rename.
        replaced_id: Option<String>,
    },
    #[allow(dead_code)]
    DocumentSaveFailed {
        document_id: String,
        error: String,
    },
    /// A folder was renamed through `PATCH /api/projects/:projectId/folders/:folderId`.
    FolderUpdated(ProjectFolder),
    /// A folder (and anything under it) was deleted.
    FolderDeleted {
        project_id: String,
        folder_id: String,
    },
    /// A document was renamed through `PUT /api/documents/:id`.
    DocumentUpdated(ProjectDocument),
    /// A document was deleted.
    DocumentDeleted {
        project_id: String,
        document_id: String,
    },
    /// Attachment bytes arrived for the save-as dialog.
    AttachmentSaveReady {
        filename: String,
        bytes: Vec<u8>,
    },
    /// Downloading an attachment for save-as failed.
    AttachmentSaveFailed {
        error: String,
    },
    #[allow(dead_code)]
    WorkRolesLoaded {
        team_id: String,
        roles: Vec<WorkRole>,
    },
    #[allow(dead_code)]
    MemberRoleLoaded {
        role: Option<String>,
        team_id: Option<String>,
        is_admin: bool,
    },
    #[allow(dead_code)]
    MemberRoleUpdated {
        role: String,
        team_id: Option<String>,
    },
    #[allow(dead_code)]
    RolePromptLoaded {
        project_id: String,
        role: String,
        prompt: String,
    },
    #[allow(dead_code)]
    AgentRulesLoaded {
        project_id: String,
        rules: AgentRulesResponse,
    },
    #[allow(dead_code)]
    UpdateCheckCompleted(Result<UpdateCheckInfo, String>),
    /// The signed-in user's profile (nickname/avatar) was updated successfully.
    ProfileUpdated {
        user: User,
    },
    /// A profile update request failed.
    ProfileUpdateFailed {
        error: String,
    },
    /// Avatar image bytes were fetched. Empty bytes mean the avatar could not be loaded.
    AvatarLoaded {
        avatar_url: String,
        bytes: Vec<u8>,
    },
    /// Local AI task lifecycle/progress update emitted by the built-in engine or CLI adapter.
    TaskProgress {
        adapter_or_name: String,
        progress: RunnerProgress,
    },
    /// An authenticated session was established (login restore or teammate invite join).
    Connected {
        user: User,
        token: String,
        server_url: String,
        #[allow(dead_code)]
        team_id: Option<String>,
        #[allow(dead_code)]
        team_name: Option<String>,
        is_admin: bool,
    },
    /// A team invite join succeeded after `Connected`.
    #[allow(dead_code)]
    InviteJoined {
        user: User,
        server_url: String,
        team_id: String,
        team_name: String,
        is_admin: bool,
    },
    /// Joining a team through an invite link failed.
    #[allow(dead_code)]
    InviteJoinFailed {
        error: String,
    },
    /// A new team invite link was created.
    #[allow(dead_code)]
    InviteCreated(TeamInvite),
    /// A team's invite list was loaded.
    #[allow(dead_code)]
    InvitesLoaded(Vec<TeamInvite>),
    /// A team invite link was revoked.
    #[allow(dead_code)]
    InviteDeleted {
        invite_id: String,
    },
    /// Creating, listing, or revoking team invites failed.
    #[allow(dead_code)]
    InviteActionFailed {
        error: String,
    },
    /// The signed-in user's personal-bot task queue was fetched.
    #[allow(dead_code)]
    PersonalBotTasksLoaded {
        tasks: Vec<PersonalBotTask>,
    },
    /// Loading the personal-bot task queue failed.
    #[allow(dead_code)]
    PersonalBotTasksFailed {
        error: String,
    },
    /// A personal-bot task was claimed by this terminal.
    #[allow(dead_code)]
    PersonalBotTaskClaimed {
        task: PersonalBotTask,
    },
    /// Claiming a task failed; `conflict` is true on HTTP 409 (already claimed elsewhere).
    #[allow(dead_code)]
    PersonalBotTaskClaimFailed {
        task_id: String,
        error: String,
        conflict: bool,
    },
    /// A claimed personal-bot task was completed.
    #[allow(dead_code)]
    PersonalBotTaskCompleted {
        task: PersonalBotTask,
    },
    /// A decision on a personal-bot task was recorded.
    #[allow(dead_code)]
    PersonalBotTaskDecided {
        task_id: String,
        action: String,
        task: Option<PersonalBotTask>,
        published_message: Option<ChatMessage>,
    },
    /// Completing or deciding a personal-bot task failed.
    #[allow(dead_code)]
    PersonalBotTaskActionFailed {
        task_id: String,
        error: String,
    },
    /// Project topic autocomplete results arrived.
    #[allow(dead_code)]
    ProjectTopicsLoaded {
        project_id: String,
        query: String,
        topics: Vec<ChatTopic>,
    },
    /// Chat messages filtered by topic arrived.
    #[allow(dead_code)]
    TopicMessagesLoaded {
        project_id: String,
        topic: String,
        messages: Vec<ChatMessage>,
    },
    /// A message's reactions were updated in realtime (`chat:reaction_updated`).
    #[allow(dead_code)]
    ReactionUpdated {
        project_id: String,
        message_id: String,
        reactions: Vec<ChatMessageReaction>,
    },
    TypingUpdated {
        project_id: String,
        actors: Vec<ChatTypingActor>,
    },
    /// Personal Bot Webhook rules of the signed-in user were loaded.
    BotWebhooksLoaded(BotWebhooksData),
    /// Loading personal Bot Webhook rules failed.
    BotWebhooksFailed { error: String },
    /// A personal Bot Webhook rule was created or updated.
    BotWebhookSaved {
        webhook: BotWebhook,
        created: bool,
    },
    /// A personal Bot Webhook rule was deleted.
    BotWebhookDeleted { webhook_id: String },
    /// A personal Bot Webhook test delivery finished (success or downstream failure).
    BotWebhookTested {
        webhook_id: String,
        result: BotWebhookTestResult,
    },
    /// Personal Bot display identity mode updated.
    PersonalBotIdentityUpdated(PersonalBotSummary),
    /// Saving, deleting or testing a personal Bot Webhook rule failed.
    BotWebhookActionFailed { error: String },
    /// Streaming progress of an in-app update download.
    UpdateDownloadProgress { downloaded: u64, total: Option<u64> },
    /// Update package downloaded to path.
    UpdateDownloaded { path: String, file_name: String },
    /// Update download failed.
    UpdateDownloadFailed { error: String },
    /// Realtime user:updated.
    UserUpdated(crate::protocol::UserUpdatedPayload),
    /// Realtime user:left: the user was removed from the team.
    UserLeft { user_id: String },
    /// Realtime folder events from other members.
    RemoteFolderUpserted { project_id: String, folder: ProjectFolder },
    /// Realtime document:created / document:updated from other members or agents.
    RemoteDocumentUpserted {
        project_id: String,
        document: ProjectDocument,
        content_truncated: bool,
    },
    /// Realtime document:deleted.
    RemoteDocumentDeleted {
        project_id: String,
        document_id: String,
    },
    RemoteFolderDeleted { project_id: String, folder_id: String },
    WsStatus(WsStatus),
    Error(String),
    Info(String),
    /// One project-docs upload is starting or advancing (chunked uploads report bytes).
    ProjectDocUploadProgress {
        project_id: String,
        file_name: String,
        /// 1-based position in the batch.
        index: usize,
        total: usize,
        loaded: u64,
        total_bytes: u64,
    },
    /// One project-docs file finished uploading.
    ProjectDocUploaded {
        project_id: String,
        document: ProjectDocument,
    },
    /// One project-docs file failed to upload.
    ProjectDocUploadFailed {
        project_id: String,
        file_name: String,
        error: String,
    },
    /// A project-docs upload batch ended (always emitted, so the UI never stays busy).
    ProjectDocUploadFinished {
        project_id: String,
        uploaded: usize,
        failed: usize,
        last_document_id: Option<String>,
        /// Notes about skipped entries (e.g. empty folders).
        notes: Vec<String>,
    },
}

pub struct ClientHandle {
    pub commands: Sender<ClientCommand>,
    pub events: Receiver<ClientEvent>,
}

/// Spawns the background client worker and returns the UI-side handles.
pub fn spawn(waker: cpui::Waker) -> ClientHandle {
    let (cmd_tx, cmd_rx) = channel::<ClientCommand>();
    let (event_tx, event_rx) = channel::<ClientEvent>();

    std::thread::Builder::new()
        .name("gteam-client".to_string())
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .thread_name("gteam-client-rt")
                .build()
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    let _ = event_tx.send(ClientEvent::Error(format!(
                        "无法启动客户端运行时：{error}"
                    )));
                    waker.wake();
                    return;
                }
            };

            let (async_tx, async_rx) = unbounded_channel::<ClientCommand>();
            std::thread::Builder::new()
                .name("gteam-client-bridge".to_string())
                .spawn(move || {
                    while let Ok(command) = cmd_rx.recv() {
                        if async_tx.send(command).is_err() {
                            break;
                        }
                    }
                })
                .ok();

            let sink = EventSink {
                tx: event_tx,
                waker,
            };
            runtime.block_on(client_main(async_rx, sink));
        })
        .expect("spawn gteam-client thread");

    ClientHandle {
        commands: cmd_tx,
        events: event_rx,
    }
}

#[derive(Clone)]
pub(crate) struct EventSink {
    pub(crate) tx: Sender<ClientEvent>,
    pub(crate) waker: cpui::Waker,
}

impl EventSink {
    pub(crate) fn emit(&self, event: ClientEvent) {
        let _ = self.tx.send(event);
        self.waker.wake();
    }
}

/// User-facing message used whenever the server rejects the current credentials.
const AUTH_EXPIRED_MESSAGE: &str = "登录已过期，请重新登录";
/// Hard cap for local files read asynchronously on behalf of the UI (50 MB).
const MAX_LOCAL_FILE_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Clone)]
pub(crate) struct AuthState {
    pub(crate) server_url: String,
    pub(crate) token: String,
    #[allow(dead_code)]
    pub(crate) user: User,
}

/// Shared in-memory auth state plus the event sink, so HTTP/WS workers can clear the token and
/// emit `ClientEvent::AuthExpired` exactly once per expiry.
#[derive(Clone)]
pub(crate) struct AuthContext {
    state: Arc<Mutex<Option<AuthState>>>,
    expired_notified: Arc<AtomicBool>,
    sink: EventSink,
}

impl AuthContext {
    fn new(sink: EventSink) -> Self {
        Self {
            state: Arc::new(Mutex::new(None)),
            expired_notified: Arc::new(AtomicBool::new(false)),
            sink,
        }
    }

    pub(crate) fn current(&self) -> Option<AuthState> {
        self.state.lock().ok().and_then(|guard| guard.clone())
    }

    fn set(&self, state: Option<AuthState>) {
        let authenticated = state.is_some();
        if let Ok(mut guard) = self.state.lock() {
            *guard = state;
        }
        if authenticated {
            self.expired_notified.store(false, Ordering::SeqCst);
        }
    }

    fn expire(&self) {
        if let Ok(mut guard) = self.state.lock() {
            *guard = None;
        }
        if !self.expired_notified.swap(true, Ordering::SeqCst) {
            self.sink
                .emit(ClientEvent::AuthExpired(AUTH_EXPIRED_MESSAGE.to_string()));
        }
    }
}

impl AuthContext {
    fn update_user(&self, user: User) {
        if let Ok(mut guard) = self.state.lock() {
            if let Some(state) = guard.as_mut() {
                state.user = user;
            }
        }
    }
}

/// Maximum accepted avatar image size (5 MB).
pub const MAX_AVATAR_BYTES: u64 = 5 * 1024 * 1024;

/// Returns `true` when `msg` mentions the signed-in user (never on own messages).
///
/// Detects `@所有人` / `@all` broadcast mentions, `@` followed by the user's display name or
/// email prefix, and structured `mentions` entries carrying the user's id/name.
pub fn message_mentions_user(msg: &ChatMessage, me: &User) -> bool {
    let my_id = me.id.trim();
    if !my_id.is_empty()
        && msg
            .sender_user_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|sender| sender == my_id)
    {
        return false;
    }
    let content = msg.content.to_ascii_lowercase();
    if content.contains("@所有人") || content.contains("@all") {
        return true;
    }
    let name = me.name.trim().to_ascii_lowercase();
    if !name.is_empty() && content.contains(&format!("@{name}")) {
        return true;
    }
    if let Some((prefix, _)) = me.email.trim().split_once('@') {
        let prefix = prefix.trim().to_ascii_lowercase();
        if !prefix.is_empty() && content.contains(&format!("@{prefix}")) {
            return true;
        }
    }
    let matches_target = |value: &str| -> bool {
        let value = value.trim();
        if value.is_empty() {
            return false;
        }
        let lower = value.to_ascii_lowercase();
        if lower == "all" || lower == "所有人" || lower == "@所有人" {
            return true;
        }
        if !my_id.is_empty() && value == my_id {
            return true;
        }
        if !name.is_empty() {
            let stripped = lower.trim_start_matches('@');
            if stripped == name || lower == name {
                return true;
            }
        }
        false
    };
    for mention in &msg.mentions {
        match mention {
            Value::String(raw) => {
                if matches_target(raw) {
                    return true;
                }
            }
            Value::Object(map) => {
                for key in ["id", "userId", "user_id", "label", "name"] {
                    if let Some(value) = map.get(key).and_then(Value::as_str)
                        && matches_target(value)
                    {
                        return true;
                    }
                }
            }
            _ => {}
        }
    }
    false
}

/// Validates a nickname: trimmed length must be 1..=60 Unicode scalar values.
/// Validates a project name before sending a create/update request.
pub fn validate_project_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("项目名称不能为空".into());
    }
    if trimmed.chars().count() > 100 {
        return Err("项目名称不能超过 100 个字符".into());
    }
    Ok(trimmed.to_string())
}

/// Validates an optional project accent color (`#RRGGBB`). Empty string clears to default.
pub fn validate_accent_color(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|b| b.is_ascii_hexdigit()) {
        return Ok(Some(trimmed.to_ascii_uppercase()));
    }
    Err("项目主题色格式无效，请使用 #RRGGBB 十六进制颜色".into())
}

/// Builds the JSON request body for `POST /api/projects`.
pub(crate) fn build_create_project_body(
    team_id: &str,
    name: &str,
    description: Option<&str>,
    git_repo_url: Option<&str>,
    accent_color: Option<&str>,
) -> Result<Value, String> {
    let team_id = team_id.trim();
    if team_id.is_empty() {
        return Err("请选择所属团队".into());
    }
    let clean_name = validate_project_name(name)?;
    let mut body = json!({
        "teamId": team_id,
        "name": clean_name,
    });
    if let Some(desc) = description.map(str::trim).filter(|s| !s.is_empty()) {
        body["description"] = json!(desc);
    }
    if let Some(git) = git_repo_url.map(str::trim).filter(|s| !s.is_empty()) {
        body["gitRepoUrl"] = json!(git);
    }
    if let Some(color_raw) = accent_color {
        if let Some(color) = validate_accent_color(color_raw)? {
            body["accentColor"] = json!(color);
        }
    }
    Ok(body)
}

/// Builds the JSON request body for `PUT /api/projects/:id`.
pub(crate) fn build_update_project_body(
    name: Option<&str>,
    description: Option<&str>,
    git_repo_url: Option<&str>,
    accent_color: Option<&str>,
) -> Result<Value, String> {
    let mut map = serde_json::Map::new();
    if let Some(name) = name {
        let clean_name = validate_project_name(name)?;
        map.insert("name".into(), json!(clean_name));
    }
    if let Some(desc) = description {
        let trimmed = desc.trim();
        map.insert(
            "description".into(),
            if trimmed.is_empty() { Value::Null } else { json!(trimmed) },
        );
    }
    if let Some(git) = git_repo_url {
        let trimmed = git.trim();
        map.insert(
            "gitRepoUrl".into(),
            if trimmed.is_empty() { Value::Null } else { json!(trimmed) },
        );
    }
    if let Some(color_raw) = accent_color {
        match validate_accent_color(color_raw)? {
            Some(color) => {
                map.insert("accentColor".into(), json!(color));
            }
            None => {
                map.insert("accentColor".into(), Value::Null);
            }
        }
    }
    if map.is_empty() {
        return Err("没有可更新的字段".into());
    }
    Ok(Value::Object(map))
}

pub fn validate_nickname(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    let count = trimmed.chars().count();
    if count == 0 {
        return Err("昵称不能为空".into());
    }
    if count > 60 {
        return Err("昵称长度不能超过 60 个字符".into());
    }
    if trimmed.chars().any(|ch| ch.is_control()) {
        return Err("昵称不能包含控制字符".into());
    }
    Ok(trimmed.to_string())
}

/// Normalizes and validates an avatar upload; returns `(filename, mime_type)`.
pub fn validate_avatar_upload(
    file_name: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Result<(String, String), String> {
    let filename = file_name
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(file_name)
        .trim()
        .to_string();
    if filename.is_empty() {
        return Err("头像文件名无效".into());
    }
    if bytes.is_empty() {
        return Err("头像文件内容为空".into());
    }
    if bytes.len() as u64 > MAX_AVATAR_BYTES {
        return Err("头像图片不能超过 5MB".into());
    }
    let mime = mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let allowed = |value: &str| -> Option<&'static str> {
        match value {
            "image/png" => Some("image/png"),
            "image/jpeg" | "image/jpg" => Some("image/jpeg"),
            "image/webp" => Some("image/webp"),
            "image/gif" => Some("image/gif"),
            _ => None,
        }
    };
    let from_ext = || -> Option<&'static str> {
        let lower = filename.to_ascii_lowercase();
        if lower.ends_with(".png") {
            Some("image/png")
        } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
            Some("image/jpeg")
        } else if lower.ends_with(".webp") {
            Some("image/webp")
        } else if lower.ends_with(".gif") {
            Some("image/gif")
        } else {
            None
        }
    };
    let resolved = if mime.is_empty() || mime == "application/octet-stream" {
        from_ext()
    } else {
        allowed(&mime).or_else(from_ext)
    };
    let Some(mime) = resolved else {
        return Err("仅支持 PNG/JPG/WebP/GIF 格式的头像图片".into());
    };
    Ok((filename, mime.to_string()))
}

/// Normalizes filename/MIME for chat attachment multipart uploads. Unknown or extensionless
/// files fall back to `application/octet-stream`.
pub fn normalize_attachment_upload(filename: &str, mime_type: &str) -> (String, String) {
    let base = filename
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(filename)
        .trim();
    let safe_name: String = base
        .chars()
        .map(|ch| if matches!(ch, '\r' | '\n' | '\0') { '_' } else { ch })
        .collect();
    let safe_name = if safe_name.is_empty() {
        "attachment".to_string()
    } else {
        safe_name
    };
    let mime = mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let mime = if mime.is_empty()
        || mime.contains('\r')
        || mime.contains('\n')
        || !mime.contains('/')
    {
        "application/octet-stream".to_string()
    } else {
        mime
    };
    (safe_name, mime)
}

fn parse_profile_user(value: Value) -> Result<User, String> {
    if let Some(user) = value.get("user").cloned()
        && !user.is_null()
    {
        return serde_json::from_value::<User>(user)
            .map_err(|error| format!("解析用户资料失败：{error}"));
    }
    serde_json::from_value::<User>(value).map_err(|error| format!("解析用户资料失败：{error}"))
}

fn merge_profile_user(base: &User, mut updated: User, preserve_avatar_on_none: bool) -> User {
    if updated.id.trim().is_empty() {
        updated.id = base.id.clone();
    }
    if updated.email.trim().is_empty() {
        updated.email = base.email.clone();
    }
    if updated.name.trim().is_empty() {
        updated.name = base.name.clone();
    }
    if preserve_avatar_on_none && updated.avatar_url.is_none() {
        updated.avatar_url = base.avatar_url.clone();
    }
    updated
}

enum WsControl {
    Hello,
    SendText(String),
    Close,
}

/// Shared runner mode state used to build `runner:hello` and route assigned tasks.
#[derive(Debug, Clone)]
struct RunnerModeState {
    mode: RunnerMode,
    cli_config: Option<CliAdapterConfig>,
}

impl Default for RunnerModeState {
    fn default() -> Self {
        Self {
            mode: RunnerMode::BuiltinReadonly,
            cli_config: None,
        }
    }
}

impl RunnerModeState {
    fn hello_message(&self, project_ids: &[String]) -> String {
        let adapter_name = if self.mode == RunnerMode::ExternalCli {
            self.cli_config.as_ref().map(|config| config.adapter_name.as_str())
        } else {
            None
        };
        runner_hello_message_with_mode(project_ids, self.mode.as_str(), adapter_name)
    }
}

pub(crate) fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub fn normalize_server_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

/// Validates the client-side constraints for the reset-password form.
///
/// - email must be non-empty and contain an `@` followed by a dotted domain
/// - code must be exactly 6 ASCII digits
/// - new password must be 8 to 128 characters (Unicode scalar values)
pub fn validate_reset_password_input(
    email: &str,
    code: &str,
    new_password: &str,
) -> Result<(), String> {
    validate_reset_email(email)?;
    let code = code.trim();
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err("请输入 6 位数字验证码".into());
    }
    let password_len = new_password.chars().count();
    if !(8..=128).contains(&password_len) {
        return Err("新密码长度需为 8-128 位".into());
    }
    Ok(())
}

fn validate_reset_email(email: &str) -> Result<(), String> {
    let email = email.trim();
    let Some((local, domain)) = email.split_once('@') else {
        return Err("请输入有效的邮箱地址".into());
    };
    let valid = !local.is_empty()
        && !domain.is_empty()
        && !email.contains(char::is_whitespace)
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.');
    if valid {
        Ok(())
    } else {
        Err("请输入有效的邮箱地址".into())
    }
}

fn strip_prefix_ci<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    value
        .get(..prefix.len())
        .filter(|head| head.eq_ignore_ascii_case(prefix))
        .map(|_| &value[prefix.len()..])
}

/// Converts the HTTP server URL to the same-origin `/ws` WebSocket URL (https -> wss).
pub fn to_ws_url(server_url: &str) -> String {
    let trimmed = normalize_server_url(server_url);
    let ws_base = if let Some(rest) = strip_prefix_ci(&trimmed, "https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = strip_prefix_ci(&trimmed, "wss://") {
        format!("wss://{rest}")
    } else if let Some(rest) = strip_prefix_ci(&trimmed, "http://") {
        format!("ws://{rest}")
    } else if let Some(rest) = strip_prefix_ci(&trimmed, "ws://") {
        format!("ws://{rest}")
    } else if trimmed.contains("://") {
        let rest = trimmed.split_once("://").map(|(_, r)| r).unwrap_or("");
        format!("ws://{rest}")
    } else {
        format!("ws://{trimmed}")
    };
    if ws_base.to_ascii_lowercase().ends_with("/ws") {
        ws_base
    } else {
        format!("{ws_base}/ws")
    }
}

pub(crate) fn api_url(base: &str, path: &str) -> String {
    format!("{}{}", normalize_server_url(base), path)
}

/// Personal Bot Webhook endpoints (GET/POST /api/me/bot-webhooks, PUT/DELETE
/// /api/me/bot-webhooks/:id, POST /api/me/bot-webhooks/:id/test).
fn bot_webhooks_url(server_url: &str, webhook_id: Option<&str>, test: bool) -> String {
    let mut path = "/api/me/bot-webhooks".to_string();
    if let Some(webhook_id) = webhook_id.map(str::trim).filter(|value| !value.is_empty()) {
        path.push('/');
        path.push_str(&percent_encode_segment(webhook_id));
        if test {
            path.push_str("/test");
        }
    }
    api_url(server_url, &path)
}

fn personal_bot_tasks_url(
    server_url: &str,
    project_id: Option<&str>,
    status: Option<&str>,
) -> String {
    let mut params = Vec::new();
    if let Some(project_id) = project_id.map(str::trim).filter(|value| !value.is_empty()) {
        params.push(format!(
            "projectId={}",
            percent_encode_segment(project_id)
        ));
    }
    if let Some(status) = status.map(str::trim).filter(|value| !value.is_empty()) {
        params.push(format!("status={}", percent_encode_segment(status)));
    }
    let path = if params.is_empty() {
        "/api/me/bot-tasks".to_string()
    } else {
        format!("/api/me/bot-tasks?{}", params.join("&"))
    };
    api_url(server_url, &path)
}

fn personal_bot_task_action_url(
    server_url: &str,
    project_id: &str,
    task_id: &str,
    action: &str,
) -> String {
    api_url(
        server_url,
        &format!(
            "/api/projects/{}/runner-tasks/{}/{}",
            percent_encode_segment(project_id),
            percent_encode_segment(task_id),
            action
        ),
    )
}

fn project_topics_url(server_url: &str, project_id: &str, query: &str, limit: u32) -> String {
    api_url(
        server_url,
        &format!(
            "/api/projects/{}/chat/topics?q={}&limit={}",
            percent_encode_segment(project_id),
            percent_encode_segment(query),
            limit
        ),
    )
}

fn topic_messages_url(server_url: &str, project_id: &str, topic: &str) -> String {
    api_url(
        server_url,
        &format!(
            "/api/projects/{}/chat/messages?topic={}",
            percent_encode_segment(project_id),
            percent_encode_segment(topic)
        ),
    )
}

fn parse_personal_bot_task_value(value: &Value) -> Option<PersonalBotTask> {
    let candidate = value.get("task").unwrap_or(value);
    let mut task: PersonalBotTask = serde_json::from_value(candidate.clone()).ok()?;
    if task.task_id.trim().is_empty() && !task.id.trim().is_empty() {
        task.task_id = task.id.clone();
    }
    if task.id.trim().is_empty() && !task.task_id.trim().is_empty() {
        task.id = task.task_id.clone();
    }
    if task.id.trim().is_empty()
        && task.task_id.trim().is_empty()
        && task.status.trim().is_empty()
        && task.project_id.trim().is_empty()
    {
        return None;
    }
    Some(task)
}

fn parse_bot_task_decision_result(value: &Value) -> BotTaskDecisionResult {
    let wrapped = value.get("task").is_some()
        || value.get("publishedMessage").is_some()
        || value.get("published_message").is_some()
        || value.get("message").is_some();
    let task = if wrapped {
        value.get("task").and_then(parse_personal_bot_task_value)
    } else {
        parse_personal_bot_task_value(value)
    };
    let published_message = value
        .get("publishedMessage")
        .or_else(|| value.get("published_message"))
        .or_else(|| value.get("message"))
        .and_then(|message| serde_json::from_value::<ChatMessage>(message.clone()).ok());
    BotTaskDecisionResult {
        task,
        published_message,
    }
}

fn response_error_text_from_raw(status: reqwest::StatusCode, text: &str) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        response_error_text(&value, status)
    } else {
        let snippet: String = text.chars().take(200).collect();
        format!("请求失败（HTTP {}）：{}", status.as_u16(), snippet)
    }
}

/// Project document list URL with `includeContent=false` so large text bodies are loaded on
/// demand when a document is opened instead of with every project load.
pub(crate) fn project_docs_list_url(server_url: &str, project_id: &str) -> String {
    api_url(
        server_url,
        &format!(
            "/api/documents?projectId={}&includeContent=false",
            percent_encode_segment(project_id)
        ),
    )
}

/// Document detail URL returning JSON metadata + `content`.
pub(crate) fn document_detail_url(server_url: &str, document_id: &str) -> String {
    api_url(
        server_url,
        &format!("/api/documents/{}", percent_encode_segment(document_id)),
    )
}

/// Raw document content URL for binary (`kind == "file"`) documents.
pub(crate) fn document_content_url(server_url: &str, document_id: &str) -> String {
    api_url(
        server_url,
        &format!(
            "/api/documents/{}/content",
            percent_encode_segment(document_id)
        ),
    )
}

/// Team invite creation URL (`POST /api/auth/create-invite`).
pub(crate) fn create_invite_url(server_url: &str) -> String {
    api_url(server_url, "/api/auth/create-invite")
}

/// Team invite list URL (`GET /api/auth/invites?teamId=...`).
pub(crate) fn invites_list_url(server_url: &str, team_id: &str) -> String {
    api_url(
        server_url,
        &format!(
            "/api/auth/invites?teamId={}",
            percent_encode_segment(team_id)
        ),
    )
}

/// Single team invite URL (`DELETE /api/auth/invites/:inviteId`).
pub(crate) fn invite_delete_url(server_url: &str, invite_id: &str) -> String {
    api_url(
        server_url,
        &format!(
            "/api/auth/invites/{}",
            percent_encode_segment(invite_id)
        ),
    )
}

/// Invite redemption URL (`POST /api/auth/join-invite`, no Bearer auth).
pub(crate) fn join_invite_url(server_url: &str) -> String {
    api_url(server_url, "/api/auth/join-invite")
}

/// How a document's content is fetched on demand.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DocumentFetchMode {
    /// Text documents load JSON detail (`GET /api/documents/:id`) and read `content`.
    DetailJson,
    /// Binary library files stream raw bytes from (`GET /api/documents/:id/content`).
    ContentBytes,
}

/// Chooses the on-demand fetch strategy for a document `kind`.
pub(crate) fn document_fetch_mode(kind: Option<&str>) -> DocumentFetchMode {
    if kind == Some("file") {
        DocumentFetchMode::ContentBytes
    } else {
        DocumentFetchMode::DetailJson
    }
}

/// Image attachment limit (10 MB); kept for existing image-fetch callers.
#[allow(dead_code)]
pub const MAX_ATTACHMENT_BYTES: u64 = native_io::MAX_IMAGE_BYTES;
/// Audio attachment limit (25 MB).
#[allow(dead_code)]
pub const MAX_AUDIO_ATTACHMENT_BYTES: u64 = native_io::MAX_AUDIO_BYTES;
/// Video attachment limit (50 MB).
pub const MAX_VIDEO_ATTACHMENT_BYTES: u64 = native_io::MAX_VIDEO_BYTES;

/// Maps a supported media/image filename to its M2-0 MIME type. SVG/HTML/XML/JS and other
/// unsupported types return `None`.
#[allow(dead_code)]
pub fn attachment_mime_for_name(filename: &str) -> Option<&'static str> {
    native_io::media_spec_for(filename, None)
        .ok()
        .map(|spec| spec.mime_type)
}

/// Client-side pre-validation of a chat attachment: supports all file types.
/// Images <=10MB, audio <=25MB, video <=50MB, all other files <=50MB.
#[allow(dead_code)]
pub fn validate_attachment_path(
    path: &Path,
) -> Result<(String, native_io::ChatAttachmentSpec, u64), String> {
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_string();
    if filename.trim().is_empty() || path.as_os_str().is_empty() {
        return Err("请输入附件文件路径".into());
    }
    let metadata = std::fs::metadata(path).map_err(|error| format!("读取文件失败：{error}"))?;
    if !metadata.is_file() {
        return Err("附件必须是有效文件".into());
    }
    let size = metadata.len();
    let spec = native_io::validate_chat_attachment(&filename, None, size)?;
    Ok((filename, spec, size))
}

/// Validates in-memory attachment bytes for any file type (fallback MIME
/// `application/octet-stream` for unknown/extensionless files).
pub fn validate_attachment_bytes(
    filename: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Result<native_io::ChatAttachmentSpec, String> {
    let hint = (!mime_type.trim().is_empty()).then_some(mime_type);
    native_io::validate_chat_attachment(filename, hint, bytes.len() as u64)
}

/// Resolves an attachment URL only when it is same-origin with the GTeam server.
pub fn resolve_same_origin_attachment_url(server_url: &str, attachment_url: &str) -> Option<String> {
    crate::runner_engine::resolve_attachment_url(server_url, attachment_url)
}

fn multipart_filename(name: &str) -> String {
    name.chars()
        .map(|ch| match ch {
            '"' | '\r' | '\n' => '_',
            other => other,
        })
        .collect()
}

fn next_multipart_boundary() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("----gteamcpui{nanos}{count:x}")
}

fn build_multipart_body(boundary: &str, filename: &str, mime: &str, bytes: &[u8]) -> Vec<u8> {
    let safe_name = multipart_filename(filename);
    let mut body = Vec::with_capacity(bytes.len() + 256);
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(format!("Content-Type: {mime}\r\n\r\n").as_bytes());
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// Builds a `multipart/form-data` body for `POST /api/documents/upload`: text fields first,
/// then the `file` part with the original filename and MIME type.
fn build_document_upload_body(
    boundary: &str,
    filename: &str,
    mime: &str,
    bytes: &[u8],
    fields: &[(&str, String)],
) -> Vec<u8> {
    let safe_name = multipart_filename(filename);
    let mut body = Vec::with_capacity(bytes.len() + 512);
    for (name, value) in fields {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(value.as_bytes());
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(format!("Content-Type: {mime}\r\n\r\n").as_bytes());
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// Temporary title used by the safe file-replace chain (upload new, delete old, rename back).
fn sync_replace_temp_title(original_title: &str, timestamp_ms: u128) -> String {
    let base = original_title.trim();
    let base = if base.is_empty() { "file" } else { base };
    format!("{base}.__gteam_replacing_{timestamp_ms}")
}

fn current_timestamp_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

pub(crate) fn decode_envelope<T: DeserializeOwned>(status: reqwest::StatusCode, text: &str) -> Result<T, String> {
    if let Ok(envelope) = serde_json::from_str::<ApiEnvelope<Value>>(text) {
        if envelope.success {
            let data = envelope.data.ok_or_else(|| "服务器未返回数据".to_string())?;
            return serde_json::from_value::<T>(data)
                .map_err(|error| format!("解析响应数据失败：{error}"));
        }
        return Err(envelope
            .error
            .or(envelope.message)
            .unwrap_or_else(|| format!("请求失败（HTTP {}）", status.as_u16())));
    }
    if status.is_success() {
        serde_json::from_str::<T>(text).map_err(|error| format!("解析响应失败：{error}"))
    } else {
        let snippet: String = text.chars().take(200).collect();
        Err(format!("请求失败（HTTP {}）：{}", status.as_u16(), snippet))
    }
}

fn check_unauthorized(status: reqwest::StatusCode, auth: &AuthContext) -> Result<(), String> {
    if status == reqwest::StatusCode::UNAUTHORIZED {
        auth.expire();
        return Err(AUTH_EXPIRED_MESSAGE.to_string());
    }
    Ok(())
}

pub(crate) async fn api_request<T: DeserializeOwned>(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    token: Option<&str>,
    body: Option<&Value>,
    auth: Option<&AuthContext>,
) -> Result<T, String> {
    let mut request = client.request(method, url);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("网络请求失败：{error}"))?;
    let status = response.status();
    if let Some(auth) = auth {
        check_unauthorized(status, auth)?;
    }
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取响应失败：{error}"))?;
    decode_envelope(status, &text)
}

fn sanitize_for_status(name: &str) -> String {
    cli_adapter::sanitize_adapter_name(name).unwrap_or_else(|_| "custom-cli".to_string())
}

async fn upload_attachment_bytes(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    project_id: &str,
    filename: &str,
    mime: &str,
    bytes: &[u8],
) -> Result<Vec<String>, String> {
    let (filename, mime) = normalize_attachment_upload(filename, mime);
    let boundary = next_multipart_boundary();
    let body = build_multipart_body(&boundary, &filename, &mime, bytes);
    let url = api_url(
        &state.server_url,
        &format!(
            "/api/projects/{}/chat/attachments",
            percent_encode_segment(project_id)
        ),
    );
    let response = http
        .post(&url)
        .bearer_auth(&state.token)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .map_err(|error| format!("上传附件失败：{error}"))?;
    let status = response.status();
    if let Err(error) = check_unauthorized(status, auth) {
        return Err(format!("上传附件失败：{error}"));
    }
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取上传响应失败：{error}"))?;
    let data = decode_envelope::<AttachmentUploadResponse>(status, &text)
        .map_err(|error| format!("上传附件失败：{error}"))?;
    let attachment_ids = data.ids();
    if attachment_ids.is_empty() {
        return Err("服务器未返回附件 ID".into());
    }
    Ok(attachment_ids)
}

async fn validate_attachment_path_async(
    path: &Path,
) -> Result<(String, String, u64), String> {
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_string();
    if filename.trim().is_empty() || path.as_os_str().is_empty() {
        return Err("请输入附件文件路径".into());
    }
    let metadata = tokio::fs::metadata(path)
        .await
        .map_err(|error| format!("读取文件失败：{error}"))?;
    if !metadata.is_file() {
        return Err("附件必须是有效文件".into());
    }
    let size = metadata.len();
    if size > MAX_LOCAL_FILE_BYTES {
        return Err("附件超过 50MB 限制".into());
    }
    let spec = native_io::validate_chat_attachment(&filename, None, size)?;
    Ok((filename, spec.mime_type, size))
}

async fn upload_attachment_from_path(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    project_id: &str,
    path: &Path,
) -> Result<Vec<String>, String> {
    let (filename, mime, _size) = validate_attachment_path_async(path)
        .await
        .map_err(|error| format!("附件校验失败：{error}"))?;
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|error| format!("读取附件失败：{error}"))?;
    if bytes.is_empty() {
        return Err("附件校验失败：文件内容为空".into());
    }
    upload_attachment_bytes(http, state, auth, project_id, &filename, &mime, &bytes).await
}

async fn fetch_document_content(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    mut document: ProjectDocument,
) -> Result<(ProjectDocument, Vec<u8>, Option<String>), String> {
    if document.id.trim().is_empty() {
        return Err("文档 ID 无效".into());
    }
    // Text documents (or documents with unknown kind) are loaded on demand from the JSON detail
    // endpoint because the project document list requests `includeContent=false`.
    if document_fetch_mode(document.kind.as_deref()) == DocumentFetchMode::DetailJson {
        let detail_url = document_detail_url(&state.server_url, &document.id);
        let detail = api_request::<ProjectDocument>(
            http,
            reqwest::Method::GET,
            &detail_url,
            Some(&state.token),
            None,
            Some(auth),
        )
        .await?;
        let mut merged = detail;
        if merged.id.trim().is_empty() {
            // Content-only response: keep the metadata we already have.
            let content = std::mem::take(&mut merged.content);
            let mut base = document;
            base.content = content;
            document = base;
        } else {
            if merged.project_id.trim().is_empty() {
                merged.project_id = document.project_id.clone();
            }
            if merged.kind.is_none() {
                merged.kind = document.kind.clone();
            }
            if merged.content_url.is_none() {
                merged.content_url = document.content_url.clone();
            }
            document = merged;
        }
        if document.kind.as_deref() != Some("file") {
            let content = document.content.clone();
            let bytes = content.as_bytes().to_vec();
            return Ok((document, bytes, Some(content)));
        }
    }
    // Binary library file: fetch raw bytes from the content endpoint.
    let content_url = document
        .content_url
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let target_url = if !content_url.is_empty() {
        resolve_same_origin_attachment_url(&state.server_url, &content_url)
            .ok_or_else(|| "文档内容地址与服务器不同源，已拒绝加载".to_string())?
    } else {
        document_content_url(&state.server_url, &document.id)
    };
    let response = http
        .get(&target_url)
        .bearer_auth(&state.token)
        .send()
        .await
        .map_err(|error| format!("请求文档内容失败：{error}"))?;
    let status = response.status();
    check_unauthorized(status, auth)?;
    if !status.is_success() {
        return Err(format!("获取文档内容失败（HTTP {}）", status.as_u16()));
    }
    let content_bytes = response
        .bytes()
        .await
        .map_err(|error| format!("读取文档内容失败：{error}"))?
        .to_vec();
    let file_name = document
        .file_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(document.title.trim());
    let mime = document.mime_type.as_deref().unwrap_or("");
    let text_content = preview::decode_file_text(file_name, mime, &content_bytes);
    Ok((document, content_bytes, text_content))
}

async fn save_text_document(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    document_id: &str,
    title: &str,
    content: &str,
) -> Result<ProjectDocument, String> {
    let content = if content.is_empty() { " " } else { content };
    let body = json!({ "title": title, "content": content });
    let url = api_url(
        &state.server_url,
        &format!("/api/documents/{}", percent_encode_segment(document_id)),
    );
    api_request::<ProjectDocument>(
        http,
        reqwest::Method::PUT,
        &url,
        Some(&state.token),
        Some(&body),
        Some(auth),
    )
    .await
}

pub(crate) async fn post_document_upload(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    fields: &[(&str, String)],
    filename: &str,
    mime: &str,
    bytes: &[u8],
) -> Result<ProjectDocument, String> {
    let boundary = next_multipart_boundary();
    let body = build_document_upload_body(&boundary, filename, mime, bytes, fields);
    let url = api_url(&state.server_url, "/api/documents/upload");
    let response = http
        .post(&url)
        .bearer_auth(&state.token)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .map_err(|error| format!("上传文档失败：{error}"))?;
    let status = response.status();
    check_unauthorized(status, auth).map_err(|error| format!("上传文档失败：{error}"))?;
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取上传响应失败：{error}"))?;
    decode_envelope::<ProjectDocument>(status, &text)
        .map_err(|error| format!("上传文档失败：{error}"))
}

pub(crate) async fn upload_response_text(
    response: reqwest::Response,
    auth: &AuthContext,
    action: &str,
) -> Result<(reqwest::StatusCode, String), String> {
    let status = response.status();
    check_unauthorized(status, auth).map_err(|error| format!("{action}：{error}"))?;
    let text = response
        .text()
        .await
        .map_err(|error| format!("{action}：读取响应失败：{error}"))?;
    Ok((status, text))
}

async fn delete_document(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    document_id: &str,
) -> Result<(), String> {
    let url = api_url(
        &state.server_url,
        &format!("/api/documents/{}", percent_encode_segment(document_id)),
    );
    let response = http
        .delete(&url)
        .bearer_auth(&state.token)
        .send()
        .await
        .map_err(|error| format!("删除文档请求失败：{error}"))?;
    let status = response.status();
    check_unauthorized(status, auth)?;
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取删除响应失败：{error}"))?;
    if let Ok(envelope) = serde_json::from_str::<ApiEnvelope<Value>>(&text) {
        if !envelope.success {
            return Err(envelope
                .error
                .or(envelope.message)
                .unwrap_or_else(|| format!("删除文档失败（HTTP {}）", status.as_u16())));
        }
        if status.is_success() {
            return Ok(());
        }
    }
    if status.is_success() {
        Ok(())
    } else {
        let snippet: String = text.chars().take(200).collect();
        Err(format!("删除文档失败（HTTP {}）：{}", status.as_u16(), snippet))
    }
}

async fn rename_document(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    document_id: &str,
    title: &str,
) -> Result<ProjectDocument, String> {
    let body = json!({ "title": title });
    let url = api_url(
        &state.server_url,
        &format!("/api/documents/{}", percent_encode_segment(document_id)),
    );
    api_request::<ProjectDocument>(
        http,
        reqwest::Method::PUT,
        &url,
        Some(&state.token),
        Some(&body),
        Some(auth),
    )
    .await
}

async fn move_folder(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    project_id: &str,
    folder_id: &str,
    parent_type: &str,
    parent_id: Option<&str>,
) -> Result<ProjectFolder, String> {
    let body = json!({
        "parentType": parent_type,
        "parentId": parent_id,
        "stage": serde_json::Value::Null,
    });
    let url = api_url(
        &state.server_url,
        &format!(
            "/api/projects/{}/folders/{}",
            percent_encode_segment(project_id),
            percent_encode_segment(folder_id)
        ),
    );
    api_request::<ProjectFolder>(
        http,
        reqwest::Method::PATCH,
        &url,
        Some(&state.token),
        Some(&body),
        Some(auth),
    )
    .await
}

async fn move_document(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    document_id: &str,
    parent_type: &str,
    parent_id: Option<&str>,
) -> Result<ProjectDocument, String> {
    let body = json!({
        "parentType": parent_type,
        "parentId": parent_id,
        "stage": serde_json::Value::Null,
    });
    let url = api_url(
        &state.server_url,
        &format!("/api/documents/{}", percent_encode_segment(document_id)),
    );
    api_request::<ProjectDocument>(
        http,
        reqwest::Method::PUT,
        &url,
        Some(&state.token),
        Some(&body),
        Some(auth),
    )
    .await
}

async fn rename_folder(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    project_id: &str,
    folder_id: &str,
    name: &str,
) -> Result<ProjectFolder, String> {
    let body = json!({ "name": name });
    let url = api_url(
        &state.server_url,
        &format!(
            "/api/projects/{}/folders/{}",
            percent_encode_segment(project_id),
            percent_encode_segment(folder_id)
        ),
    );
    api_request::<ProjectFolder>(
        http,
        reqwest::Method::PATCH,
        &url,
        Some(&state.token),
        Some(&body),
        Some(auth),
    )
    .await
}

async fn delete_folder(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    project_id: &str,
    folder_id: &str,
) -> Result<(), String> {
    let url = api_url(
        &state.server_url,
        &format!(
            "/api/projects/{}/folders/{}",
            percent_encode_segment(project_id),
            percent_encode_segment(folder_id)
        ),
    );
    let response = http
        .delete(&url)
        .bearer_auth(&state.token)
        .send()
        .await
        .map_err(|error| format!("删除文件夹请求失败：{error}"))?;
    let status = response.status();
    check_unauthorized(status, auth)?;
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取删除响应失败：{error}"))?;
    if let Ok(envelope) = serde_json::from_str::<ApiEnvelope<Value>>(&text) {
        if !envelope.success {
            return Err(envelope
                .error
                .or(envelope.message)
                .unwrap_or_else(|| format!("删除文件夹失败（HTTP {}）", status.as_u16())));
        }
        if status.is_success() {
            return Ok(());
        }
    }
    if status.is_success() {
        Ok(())
    } else {
        let snippet: String = text.chars().take(200).collect();
        Err(format!(
            "删除文件夹失败（HTTP {}）：{}",
            status.as_u16(),
            snippet
        ))
    }
}

async fn download_attachment_bytes(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    url: &str,
    filename: &str,
) -> Result<Vec<u8>, String> {
    let full_url = resolve_same_origin_attachment_url(&state.server_url, url)
        .ok_or_else(|| "附件地址与服务器不同源，已拒绝下载".to_string())?;
    let response = http
        .get(&full_url)
        .bearer_auth(&state.token)
        .send()
        .await
        .map_err(|error| format!("下载附件失败：{error}"))?;
    let status = response.status();
    check_unauthorized(status, auth)?;
    if !status.is_success() {
        return Err(format!("下载附件失败（HTTP {}）", status.as_u16()));
    }
    let max_bytes = native_io::media_spec_for(filename, None)
        .map(|spec| spec.max_bytes)
        .unwrap_or(native_io::MAX_CHAT_ATTACHMENT_BYTES);
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("读取附件失败：{error}"))?;
    if bytes.is_empty() || bytes.len() as u64 > max_bytes {
        return Err("附件内容为空或超过大小限制".into());
    }
    Ok(bytes.to_vec())
}

/// Safe binary-document save: upload a new file under a temporary title, delete the old
/// document, then rename the new document back to the original title. The old document is never
/// deleted unless the upload succeeded.
async fn replace_file_document(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    document: &ProjectDocument,
    title: &str,
    content: &str,
) -> Result<ProjectDocument, String> {
    let old_id = document.id.clone();
    let orig_title = {
        let trimmed = title.trim();
        if !trimmed.is_empty() {
            trimmed.to_string()
        } else {
            doc_fallback_title(document)
        }
    };
    let orig_filename = document
        .file_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(orig_title.as_str())
        .to_string();
    let mime = document
        .mime_type
        .as_deref()
        .map(str::trim)
        .filter(|mime| !mime.is_empty())
        .unwrap_or("application/octet-stream")
        .to_string();
    let partition = document
        .partition
        .as_deref()
        .map(str::trim)
        .filter(|partition| !partition.is_empty())
        .unwrap_or("collaborative")
        .to_string();
    let temp_title = sync_replace_temp_title(&orig_title, current_timestamp_ms());

    let mut fields: Vec<(&str, String)> = vec![
        ("projectId", document.project_id.clone()),
        ("title", temp_title),
        ("filename", orig_filename.clone()),
        ("mimeType", mime.clone()),
        ("partition", partition),
    ];
    if let Some(parent_type) = document
        .parent_type
        .as_deref()
        .map(str::trim)
        .filter(|parent| !parent.is_empty())
    {
        fields.push(("parentType", parent_type.to_string()));
    }
    if let Some(parent_id) = document
        .parent_id
        .as_deref()
        .map(str::trim)
        .filter(|parent| !parent.is_empty())
    {
        fields.push(("parentId", parent_id.to_string()));
    }

    let uploaded = post_document_upload(
        http,
        state,
        auth,
        &fields,
        &orig_filename,
        &mime,
        content.as_bytes(),
    )
    .await?;
    if uploaded.id.trim().is_empty() {
        return Err("上传成功但未返回新文档".into());
    }
    if uploaded.id == old_id {
        return Err("上传未产生新文档，已保留原文件".into());
    }
    if let Err(error) = delete_document(http, state, auth, &old_id).await {
        let _ = delete_document(http, state, auth, &uploaded.id).await;
        return Err(format!("删除旧文档失败，已撤销替换：{error}"));
    }
    let new_id = uploaded.id.clone();
    match rename_document(http, state, auth, &new_id, &orig_title).await {
        Ok(final_doc) => Ok(final_doc),
        Err(_) => {
            // Old document is already gone and the new upload exists; keep the new id and
            // present the requested title so callers do not point at a deleted document.
            let mut fallback = uploaded;
            fallback.title = orig_title;
            Ok(fallback)
        }
    }
}

fn doc_fallback_title(document: &ProjectDocument) -> String {
    let title = document.title.trim();
    if !title.is_empty() {
        return title.to_string();
    }
    let file_name = document.file_name.as_deref().unwrap_or("").trim();
    if !file_name.is_empty() {
        return file_name.to_string();
    }
    "file".to_string()
}

fn parse_update_check_info(value: &Value) -> Result<UpdateCheckInfo, String> {
    let latest_version = value
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if latest_version.is_empty() {
        return Err("更新信息缺少版本号".into());
    }
    let release_url = value
        .get("html_url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let notes = value
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Ok(UpdateCheckInfo {
        latest_version,
        release_url,
        notes,
        assets: crate::update::parse_release_assets(value),
    })
}


/// Streams a release asset into the temp update directory, emitting progress events.
async fn download_update_asset(
    http: &reqwest::Client,
    sink: &EventSink,
    url: &str,
    file_name: &str,
    version: &str,
) -> Result<std::path::PathBuf, String> {
    use tokio::io::AsyncWriteExt;
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("更新包下载地址无效".into());
    }
    let dir = crate::update::update_download_dir(version);
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|error| format!("创建更新临时目录失败：{error}"))?;
    let target = dir.join(crate::update::safe_asset_file_name(file_name));
    let partial = target.with_extension("part");
    let mut response = http
        .get(url)
        .header(reqwest::header::USER_AGENT, "GTeam-Desktop")
        .send()
        .await
        .map_err(|error| format!("下载更新失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("下载更新失败（HTTP {}）", response.status().as_u16()));
    }
    let total = response.content_length();
    let mut file = tokio::fs::File::create(&partial)
        .await
        .map_err(|error| format!("创建更新文件失败：{error}"))?;
    let mut downloaded: u64 = 0;
    let mut last_emit = std::time::Instant::now();
    sink.emit(ClientEvent::UpdateDownloadProgress { downloaded, total });
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                file.write_all(&chunk)
                    .await
                    .map_err(|error| format!("写入更新文件失败：{error}"))?;
                downloaded += chunk.len() as u64;
                if last_emit.elapsed() >= std::time::Duration::from_millis(120) {
                    last_emit = std::time::Instant::now();
                    sink.emit(ClientEvent::UpdateDownloadProgress { downloaded, total });
                }
            }
            Ok(None) => break,
            Err(error) => {
                let _ = tokio::fs::remove_file(&partial).await;
                return Err(format!("下载更新中断：{error}"));
            }
        }
    }
    file.flush()
        .await
        .map_err(|error| format!("写入更新文件失败：{error}"))?;
    drop(file);
    if downloaded == 0 {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err("下载的更新包为空".into());
    }
    tokio::fs::rename(&partial, &target)
        .await
        .map_err(|error| format!("保存更新文件失败：{error}"))?;
    sink.emit(ClientEvent::UpdateDownloadProgress {
        downloaded,
        total: total.or(Some(downloaded)),
    });
    Ok(target)
}

fn is_ws_unauthorized_error(error: &tokio_tungstenite::tungstenite::Error) -> bool {
    match error {
        tokio_tungstenite::tungstenite::Error::Http(response) => {
            response.status().as_u16() == 401
        }
        other => {
            let text = other.to_string();
            text.contains("401") && text.to_ascii_lowercase().contains("unauthorized")
        }
    }
}

fn current_hello_message(
    repo_roots: &Arc<RwLock<HashMap<String, String>>>,
    runner_mode: &Arc<RwLock<RunnerModeState>>,
) -> String {
    let mut project_ids: Vec<String> = repo_roots
        .read()
        .map(|roots| roots.keys().cloned().collect())
        .unwrap_or_default();
    project_ids.sort();
    runner_mode
        .read()
        .map(|state| state.hello_message(&project_ids))
        .unwrap_or_else(|_| {
            runner_hello_message_with_mode(&project_ids, "builtin_readonly", None)
        })
}

fn build_cli_prompt(payload: &RunnerTaskAssignedPayload) -> String {
    let mut lines = Vec::new();
    if let Some(summary) = payload.context_summary.as_deref() {
        let trimmed = summary.trim();
        if !trimmed.is_empty() {
            lines.push(format!(
                "【项目上下文摘要】\n{}",
                redact_secrets(trimmed)
            ));
        }
    }
    lines.push("【项目群最近对话】".to_string());
    for message in &payload.messages {
        let tag = if message.sender_type == "agent" {
            "Agent"
        } else {
            "成员"
        };
        lines.push(format!(
            "[{tag}] {}: {}",
            message.sender_name,
            redact_secrets(&message.content)
        ));
    }
    lines.push(
        "请基于当前绑定的本地仓库回答以上群聊请求，只输出简洁、可直接回复群聊的中文结果。"
            .to_string(),
    );
    lines.join("\n")
}

fn clear_cli_cancel(
    cli_cancels: &Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    task_id: &str,
) {
    if let Ok(mut cancels) = cli_cancels.lock() {
        cancels.remove(task_id);
    }
}

#[allow(clippy::too_many_arguments)]
async fn post_cli_reply(
    http: &reqwest::Client,
    server_url: &str,
    token: &str,
    project_id: &str,
    seat_id: &str,
    task_id: &str,
    reply_to: Option<&str>,
    content: &str,
    auth: &AuthContext,
) -> Result<(), String> {
    let url = api_url(
        server_url,
        &format!(
            "/api/projects/{}/chat/messages",
            percent_encode_segment(project_id)
        ),
    );
    let mut body = json!({
        "content": content,
        "messageKind": "chat",
        "asAgentSeatId": seat_id,
        "runnerTaskId": task_id,
    });
    if let Some(reply_to) = reply_to {
        body["replyToMessageId"] = json!(reply_to);
    }
    let response = http
        .post(&url)
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .map_err(|error| format!("AI 助手回复入群请求失败：{error}"))?;
    let status = response.status();
    check_unauthorized(status, auth)?;
    if !status.is_success() {
        let snippet: String = response
            .text()
            .await
            .unwrap_or_default()
            .chars()
            .take(200)
            .collect();
        return Err(format!(
            "AI 助手回复入群失败（HTTP {}）：{}",
            status.as_u16(),
            redact_secrets(&snippet)
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn dispatch_external_cli_task(
    event: &WsServerEvent,
    config: CliAdapterConfig,
    server_url: &str,
    token: &str,
    http: &reqwest::Client,
    repo_roots: &Arc<RwLock<HashMap<String, String>>>,
    cli_cancels: &Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    repo_lock: &Arc<tokio::sync::Mutex<()>>,
    ws_tx: &UnboundedSender<String>,
    auth: &AuthContext,
    sink: &EventSink,
) {
    let Ok(payload) = event.payload_as::<RunnerTaskAssignedPayload>() else {
        return;
    };
    let task_id = payload.task_id().to_string();
    let project_id = payload.project_id().to_string();
    let seat_id = payload.seat_id().to_string();
    if task_id.is_empty() || project_id.is_empty() || seat_id.is_empty() {
        return;
    }
    let reply_to = payload.reply_to_message_id().map(str::to_string);
    let repo_root = repo_roots
        .read()
        .ok()
        .and_then(|roots| roots.get(&project_id).cloned())
        .unwrap_or_default();
    let prompt = build_cli_prompt(&payload);
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut cancels) = cli_cancels.lock() {
        cancels.insert(task_id.clone(), Arc::clone(&cancel));
    }

    let server_url = server_url.to_string();
    let token = token.to_string();
    let http = http.clone();
    let cli_cancels = Arc::clone(cli_cancels);
    let repo_lock = Arc::clone(repo_lock);
    let ws_tx = ws_tx.clone();
    let auth = auth.clone();
    let sink = sink.clone();
    let adapter_name = config.adapter_name.clone();
    let round = payload.task.round;
    let prompt_summary = payload
        .messages
        .iter()
        .rev()
        .find(|message| !message.content.trim().is_empty())
        .map(|message| {
            let cleaned = message.content.split_whitespace().collect::<Vec<_>>().join(" ");
            let redacted = redact_secrets(&cleaned);
            if redacted.chars().count() > 40 {
                format!("{}…", redacted.chars().take(40).collect::<String>())
            } else {
                redacted
            }
        })
        .or_else(|| {
            payload
                .context_summary
                .as_deref()
                .filter(|summary| !summary.trim().is_empty())
                .map(|summary| summary.trim().to_string())
        })
        .unwrap_or_else(|| "处理群聊请求".to_string());

    tokio::spawn(async move {
        let progress = |status: &str, step: Option<&str>, summary: Option<String>| {
            RunnerProgress {
                task_id: task_id.clone(),
                project_id: project_id.clone(),
                round,
                status: status.to_string(),
                prompt_summary: prompt_summary.clone(),
                step_label: step.map(str::to_string),
                tool_calls: vec![format!("外部 CLI：{adapter_name}")],
                output_summary: summary,
            }
        };
        sink.emit(ClientEvent::TaskProgress {
            adapter_or_name: adapter_name.clone(),
            progress: progress("running", Some("准备中"), None),
        });
        let _ = ws_tx.send(runner_task_status_message(&task_id, "running", None));
        let outcome: Result<String, String> = async {
            if repo_root.trim().is_empty() {
                return Err(
                    "当前项目尚未绑定本地代码仓库目录，外部 CLI 助手无法执行".to_string(),
                );
            }
            // Repo root lock: serialize CLI tasks touching the bound repository; allow cancel
            // while waiting for the lock.
            let _repo_guard = loop {
                if cancel.load(Ordering::SeqCst) {
                    return Err("外部 CLI 执行已取消".to_string());
                }
                match tokio::time::timeout(
                    Duration::from_millis(100),
                    repo_lock.lock(),
                )
                .await
                {
                    Ok(guard) => break guard,
                    Err(_) => continue,
                }
            };
            if cancel.load(Ordering::SeqCst) {
                return Err("外部 CLI 执行已取消".to_string());
            }
            let cfg = config.clone();
            let root = repo_root.clone();
            let prompt = prompt.clone();
            let cancel_flag = Arc::clone(&cancel);
            match tokio::task::spawn_blocking(move || {
                cli_adapter::execute_cli_adapter(&cfg, Path::new(&root), &prompt, &cancel_flag)
            })
            .await
            {
                Ok(result) => result,
                Err(error) => Err(format!("外部 CLI 执行线程异常：{error}")),
            }
        }
        .await;

        clear_cli_cancel(&cli_cancels, &task_id);

        match outcome {
            Ok(output) => {
                let content = output.trim().to_string();
                if content.is_empty() {
                    sink.emit(ClientEvent::TaskProgress {
                        adapter_or_name: adapter_name.clone(),
                        progress: progress(
                            "failed",
                            Some("处理失败"),
                            Some("外部 CLI 未返回任何输出".to_string()),
                        ),
                    });
                    let _ = ws_tx.send(runner_task_status_message(
                        &task_id,
                        "failed",
                        Some("外部 CLI 未返回任何输出"),
                    ));
                    return;
                }
                match post_cli_reply(
                    &http,
                    &server_url,
                    &token,
                    &project_id,
                    &seat_id,
                    &task_id,
                    reply_to.as_deref(),
                    &content,
                    &auth,
                )
                .await
                {
                    Ok(()) => {
                        let summary: String = content.chars().take(120).collect();
                        sink.emit(ClientEvent::TaskProgress {
                            adapter_or_name: adapter_name.clone(),
                            progress: progress("completed", Some("已完成"), Some(summary)),
                        });
                    }
                    Err(error) => {
                        let redacted = redact_secrets(&error);
                        sink.emit(ClientEvent::TaskProgress {
                            adapter_or_name: adapter_name.clone(),
                            progress: progress(
                                "failed",
                                Some("处理失败"),
                                Some(redacted.clone()),
                            ),
                        });
                        let _ = ws_tx.send(runner_task_status_message(
                            &task_id,
                            "failed",
                            Some(&redacted),
                        ));
                    }
                }
            }
            Err(error) => {
                if cancel.load(Ordering::SeqCst) {
                    sink.emit(ClientEvent::TaskProgress {
                        adapter_or_name: adapter_name.clone(),
                        progress: progress("canceled", Some("已取消"), None),
                    });
                    let _ = ws_tx.send(runner_task_status_message(&task_id, "canceled", None));
                } else {
                    let redacted = redact_secrets(&error);
                    sink.emit(ClientEvent::TaskProgress {
                        adapter_or_name: adapter_name.clone(),
                        progress: progress(
                            "failed",
                            Some("处理失败"),
                            Some(redacted.clone()),
                        ),
                    });
                    let _ = ws_tx.send(runner_task_status_message(
                        &task_id,
                        "failed",
                        Some(&redacted),
                    ));
                }
            }
        }
    });
}

#[allow(clippy::too_many_arguments)]
fn start_realtime_session(
    base: &str,
    token: &str,
    http: &reqwest::Client,
    sink: &EventSink,
    auth: &AuthContext,
    repo_roots: &Arc<RwLock<HashMap<String, String>>>,
    runner_mode: &Arc<RwLock<RunnerModeState>>,
    cli_cancels: &Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    cli_repo_lock: &Arc<tokio::sync::Mutex<()>>,
    active_project: &Arc<Mutex<Option<String>>>,
    active_generation: &Arc<Mutex<u64>>,
    ws_control: &mut Option<UnboundedSender<WsControl>>,
) -> AgentRunnerEngine {
    if let Some(control) = ws_control.take() {
        let _ = control.send(WsControl::Close);
    }
    if let Ok(mut roots) = repo_roots.write() {
        roots.clear();
    }
    if let Ok(mut state) = runner_mode.write() {
        *state = RunnerModeState::default();
    }
    if let Ok(mut cancels) = cli_cancels.lock() {
        cancels.clear();
    }
    if let Ok(mut active) = active_project.lock() {
        *active = None;
    }
    let (out_tx, out_rx) = unbounded_channel::<String>();
    let (control_tx, control_rx) = unbounded_channel::<WsControl>();
    let runner = AgentRunnerEngine::new(
        RunnerConfig::new(base, token),
        Arc::clone(repo_roots),
        out_tx.clone(),
    );
    {
        let progress_sink = sink.clone();
        runner.set_progress_listener(move |progress| {
            progress_sink.emit(ClientEvent::TaskProgress {
                adapter_or_name: "AI 助手".to_string(),
                progress,
            });
        });
    }
    let ws_engine = runner.clone();
    let ws_sink = sink.clone();
    let ws_auth = auth.clone();
    let ws_base = base.to_string();
    let ws_token = token.to_string();
    let ws_roots = Arc::clone(repo_roots);
    let ws_mode = Arc::clone(runner_mode);
    let ws_cancels = Arc::clone(cli_cancels);
    let ws_repo_lock = Arc::clone(cli_repo_lock);
    let ws_active = Arc::clone(active_project);
    let ws_generation = Arc::clone(active_generation);
    let ws_tx = out_tx.clone();
    let ws_http = http.clone();
    tokio::spawn(async move {
        ws_session(
            ws_base, ws_token, control_rx, out_rx, ws_engine, ws_roots, ws_mode, ws_cancels,
            ws_repo_lock, ws_active, ws_generation, ws_tx, ws_http, ws_sink, ws_auth,
        )
        .await;
    });
    // Keep the original sender alive through the engine and ws_session.
    drop(out_tx);
    *ws_control = Some(control_tx);
    runner
}

async fn catch_up_active_project(
    http: &reqwest::Client,
    server_url: &str,
    token: &str,
    active_project: &Arc<Mutex<Option<String>>>,
    active_generation: &Arc<Mutex<u64>>,
    auth: &AuthContext,
    sink: &EventSink,
) {
    let Some(project_id) = active_project
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
    else {
        return;
    };
    let generation = active_generation
        .lock()
        .ok()
        .map(|guard| *guard)
        .unwrap_or(0);
    let url = api_url(
        server_url,
        &format!(
            "/api/projects/{}/chat/messages?filter=all",
            percent_encode_segment(&project_id)
        ),
    );
    match api_request::<MessagesData>(
        http,
        reqwest::Method::GET,
        &url,
        Some(token),
        None,
        Some(auth),
    )
    .await
    {
        Ok(data) => {
            sink.emit(ClientEvent::TypingUpdated {
                project_id: project_id.clone(),
                actors: data.typing_actors,
            });
            sink.emit(ClientEvent::MessagesLoaded {
                project_id,
                filter: "all".to_string(),
                messages: data.messages,
                has_more: data.has_more,
                generation,
            });
        }
        Err(error) => {
            if error != AUTH_EXPIRED_MESSAGE {
                sink.emit(ClientEvent::Info(format!("重连后同步消息失败：{error}")));
            }
        }
    }
}

#[derive(Clone)]
pub(crate) struct ClientShared {
    pub(crate) http: reqwest::Client,
    pub(crate) media_http: reqwest::Client,
    pub(crate) auth: AuthContext,
    pub(crate) sink: EventSink,
    pub(crate) attachment_semaphore: Arc<tokio::sync::Semaphore>,
}

fn parse_retry_after_seconds(body: &Value, header: Option<&str>) -> Option<u64> {
    let from_number = |value: &Value| -> Option<u64> {
        value.as_u64().or_else(|| {
            value
                .as_f64()
                .filter(|number| number.is_finite() && *number > 0.0)
                .map(|number| number.ceil() as u64)
        })
    };
    let data = body.get("data").unwrap_or(body);
    let from_body = data
        .get("retryAfterSeconds")
        .or_else(|| body.get("retryAfterSeconds"))
        .or_else(|| data.get("retry_after_seconds"))
        .or_else(|| body.get("retry_after_seconds"))
        .and_then(from_number);
    from_body.or_else(|| {
        header
            .and_then(|value| value.trim().parse::<u64>().ok())
            .filter(|seconds| *seconds > 0)
    })
}

fn response_error_text(body: &Value, status: reqwest::StatusCode) -> String {
    let non_empty = |value: Option<&Value>| -> Option<String> {
        value
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    let data = body.get("data");
    non_empty(body.get("error"))
        .or_else(|| data.and_then(|d| non_empty(d.get("error"))))
        .or_else(|| non_empty(body.get("message")))
        .or_else(|| data.and_then(|d| non_empty(d.get("message"))))
        .unwrap_or_else(|| format!("请求失败（HTTP {}）", status.as_u16()))
}

async fn request_password_reset_code_async(
    http: &reqwest::Client,
    server_url: &str,
    email: &str,
    sink: &EventSink,
) {
    let base = normalize_server_url(server_url);
    if base.is_empty() {
        sink.emit(ClientEvent::PasswordResetFailed {
            error: "服务器地址不能为空".into(),
            retry_after_seconds: None,
        });
        return;
    }
    if let Err(error) = validate_reset_email(email) {
        sink.emit(ClientEvent::PasswordResetFailed {
            error,
            retry_after_seconds: None,
        });
        return;
    }
    let url = api_url(&base, "/api/auth/forgot-password");
    let response = match http
        .post(&url)
        .json(&json!({ "email": email.trim() }))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            sink.emit(ClientEvent::PasswordResetFailed {
                error: format!("网络请求失败：{error}"),
                retry_after_seconds: None,
            });
            return;
        }
    };
    let status = response.status();
    let retry_header = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let text = match response.text().await {
        Ok(text) => text,
        Err(error) => {
            sink.emit(ClientEvent::PasswordResetFailed {
                error: format!("读取响应失败：{error}"),
                retry_after_seconds: None,
            });
            return;
        }
    };
    let value = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    if status.is_success() {
        let data = value.get("data");
        let cooldown_seconds = data
            .and_then(|d| d.get("cooldownSeconds"))
            .or_else(|| value.get("cooldownSeconds"))
            .and_then(Value::as_u64)
            .unwrap_or(60);
        let message = data
            .and_then(|d| d.get("message"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .or_else(|| {
                value
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
            })
            .map(str::to_string)
            .unwrap_or_else(|| {
                "如果该邮箱已注册，我们已发送 6 位验证码，请查收邮件。".to_string()
            });
        sink.emit(ClientEvent::PasswordResetCodeSent {
            message,
            cooldown_seconds,
        });
        return;
    }
    let error = response_error_text(&value, status);
    let retry_after_seconds = parse_retry_after_seconds(&value, retry_header.as_deref());
    let retry_after_seconds = if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        retry_after_seconds.or(Some(60))
    } else {
        retry_after_seconds
    };
    sink.emit(ClientEvent::PasswordResetFailed {
        error,
        retry_after_seconds,
    });
}

async fn submit_password_reset_async(
    http: &reqwest::Client,
    server_url: &str,
    email: &str,
    code: &str,
    new_password: &str,
    sink: &EventSink,
) {
    let base = normalize_server_url(server_url);
    if base.is_empty() {
        sink.emit(ClientEvent::PasswordResetFailed {
            error: "服务器地址不能为空".into(),
            retry_after_seconds: None,
        });
        return;
    }
    if let Err(error) = validate_reset_password_input(email, code, new_password) {
        sink.emit(ClientEvent::PasswordResetFailed {
            error,
            retry_after_seconds: None,
        });
        return;
    }
    let url = api_url(&base, "/api/auth/reset-password");
    let response = match http
        .post(&url)
        .json(&json!({
            "email": email.trim(),
            "code": code.trim(),
            "newPassword": new_password,
        }))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            sink.emit(ClientEvent::PasswordResetFailed {
                error: format!("网络请求失败：{error}"),
                retry_after_seconds: None,
            });
            return;
        }
    };
    let status = response.status();
    let retry_header = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let text = match response.text().await {
        Ok(text) => text,
        Err(error) => {
            sink.emit(ClientEvent::PasswordResetFailed {
                error: format!("读取响应失败：{error}"),
                retry_after_seconds: None,
            });
            return;
        }
    };
    let value = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    if status.is_success() {
        let message = value
            .get("data")
            .and_then(|d| d.get("message"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .or_else(|| {
                value
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
            })
            .unwrap_or("密码已重置，请使用新密码登录")
            .to_string();
        sink.emit(ClientEvent::PasswordResetSucceeded { message });
        return;
    }
    let error = response_error_text(&value, status);
    let retry_after_seconds = parse_retry_after_seconds(&value, retry_header.as_deref());
    sink.emit(ClientEvent::PasswordResetFailed {
        error,
        retry_after_seconds,
    });
}

async fn update_nickname_request(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    name: &str,
) -> Result<User, String> {
    let trimmed = validate_nickname(name)?;
    let url = api_url(&state.server_url, "/api/auth/me");
    let value = api_request::<Value>(
        http,
        reqwest::Method::PUT,
        &url,
        Some(&state.token),
        Some(&json!({ "name": trimmed })),
        Some(auth),
    )
    .await?;
    parse_profile_user(value)
}

async fn upload_avatar_request(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    file_name: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Result<User, String> {
    let (filename, mime) = validate_avatar_upload(file_name, mime_type, bytes)?;
    let boundary = next_multipart_boundary();
    let body = build_multipart_body(&boundary, &filename, &mime, bytes);
    let url = api_url(&state.server_url, "/api/auth/me/avatar");
    let response = http
        .post(&url)
        .bearer_auth(&state.token)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .map_err(|error| format!("上传头像失败：{error}"))?;
    let status = response.status();
    check_unauthorized(status, auth).map_err(|error| format!("上传头像失败：{error}"))?;
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取上传响应失败：{error}"))?;
    let value = decode_envelope::<Value>(status, &text)
        .map_err(|error| format!("上传头像失败：{error}"))?;
    parse_profile_user(value)
}

async fn delete_avatar_request(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
) -> Result<User, String> {
    let url = api_url(&state.server_url, "/api/auth/me/avatar");
    let response = http
        .delete(&url)
        .bearer_auth(&state.token)
        .send()
        .await
        .map_err(|error| format!("删除头像失败：{error}"))?;
    let status = response.status();
    check_unauthorized(status, auth).map_err(|error| format!("删除头像失败：{error}"))?;
    let text = response.text().await.unwrap_or_default();
    let envelope = serde_json::from_str::<ApiEnvelope<Value>>(&text).ok();
    if let Some(envelope) = envelope.as_ref() {
        if !envelope.success {
            return Err(envelope
                .error
                .clone()
                .or_else(|| envelope.message.clone())
                .unwrap_or_else(|| format!("删除头像失败（HTTP {}）", status.as_u16())));
        }
    } else if !status.is_success() {
        let snippet: String = text.chars().take(200).collect();
        return Err(format!("删除头像失败（HTTP {}）：{}", status.as_u16(), snippet));
    }
    if let Some(data) = envelope.and_then(|env| env.data).filter(|data| !data.is_null()) {
        if let Ok(user) = parse_profile_user(data.clone()) {
            return Ok(user);
        }
    }
    let mut user = state.user.clone();
    user.avatar_url = None;
    Ok(user)
}

async fn fetch_avatar_bytes(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    avatar_url: &str,
) -> Result<Vec<u8>, String> {
    let trimmed = avatar_url.trim();
    if trimmed.is_empty() {
        return Err("头像地址为空".into());
    }
    let full_url = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        resolve_same_origin_attachment_url(&state.server_url, trimmed)
            .ok_or_else(|| "头像地址与服务器不同源，已拒绝加载".to_string())?
    } else if trimmed.starts_with("//") {
        return Err("头像地址无效，已拒绝加载".into());
    } else if trimmed.starts_with('/') {
        resolve_same_origin_attachment_url(&state.server_url, trimmed)
            .ok_or_else(|| "头像地址与服务器不同源，已拒绝加载".to_string())?
    } else {
        resolve_same_origin_attachment_url(&state.server_url, &format!("/{trimmed}"))
            .ok_or_else(|| "头像地址与服务器不同源，已拒绝加载".to_string())?
    };
    let response = http
        .get(&full_url)
        .bearer_auth(&state.token)
        .send()
        .await
        .map_err(|error| format!("加载头像失败：{error}"))?;
    let status = response.status();
    check_unauthorized(status, auth)?;
    if !status.is_success() {
        return Err(format!("加载头像失败（HTTP {}）", status.as_u16()));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("读取头像失败：{error}"))?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_AVATAR_BYTES {
        return Err("头像内容为空或超过 5MB 限制".into());
    }
    Ok(bytes.to_vec())
}

fn spawn_async_command(command: ClientCommand, shared: ClientShared) {
    tokio::spawn(async move {
        handle_async_command(command, shared).await;
    });
}

fn parse_invites_payload(value: Value) -> Result<Vec<TeamInvite>, String> {
    let payload = if value.is_array() {
        value
    } else if let Some(invites) = value.get("invites") {
        invites.clone()
    } else if let Some(invites) = value.get("data").and_then(|data| data.get("invites")) {
        invites.clone()
    } else if value.is_null() {
        Value::Array(Vec::new())
    } else {
        return Err("解析邀请列表失败：响应格式无效".to_string());
    };
    serde_json::from_value::<Vec<TeamInvite>>(payload)
        .map_err(|error| format!("解析邀请列表失败：{error}"))
}

/// Parses a `POST /api/auth/join-invite` response from either an envelope (`{ success, data }`)
/// or a top-level payload (`{ user, token, teamId, teamName, isAdmin }`).
pub(crate) fn parse_join_invite_response(
    status: reqwest::StatusCode,
    text: &str,
) -> Result<JoinInviteResponse, String> {
    let value = serde_json::from_str::<Value>(text)
        .map_err(|error| format!("解析加入团队响应失败：{error}"))?;
    let success_flag = value.get("success").and_then(Value::as_bool);
    let data = value.get("data").filter(|data| data.is_object());
    if !status.is_success() || success_flag == Some(false) {
        return Err(response_error_text(&value, status));
    }
    let payload = data.cloned().unwrap_or(value);
    let joined: JoinInviteResponse = serde_json::from_value(payload)
        .map_err(|error| format!("解析加入团队响应失败：{error}"))?;
    if joined.token.trim().is_empty() {
        return Err("服务器未返回登录凭证".into());
    }
    Ok(joined)
}

async fn create_invite_request(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    team_id: &str,
    expires_in_days: Option<u32>,
    max_uses: Option<u32>,
) -> Result<TeamInvite, String> {
    let team_id = team_id.trim();
    if team_id.is_empty() {
        return Err("缺少团队 ID".into());
    }
    let mut body = json!({ "teamId": team_id });
    if let Some(days) = expires_in_days {
        body["expiresInDays"] = json!(days);
    }
    if let Some(max_uses) = max_uses {
        body["maxUses"] = json!(max_uses);
    }
    api_request::<TeamInvite>(
        http,
        reqwest::Method::POST,
        &create_invite_url(&state.server_url),
        Some(&state.token),
        Some(&body),
        Some(auth),
    )
    .await
}

async fn fetch_invites_request(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    team_id: &str,
) -> Result<Vec<TeamInvite>, String> {
    let team_id = team_id.trim();
    if team_id.is_empty() {
        return Err("缺少团队 ID".into());
    }
    let value = api_request::<Value>(
        http,
        reqwest::Method::GET,
        &invites_list_url(&state.server_url, team_id),
        Some(&state.token),
        None,
        Some(auth),
    )
    .await?;
    parse_invites_payload(value)
}

async fn delete_invite_request(
    http: &reqwest::Client,
    state: &AuthState,
    auth: &AuthContext,
    invite_id: &str,
) -> Result<(), String> {
    let invite_id = invite_id.trim();
    if invite_id.is_empty() {
        return Err("缺少邀请 ID".into());
    }
    let response = http
        .delete(&invite_delete_url(&state.server_url, invite_id))
        .bearer_auth(&state.token)
        .send()
        .await
        .map_err(|error| format!("撤销邀请请求失败：{error}"))?;
    let status = response.status();
    check_unauthorized(status, auth)?;
    let text = response.text().await.unwrap_or_default();
    if let Ok(envelope) = serde_json::from_str::<ApiEnvelope<Value>>(&text) {
        if !envelope.success {
            return Err(envelope
                .error
                .or(envelope.message)
                .unwrap_or_else(|| format!("撤销邀请失败（HTTP {}）", status.as_u16())));
        }
        if status.is_success() {
            return Ok(());
        }
    }
    if status.is_success() {
        Ok(())
    } else {
        let snippet: String = text.chars().take(200).collect();
        Err(format!("撤销邀请失败（HTTP {}）：{}", status.as_u16(), snippet))
    }
}

async fn handle_async_command(command: ClientCommand, shared: ClientShared) {
    let sink = shared.sink.clone();
    let auth = shared.auth.clone();
    match command {
        ClientCommand::Login { .. }
        | ClientCommand::RestoreSession { .. }
        | ClientCommand::JoinInvite { .. }
        | ClientCommand::ConfigureRunnerMode { .. }
        | ClientCommand::CancelTask { .. }
        | ClientCommand::SetProjectRepoRoot { .. }
        | ClientCommand::Logout
        | ClientCommand::SelectProject { .. }
        | ClientCommand::SetTyping { .. } => {}
        ClientCommand::RequestPasswordResetCode { server_url, email } => {
            request_password_reset_code_async(&shared.http, &server_url, &email, &sink).await;
        }
        ClientCommand::SubmitPasswordReset {
            server_url,
            email,
            code,
            new_password,
        } => {
            submit_password_reset_async(
                &shared.http,
                &server_url,
                &email,
                &code,
                &new_password,
                &sink,
            )
            .await;
        }
        ClientCommand::FetchProjects => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            match api_request::<Vec<Project>>(
                &shared.http,
                reqwest::Method::GET,
                &api_url(&state.server_url, "/api/projects"),
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(projects) => sink.emit(ClientEvent::ProjectsLoaded(projects)),
                Err(error) => sink.emit(ClientEvent::Error(format!("获取项目组失败：{error}"))),
            }
        }
        ClientCommand::CreateProject {
            team_id,
            name,
            description,
            git_repo_url,
            accent_color,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::ProjectMutationFailed {
                    action: "创建项目".into(),
                    error: "尚未登录".into(),
                });
                return;
            };
            let body = match build_create_project_body(
                &team_id,
                &name,
                description.as_deref(),
                git_repo_url.as_deref(),
                accent_color.as_deref(),
            ) {
                Ok(body) => body,
                Err(error) => {
                    sink.emit(ClientEvent::ProjectMutationFailed {
                        action: "创建项目".into(),
                        error,
                    });
                    return;
                }
            };
            match api_request::<Project>(
                &shared.http,
                reqwest::Method::POST,
                &api_url(&state.server_url, "/api/projects"),
                Some(&state.token),
                Some(&body),
                Some(&auth),
            )
            .await
            {
                Ok(project) => sink.emit(ClientEvent::ProjectCreated(project)),
                Err(error) => sink.emit(ClientEvent::ProjectMutationFailed {
                    action: "创建项目".into(),
                    error,
                }),
            }
        }
        ClientCommand::UpdateProject {
            project_id,
            name,
            description,
            git_repo_url,
            accent_color,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::ProjectMutationFailed {
                    action: "更新项目".into(),
                    error: "尚未登录".into(),
                });
                return;
            };
            let body = match build_update_project_body(
                name.as_deref(),
                description.as_deref(),
                git_repo_url.as_deref(),
                accent_color.as_deref(),
            ) {
                Ok(body) => body,
                Err(error) => {
                    sink.emit(ClientEvent::ProjectMutationFailed {
                        action: "更新项目".into(),
                        error,
                    });
                    return;
                }
            };
            let path = format!("/api/projects/{}", percent_encode_segment(&project_id));
            match api_request::<Project>(
                &shared.http,
                reqwest::Method::PUT,
                &api_url(&state.server_url, &path),
                Some(&state.token),
                Some(&body),
                Some(&auth),
            )
            .await
            {
                Ok(project) => sink.emit(ClientEvent::ProjectUpdated(project)),
                Err(error) => sink.emit(ClientEvent::ProjectMutationFailed {
                    action: "更新项目".into(),
                    error,
                }),
            }
        }
        ClientCommand::ArchiveProject { project_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::ProjectMutationFailed {
                    action: "归档项目".into(),
                    error: "尚未登录".into(),
                });
                return;
            };
            let path = format!("/api/projects/{}/archive", percent_encode_segment(&project_id));
            match api_request::<Project>(
                &shared.http,
                reqwest::Method::POST,
                &api_url(&state.server_url, &path),
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(project) => sink.emit(ClientEvent::ProjectUpdated(project)),
                Err(error) => sink.emit(ClientEvent::ProjectMutationFailed {
                    action: "归档项目".into(),
                    error,
                }),
            }
        }
        ClientCommand::UnarchiveProject { project_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::ProjectMutationFailed {
                    action: "取消归档".into(),
                    error: "尚未登录".into(),
                });
                return;
            };
            let path = format!("/api/projects/{}/unarchive", percent_encode_segment(&project_id));
            match api_request::<Project>(
                &shared.http,
                reqwest::Method::POST,
                &api_url(&state.server_url, &path),
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(project) => sink.emit(ClientEvent::ProjectUpdated(project)),
                Err(error) => sink.emit(ClientEvent::ProjectMutationFailed {
                    action: "取消归档".into(),
                    error,
                }),
            }
        }
        ClientCommand::DeleteProject { project_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::ProjectMutationFailed {
                    action: "删除项目".into(),
                    error: "尚未登录".into(),
                });
                return;
            };
            let path = format!("/api/projects/{}", percent_encode_segment(&project_id));
            let url = api_url(&state.server_url, &path);
            let result = async {
                let response = shared
                    .http
                    .delete(&url)
                    .bearer_auth(&state.token)
                    .send()
                    .await
                    .map_err(|error| format!("请求失败：{error}"))?;
                let status = response.status();
                check_unauthorized(status, &auth)?;
                let text = response.text().await.unwrap_or_default();
                if let Ok(envelope) = serde_json::from_str::<ApiEnvelope<Value>>(&text) {
                    if !envelope.success {
                        return Err(envelope
                            .error
                            .or(envelope.message)
                            .unwrap_or_else(|| format!("删除项目失败（HTTP {}）", status.as_u16())));
                    }
                    if status.is_success() {
                        return Ok(());
                    }
                }
                if status.is_success() {
                    Ok(())
                } else {
                    let snippet: String = text.chars().take(200).collect();
                    Err(format!("删除项目失败（HTTP {}）：{}", status.as_u16(), snippet))
                }
            }
            .await;
            match result {
                Ok(()) => sink.emit(ClientEvent::ProjectDeleted {
                    project_id,
                    name: None,
                }),
                Err(error) => sink.emit(ClientEvent::ProjectMutationFailed {
                    action: "删除项目".into(),
                    error,
                }),
            }
        }
        ClientCommand::FetchMessages {
            project_id,
            filter,
            generation,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let filter = if matches!(filter.as_str(), "all" | "decisions" | "artifacts") {
                filter
            } else {
                "all".to_string()
            };
            let url = api_url(
                &state.server_url,
                &format!(
                    "/api/projects/{}/chat/messages?filter={}",
                    percent_encode_segment(&project_id),
                    filter
                ),
            );
            match api_request::<MessagesData>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(data) => {
                    sink.emit(ClientEvent::TypingUpdated {
                        project_id: project_id.clone(),
                        actors: data.typing_actors,
                    });
                    sink.emit(ClientEvent::MessagesLoaded {
                        project_id,
                        filter,
                        messages: data.messages,
                        has_more: data.has_more,
                        generation,
                    });
                }
                Err(error) => sink.emit(ClientEvent::Error(format!("获取聊天消息失败：{error}"))),
            }
        }
        ClientCommand::FetchOlderMessages {
            project_id,
            before_id,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let url = api_url(
                &state.server_url,
                &format!(
                    "/api/projects/{}/chat/messages?before={}&limit=50",
                    percent_encode_segment(&project_id),
                    percent_encode_segment(&before_id)
                ),
            );
            match api_request::<MessagesData>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(data) => sink.emit(ClientEvent::OlderMessagesLoaded {
                    project_id,
                    messages: data.messages,
                    has_more: data.has_more,
                }),
                Err(error) => sink.emit(ClientEvent::Error(format!("获取更早消息失败：{error}"))),
            }
        }
        ClientCommand::SendMessage {
            project_id,
            content,
            message_kind,
            reply_to_message_id,
            as_agent_seat_id,
            runner_task_id,
            mentions,
            attachment_ids,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let topics = extract_chat_topics(&content);
            let payload = SendMessageRequest {
                content,
                message_kind: if message_kind.is_empty() {
                    "chat".into()
                } else {
                    message_kind
                },
                reply_to_message_id,
                as_agent_seat_id,
                runner_task_id,
                mentions,
                attachment_ids,
                topics,
            };
            let body = match serde_json::to_value(&payload) {
                Ok(value) => value,
                Err(error) => {
                    sink.emit(ClientEvent::Error(format!("序列化消息失败：{error}")));
                    return;
                }
            };
            let url = api_url(
                &state.server_url,
                &format!(
                    "/api/projects/{}/chat/messages",
                    percent_encode_segment(&project_id)
                ),
            );
            match api_request::<ChatMessage>(
                &shared.http,
                reqwest::Method::POST,
                &url,
                Some(&state.token),
                Some(&body),
                Some(&auth),
            )
            .await
            {
                Ok(message) => {
                    sink.emit(ClientEvent::MessageCreated(message.clone()));
                    sink.emit(ClientEvent::MessageSent {
                        project_id,
                        message,
                    });
                }
                Err(error) => sink.emit(ClientEvent::MessageSendFailed {
                    project_id,
                    error: format!("发送消息失败：{error}"),
                }),
            }
        }
        ClientCommand::UploadAttachment {
            project_id,
            file_path,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::AttachmentUploadFailed {
                    project_id,
                    error: "尚未登录".into(),
                });
                return;
            };
            let path = PathBuf::from(file_path.trim());
            match upload_attachment_from_path(&shared.media_http, &state, &auth, &project_id, &path)
                .await
            {
                Ok(attachment_ids) => sink.emit(ClientEvent::AttachmentUploaded {
                    project_id,
                    attachment_ids,
                }),
                Err(error) => sink.emit(ClientEvent::AttachmentUploadFailed {
                    project_id,
                    error,
                }),
            }
        }
        ClientCommand::UploadAttachmentFromPath { project_id, path } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::AttachmentUploadFailed {
                    project_id,
                    error: "尚未登录".into(),
                });
                return;
            };
            match upload_attachment_from_path(&shared.media_http, &state, &auth, &project_id, &path)
                .await
            {
                Ok(attachment_ids) => sink.emit(ClientEvent::AttachmentUploaded {
                    project_id,
                    attachment_ids,
                }),
                Err(error) => sink.emit(ClientEvent::AttachmentUploadFailed {
                    project_id,
                    error,
                }),
            }
        }
        ClientCommand::ReadLocalFile { path } => {
            let metadata = match tokio::fs::metadata(&path).await {
                Ok(metadata) => metadata,
                Err(error) => {
                    sink.emit(ClientEvent::Error(format!("读取本地文件失败：{error}")));
                    return;
                }
            };
            if !metadata.is_file() {
                sink.emit(ClientEvent::Error("读取本地文件失败：不是有效文件".into()));
                return;
            }
            if metadata.len() > MAX_LOCAL_FILE_BYTES {
                sink.emit(ClientEvent::Error(
                    "读取本地文件失败：文件超过 50MB 限制".into(),
                ));
                return;
            }
            match tokio::fs::read(&path).await {
                Ok(bytes) => sink.emit(ClientEvent::LocalFileRead { path, bytes }),
                Err(error) => sink.emit(ClientEvent::Error(format!("读取本地文件失败：{error}"))),
            }
        }
        ClientCommand::UploadAttachmentBytes {
            project_id,
            filename,
            mime_type,
            bytes,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::AttachmentUploadFailed {
                    project_id,
                    error: "尚未登录".into(),
                });
                return;
            };
            let spec = match validate_attachment_bytes(&filename, &mime_type, &bytes) {
                Ok(spec) => spec,
                Err(error) => {
                    sink.emit(ClientEvent::AttachmentUploadFailed {
                        project_id,
                        error: format!("附件校验失败：{error}"),
                    });
                    return;
                }
            };
            match upload_attachment_bytes(
                &shared.media_http,
                &state,
                &auth,
                &project_id,
                &filename,
                &spec.mime_type,
                &bytes,
            )
            .await
            {
                Ok(attachment_ids) => sink.emit(ClientEvent::AttachmentUploaded {
                    project_id,
                    attachment_ids,
                }),
                Err(error) => sink.emit(ClientEvent::AttachmentUploadFailed {
                    project_id,
                    error,
                }),
            }
        }
        ClientCommand::FetchAttachment {
            project_id,
            attachment_id,
            url,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let Some(full_url) = resolve_same_origin_attachment_url(&state.server_url, &url)
            else {
                sink.emit(ClientEvent::AttachmentFetchFailed {
                    project_id,
                    attachment_id,
                    error: "附件地址与服务器不同源，已拒绝加载".into(),
                });
                return;
            };
            let _permit = match shared.attachment_semaphore.acquire().await {
                Ok(permit) => permit,
                Err(_) => {
                    sink.emit(ClientEvent::AttachmentFetchFailed {
                        project_id,
                        attachment_id,
                        error: "附件下载队列已关闭".into(),
                    });
                    return;
                }
            };
            let response = shared
                .media_http
                .get(&full_url)
                .bearer_auth(&state.token)
                .send()
                .await;
            let response = match response {
                Ok(response) => response,
                Err(error) => {
                    sink.emit(ClientEvent::AttachmentFetchFailed {
                        project_id,
                        attachment_id,
                        error: format!("网络请求失败：{error}"),
                    });
                    return;
                }
            };
            let status = response.status();
            if let Err(error) = check_unauthorized(status, &auth) {
                sink.emit(ClientEvent::AttachmentFetchFailed {
                    project_id,
                    attachment_id,
                    error,
                });
                return;
            }
            if !status.is_success() {
                sink.emit(ClientEvent::AttachmentFetchFailed {
                    project_id,
                    attachment_id,
                    error: format!("加载附件失败（HTTP {}）", status.as_u16()),
                });
                return;
            }
            let bytes = match response.bytes().await {
                Ok(bytes) => bytes,
                Err(error) => {
                    sink.emit(ClientEvent::AttachmentFetchFailed {
                        project_id,
                        attachment_id,
                        error: format!("读取附件失败：{error}"),
                    });
                    return;
                }
            };
            if bytes.is_empty()
                || bytes.len() as u64 > native_io::MAX_CHAT_ATTACHMENT_BYTES
            {
                sink.emit(ClientEvent::AttachmentFetchFailed {
                    project_id,
                    attachment_id,
                    error: "附件内容为空或超过 50MB 限制".into(),
                });
                return;
            }
            sink.emit(ClientEvent::AttachmentFetched {
                project_id,
                attachment_id,
                bytes: bytes.to_vec(),
            });
        }
        ClientCommand::DownloadMediaToCache {
            project_id,
            attachment_id,
            filename,
            url,
        } => {
            let _ = project_id;
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::MediaDownloadFailed {
                    attachment_id,
                    error: "尚未登录".into(),
                });
                return;
            };
            let Some(full_url) = resolve_same_origin_attachment_url(&state.server_url, &url)
            else {
                sink.emit(ClientEvent::MediaDownloadFailed {
                    attachment_id,
                    error: "媒体地址与服务器不同源，已拒绝下载".into(),
                });
                return;
            };
            let max_bytes = native_io::media_spec_for(&filename, None)
                .map(|spec| spec.max_bytes)
                .unwrap_or(MAX_VIDEO_ATTACHMENT_BYTES);
            let response = shared
                .media_http
                .get(&full_url)
                .bearer_auth(&state.token)
                .send()
                .await;
            let response = match response {
                Ok(response) => response,
                Err(error) => {
                    sink.emit(ClientEvent::MediaDownloadFailed {
                        attachment_id,
                        error: format!("下载媒体失败：{error}"),
                    });
                    return;
                }
            };
            let status = response.status();
            if let Err(error) = check_unauthorized(status, &auth) {
                sink.emit(ClientEvent::MediaDownloadFailed {
                    attachment_id,
                    error,
                });
                return;
            }
            if !status.is_success() {
                sink.emit(ClientEvent::MediaDownloadFailed {
                    attachment_id,
                    error: format!("下载媒体失败（HTTP {}）", status.as_u16()),
                });
                return;
            }
            let bytes = match response.bytes().await {
                Ok(bytes) => bytes,
                Err(error) => {
                    sink.emit(ClientEvent::MediaDownloadFailed {
                        attachment_id,
                        error: format!("读取媒体失败：{error}"),
                    });
                    return;
                }
            };
            if bytes.is_empty() || bytes.len() as u64 > max_bytes {
                sink.emit(ClientEvent::MediaDownloadFailed {
                    attachment_id,
                    error: "媒体内容为空或超过大小限制".into(),
                });
                return;
            }
            sink.emit(ClientEvent::MediaDownloaded {
                attachment_id,
                filename,
                bytes: bytes.to_vec(),
            });
        }
        ClientCommand::MemberGrants { project_id, kind, id, update, request } => {
            let Some(state) = auth.current() else { return; };
            let url = api_url(&state.server_url, &format!(
                "/api/projects/{}/member-permissions/{}/{}",
                percent_encode_segment(&project_id), kind, percent_encode_segment(&id)
            ));
            let body = update.map(|(user, permission)| json!({ "userId": user, "permission": permission }));
            let method = if body.is_some() { reqwest::Method::PUT } else { reqwest::Method::GET };
            let result = api_request::<Vec<MemberGrant>>(&shared.http, method, &url, Some(&state.token),
                body.as_ref(), Some(&auth)).await.map_err(|e| e.to_string());
            sink.emit(ClientEvent::GrantsLoaded { request, result });
        }
        ClientCommand::SetDefaultBot { project_id, enabled } => {
            let Some(state) = auth.current() else { return; };
            let url = api_url(&state.server_url, &format!(
                "/api/projects/{}/agent-seats/me/default", percent_encode_segment(&project_id)
            ));
            match api_request::<AgentSeat>(&shared.http, reqwest::Method::PUT, &url,
                Some(&state.token), Some(&json!({ "enabled": enabled })), Some(&auth)).await {
                Ok(seat) => sink.emit(ClientEvent::SeatUpdated(seat)),
                Err(error) => sink.emit(ClientEvent::Error(format!("更新默认 Bot 失败：{error}"))),
            }
        }
        ClientCommand::FetchAgentSeats { project_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let url = api_url(
                &state.server_url,
                &format!(
                    "/api/projects/{}/agent-seats",
                    percent_encode_segment(&project_id)
                ),
            );
            match api_request::<Vec<AgentSeat>>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(seats) => sink.emit(ClientEvent::SeatsLoaded { project_id, seats }),
                Err(error) => sink.emit(ClientEvent::Error(format!("获取席位失败：{error}"))),
            }
        }
        ClientCommand::UpdateSeat {
            project_id,
            display_name,
            role_label,
            runner_mode,
            enabled,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let payload = UpdateSeatRequest {
                display_name,
                role_label,
                runner_mode: if runner_mode.is_empty() {
                    "builtin_readonly".into()
                } else {
                    runner_mode
                },
                enabled,
            };
            let body = serde_json::to_value(&payload).unwrap_or_else(|_| json!({}));
            let url = api_url(
                &state.server_url,
                &format!(
                    "/api/projects/{}/agent-seats/me",
                    percent_encode_segment(&project_id)
                ),
            );
            match api_request::<AgentSeat>(
                &shared.http,
                reqwest::Method::PUT,
                &url,
                Some(&state.token),
                Some(&body),
                Some(&auth),
            )
            .await
            {
                Ok(seat) => sink.emit(ClientEvent::SeatUpdated(seat)),
                Err(error) => sink.emit(ClientEvent::Error(format!("保存席位失败：{error}"))),
            }
        }
        ClientCommand::FetchTeamMembers { team_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let url = api_url(
                &state.server_url,
                &format!("/api/teams/{}/members", percent_encode_segment(&team_id)),
            );
            match api_request::<Vec<TeamMember>>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(members) => sink.emit(ClientEvent::TeamMembersLoaded { team_id, members }),
                Err(error) => sink.emit(ClientEvent::Error(format!("获取团队成员失败：{error}"))),
            }
        }
        ClientCommand::FetchProjectDocs { project_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::ProjectDocsFailed {
                    project_id,
                    error: "尚未登录".into(),
                });
                return;
            };
            let folders_url = api_url(
                &state.server_url,
                &format!(
                    "/api/projects/{}/folders",
                    percent_encode_segment(&project_id)
                ),
            );
            let documents_url = project_docs_list_url(&state.server_url, &project_id);
            let (folders_result, documents_result) = tokio::join!(
                api_request::<Vec<ProjectFolder>>(
                    &shared.http,
                    reqwest::Method::GET,
                    &folders_url,
                    Some(&state.token),
                    None,
                    Some(&auth),
                ),
                api_request::<Vec<ProjectDocument>>(
                    &shared.http,
                    reqwest::Method::GET,
                    &documents_url,
                    Some(&state.token),
                    None,
                    Some(&auth),
                ),
            );
            match (folders_result, documents_result) {
                (Ok(folders), Ok(documents)) => sink.emit(ClientEvent::ProjectDocsLoaded {
                    project_id,
                    folders,
                    documents,
                }),
                (Err(error), _) => sink.emit(ClientEvent::ProjectDocsFailed {
                    project_id,
                    error: format!("获取项目文件夹失败：{error}"),
                }),
                (_, Err(error)) => sink.emit(ClientEvent::ProjectDocsFailed {
                    project_id,
                    error: format!("获取项目文档失败：{error}"),
                }),
            }
        }
        ClientCommand::FetchDocumentContent { document } => {
            let document_id = document.id.clone();
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::DocumentContentFailed {
                    document_id,
                    error: "尚未登录".into(),
                });
                return;
            };
            match fetch_document_content(&shared.media_http, &state, &auth, document).await {
                Ok((document, content_bytes, text_content)) => {
                    sink.emit(ClientEvent::DocumentContentLoaded {
                        document,
                        content_bytes,
                        text_content,
                    })
                }
                Err(error) => sink.emit(ClientEvent::DocumentContentFailed {
                    document_id,
                    error,
                }),
            }
        }
        ClientCommand::SaveDocumentContent {
            document,
            title,
            content,
        } => {
            let document_id = document.id.clone();
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::DocumentSaveFailed {
                    document_id,
                    error: "尚未登录".into(),
                });
                return;
            };
            if document.kind.as_deref() == Some("file") {
                match replace_file_document(
                    &shared.media_http,
                    &state,
                    &auth,
                    &document,
                    &title,
                    &content,
                )
                .await
                {
                    Ok(final_doc) => sink.emit(ClientEvent::DocumentSaved {
                        document: final_doc,
                        replaced_id: Some(document_id),
                    }),
                    Err(error) => sink.emit(ClientEvent::DocumentSaveFailed {
                        document_id,
                        error: format!("保存文档失败：{error}"),
                    }),
                }
            } else {
                match save_text_document(
                    &shared.http,
                    &state,
                    &auth,
                    &document_id,
                    &title,
                    &content,
                )
                .await
                {
                    Ok(saved) => sink.emit(ClientEvent::DocumentSaved {
                        document: saved,
                        replaced_id: None,
                    }),
                    Err(error) => sink.emit(ClientEvent::DocumentSaveFailed {
                        document_id,
                        error: format!("保存文档失败：{error}"),
                    }),
                }
            }
        }
        ClientCommand::CreateFolder {
            project_id,
            name,
            parent_type,
            parent_id,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let mut body = json!({ "name": name });
            if let Some(parent_type) = parent_type
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                body["parentType"] = json!(parent_type);
            }
            if let Some(parent_id) = parent_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                body["parentId"] = json!(parent_id);
            }
            let url = api_url(
                &state.server_url,
                &format!(
                    "/api/projects/{}/folders",
                    percent_encode_segment(&project_id)
                ),
            );
            match api_request::<ProjectFolder>(
                &shared.http,
                reqwest::Method::POST,
                &url,
                Some(&state.token),
                Some(&body),
                Some(&auth),
            )
            .await
            {
                Ok(folder) => sink.emit(ClientEvent::FolderCreated { project_id, folder }),
                Err(error) => sink.emit(ClientEvent::Error(format!("创建文件夹失败：{error}"))),
            }
        }
        ClientCommand::CreateDocument {
            project_id,
            title,
            content,
            partition,
            parent_type,
            parent_id,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let partition = if partition.trim().is_empty() {
                "collaborative".to_string()
            } else {
                partition.trim().to_string()
            };
            let content = if content.trim().is_empty() {
                let trimmed_title = title.trim();
                if trimmed_title.is_empty() {
                    " ".to_string()
                } else {
                    format!("# {trimmed_title}\n")
                }
            } else {
                content
            };
            let mut body = json!({
                "projectId": project_id.clone(),
                "title": title,
                "content": content,
                "partition": partition,
            });
            if let Some(parent_type) = parent_type
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                body["parentType"] = json!(parent_type);
            }
            if let Some(parent_id) = parent_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                body["parentId"] = json!(parent_id);
            }
            let url = api_url(&state.server_url, "/api/documents");
            match api_request::<ProjectDocument>(
                &shared.http,
                reqwest::Method::POST,
                &url,
                Some(&state.token),
                Some(&body),
                Some(&auth),
            )
            .await
            {
                Ok(document) => sink.emit(ClientEvent::DocumentCreated {
                    project_id,
                    document,
                }),
                Err(error) => sink.emit(ClientEvent::Error(format!("创建文档失败：{error}"))),
            }
        }
        ClientCommand::RenameFolder {
            project_id,
            folder_id,
            name,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let name = name.trim().to_string();
            if name.is_empty() {
                sink.emit(ClientEvent::Error("文件夹名称不能为空".into()));
                return;
            }
            match rename_folder(
                &shared.http,
                &state,
                &auth,
                &project_id,
                &folder_id,
                &name,
            )
            .await
            {
                Ok(folder) => sink.emit(ClientEvent::FolderUpdated(folder)),
                Err(error) => sink.emit(ClientEvent::Error(format!("重命名文件夹失败：{error}"))),
            }
        }
        ClientCommand::DeleteFolder {
            project_id,
            folder_id,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            match delete_folder(
                &shared.http,
                &state,
                &auth,
                &project_id,
                &folder_id,
            )
            .await
            {
                Ok(()) => sink.emit(ClientEvent::FolderDeleted {
                    project_id,
                    folder_id,
                }),
                Err(error) => sink.emit(ClientEvent::Error(format!("删除文件夹失败：{error}"))),
            }
        }
        ClientCommand::RenameDocument {
            project_id,
            document_id,
            title,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let title = title.trim().to_string();
            if title.is_empty() {
                sink.emit(ClientEvent::Error("文档标题不能为空".into()));
                return;
            }
            match rename_document(&shared.http, &state, &auth, &document_id, &title).await {
                Ok(mut document) => {
                    if document.project_id.trim().is_empty() {
                        document.project_id = project_id;
                    }
                    sink.emit(ClientEvent::DocumentUpdated(document));
                }
                Err(error) => sink.emit(ClientEvent::Error(format!("重命名文档失败：{error}"))),
            }
        }
        ClientCommand::MoveFolder {
            project_id,
            folder_id,
            parent_type,
            parent_id,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            match move_folder(
                &shared.http,
                &state,
                &auth,
                &project_id,
                &folder_id,
                &parent_type,
                parent_id.as_deref(),
            )
            .await
            {
                Ok(folder) => sink.emit(ClientEvent::FolderUpdated(folder)),
                Err(error) => sink.emit(ClientEvent::Error(format!("移动目录失败：{error}"))),
            }
        }
        ClientCommand::MoveDocument {
            project_id,
            document_id,
            parent_type,
            parent_id,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            match move_document(
                &shared.http,
                &state,
                &auth,
                &document_id,
                &parent_type,
                parent_id.as_deref(),
            )
            .await
            {
                Ok(mut document) => {
                    if document.project_id.trim().is_empty() {
                        document.project_id = project_id;
                    }
                    sink.emit(ClientEvent::DocumentUpdated(document));
                }
                Err(error) => sink.emit(ClientEvent::Error(format!("移动文档失败：{error}"))),
            }
        }
        ClientCommand::UploadProjectDocFiles {
            project_id,
            folder_id,
            paths,
        } => {
            crate::project_doc_upload::handle_upload_project_doc_files(
                &shared, project_id, folder_id, paths,
            )
            .await;
        }
        ClientCommand::DeleteDocument {
            project_id,
            document_id,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            match delete_document(&shared.http, &state, &auth, &document_id).await {
                Ok(()) => sink.emit(ClientEvent::DocumentDeleted {
                    project_id,
                    document_id,
                }),
                Err(error) => sink.emit(ClientEvent::Error(format!("删除文档失败：{error}"))),
            }
        }
        ClientCommand::DownloadAttachmentToSave {
            project_id,
            attachment_id,
            filename,
            url,
        } => {
            let _ = (&project_id, &attachment_id);
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::AttachmentSaveFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            match download_attachment_bytes(
                &shared.media_http,
                &state,
                &auth,
                &url,
                &filename,
            )
            .await
            {
                Ok(bytes) => sink.emit(ClientEvent::AttachmentSaveReady { filename, bytes }),
                Err(error) => sink.emit(ClientEvent::AttachmentSaveFailed { error }),
            }
        }
        ClientCommand::FetchWorkRoles { team_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let url = api_url(
                &state.server_url,
                &format!(
                    "/api/teams/{}/work-roles",
                    percent_encode_segment(&team_id)
                ),
            );
            match api_request::<WorkRolesPayload>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(payload) => sink.emit(ClientEvent::WorkRolesLoaded {
                    team_id,
                    roles: payload.roles,
                }),
                Err(error) => sink.emit(ClientEvent::Error(format!("获取工作角色失败：{error}"))),
            }
        }
        ClientCommand::FetchMemberRole { team_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let path = match team_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                Some(id) => format!(
                    "/api/auth/member-role?teamId={}",
                    percent_encode_segment(id)
                ),
                None => "/api/auth/member-role".to_string(),
            };
            let url = api_url(&state.server_url, &path);
            match api_request::<MemberRolePayload>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(payload) => sink.emit(ClientEvent::MemberRoleLoaded {
                    role: payload.role,
                    team_id: payload.team_id.or_else(|| team_id.clone()),
                    is_admin: payload.is_admin,
                }),
                Err(error) => {
                    sink.emit(ClientEvent::Error(format!("获取成员角色失败：{error}")))
                }
            }
        }
        ClientCommand::UpdateMemberRole { team_id, role } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let mut body = json!({ "role": role.clone() });
            if let Some(team_id) = team_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                body["teamId"] = json!(team_id);
            }
            let url = api_url(&state.server_url, "/api/auth/member-role");
            match api_request::<MemberRolePayload>(
                &shared.http,
                reqwest::Method::PUT,
                &url,
                Some(&state.token),
                Some(&body),
                Some(&auth),
            )
            .await
            {
                Ok(payload) => sink.emit(ClientEvent::MemberRoleUpdated {
                    role: payload.role.unwrap_or(role),
                    team_id: payload.team_id.or(team_id),
                }),
                Err(error) => {
                    sink.emit(ClientEvent::Error(format!("更新成员角色失败：{error}")))
                }
            }
        }
        ClientCommand::FetchRolePrompt { project_id, role } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let url = api_url(
                &state.server_url,
                &format!(
                    "/api/projects/{}/role-prompt?role={}",
                    percent_encode_segment(&project_id),
                    percent_encode_segment(&role)
                ),
            );
            match api_request::<RolePromptResponse>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(response) => sink.emit(ClientEvent::RolePromptLoaded {
                    project_id,
                    role,
                    prompt: response.prompt,
                }),
                Err(error) => {
                    sink.emit(ClientEvent::Error(format!("获取角色提示词失败：{error}")))
                }
            }
        }
        ClientCommand::FetchAgentRules { project_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let url = api_url(
                &state.server_url,
                &format!(
                    "/api/projects/{}/agent-rules",
                    percent_encode_segment(&project_id)
                ),
            );
            match api_request::<AgentRulesResponse>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(rules) => sink.emit(ClientEvent::AgentRulesLoaded { project_id, rules }),
                Err(error) => sink.emit(ClientEvent::Error(format!("获取 Agent 规则失败：{error}"))),
            }
        }
        ClientCommand::CheckForUpdates => {
            let result = match shared
                .http
                .get("https://api.github.com/repos/ncwtf/gteam/releases/latest")
                .header(reqwest::header::USER_AGENT, "GTeam-Desktop")
                .header(reqwest::header::ACCEPT, "application/vnd.github+json")
                .send()
                .await
            {
                Ok(response) => {
                    let status = response.status();
                    if !status.is_success() {
                        Err(format!("检查更新失败（HTTP {}）", status.as_u16()))
                    } else {
                        match response.json::<Value>().await {
                            Ok(value) => parse_update_check_info(&value),
                            Err(error) => Err(format!("解析更新信息失败：{error}")),
                        }
                    }
                }
                Err(error) => Err(format!("检查更新网络失败：{error}")),
            };
            sink.emit(ClientEvent::UpdateCheckCompleted(result));
        }
        ClientCommand::DownloadUpdate {
            url,
            file_name,
            version,
        } => {
            let result = download_update_asset(&shared.http, &sink, &url, &file_name, &version).await;
            match result {
                Ok(path) => sink.emit(ClientEvent::UpdateDownloaded {
                    path: path.to_string_lossy().into_owned(),
                    file_name,
                }),
                Err(error) => sink.emit(ClientEvent::UpdateDownloadFailed { error }),
            }
        }
        ClientCommand::UpdateNickname { name } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::ProfileUpdateFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            match update_nickname_request(&shared.http, &state, &auth, &name).await {
                Ok(user) => {
                    let user = merge_profile_user(&state.user, user, true);
                    auth.update_user(user.clone());
                    sink.emit(ClientEvent::ProfileUpdated { user });
                }
                Err(error) => sink.emit(ClientEvent::ProfileUpdateFailed { error }),
            }
        }
        ClientCommand::UploadAvatar {
            file_name,
            mime_type,
            bytes,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::ProfileUpdateFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            match upload_avatar_request(
                &shared.media_http,
                &state,
                &auth,
                &file_name,
                &mime_type,
                &bytes,
            )
            .await
            {
                Ok(user) => {
                    let user = merge_profile_user(&state.user, user, true);
                    auth.update_user(user.clone());
                    sink.emit(ClientEvent::ProfileUpdated { user });
                }
                Err(error) => sink.emit(ClientEvent::ProfileUpdateFailed { error }),
            }
        }
        ClientCommand::DeleteAvatar => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::ProfileUpdateFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            match delete_avatar_request(&shared.http, &state, &auth).await {
                Ok(user) => {
                    let user = merge_profile_user(&state.user, user, false);
                    auth.update_user(user.clone());
                    sink.emit(ClientEvent::ProfileUpdated { user });
                }
                Err(error) => sink.emit(ClientEvent::ProfileUpdateFailed { error }),
            }
        }
        ClientCommand::FetchAvatar { avatar_url } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::AvatarLoaded {
                    avatar_url,
                    bytes: Vec::new(),
                });
                return;
            };
            let result = async {
                let _permit = shared
                    .attachment_semaphore
                    .acquire()
                    .await
                    .map_err(|_| "头像下载队列已关闭".to_string())?;
                fetch_avatar_bytes(&shared.media_http, &state, &auth, &avatar_url).await
            }
            .await;
            match result {
                Ok(bytes) => sink.emit(ClientEvent::AvatarLoaded { avatar_url, bytes }),
                Err(_) => sink.emit(ClientEvent::AvatarLoaded {
                    avatar_url,
                    bytes: Vec::new(),
                }),
            }
        }
        ClientCommand::CreateInvite {
            team_id,
            expires_in_days,
            max_uses,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::InviteActionFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            match create_invite_request(
                &shared.http,
                &state,
                &auth,
                &team_id,
                expires_in_days,
                max_uses,
            )
            .await
            {
                Ok(invite) => sink.emit(ClientEvent::InviteCreated(invite)),
                Err(error) => sink.emit(ClientEvent::InviteActionFailed {
                    error: format!("创建邀请失败：{error}"),
                }),
            }
        }
        ClientCommand::FetchInvites { team_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::InviteActionFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            match fetch_invites_request(&shared.http, &state, &auth, &team_id).await {
                Ok(invites) => sink.emit(ClientEvent::InvitesLoaded(invites)),
                Err(error) => sink.emit(ClientEvent::InviteActionFailed {
                    error: format!("获取邀请列表失败：{error}"),
                }),
            }
        }
        ClientCommand::DeleteInvite { invite_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::InviteActionFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            match delete_invite_request(&shared.http, &state, &auth, &invite_id).await {
                Ok(()) => sink.emit(ClientEvent::InviteDeleted { invite_id }),
                Err(error) => sink.emit(ClientEvent::InviteActionFailed {
                    error: format!("撤销邀请失败：{error}"),
                }),
            }
        }
        ClientCommand::FetchPersonalBotTasks {
            project_id,
            status,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::PersonalBotTasksFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            let url =
                personal_bot_tasks_url(&state.server_url, project_id.as_deref(), status.as_deref());
            match api_request::<Value>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(value) => {
                    let tasks = parse_personal_bot_tasks_value(&value);
                    sink.emit(ClientEvent::PersonalBotTasksLoaded { tasks });
                }
                Err(error) => sink.emit(ClientEvent::PersonalBotTasksFailed {
                    error: format!("获取任务队列失败：{error}"),
                }),
            }
        }
        ClientCommand::ClaimPersonalBotTask {
            project_id,
            task_id,
            claimed_by,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::PersonalBotTaskClaimFailed {
                    task_id,
                    error: "尚未登录".into(),
                    conflict: false,
                });
                return;
            };
            let url = personal_bot_task_action_url(
                &state.server_url,
                &project_id,
                &task_id,
                "claim",
            );
            let response = shared
                .http
                .post(&url)
                .bearer_auth(&state.token)
                .json(&json!({ "claimedBy": claimed_by }))
                .send()
                .await;
            let response = match response {
                Ok(response) => response,
                Err(error) => {
                    sink.emit(ClientEvent::PersonalBotTaskClaimFailed {
                        task_id,
                        error: format!("认领任务失败：{error}"),
                        conflict: false,
                    });
                    return;
                }
            };
            let status = response.status();
            if let Err(error) = check_unauthorized(status, &auth) {
                sink.emit(ClientEvent::PersonalBotTaskClaimFailed {
                    task_id,
                    error,
                    conflict: false,
                });
                return;
            }
            let text = match response.text().await {
                Ok(text) => text,
                Err(error) => {
                    sink.emit(ClientEvent::PersonalBotTaskClaimFailed {
                        task_id,
                        error: format!("读取响应失败：{error}"),
                        conflict: false,
                    });
                    return;
                }
            };
            if status == reqwest::StatusCode::CONFLICT {
                let raw_error = response_error_text_from_raw(status, &text);
                let error = if raw_error.trim().is_empty() {
                    "该任务已被其他终端认领".to_string()
                } else {
                    raw_error
                };
                sink.emit(ClientEvent::PersonalBotTaskClaimFailed {
                    task_id,
                    error,
                    conflict: true,
                });
                return;
            }
            if !status.is_success() {
                let error = response_error_text_from_raw(status, &text);
                sink.emit(ClientEvent::PersonalBotTaskClaimFailed {
                    task_id,
                    error: format!("认领任务失败：{error}"),
                    conflict: false,
                });
                return;
            }
            match decode_envelope::<Value>(status, &text) {
                Ok(value) => match parse_personal_bot_task_value(&value) {
                    Some(task) => sink.emit(ClientEvent::PersonalBotTaskClaimed { task }),
                    None => sink.emit(ClientEvent::PersonalBotTaskClaimFailed {
                        task_id,
                        error: "解析任务响应失败".into(),
                        conflict: false,
                    }),
                },
                Err(error) => sink.emit(ClientEvent::PersonalBotTaskClaimFailed {
                    task_id,
                    error: format!("认领任务失败：{error}"),
                    conflict: false,
                }),
            }
        }
        ClientCommand::CompletePersonalBotTask {
            project_id,
            task_id,
            result_markdown,
            result_doc_id,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::PersonalBotTaskActionFailed {
                    task_id,
                    error: "尚未登录".into(),
                });
                return;
            };
            let url = personal_bot_task_action_url(
                &state.server_url,
                &project_id,
                &task_id,
                "complete",
            );
            let body = json!({
                "resultMarkdown": result_markdown,
                "resultDocId": result_doc_id,
            });
            match api_request::<Value>(
                &shared.http,
                reqwest::Method::POST,
                &url,
                Some(&state.token),
                Some(&body),
                Some(&auth),
            )
            .await
            {
                Ok(value) => match parse_personal_bot_task_value(&value) {
                    Some(task) => sink.emit(ClientEvent::PersonalBotTaskCompleted { task }),
                    None => sink.emit(ClientEvent::PersonalBotTaskActionFailed {
                        task_id,
                        error: "解析任务响应失败".into(),
                    }),
                },
                Err(error) => sink.emit(ClientEvent::PersonalBotTaskActionFailed {
                    task_id,
                    error: format!("提交任务结果失败：{error}"),
                }),
            }
        }
        ClientCommand::DecidePersonalBotTask {
            project_id,
            task_id,
            action,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::PersonalBotTaskActionFailed {
                    task_id,
                    error: "尚未登录".into(),
                });
                return;
            };
            let url = personal_bot_task_action_url(
                &state.server_url,
                &project_id,
                &task_id,
                "decision",
            );
            let body = json!({ "action": action });
            match api_request::<Value>(
                &shared.http,
                reqwest::Method::POST,
                &url,
                Some(&state.token),
                Some(&body),
                Some(&auth),
            )
            .await
            {
                Ok(value) => {
                    let result = parse_bot_task_decision_result(&value);
                    sink.emit(ClientEvent::PersonalBotTaskDecided {
                        task_id,
                        action,
                        task: result.task,
                        published_message: result.published_message,
                    });
                }
                Err(error) => sink.emit(ClientEvent::PersonalBotTaskActionFailed {
                    task_id,
                    error: format!("处理任务失败：{error}"),
                }),
            }
        }
        ClientCommand::FetchProjectTopics {
            project_id,
            query,
            limit,
        } => {
            let Some(state) = auth.current() else {
                return;
            };
            let url = project_topics_url(&state.server_url, &project_id, &query, limit);
            if let Ok(value) = api_request::<Value>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                let topics = parse_chat_topics_value(&value);
                sink.emit(ClientEvent::ProjectTopicsLoaded {
                    project_id,
                    query,
                    topics,
                });
            }
        }
        ClientCommand::FetchMessagesByTopic { project_id, topic } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::Error("尚未登录".into()));
                return;
            };
            let url = topic_messages_url(&state.server_url, &project_id, &topic);
            match api_request::<MessagesData>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(data) => sink.emit(ClientEvent::TopicMessagesLoaded {
                    project_id,
                    topic,
                    messages: data.messages,
                }),
                Err(error) => sink.emit(ClientEvent::Error(format!("获取话题消息失败：{error}"))),
            }
        }
        ClientCommand::FetchBotWebhooks => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::BotWebhooksFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            let url = bot_webhooks_url(&state.server_url, None, false);
            match api_request::<BotWebhooksData>(
                &shared.http,
                reqwest::Method::GET,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(data) => sink.emit(ClientEvent::BotWebhooksLoaded(data)),
                Err(error) => sink.emit(ClientEvent::BotWebhooksFailed {
                    error: format!("获取个人 Bot Webhook 失败：{error}"),
                }),
            }
        }
        ClientCommand::SaveBotWebhook {
            webhook_id,
            payload,
        } => {
            let created = webhook_id.is_none();
            let action = if created { "创建" } else { "保存" };
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::BotWebhookActionFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            let url = bot_webhooks_url(&state.server_url, webhook_id.as_deref(), false);
            let method = if created {
                reqwest::Method::POST
            } else {
                reqwest::Method::PUT
            };
            match api_request::<BotWebhook>(
                &shared.http,
                method,
                &url,
                Some(&state.token),
                Some(&payload),
                Some(&auth),
            )
            .await
            {
                Ok(webhook) => sink.emit(ClientEvent::BotWebhookSaved { webhook, created }),
                Err(error) => sink.emit(ClientEvent::BotWebhookActionFailed {
                    error: format!("{action}个人 Bot Webhook 失败：{error}"),
                }),
            }
        }
        ClientCommand::DeleteBotWebhook { webhook_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::BotWebhookActionFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            let url = bot_webhooks_url(&state.server_url, Some(&webhook_id), false);
            match api_request::<BotWebhookDeleted>(
                &shared.http,
                reqwest::Method::DELETE,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(deleted) => sink.emit(ClientEvent::BotWebhookDeleted {
                    webhook_id: if deleted.id.is_empty() {
                        webhook_id
                    } else {
                        deleted.id
                    },
                }),
                Err(error) => sink.emit(ClientEvent::BotWebhookActionFailed {
                    error: format!("删除个人 Bot Webhook 失败：{error}"),
                }),
            }
        }
        ClientCommand::TestBotWebhook { webhook_id } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::BotWebhookActionFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            let url = bot_webhooks_url(&state.server_url, Some(&webhook_id), true);
            match api_request::<BotWebhookTestResult>(
                &shared.http,
                reqwest::Method::POST,
                &url,
                Some(&state.token),
                None,
                Some(&auth),
            )
            .await
            {
                Ok(result) => sink.emit(ClientEvent::BotWebhookTested { webhook_id, result }),
                Err(error) => sink.emit(ClientEvent::BotWebhookActionFailed {
                    error: format!("测试推送失败：{error}"),
                }),
            }
        }
        ClientCommand::UpdatePersonalBotIdentity {
            display_identity_mode,
        } => {
            let Some(state) = auth.current() else {
                sink.emit(ClientEvent::BotWebhookActionFailed {
                    error: "尚未登录".into(),
                });
                return;
            };
            let url = api_url(&state.server_url, "/api/me/personal-bot/identity");
            let body = json!({ "displayIdentityMode": display_identity_mode });
            match api_request::<PersonalBotSummary>(
                &shared.http,
                reqwest::Method::PUT,
                &url,
                Some(&state.token),
                Some(&body),
                Some(&auth),
            )
            .await
            {
                Ok(summary) => sink.emit(ClientEvent::PersonalBotIdentityUpdated(summary)),
                Err(error) => sink.emit(ClientEvent::BotWebhookActionFailed {
                    error: format!("更新个人 Bot 显示身份失败：{error}"),
                }),
            }
        }
    }
}

async fn client_main(mut commands: UnboundedReceiver<ClientCommand>, sink: EventSink) {
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let media_http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let repo_roots: Arc<RwLock<HashMap<String, String>>> = Arc::new(RwLock::new(HashMap::new()));
    let runner_mode: Arc<RwLock<RunnerModeState>> =
        Arc::new(RwLock::new(RunnerModeState::default()));
    let cli_cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let cli_repo_lock: Arc<tokio::sync::Mutex<()>> = Arc::new(tokio::sync::Mutex::new(()));
    let auth = AuthContext::new(sink.clone());
    let active_project: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let active_generation: Arc<Mutex<u64>> = Arc::new(Mutex::new(0));
    let attachment_semaphore = Arc::new(tokio::sync::Semaphore::new(4));
    let shared = ClientShared {
        http: http.clone(),
        media_http: media_http.clone(),
        auth: auth.clone(),
        sink: sink.clone(),
        attachment_semaphore,
    };
    let mut engine: Option<AgentRunnerEngine> = None;
    let mut ws_control: Option<UnboundedSender<WsControl>> = None;

    while let Some(command) = commands.recv().await {
        match command {
            ClientCommand::Login {
                server_url,
                email,
                password,
            } => {
                let base = normalize_server_url(&server_url);
                if base.is_empty() {
                    sink.emit(ClientEvent::LoginFailed("服务器地址不能为空".into()));
                    continue;
                }
                let body = serde_json::to_value(LoginRequest {
                    email: email.trim().to_string(),
                    password,
                })
                .unwrap_or_else(|_| json!({}));
                match api_request::<LoginResponse>(
                    &http,
                    reqwest::Method::POST,
                    &api_url(&base, "/api/auth/login"),
                    None,
                    Some(&body),
                    None,
                )
                .await
                {
                    Ok(login) => {
                        let runner = start_realtime_session(
                            &base,
                            &login.token,
                            &http,
                            &sink,
                            &auth,
                            &repo_roots,
                            &runner_mode,
                            &cli_cancels,
                            &cli_repo_lock,
                            &active_project,
                            &active_generation,
                            &mut ws_control,
                        );
                        engine = Some(runner);
                        auth.set(Some(AuthState {
                            server_url: base.clone(),
                            token: login.token.clone(),
                            user: login.user.clone(),
                        }));
                        sink.emit(ClientEvent::LoginSuccess {
                            user: login.user,
                            token: login.token,
                            server_url: base,
                        });
                        sink.emit(ClientEvent::WsStatus(WsStatus::Connecting));
                    }
                    Err(error) => sink.emit(ClientEvent::LoginFailed(error)),
                }
            }
            ClientCommand::RestoreSession { server_url, token } => {
                let base = normalize_server_url(&server_url);
                if base.is_empty() {
                    sink.emit(ClientEvent::LoginFailed("服务器地址不能为空".into()));
                    continue;
                }
                let token = token.trim().to_string();
                if token.is_empty() {
                    auth.expire();
                    continue;
                }
                match api_request::<User>(
                    &http,
                    reqwest::Method::GET,
                    &api_url(&base, "/api/auth/me"),
                    Some(&token),
                    None,
                    Some(&auth),
                )
                .await
                {
                    Ok(user) => {
                        let runner = start_realtime_session(
                            &base,
                            &token,
                            &http,
                            &sink,
                            &auth,
                            &repo_roots,
                            &runner_mode,
                            &cli_cancels,
                            &cli_repo_lock,
                            &active_project,
                            &active_generation,
                            &mut ws_control,
                        );
                        engine = Some(runner);
                        auth.set(Some(AuthState {
                            server_url: base.clone(),
                            token: token.clone(),
                            user: user.clone(),
                        }));
                        sink.emit(ClientEvent::LoginSuccess {
                            user,
                            token,
                            server_url: base,
                        });
                        sink.emit(ClientEvent::WsStatus(WsStatus::Connecting));
                    }
                    Err(error) if error == AUTH_EXPIRED_MESSAGE => {
                        // `api_request` already cleared the token and emitted AuthExpired.
                    }
                    Err(error) => sink.emit(ClientEvent::LoginFailed(error)),
                }
            }
            ClientCommand::JoinInvite {
                server_url,
                invite_code,
                email,
                password,
                name,
            } => {
                let base = normalize_server_url(&server_url);
                if base.is_empty() {
                    sink.emit(ClientEvent::InviteJoinFailed {
                        error: "服务器地址不能为空".into(),
                    });
                    continue;
                }
                let invite_code = invite_code.trim().to_string();
                let email = email.trim().to_string();
                if invite_code.is_empty() {
                    sink.emit(ClientEvent::InviteJoinFailed {
                        error: "邀请码不能为空".into(),
                    });
                    continue;
                }
                if email.is_empty() || password.is_empty() {
                    sink.emit(ClientEvent::InviteJoinFailed {
                        error: "请输入邮箱和密码".into(),
                    });
                    continue;
                }
                let display_name = name
                    .as_deref()
                    .map(str::trim)
                    .filter(|name| !name.is_empty());
                let body = json!({
                    "inviteCode": invite_code,
                    "email": email,
                    "password": password,
                    "name": display_name,
                });
                // Invite redemption is unauthenticated: never attach the current Bearer token.
                let response = match http
                    .post(&join_invite_url(&base))
                    .json(&body)
                    .send()
                    .await
                {
                    Ok(response) => response,
                    Err(error) => {
                        sink.emit(ClientEvent::InviteJoinFailed {
                            error: format!("网络请求失败：{error}"),
                        });
                        continue;
                    }
                };
                let status = response.status();
                let text = match response.text().await {
                    Ok(text) => text,
                    Err(error) => {
                        sink.emit(ClientEvent::InviteJoinFailed {
                            error: format!("读取响应失败：{error}"),
                        });
                        continue;
                    }
                };
                match parse_join_invite_response(status, &text) {
                    Ok(joined) => {
                        let token = joined.token.trim().to_string();
                        let user = joined.user;
                        let team_id = joined.team_id.trim().to_string();
                        let team_name = joined.team_name.trim().to_string();
                        let runner = start_realtime_session(
                            &base,
                            &token,
                            &http,
                            &sink,
                            &auth,
                            &repo_roots,
                            &runner_mode,
                            &cli_cancels,
                            &cli_repo_lock,
                            &active_project,
                            &active_generation,
                            &mut ws_control,
                        );
                        engine = Some(runner);
                        auth.set(Some(AuthState {
                            server_url: base.clone(),
                            token: token.clone(),
                            user: user.clone(),
                        }));
                        let team_id_opt = (!team_id.is_empty()).then(|| team_id.clone());
                        let team_name_opt = (!team_name.is_empty()).then(|| team_name.clone());
                        sink.emit(ClientEvent::Connected {
                            user: user.clone(),
                            token,
                            server_url: base.clone(),
                            team_id: team_id_opt,
                            team_name: team_name_opt,
                            is_admin: joined.is_admin,
                        });
                        sink.emit(ClientEvent::InviteJoined {
                            user,
                            server_url: base,
                            team_id,
                            team_name,
                            is_admin: joined.is_admin,
                        });
                        sink.emit(ClientEvent::WsStatus(WsStatus::Connecting));
                    }
                    Err(error) => sink.emit(ClientEvent::InviteJoinFailed { error }),
                }
            }
            ClientCommand::ConfigureRunnerMode {
                runner_mode: requested_mode,
                cli_config,
            } => {
                if requested_mode == RunnerMode::ExternalCli {
                    let Some(config) = cli_config else {
                        sink.emit(ClientEvent::Error(
                            "外部 CLI 模式需要配置 CLI 适配器".into(),
                        ));
                        continue;
                    };
                    if let Err(error) = config.validate() {
                        sink.emit(ClientEvent::Error(format!(
                            "外部 CLI 配置无效：{error}"
                        )));
                        continue;
                    }
                    let adapter_name = sanitize_for_status(&config.adapter_name);
                    if let Ok(mut state) = runner_mode.write() {
                        state.mode = RunnerMode::ExternalCli;
                        state.cli_config = Some(config);
                    }
                    sink.emit(ClientEvent::Info(format!(
                        "已切换到外部 CLI 助手（适配器：{adapter_name}）"
                    )));
                } else {
                    if let Ok(mut state) = runner_mode.write() {
                        state.mode = RunnerMode::BuiltinReadonly;
                    }
                    sink.emit(ClientEvent::Info("已切换到内置只读 AI 助手".into()));
                }
                if let Some(control) = ws_control.as_ref() {
                    let _ = control.send(WsControl::Hello);
                }
            }
            ClientCommand::CancelTask {
                project_id,
                task_id,
            } => {
                let Some(state) = auth.current() else {
                    sink.emit(ClientEvent::Error("尚未登录".into()));
                    continue;
                };
                if let Some(runner) = engine.as_ref() {
                    runner.cancel_task(&task_id, Some("user canceled"));
                }
                if let Ok(cancels) = cli_cancels.lock() {
                    if let Some(flag) = cancels.get(&task_id) {
                        flag.store(true, Ordering::SeqCst);
                    }
                }
                let url = api_url(
                    &state.server_url,
                    &format!("/api/projects/{project_id}/runner-tasks/{task_id}/cancel"),
                );
                match api_request::<RunnerTask>(
                    &http,
                    reqwest::Method::POST,
                    &url,
                    Some(&state.token),
                    Some(&json!({})),
                    Some(&auth),
                )
                .await
                {
                    Ok(task) => {
                        sink.emit(ClientEvent::TaskUpdated(task));
                        sink.emit(ClientEvent::TaskCanceled {
                            task_id,
                            ok: true,
                            error: None,
                        });
                    }
                    Err(error) => sink.emit(ClientEvent::TaskCanceled {
                        task_id,
                        ok: false,
                        error: Some(error),
                    }),
                }
            }
            ClientCommand::SetProjectRepoRoot {
                project_id,
                repo_root,
            } => {
                let normalized = repo_root
                    .map(|path| path.trim().to_string())
                    .filter(|path| !path.is_empty());
                let roots_snapshot = {
                    let Ok(mut roots) = repo_roots.write() else {
                        sink.emit(ClientEvent::Error("更新仓库绑定失败".into()));
                        continue;
                    };
                    match &normalized {
                        Some(path) => {
                            roots.insert(project_id.clone(), path.clone());
                        }
                        None => {
                            roots.remove(&project_id);
                        }
                    }
                    roots.clone()
                };
                let mut project_ids: Vec<String> = roots_snapshot.keys().cloned().collect();
                project_ids.sort();
                if let Some(runner) = engine.as_ref() {
                    runner.set_repo_roots(roots_snapshot);
                }
                if let Some(control) = ws_control.as_ref() {
                    let _ = control.send(WsControl::Hello);
                }
                sink.emit(ClientEvent::RepoBindingUpdated {
                    project_id,
                    repo_root: normalized,
                    project_ids,
                });
            }
            ClientCommand::Logout => {
                auth.set(None);
                if let Some(control) = ws_control.take() {
                    let _ = control.send(WsControl::Close);
                }
                if let Some(runner) = engine.take() {
                    runner.dispose();
                }
                if let Ok(mut roots) = repo_roots.write() {
                    roots.clear();
                }
                if let Ok(mut state) = runner_mode.write() {
                    *state = RunnerModeState::default();
                }
                if let Ok(mut cancels) = cli_cancels.lock() {
                    cancels.clear();
                }
                if let Ok(mut active) = active_project.lock() {
                    *active = None;
                }
                if let Ok(mut generation) = active_generation.lock() {
                    *generation = 0;
                }
                sink.emit(ClientEvent::WsStatus(WsStatus::Disconnected));
                sink.emit(ClientEvent::Info("已退出登录".into()));
            }
            ClientCommand::SetTyping {
                project_id,
                active,
                reply_to_message_id,
            } => {
                if let Some(control) = ws_control.as_ref() {
                    let payload = if active {
                        chat_typing_start_message(&project_id, reply_to_message_id.as_deref())
                    } else {
                        chat_typing_stop_message(&project_id)
                    };
                    let _ = control.send(WsControl::SendText(payload));
                }
            }
            ClientCommand::SelectProject { project_id } => {
                if let Ok(mut active) = active_project.lock() {
                    *active = Some(project_id);
                }
            }
            ClientCommand::FetchMessages {
                project_id,
                filter,
                generation,
            } => {
                if let Ok(mut active) = active_project.lock() {
                    *active = Some(project_id.clone());
                }
                if let Ok(mut current) = active_generation.lock() {
                    *current = generation;
                }
                spawn_async_command(
                    ClientCommand::FetchMessages {
                        project_id,
                        filter,
                        generation,
                    },
                    shared.clone(),
                );
            }
            other => spawn_async_command(other, shared.clone()),
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn ws_session(
    server_url: String,
    token: String,
    mut control_rx: UnboundedReceiver<WsControl>,
    mut out_rx: UnboundedReceiver<String>,
    engine: AgentRunnerEngine,
    repo_roots: Arc<RwLock<HashMap<String, String>>>,
    runner_mode: Arc<RwLock<RunnerModeState>>,
    cli_cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    cli_repo_lock: Arc<tokio::sync::Mutex<()>>,
    active_project: Arc<Mutex<Option<String>>>,
    active_generation: Arc<Mutex<u64>>,
    ws_tx: UnboundedSender<String>,
    http: reqwest::Client,
    sink: EventSink,
    auth: AuthContext,
) {
    let ws_url = to_ws_url(&server_url);
    let mut control_open = true;
    let mut connected_once = false;
    let mut connect_attempts = 0usize;

    loop {
        if !control_open {
            break;
        }
        connect_attempts += 1;
        sink.emit(ClientEvent::WsStatus(WsStatus::Connecting));
        let connect_result = connect_async(ws_url.as_str()).await;
        let socket = match connect_result {
            Ok((socket, _response)) => socket,
            Err(error) => {
                if is_ws_unauthorized_error(&error) {
                    sink.emit(ClientEvent::WsStatus(WsStatus::Error(
                        AUTH_EXPIRED_MESSAGE.to_string(),
                    )));
                    auth.expire();
                    break;
                }
                sink.emit(ClientEvent::WsStatus(WsStatus::Disconnected));
                sink.emit(ClientEvent::Info(format!("实时连接失败：{error}")));
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                    control = control_rx.recv(), if control_open => {
                        match control {
                            Some(WsControl::Close) | None => {
                                control_open = false;
                            }
                            Some(WsControl::Hello) | Some(WsControl::SendText(_)) => {}
                        }
                    }
                }
                continue;
            }
        };
        sink.emit(ClientEvent::WsStatus(WsStatus::Connected));
        let (mut write, mut read) = socket.split();
        if write
            .send(Message::text(auth_message(&token)))
            .await
            .is_err()
        {
            sink.emit(ClientEvent::WsStatus(WsStatus::Disconnected));
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        }

        let mut authed = false;
        let mut out_open = true;
        let mut pending_out: VecDeque<String> = VecDeque::new();
        let mut auth_failed = false;
        let mut session_is_reconnect = false;
        let mut caught_up_this_session = false;

        'session: loop {
            tokio::select! {
                message = read.next() => {
                    match message {
                        Some(Ok(Message::Text(text))) => {
                            let text = text.to_string();
                            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                                continue;
                            };
                            let event_type = value
                                .get("type")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            match event_type.as_str() {
                                WS_AUTH_SUCCESS => {
                                    authed = true;
                                    session_is_reconnect = connected_once;
                                    connected_once = true;
                                    sink.emit(ClientEvent::WsStatus(WsStatus::Authenticated));
                                    while let Some(pending) = pending_out.pop_front() {
                                        if write.send(Message::text(pending)).await.is_err() {
                                            break 'session;
                                        }
                                    }
                                    let hello = current_hello_message(&repo_roots, &runner_mode);
                                    if write
                                        .send(Message::text(hello))
                                        .await
                                        .is_err()
                                    {
                                        break 'session;
                                    }
                                    if session_is_reconnect && !caught_up_this_session {
                                        caught_up_this_session = true;
                                        catch_up_active_project(
                                            &http,
                                            &server_url,
                                            &token,
                                            &active_project,
                                            &active_generation,
                                            &auth,
                                            &sink,
                                        )
                                        .await;
                                    }
                                }
                                WS_AUTH_ERROR => {
                                    let error = value
                                        .get("error")
                                        .and_then(Value::as_str)
                                        .unwrap_or("实时连接认证失败")
                                        .to_string();
                                    sink.emit(ClientEvent::WsStatus(WsStatus::Error(error)));
                                    auth.expire();
                                    auth_failed = true;
                                    break 'session;
                                }
                                "hello_ok" => {
                                    if (session_is_reconnect || connect_attempts > 1)
                                        && !caught_up_this_session
                                    {
                                        caught_up_this_session = true;
                                        catch_up_active_project(
                                            &http,
                                            &server_url,
                                            &token,
                                            &active_project,
                                            &active_generation,
                                            &auth,
                                            &sink,
                                        )
                                        .await;
                                    }
                                }
                                "" => {}
                                _ => {
                                    if let Ok(event) = serde_json::from_value::<WsServerEvent>(value) {
                                        match event.event_type.as_str() {
                                            WS_RUNNER_TASK_ASSIGNED => {
                                                let cli_config = runner_mode
                                                    .read()
                                                    .ok()
                                                    .and_then(|state| {
                                                        if state.mode == RunnerMode::ExternalCli {
                                                            state.cli_config.clone()
                                                        } else {
                                                            None
                                                        }
                                                    });
                                                match cli_config {
                                                    Some(config) => dispatch_external_cli_task(
                                                        &event,
                                                        config,
                                                        &server_url,
                                                        &token,
                                                        &http,
                                                        &repo_roots,
                                                        &cli_cancels,
                                                        &cli_repo_lock,
                                                        &ws_tx,
                                                        &auth,
                                                        &sink,
                                                    ),
                                                    None => {
                                                        let _ = engine.handle_ws_message(&event);
                                                    }
                                                }
                                            }
                                            WS_RUNNER_CANCEL => {
                                                if let Ok(payload) =
                                                    event.payload_as::<RunnerCancelPayload>()
                                                {
                                                    let task_id = payload.task_id();
                                                    if let Ok(cancels) = cli_cancels.lock() {
                                                        if let Some(flag) = cancels.get(task_id) {
                                                            flag.store(true, Ordering::SeqCst);
                                                        }
                                                    }
                                                }
                                                let _ = engine.handle_ws_message(&event);
                                            }
                                            _ => handle_ws_event(&event, &sink),
                                        }
                                    }
                                }
                            }
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            let _ = write.send(Message::Pong(payload)).await;
                        }
                        Some(Ok(Message::Close(_))) | None => {
                            break 'session;
                        }
                        Some(Err(_)) => {
                            break 'session;
                        }
                        _ => {}
                    }
                }
                out = out_rx.recv(), if out_open => {
                    match out {
                        Some(text) => {
                            if authed {
                                if write.send(Message::text(text)).await.is_err() {
                                    break 'session;
                                }
                            } else {
                                pending_out.push_back(text);
                            }
                        }
                        None => out_open = false,
                    }
                }
                control = control_rx.recv(), if control_open => {
                    match control {
                        Some(WsControl::Close) => {
                            let _ = write.send(Message::Close(None)).await;
                            control_open = false;
                            break 'session;
                        }
                        Some(WsControl::Hello) => {
                            if authed {
                                let hello = current_hello_message(&repo_roots, &runner_mode);
                                if write.send(Message::text(hello)).await.is_err() {
                                    break 'session;
                                }
                            }
                        }
                        Some(WsControl::SendText(payload)) => {
                            if authed && write.send(Message::text(payload)).await.is_err() {
                                break 'session;
                            }
                        }
                        None => control_open = false,
                    }
                }
                else => break 'session,
            }
        }

        if auth_failed || !control_open {
            break;
        }
        sink.emit(ClientEvent::WsStatus(WsStatus::Disconnected));
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            control = control_rx.recv(), if control_open => {
                match control {
                    Some(WsControl::Close) | None => {
                        break;
                    }
                    Some(WsControl::Hello) | Some(WsControl::SendText(_)) => {}
                }
            }
        }
    }
    sink.emit(ClientEvent::WsStatus(WsStatus::Disconnected));
}

fn handle_ws_event(event: &WsServerEvent, sink: &EventSink) {
    if let Some(decoded) = decode_ws_event(event) {
        sink.emit(decoded);
    }
}

fn decode_ws_event(event: &WsServerEvent) -> Option<ClientEvent> {
    match event.event_type.as_str() {
        WS_CHAT_MESSAGE_CREATED => {
            if let Ok(mut message) = event.payload_as::<ChatMessage>() {
                if message.project_id.trim().is_empty()
                    && let Some(project_id) = event.project_id.as_deref()
                {
                    message.project_id = project_id.to_string();
                }
                return Some(ClientEvent::MessageCreated(message));
            }
        }
        "member:presence" => {
            return Some(ClientEvent::MemberPresence {
                team_id: event.team_id.clone()?,
                users: serde_json::from_value(event.payload.get("userIds")?.clone()).ok()?,
            });
        }
        "agent_seat:avatar" => {
            return Some(ClientEvent::BotAvatar {
                project_id: event.project_id.clone()?,
                seat_id: event.payload.get("seatId")?.as_str()?.to_owned(),
                url: serde_json::from_value(event.payload.get("avatarUrl")?.clone()).ok()?,
            });
        }
        WS_AGENT_SEAT_PRESENCE => {
            if let Ok(payload) = event.payload_as::<AgentSeatPresencePayload>() {
                let project_id = if payload.project_id.is_empty() {
                    event.project_id.clone().unwrap_or_default()
                } else {
                    payload.project_id.clone()
                };
                return Some(ClientEvent::SeatPresence {
                    project_id,
                    seat_id: payload.seat_id,
                    online: payload.online,
                });
            }
        }
        WS_RUNNER_TASK_UPDATED => {
            if let Ok(task) = event.payload_as::<RunnerTask>() {
                return Some(ClientEvent::TaskUpdated(task));
            }
        }
        WS_CHAT_TYPING_UPDATED => {
            if let Ok(payload) = event.payload_as::<ChatTypingUpdatePayload>() {
                let project_id = if payload.project_id.trim().is_empty() {
                    event.project_id.clone().unwrap_or_default()
                } else {
                    payload.project_id
                };
                if !project_id.trim().is_empty() {
                    return Some(ClientEvent::TypingUpdated {
                        project_id,
                        actors: payload.actors,
                    });
                }
            }
        }
        WS_CHAT_REACTION_UPDATED => {
            if let Ok(payload) = event.payload_as::<ChatReactionUpdatedPayload>() {
                let project_id = if payload.project_id.trim().is_empty() {
                    event.project_id.clone().unwrap_or_default()
                } else {
                    payload.project_id
                };
                return Some(ClientEvent::ReactionUpdated {
                    project_id,
                    message_id: payload.message_id,
                    reactions: payload.reactions,
                });
            }
        }
        WS_PROJECT_CREATED => {
            if let Ok(project) = event.payload_as::<Project>()
                && !project.id.trim().is_empty()
            {
                return Some(ClientEvent::ProjectCreated(project));
            }
        }
        WS_PROJECT_UPDATED => {
            if let Ok(project) = event.payload_as::<Project>()
                && !project.id.trim().is_empty()
            {
                return Some(ClientEvent::ProjectUpdated(project));
            }
        }
        WS_USER_UPDATED | WS_USER_UPDATED_DOT => {
            if let Some(payload) = crate::protocol::parse_user_updated_payload(&event.payload) {
                return Some(ClientEvent::UserUpdated(payload));
            }
        }
        WS_USER_LEFT => {
            if let Some(user_id) =
                crate::protocol::parse_user_left_payload(&event.payload, event.user_id.as_deref())
            {
                return Some(ClientEvent::UserLeft { user_id });
            }
        }
        WS_DOCUMENT_CREATED | WS_DOCUMENT_UPDATED => {
            let body = event
                .payload
                .get("document")
                .filter(|document| document.is_object())
                .cloned()
                .unwrap_or_else(|| event.payload.clone());
            let content_truncated = event
                .payload
                .get("contentTruncated")
                .or_else(|| event.payload.get("content_truncated"))
                .or_else(|| body.get("contentTruncated"))
                .or_else(|| body.get("content_truncated"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if let Ok(mut document) = serde_json::from_value::<ProjectDocument>(body)
                && !document.id.trim().is_empty()
            {
                if document.project_id.trim().is_empty() {
                    if let Some(project_id) = event.project_id.clone() {
                        document.project_id = project_id;
                    }
                }
                let project_id = if document.project_id.trim().is_empty() {
                    event.project_id.clone().unwrap_or_default()
                } else {
                    document.project_id.clone()
                };
                return Some(ClientEvent::RemoteDocumentUpserted {
                    project_id,
                    document,
                    content_truncated,
                });
            }
        }
        WS_DOCUMENT_DELETED => {
            let document_id = event
                .payload
                .get("documentId")
                .or_else(|| event.payload.get("document_id"))
                .or_else(|| event.payload.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if !document_id.is_empty() {
                let project_id = event.project_id.clone().unwrap_or_default();
                return Some(ClientEvent::RemoteDocumentDeleted {
                    project_id,
                    document_id,
                });
            }
        }
        WS_FOLDER_CREATED | WS_FOLDER_UPDATED => {
            let body = event
                .payload
                .get("folder")
                .filter(|folder| folder.is_object())
                .cloned()
                .unwrap_or_else(|| event.payload.clone());
            if let Ok(mut folder) = serde_json::from_value::<ProjectFolder>(body)
                && !folder.id.trim().is_empty()
            {
                if folder.project_id.trim().is_empty() {
                    let from_event = event
                        .project_id
                        .clone()
                        .or_else(|| {
                            event
                                .payload
                                .get("projectId")
                                .or_else(|| event.payload.get("project_id"))
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        });
                    if let Some(project_id) = from_event {
                        folder.project_id = project_id;
                    }
                }
                let project_id = if folder.project_id.trim().is_empty() {
                    event.project_id.clone().unwrap_or_default()
                } else {
                    folder.project_id.clone()
                };
                return Some(ClientEvent::RemoteFolderUpserted { project_id, folder });
            }
        }
        WS_FOLDER_DELETED => {
            let folder_id = event
                .payload
                .get("id")
                .or_else(|| event.payload.get("folderId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if !folder_id.is_empty() {
                let project_id = event
                    .payload
                    .get("projectId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| event.project_id.clone())
                    .or_else(|| {
                        event
                            .payload
                            .get("project_id")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .unwrap_or_default();
                return Some(ClientEvent::RemoteFolderDeleted {
                    project_id,
                    folder_id,
                });
            }
        }
        WS_PROJECT_DELETED => {
            let payload = event.payload_as::<ProjectDeletedPayload>().ok();
            let project_id = payload
                .as_ref()
                .map(|p| p.id.trim().to_string())
                .filter(|id| !id.is_empty())
                .or_else(|| event.project_id.clone())
                .unwrap_or_default();
            if !project_id.is_empty() {
                return Some(ClientEvent::ProjectDeleted {
                    project_id,
                    name: payload.and_then(|p| p.name),
                });
            }
        }
        _ => {}
    };
    None
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_url_normalization_and_ws_conversion() {
        assert_eq!(
            normalize_server_url("  https://team.example.com///  "),
            "https://team.example.com"
        );
        assert_eq!(
            to_ws_url("https://team.example.com"),
            "wss://team.example.com/ws"
        );
        assert_eq!(
            to_ws_url("http://localhost:3000/"),
            "ws://localhost:3000/ws"
        );
        assert_eq!(
            to_ws_url("http://localhost:3000/ws"),
            "ws://localhost:3000/ws"
        );
        assert_eq!(to_ws_url("localhost:3000"), "ws://localhost:3000/ws");
        assert_eq!(to_ws_url("wss://host/custom"), "wss://host/custom/ws");
    }

    #[test]
    fn ws_status_labels_are_human_readable() {
        assert_eq!(WsStatus::Authenticated.label(), "实时在线");
        assert_eq!(WsStatus::Error("bad".into()).label(), "bad");
    }

    #[test]
    fn validate_reset_password_input_accepts_valid_and_rejects_invalid_forms() {
        assert!(validate_reset_password_input("ada@example.com", "123456", "password123").is_ok());
        assert!(validate_reset_password_input("  ada@example.com  ", " 012345 ", "密码密码密码密码").is_ok());

        // Invalid email shapes.
        assert!(validate_reset_password_input("", "123456", "password123").is_err());
        assert!(validate_reset_password_input("ada", "123456", "password123").is_err());
        assert!(validate_reset_password_input("ada@", "123456", "password123").is_err());
        assert!(validate_reset_password_input("@example.com", "123456", "password123").is_err());
        assert!(validate_reset_password_input("ada@localhost", "123456", "password123").is_err());
        assert!(validate_reset_password_input("ada @example.com", "123456", "password123").is_err());

        // Verification code must be exactly 6 ASCII digits.
        assert!(validate_reset_password_input("ada@example.com", "12345", "password123").is_err());
        assert!(validate_reset_password_input("ada@example.com", "1234567", "password123").is_err());
        assert!(validate_reset_password_input("ada@example.com", "12345a", "password123").is_err());
        assert!(validate_reset_password_input("ada@example.com", "１２３４５６", "password123").is_err());

        // Password length bounds are 8..=128 characters.
        assert!(validate_reset_password_input("ada@example.com", "123456", "1234567").is_err());
        assert!(validate_reset_password_input("ada@example.com", "123456", "12345678").is_ok());
        assert!(validate_reset_password_input("ada@example.com", "123456", &"a".repeat(128)).is_ok());
        assert!(validate_reset_password_input("ada@example.com", "123456", &"a".repeat(129)).is_err());
    }

    #[test]
    fn password_reset_error_parsing_prefers_json_error_and_parses_retry_after() {
        let body = json!({
            "success": false,
            "error": "验证码错误",
            "data": { "retryAfterSeconds": 42 }
        });
        assert_eq!(
            response_error_text(&body, reqwest::StatusCode::BAD_REQUEST),
            "验证码错误"
        );
        assert_eq!(parse_retry_after_seconds(&body, None), Some(42));
        assert_eq!(
            parse_retry_after_seconds(&json!({}), Some("17")),
            Some(17)
        );
        assert_eq!(parse_retry_after_seconds(&json!({}), Some("bad")), None);
        assert_eq!(
            response_error_text(&json!({}), reqwest::StatusCode::BAD_GATEWAY),
            "请求失败（HTTP 502）"
        );
    }

    #[test]
    fn member_and_bot_updates_preserve_team_and_project_scope() {
        let update: WsServerEvent = serde_json::from_value(json!({
            "type":"member:presence", "teamId":"t", "payload":{"userIds":["u"]}
        })).unwrap();
        assert!(matches!(decode_ws_event(&update), Some(ClientEvent::MemberPresence {team_id, users})
            if team_id == "t" && users == ["u"]));
        let reset: WsServerEvent = serde_json::from_value(json!({
            "type":"agent_seat:avatar", "projectId":"p", "payload":{"seatId":"b", "avatarUrl":null}
        })).unwrap();
        assert!(matches!(decode_ws_event(&reset), Some(ClientEvent::BotAvatar {project_id, seat_id, url: None})
            if project_id == "p" && seat_id == "b"));
    }

    #[test]
    fn ws_event_payloads_are_forwarded_as_typed_events() {
        // Exercise the same deserialization path used by handle_ws_event without needing a
        // network connection.
        let event: WsServerEvent = serde_json::from_value(json!({
            "type": "chat:message_created",
            "teamId": "t1",
            "projectId": "p1",
            "payload": {
                "id": "m1", "projectId": "p1", "senderType": "user",
                "senderName": "Ada", "content": "hi", "messageKind": "chat"
            }
        }))
        .unwrap();
        let message: ChatMessage = event.payload_as().unwrap();
        assert_eq!(message.id, "m1");

        let presence: WsServerEvent = serde_json::from_value(json!({
            "type": "agent_seat:presence",
            "projectId": "p1",
            "payload": { "projectId": "p1", "seatId": "s1", "online": true }
        }))
        .unwrap();
        let payload: AgentSeatPresencePayload = presence.payload_as().unwrap();
        assert_eq!(payload.seat_id.as_deref(), Some("s1"));
        assert!(payload.online);
    }

    #[test]
    fn attachment_pre_validation_accepts_all_file_types_and_enforces_limits() {
        let dir = std::env::temp_dir().join(format!("gteam-cpui-attach-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        for name in [
            "shot.png",
            "photo.JPG",
            "pic.jpeg",
            "anim.webp",
            "loop.GIF",
            "report.docx",
            "slides.pdf",
            "script.py",
            "archive.zip",
            "README",
            "modern.unknownext",
        ] {
            let path = dir.join(name);
            std::fs::write(&path, b"file-bytes").unwrap();
            assert!(
                validate_attachment_path(&path).is_ok(),
                "{name} should be accepted"
            );
        }

        let (_, docx_spec, _) = validate_attachment_path(&dir.join("report.docx")).unwrap();
        assert_eq!(docx_spec.media_kind, None);
        assert!(docx_spec.mime_type.contains("wordprocessingml"));
        let (_, pdf_spec, _) = validate_attachment_path(&dir.join("slides.pdf")).unwrap();
        assert_eq!(pdf_spec.mime_type, "application/pdf");
        assert_eq!(pdf_spec.media_kind, None);
        let (_, extensionless_spec, _) = validate_attachment_path(&dir.join("README")).unwrap();
        assert_eq!(extensionless_spec.mime_type, "application/octet-stream");
        assert_eq!(extensionless_spec.media_kind, None);
        let (_, unknown_spec, _) = validate_attachment_path(&dir.join("modern.unknownext")).unwrap();
        assert_eq!(unknown_spec.mime_type, "application/octet-stream");

        let oversized = dir.join("huge.png");
        let file = std::fs::File::create(&oversized).unwrap();
        file.set_len(MAX_ATTACHMENT_BYTES + 1).unwrap();
        drop(file);
        assert!(validate_attachment_path(&oversized).is_err());

        let at_limit = dir.join("limit.png");
        let file = std::fs::File::create(&at_limit).unwrap();
        file.set_len(MAX_ATTACHMENT_BYTES).unwrap();
        drop(file);
        assert!(validate_attachment_path(&at_limit).is_ok());

        let huge_doc = dir.join("huge.docx");
        let file = std::fs::File::create(&huge_doc).unwrap();
        file.set_len(native_io::MAX_CHAT_ATTACHMENT_BYTES + 1).unwrap();
        drop(file);
        assert!(validate_attachment_path(&huge_doc).is_err());

        let _ = std::fs::remove_dir_all(&dir);

        let bytes_spec = validate_attachment_bytes("README", "", b"hello").unwrap();
        assert_eq!(bytes_spec.mime_type, "application/octet-stream");
        assert_eq!(bytes_spec.media_kind, None);
        assert!(validate_attachment_bytes("empty.py", "text/x-python", b"").is_err());
    }

    #[test]
    fn normalize_attachment_upload_sanitizes_name_and_falls_back_mime() {
        assert_eq!(
            normalize_attachment_upload("dir/报告.docx", ""),
            ("报告.docx".to_string(), "application/octet-stream".to_string())
        );
        assert_eq!(
            normalize_attachment_upload("a\r\n.py", "text/x-python; charset=utf-8"),
            ("a__.py".to_string(), "text/x-python".to_string())
        );
        assert_eq!(
            normalize_attachment_upload("", "not-a-mime"),
            ("attachment".to_string(), "application/octet-stream".to_string())
        );
    }

    #[test]
    fn message_mentions_user_handles_self_broadcast_name_email_and_structured_mentions() {
        let me = User {
            id: "u1".into(),
            name: "Ada".into(),
            email: "ada@example.com".into(),
            avatar_url: None,
            created_at: None,
            teams: Vec::new(),
        };
        let own = ChatMessage {
            sender_user_id: Some("u1".into()),
            content: "@所有人".into(),
            ..ChatMessage::default()
        };
        assert!(!message_mentions_user(&own, &me));

        let broadcast = ChatMessage {
            sender_user_id: Some("u2".into()),
            content: "请 @所有人 查看".into(),
            ..ChatMessage::default()
        };
        assert!(message_mentions_user(&broadcast, &me));
        let all_en = ChatMessage {
            sender_user_id: Some("u2".into()),
            content: "ping @ALL now".into(),
            ..ChatMessage::default()
        };
        assert!(message_mentions_user(&all_en, &me));
        let named = ChatMessage {
            sender_user_id: Some("u2".into()),
            content: "hi @ada please review".into(),
            ..ChatMessage::default()
        };
        assert!(message_mentions_user(&named, &me));
        let email_prefix = ChatMessage {
            sender_user_id: Some("u2".into()),
            content: "cc @ada check".into(),
            ..ChatMessage::default()
        };
        assert!(message_mentions_user(&email_prefix, &me));
        let structured = ChatMessage {
            sender_user_id: Some("u2".into()),
            content: "look".into(),
            mentions: vec![json!({ "kind": "user", "id": "u1", "label": "Ada" })],
            ..ChatMessage::default()
        };
        assert!(message_mentions_user(&structured, &me));
        let unrelated = ChatMessage {
            sender_user_id: Some("u2".into()),
            content: "hi @bob".into(),
            ..ChatMessage::default()
        };
        assert!(!message_mentions_user(&unrelated, &me));
        let empty_me = User::default();
        assert!(!message_mentions_user(&unrelated, &empty_me));
    }

    #[test]
    fn nickname_and_avatar_validation_enforce_contracts() {
        assert_eq!(validate_nickname("  小明  ").unwrap(), "小明");
        assert!(validate_nickname("").is_err());
        assert!(validate_nickname("   ").is_err());
        assert!(validate_nickname(&"a".repeat(60)).is_ok());
        assert!(validate_nickname(&"a".repeat(61)).is_err());
        assert!(validate_nickname("bad\nname").is_err());

        assert_eq!(MAX_AVATAR_BYTES, 5 * 1024 * 1024);
        assert_eq!(
            validate_avatar_upload("a.PNG", "", b"img").unwrap(),
            ("a.PNG".to_string(), "image/png".to_string())
        );
        assert_eq!(
            validate_avatar_upload("photo.jpg", "image/jpeg", b"img").unwrap().1,
            "image/jpeg"
        );
        assert_eq!(
            validate_avatar_upload("anim.webp", "image/webp", b"img").unwrap().1,
            "image/webp"
        );
        assert_eq!(
            validate_avatar_upload("loop.gif", "image/gif", b"img").unwrap().1,
            "image/gif"
        );
        assert!(validate_avatar_upload("doc.pdf", "application/pdf", b"pdf").is_err());
        assert!(validate_avatar_upload("a.png", "image/png", b"").is_err());
        let at_limit = vec![0_u8; MAX_AVATAR_BYTES as usize];
        assert!(validate_avatar_upload("a.png", "image/png", &at_limit).is_ok());
        let oversized = vec![0_u8; (MAX_AVATAR_BYTES + 1) as usize];
        assert!(validate_avatar_upload("a.png", "image/png", &oversized).is_err());
    }

    #[test]
    fn document_urls_request_metadata_list_and_on_demand_detail_content() {
        let base = "https://team.example.com";
        assert_eq!(
            project_docs_list_url(base, "proj-1"),
            "https://team.example.com/api/documents?projectId=proj-1&includeContent=false"
        );
        assert_eq!(
            document_detail_url(base, "doc-1"),
            "https://team.example.com/api/documents/doc-1"
        );
        assert_eq!(
            document_content_url(base, "doc-1"),
            "https://team.example.com/api/documents/doc-1/content"
        );

        // The detail endpoint supplies the text content that the list omitted.
        assert_eq!(
            document_fetch_mode(Some("text")),
            DocumentFetchMode::DetailJson
        );
        assert_eq!(document_fetch_mode(None), DocumentFetchMode::DetailJson);
        assert_eq!(
            document_fetch_mode(Some("file")),
            DocumentFetchMode::ContentBytes
        );
        let detail = r##"{
            "success": true,
            "data": {
                "id": "doc-1", "projectId": "proj-1", "title": "设计文档",
                "content": "# 标题\n\n正文", "kind": "text"
            }
        }"##;
        let doc: ProjectDocument =
            decode_envelope(reqwest::StatusCode::OK, detail).unwrap();
        assert_eq!(doc.id, "doc-1");
        assert_eq!(doc.content, "# 标题\n\n正文");
        assert!(!doc.is_file());

        // A list entry without content still deserializes cleanly.
        let list = r#"[{"id":"doc-1","projectId":"proj-1","title":"设计文档","kind":"text"}]"#;
        let docs: Vec<ProjectDocument> =
            decode_envelope(reqwest::StatusCode::OK, list).unwrap();
        assert_eq!(docs[0].content, "");
    }

    #[test]
    fn invite_urls_and_join_response_parsing_follow_server_contract() {
        let base = "https://team.example.com/";
        assert_eq!(
            create_invite_url(base),
            "https://team.example.com/api/auth/create-invite"
        );
        assert_eq!(
            invites_list_url(base, "team-1"),
            "https://team.example.com/api/auth/invites?teamId=team-1"
        );
        assert_eq!(
            invite_delete_url(base, "inv-1"),
            "https://team.example.com/api/auth/invites/inv-1"
        );
        assert_eq!(
            join_invite_url(base),
            "https://team.example.com/api/auth/join-invite"
        );

        let envelope = r#"{
            "success": true,
            "data": {
                "user": { "id": "u1", "email": "a@b.c", "name": "Ada" },
                "token": "tok-1",
                "teamId": "t1",
                "teamName": "GTeam",
                "isAdmin": true
            }
        }"#;
        let joined =
            parse_join_invite_response(reqwest::StatusCode::OK, envelope).unwrap();
        assert_eq!(joined.user.id, "u1");
        assert_eq!(joined.token, "tok-1");
        assert_eq!(joined.team_id, "t1");
        assert_eq!(joined.team_name, "GTeam");
        assert!(joined.is_admin);

        // Top-level payload shape (no envelope).
        let top_level = r#"{
            "user": { "id": "u2", "email": "b@b.c", "name": "Bob" },
            "token": "tok-2",
            "teamId": "t2",
            "teamName": "Other",
            "isAdmin": false
        }"#;
        let joined =
            parse_join_invite_response(reqwest::StatusCode::OK, top_level).unwrap();
        assert_eq!(joined.user.name, "Bob");
        assert_eq!(joined.token, "tok-2");
        assert!(!joined.is_admin);

        let error = r#"{"success": false, "error": "邀请码已过期"}"#;
        let err =
            parse_join_invite_response(reqwest::StatusCode::BAD_REQUEST, error).unwrap_err();
        assert!(err.contains("邀请码已过期"), "unexpected error: {err}");

        let missing_token = r#"{"success": true, "data": {"user": {"id":"u3"}}}"#;
        assert!(parse_join_invite_response(reqwest::StatusCode::OK, missing_token).is_err());
    }

    #[test]
    fn parse_invites_payload_accepts_array_and_wrapped_shapes() {
        let array = json!([
            { "id": "i1", "teamId": "t1", "code": "abc", "teamName": "GTeam", "isActive": true }
        ]);
        let invites = parse_invites_payload(array).unwrap();
        assert_eq!(invites.len(), 1);
        assert_eq!(invites[0].code, "abc");

        let wrapped = json!({
            "invites": [
                { "id": "i2", "teamId": "t1", "code": "def", "teamName": "GTeam" }
            ]
        });
        let invites = parse_invites_payload(wrapped).unwrap();
        assert_eq!(invites[0].id, "i2");
    }

    #[test]
    fn chat_attachment_limit_is_50_mib_and_media_kind_file_stays_file() {
        assert_eq!(native_io::MAX_CHAT_ATTACHMENT_BYTES, 50 * 1024 * 1024);
        assert_eq!(MAX_LOCAL_FILE_BYTES, 50 * 1024 * 1024);
        let dir = std::env::temp_dir().join(format!("gteam-cpui-limit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let at_limit = dir.join("limit.docx");
        let file = std::fs::File::create(&at_limit).unwrap();
        file.set_len(50 * 1024 * 1024).unwrap();
        drop(file);
        assert!(validate_attachment_path(&at_limit).is_ok());
        let over = dir.join("over.docx");
        let file = std::fs::File::create(&over).unwrap();
        file.set_len(50 * 1024 * 1024 + 1).unwrap();
        drop(file);
        assert!(validate_attachment_path(&over).is_err());
        let _ = std::fs::remove_dir_all(&dir);

        let spec = validate_attachment_bytes("notes.bin", "", b"data").unwrap();
        assert_eq!(spec.mime_type, "application/octet-stream");
        assert_eq!(spec.media_kind, None);
    }

    #[test]
    fn send_message_request_serializes_attachment_ids_in_camel_case() {
        let request = SendMessageRequest {
            content: "hi".into(),
            message_kind: "chat".into(),
            reply_to_message_id: None,
            as_agent_seat_id: None,
            runner_task_id: None,
            mentions: vec![],
            attachment_ids: vec!["att-1".into(), "att-2".into()],
            topics: vec![],
        };
        let value = serde_json::to_value(&request).unwrap();
        assert_eq!(value["attachmentIds"][0], "att-1");
        assert_eq!(value["attachmentIds"][1], "att-2");
        assert!(value.get("attachment_ids").is_none());
        assert!(value.get("topics").is_none());
    }

    #[test]
    fn attachment_fetch_requires_same_origin_and_bearer_safe_url() {
        let server = "https://gteam.example.com";
        assert_eq!(
            resolve_same_origin_attachment_url(server, "/api/projects/p/chat/attachments/a")
                .as_deref(),
            Some("https://gteam.example.com/api/projects/p/chat/attachments/a")
        );
        assert_eq!(
            resolve_same_origin_attachment_url(
                server,
                "https://gteam.example.com/api/projects/p/chat/attachments/a?token=x"
            )
            .as_deref(),
            Some("https://gteam.example.com/api/projects/p/chat/attachments/a?token=x")
        );
        assert!(resolve_same_origin_attachment_url(server, "https://evil.example/a.png").is_none());
        assert!(resolve_same_origin_attachment_url(server, "http://gteam.example.com/a.png").is_none());
        assert!(resolve_same_origin_attachment_url(server, "file:///etc/passwd").is_none());
        assert!(resolve_same_origin_attachment_url(server, "").is_none());
    }

    #[test]
    fn multipart_body_wraps_file_field() {
        let body = build_multipart_body("BOUNDARY", "shot.png", "image/png", b"abc");
        let text = String::from_utf8(body).unwrap();
        assert!(text.starts_with("--BOUNDARY\r\n"));
        assert!(text.contains("name=\"file\"; filename=\"shot.png\""));
        assert!(text.contains("Content-Type: image/png\r\n\r\nabc"));
        assert!(text.ends_with("\r\n--BOUNDARY--\r\n"));
    }

    #[test]
    fn sync_replace_temp_title_formats_with_timestamp_suffix() {
        assert_eq!(
            sync_replace_temp_title("report.pdf", 1_700_000_000_000),
            "report.pdf.__gteam_replacing_1700000000000"
        );
        assert_eq!(
            sync_replace_temp_title("  notes.txt  ", 42),
            "notes.txt.__gteam_replacing_42"
        );
        assert_eq!(
            sync_replace_temp_title("   ", 7),
            "file.__gteam_replacing_7"
        );
    }

    #[test]
    fn document_upload_body_includes_text_fields_and_file_part() {
        let fields = vec![
            ("projectId", "p1".to_string()),
            ("title", "report.pdf.__gteam_replacing_9".to_string()),
            ("filename", "report.pdf".to_string()),
            ("mimeType", "application/pdf".to_string()),
            ("partition", "collaborative".to_string()),
            ("parentType", "folder".to_string()),
            ("parentId", "f1".to_string()),
        ];
        let body =
            build_document_upload_body("BOUNDARY", "report.pdf", "application/pdf", b"pdf", &fields);
        let text = String::from_utf8(body).unwrap();
        assert!(text.contains("name=\"projectId\"\r\n\r\np1\r\n"));
        assert!(text.contains("name=\"title\"\r\n\r\nreport.pdf.__gteam_replacing_9\r\n"));
        assert!(text.contains("name=\"parentType\"\r\n\r\nfolder\r\n"));
        assert!(text.contains("name=\"parentId\"\r\n\r\nf1\r\n"));
        assert!(text.contains("name=\"file\"; filename=\"report.pdf\""));
        assert!(text.contains("Content-Type: application/pdf\r\n\r\npdf"));
        assert!(text.ends_with("\r\n--BOUNDARY--\r\n"));
    }

    #[test]
    fn decode_envelope_parses_audio_video_messages_with_null_thumb_url() {
        let payload = r#"{
            "success": true,
            "data": {
                "messages": [
                    {
                        "id": "m1",
                        "projectId": "p1",
                        "senderName": "Tester",
                        "content": "audio",
                        "attachments": [
                            {
                                "id": "a1",
                                "filename": "voice.mp3",
                                "mimeType": "audio/mpeg",
                                "mediaKind": "audio",
                                "sizeBytes": 1024,
                                "url": "/api/projects/p1/chat/attachments/a1",
                                "thumbUrl": null
                            }
                        ]
                    }
                ],
                "hasMore": false
            }
        }"#;
        let parsed: crate::protocol::MessagesData =
            decode_envelope(reqwest::StatusCode::OK, payload).unwrap();
        assert_eq!(parsed.messages.len(), 1);
        assert_eq!(parsed.messages[0].attachments[0].thumb_url, "");
    }

    #[test]
    fn decode_envelope_surfaces_data_deserialization_error_instead_of_empty_list() {
        let broken = r#"{
            "success": true,
            "data": {
                "messages": [
                    {
                        "id": 12345
                    }
                ]
            }
        }"#;
        let err = decode_envelope::<crate::protocol::MessagesData>(
            reqwest::StatusCode::OK,
            broken,
        )
        .expect_err("broken envelope data must return explicit error, not empty list");
        assert!(err.contains("解析响应数据失败"), "unexpected error: {err}");
    }

    #[test]
    fn bot_webhook_urls_follow_server_contract() {
        let base = "https://team.example.com";
        assert_eq!(
            bot_webhooks_url(base, None, false),
            "https://team.example.com/api/me/bot-webhooks"
        );
        assert_eq!(
            bot_webhooks_url(base, Some("w 1"), false),
            "https://team.example.com/api/me/bot-webhooks/w%201"
        );
        assert_eq!(
            bot_webhooks_url(base, Some("w1"), true),
            "https://team.example.com/api/me/bot-webhooks/w1/test"
        );
        let data: crate::protocol::BotWebhooksData = decode_envelope(
            reqwest::StatusCode::OK,
            r#"{"success":true,"data":{"personalBot":{"handle":"hunter_bot","displayName":"Hunter 的 Bot","ownerUserId":"u1","ownerName":"Hunter"},"webhooks":[{"id":"w1","name":"hook","targetType":"personal_bot","targetBotHandle":"hunter_bot","projectId":null,"projectName":null,"url":"https://example.com/hook","events":["chat.mention","bot_task.created"],"enabled":true,"hasSecret":true,"secretMask":"****abcd","lastDeliveredAt":"2026-12-25T06:00:00.000Z","lastStatusCode":200,"lastLatencyMs":42,"lastError":null}],"projects":[{"id":"p1","name":"项目一"}]}}"#,
        )
        .unwrap();
        assert_eq!(data.personal_bot.handle, "hunter_bot");
        assert_eq!(data.webhooks.len(), 1);
        assert!(data.webhooks[0].project_id.is_none());
        assert_eq!(data.webhooks[0].secret_mask.as_deref(), Some("****abcd"));
        assert_eq!(data.webhooks[0].last_latency_ms, Some(42));
        assert_eq!(data.projects[0].name, "项目一");
        let result: crate::protocol::BotWebhookTestResult = decode_envelope(
            reqwest::StatusCode::OK,
            r#"{"success":true,"data":{"ok":false,"statusCode":null,"latencyMs":5001,"error":"timeout","deliveredAt":"2026-12-25T06:00:00.000Z","attempts":1}}"#,
        )
        .unwrap();
        assert!(!result.ok);
        assert_eq!(result.status_code, None);
        assert_eq!(result.latency_ms, 5001);
    }

    #[test]
    fn personal_bot_task_urls_follow_server_contract() {
        assert_eq!(
            personal_bot_tasks_url("https://team.example.com", None, None),
            "https://team.example.com/api/me/bot-tasks"
        );
        assert_eq!(
            personal_bot_tasks_url("https://team.example.com", Some("p 1"), Some("pending")),
            "https://team.example.com/api/me/bot-tasks?projectId=p%201&status=pending"
        );
        assert_eq!(
            personal_bot_task_action_url("https://team.example.com", "p1", "t1", "claim"),
            "https://team.example.com/api/projects/p1/runner-tasks/t1/claim"
        );
        assert_eq!(
            personal_bot_task_action_url("https://team.example.com", "p1", "t1", "complete"),
            "https://team.example.com/api/projects/p1/runner-tasks/t1/complete"
        );
        assert_eq!(
            personal_bot_task_action_url("https://team.example.com", "p1", "t1", "decision"),
            "https://team.example.com/api/projects/p1/runner-tasks/t1/decision"
        );
    }

    #[test]
    fn topic_urls_encode_project_and_topic_query() {
        assert_eq!(
            project_topics_url("https://team.example.com", "p1", "发版", 8),
            "https://team.example.com/api/projects/p1/chat/topics?q=%E5%8F%91%E7%89%88&limit=8"
        );
        assert_eq!(
            topic_messages_url("https://team.example.com", "p1", "发版清单"),
            "https://team.example.com/api/projects/p1/chat/messages?topic=%E5%8F%91%E7%89%88%E6%B8%85%E5%8D%95"
        );
    }

    #[test]
    fn personal_bot_task_response_helpers_parse_wrapped_and_direct_shapes() {
        let direct = parse_personal_bot_task_value(&json!({
            "id": "t1", "projectId": "p1", "status": "pending"
        }))
        .unwrap();
        assert_eq!(direct.task_id, "t1");
        assert_eq!(direct.project_id, "p1");

        let wrapped = parse_personal_bot_task_value(&json!({
            "task": { "taskId": "t2", "status": "claimed" }
        }))
        .unwrap();
        assert_eq!(wrapped.id, "t2");
        assert_eq!(wrapped.status, "claimed");

        assert!(parse_personal_bot_task_value(&json!({})).is_none());
        assert!(parse_personal_bot_task_value(&json!(null)).is_none());

        let decision = parse_bot_task_decision_result(&json!({
            "task": { "id": "t3", "status": "completed" },
            "publishedMessage": { "id": "m3", "projectId": "p1", "content": "已发布" }
        }));
        assert_eq!(decision.task.unwrap().id, "t3");
        assert_eq!(decision.published_message.unwrap().id, "m3");

        let direct_task = parse_bot_task_decision_result(&json!({
            "id": "t4", "status": "dismissed"
        }));
        assert_eq!(direct_task.task.unwrap().id, "t4");
        assert!(direct_task.published_message.is_none());
    }

    #[test]
    fn send_message_request_carries_extracted_topics() {
        let content = "请整理 #发版清单 和 #接口对齐 的进展";
        let topics = extract_chat_topics(content);
        assert_eq!(topics, vec!["发版清单", "接口对齐"]);
        let request = SendMessageRequest {
            content: content.into(),
            message_kind: "chat".into(),
            reply_to_message_id: None,
            as_agent_seat_id: None,
            runner_task_id: None,
            mentions: vec![],
            attachment_ids: vec![],
            topics,
        };
        let value = serde_json::to_value(&request).unwrap();
        assert_eq!(value["topics"][0], "发版清单");
        assert_eq!(value["topics"][1], "接口对齐");
    }

    #[test]
    fn reaction_updated_ws_payload_parses_with_project_fallback() {
        let event: WsServerEvent = serde_json::from_value(json!({
            "type": "chat:reaction_updated",
            "projectId": "p1",
            "payload": {
                "projectId": "p1",
                "messageId": "m1",
                "reactions": [
                    { "id": "r1", "messageId": "m1", "emoji": "👍", "code": "+1", "label": "赞" }
                ]
            }
        }))
        .unwrap();
        assert_eq!(event.event_type, WS_CHAT_REACTION_UPDATED);
        let payload = event.payload_as::<ChatReactionUpdatedPayload>().unwrap();
        assert_eq!(payload.project_id, "p1");
        assert_eq!(payload.message_id, "m1");
        assert_eq!(payload.reactions.len(), 1);
    }

    #[test]
    fn project_validation_and_request_body_builders() {
        assert!(validate_project_name("   ").is_err());
        assert_eq!(validate_project_name("  浙江会务系统  ").unwrap(), "浙江会务系统");

        assert_eq!(validate_accent_color("").unwrap(), None);
        assert_eq!(validate_accent_color(" #059669 ").unwrap(), Some("#059669".into()));
        assert!(validate_accent_color("green").is_err());

        let created = build_create_project_body(
            "team-1",
            " 浙江会务系统 ",
            Some(" 会务管理平台 "),
            Some(""),
            Some("#2563eb"),
        )
        .expect("create body");
        assert_eq!(created["teamId"], "team-1");
        assert_eq!(created["name"], "浙江会务系统");
        assert_eq!(created["description"], "会务管理平台");
        assert_eq!(created["accentColor"], "#2563EB");
        assert!(created.get("gitRepoUrl").is_none());

        assert!(build_create_project_body("", "名称", None, None, None).is_err());
        assert!(build_create_project_body("team-1", "名称", None, None, Some("bad")).is_err());

        let updated = build_update_project_body(Some("新名称"), Some(""), None, Some("")).expect("update body");
        assert_eq!(updated["name"], "新名称");
        assert!(updated["description"].is_null());
        assert!(updated["accentColor"].is_null());
        assert!(updated.get("gitRepoUrl").is_none());
        assert!(build_update_project_body(None, None, None, None).is_err());
    }

    #[test]
    fn ws_project_events_are_forwarded_as_typed_events() {
        let created: WsServerEvent = serde_json::from_value(json!({
            "type": WS_PROJECT_CREATED,
            "projectId": "p-1",
            "payload": { "id": "p-1", "teamId": "t-1", "name": "新建项目" }
        }))
        .unwrap();
        match decode_ws_event(&created).expect("decode project:created") {
            ClientEvent::ProjectCreated(p) => {
                assert_eq!(p.id, "p-1");
                assert_eq!(p.name, "新建项目");
            }
            other => panic!("unexpected event: {other:?}"),
        }

        let updated: WsServerEvent = serde_json::from_value(json!({
            "type": WS_PROJECT_UPDATED,
            "projectId": "p-1",
            "payload": {
                "id": "p-1",
                "teamId": "t-1",
                "name": "已归档项目",
                "archivedAt": "2026-12-25T10:00:00Z"
            }
        }))
        .unwrap();
        match decode_ws_event(&updated).expect("decode project:updated") {
            ClientEvent::ProjectUpdated(p) => {
                assert_eq!(p.name, "已归档项目");
                assert!(p.is_archived());
            }
            other => panic!("unexpected event: {other:?}"),
        }

        let deleted: WsServerEvent = serde_json::from_value(json!({
            "type": WS_PROJECT_DELETED,
            "projectId": "p-1",
            "payload": { "id": "p-1", "name": "已归档项目" }
        }))
        .unwrap();
        match decode_ws_event(&deleted).expect("decode project:deleted") {
            ClientEvent::ProjectDeleted { project_id, name } => {
                assert_eq!(project_id, "p-1");
                assert_eq!(name.as_deref(), Some("已归档项目"));
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[test]
    fn ws_document_events_decode() {
        let updated: WsServerEvent = serde_json::from_value(json!({
            "type": "document:updated",
            "projectId": "p1",
            "payload": {
                "id": "d1",
                "projectId": "p1",
                "title": "体验反馈",
                "content": "最新正文",
                "kind": "text"
            }
        }))
        .expect("event");
        match decode_ws_event(&updated) {
            Some(ClientEvent::RemoteDocumentUpserted {
                project_id,
                document,
                content_truncated,
            }) => {
                assert_eq!(project_id, "p1");
                assert_eq!(document.id, "d1");
                assert_eq!(document.content, "最新正文");
                assert!(!content_truncated);
            }
            other => panic!("unexpected {other:?}"),
        }

        let truncated: WsServerEvent = serde_json::from_value(json!({
            "type": "document:updated",
            "projectId": "p1",
            "payload": {
                "id": "d2",
                "projectId": "p1",
                "title": "长文档",
                "content": "",
                "contentTruncated": true,
                "kind": "text"
            }
        }))
        .expect("event");
        match decode_ws_event(&truncated) {
            Some(ClientEvent::RemoteDocumentUpserted {
                content_truncated, ..
            }) => assert!(content_truncated),
            other => panic!("unexpected {other:?}"),
        }

        let deleted: WsServerEvent = serde_json::from_value(json!({
            "type": "document:deleted",
            "projectId": "p1",
            "payload": { "documentId": "d1", "id": "d1" }
        }))
        .expect("event");
        match decode_ws_event(&deleted) {
            Some(ClientEvent::RemoteDocumentDeleted {
                project_id,
                document_id,
            }) => {
                assert_eq!(project_id, "p1");
                assert_eq!(document_id, "d1");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn ws_user_and_folder_events_decode() {
        let updated: WsServerEvent = serde_json::from_value(json!({
            "type": "user:updated",
            "payload": {
                "userId": "u2",
                "name": "通用小助手_Grokbot",
                "avatarUrl": "/api/avatars/u2",
                "personalBot": { "id": "s9", "handle": "grok_bot", "displayName": "Grok" }
            }
        }))
        .unwrap();
        match decode_ws_event(&updated).expect("decode user:updated") {
            ClientEvent::UserUpdated(payload) => {
                assert_eq!(payload.user_id, "u2");
                assert_eq!(payload.name.as_deref(), Some("通用小助手_Grokbot"));
                assert_eq!(payload.avatar_url, Some(Some("/api/avatars/u2".to_string())));
                assert_eq!(payload.personal_bot.unwrap().handle, "grok_bot");
            }
            other => panic!("unexpected event: {other:?}"),
        }
        let left: WsServerEvent = serde_json::from_value(json!({
            "type": "user:left",
            "payload": { "id": "u3" }
        }))
        .unwrap();
        assert!(matches!(
            decode_ws_event(&left),
            Some(ClientEvent::UserLeft { user_id }) if user_id == "u3"
        ));
        let folder: WsServerEvent = serde_json::from_value(json!({
            "type": "folder:created",
            "projectId": "p1",
            "payload": { "id": "f1", "name": "资料", "ownerId": "u2", "createdBy": "u2" }
        }))
        .unwrap();
        match decode_ws_event(&folder).expect("decode folder") {
            ClientEvent::RemoteFolderUpserted { project_id, folder } => {
                assert_eq!(project_id, "p1");
                assert_eq!(folder.id, "f1");
                assert_eq!(folder.project_id, "p1");
                assert_eq!(folder.owner_id.as_deref(), Some("u2"));
            }
            other => panic!("unexpected event: {other:?}"),
        }
        let deleted: WsServerEvent = serde_json::from_value(json!({
            "type": "folder:deleted",
            "projectId": "p1",
            "payload": { "id": "f1", "folderIds": ["f1"] }
        }))
        .unwrap();
        assert!(matches!(
            decode_ws_event(&deleted),
            Some(ClientEvent::RemoteFolderDeleted { folder_id, .. }) if folder_id == "f1"
        ));
        let project: Project = serde_json::from_value(json!({
            "id": "p1", "name": "x", "owner_id": "u7"
        }))
        .unwrap();
        assert_eq!(project.owner_id.as_deref(), Some("u7"));
    }

}
