#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! GTeam native desktop client.

mod cli_adapter;
mod client;
mod native_io;
mod onboarding;
mod preview;
mod protocol;
mod runner_engine;
mod runner_sandbox;
mod session_store;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, Sender, channel};

use cpui::{
    Align, App, AppControl, Appearance, IconName, Key, KeyCode, Options, Place, Shortcut, Side,
    Sizing, Ui, Waker, Window,
};

use crate::cli_adapter::{CliAdapterConfig, CliPreset, RunnerMode};
use crate::client::{ClientCommand, ClientEvent, ClientHandle, WsStatus};
use crate::native_io::{MediaKind, MediaTempCache, NativeIoEvent};
use crate::onboarding::{McpClient, TutorialStep};
use crate::preview::{PreviewEngine, PreviewPalette};
use crate::protocol::{
    AgentRulesResponse, AgentSeat, ChatAttachment, ChatMention, ChatMessage, Project,
    ProjectDocument, ProjectFolder, RunnerTask, TeamMember, UpdateCheckInfo, WorkRole,
};
use crate::session_store::AppSettings;

const LOGO_PNG: &[u8] = include_bytes!("../../desktop/src-tauri/icons/128x128.png");

#[cfg(test)]
const SAMPLE_MARKDOWN: &str = r#"# GTeam 桌面客户端示例文档

这是内置的 Markdown 示例文档，用来快速验证 **Markdown 解析 + 排版 + 原生绘制** 链路。

> 提示：在左侧点击「大纲」可以跳转到对应标题；在编辑区修改源码，右侧预览会实时刷新。

## 数学公式

行内公式：$E=mc^2$

块级公式：

$$
\int_0^1 x^2 \, dx = \frac{1}{3}
$$

## 代码高亮

```rust
fn main() {
    let answer = 42;
    println!("GTeam: {answer}");
}
```

## 流程图 (Mermaid)

```mermaid
graph TD
    A[群聊消息 @Agent] --> B[内置只读 Runner]
    B --> C[读取本地仓库]
    C --> D[脱敏后回复群聊]
```

## 列表与任务

- [x] 接入原生窗口
- [x] 集成 Markdown 排版
- [ ] 后续接入更多编辑能力

| 能力 | 状态 |
| --- | --- |
| Markdown 预览 | 已完成 |
| 代码高亮 | 已完成 |
| 图片解码 | 已完成 |
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Screen {
    Login,
    Workspace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WorkspaceTab {
    Chat,
    Decisions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SettingsTab {
    General,
    Account,
    RolesAndPrompts,
    McpAndAgent,
    About,
}

impl SettingsTab {
    const ALL: [SettingsTab; 5] = [
        SettingsTab::General,
        SettingsTab::Account,
        SettingsTab::RolesAndPrompts,
        SettingsTab::McpAndAgent,
        SettingsTab::About,
    ];

    fn label(self) -> &'static str {
        match self {
            SettingsTab::General => "通用",
            SettingsTab::Account => "账号",
            SettingsTab::RolesAndPrompts => "角色与提示词",
            SettingsTab::McpAndAgent => "MCP 与本机 Agent",
            SettingsTab::About => "关于与更新",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DecisionFilter {
    Decisions,
    Artifacts,
}

impl DecisionFilter {
    fn query(self) -> &'static str {
        match self {
            DecisionFilter::Decisions => "decisions",
            DecisionFilter::Artifacts => "artifacts",
        }
    }

    fn matches(self, message: &ChatMessage) -> bool {
        match self {
            DecisionFilter::Decisions => message.message_kind == "decision_needed",
            DecisionFilter::Artifacts => message.message_kind == "artifact",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PreviewKind {
    Markdown,
    Code,
    Image,
}

#[derive(Default)]
struct SettingsActions {
    theme: Option<bool>,
    cleanup_cache: bool,
    open_tutorial: bool,
    logout: bool,
    select_role: Option<String>,
    copy: Option<(String, String)>,
    seat_toggle: Option<bool>,
    pick_repo: bool,
    bind_repo: bool,
    unbind_repo: bool,
    apply_runner: bool,
    preset: Option<CliPreset>,
    check_update: bool,
    open_url: Option<String>,
    close: bool,
}

#[derive(Default)]
struct TutorialActions {
    skip: bool,
    next: bool,
    prev: bool,
    complete: bool,
    select_role: Option<String>,
    copy: Option<(String, String)>,
    pick_repo: bool,
}

/// A chat attachment that is being uploaded or ready to send.
#[derive(Clone)]
struct PendingAttachment {
    local_id: u64,
    attachment_id: Option<String>,
    filename: String,
    is_image: bool,
    uploading: bool,
    error: Option<String>,
    bitmap: Option<cpui::Bitmap>,
}

/// Full-size image shown in the centered lightbox overlay.
#[derive(Clone)]
struct LightboxImage {
    attachment_id: String,
    filename: String,
    bitmap: cpui::Bitmap,
}

/// Grouping of `@` mention candidates in the picker popup.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MentionCandidateKind {
    Member,
    AgentSeat,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MentionCandidate {
    kind: MentionCandidateKind,
    id: String,
    label: String,
    online: bool,
}

impl MentionCandidate {
    fn to_mention(&self) -> ChatMention {
        match self.kind {
            MentionCandidateKind::Member => ChatMention::user(&self.id, &self.label),
            MentionCandidateKind::AgentSeat => ChatMention::agent_seat(&self.id, &self.label),
        }
    }
}

struct GTeamApp {
    dark: bool,
    waker: Option<Waker>,
    client: Option<ClientHandle>,
    screen: Screen,
    logo: cpui::Bitmap,

    // Persisted non-secret settings + auto-restore state.
    settings: AppSettings,
    restoring_session: bool,
    startup_restore_done: bool,

    // Login form.
    server_url: String,
    email: String,
    password: String,
    login_error: Option<String>,
    login_loading: bool,

    // Auth/session.
    user_id: String,
    user_name: String,
    ws_status: WsStatus,

    // Workspace data.
    projects: Vec<Project>,
    selected_project: Option<String>,
    /// Full chat timeline for the 群聊 view (kept isolated from decisions/artifacts).
    chat_messages: Vec<ChatMessage>,
    /// Messages cache for the 待我拍板 / 产出 view, filtered by `decision_filter`.
    decision_messages: Vec<ChatMessage>,
    seats: Vec<AgentSeat>,
    tasks: Vec<RunnerTask>,
    active_tab: WorkspaceTab,
    decision_filter: DecisionFilter,
    message_input: String,

    // Chat composer state: mentions, reply quote, media attachments.
    pending_mentions: Vec<ChatMention>,
    reply_to_message: Option<ChatMessage>,
    pending_attachments: Vec<PendingAttachment>,
    pending_upload_queue: VecDeque<u64>,
    next_attachment_local_id: u64,
    attachment_bitmaps: HashMap<String, cpui::Bitmap>,
    cached_attachment_paths: HashMap<String, PathBuf>,
    attachment_requests: HashSet<String>,
    media_downloading: HashSet<String>,
    media_cache: MediaTempCache,
    sending_message: bool,
    send_error: Option<String>,
    messages_has_more: bool,
    loading_older_messages: bool,
    mention_picker_open: bool,
    mention_highlight: usize,
    mention_dismissed_text: Option<String>,
    lightbox_image: Option<LightboxImage>,
    clipboard_paste_latched: bool,

    // Native I/O (file pickers / clipboard / media temp open events).
    native_tx: Sender<NativeIoEvent>,
    native_rx: Receiver<NativeIoEvent>,

    // First-login tutorial + settings modal.
    tutorial_open: bool,
    tutorial_step: TutorialStep,
    tutorial_mcp_client: McpClient,
    settings_open: bool,
    settings_tab: SettingsTab,
    settings_mcp_client: McpClient,

    // Team roles / prompts / rules / updates.
    team_members: Vec<TeamMember>,
    work_roles: Vec<WorkRole>,
    member_role: Option<String>,
    member_role_team_id: Option<String>,
    is_admin: bool,
    role_prompt: String,
    agent_rules: Option<AgentRulesResponse>,
    update_info: Option<UpdateCheckInfo>,
    update_error: Option<String>,
    update_checking: bool,

    // Independent 「项目文档」 window state.
    pending_open_docs_window: bool,
    docs_loaded_project: Option<String>,
    doc_folders: Vec<ProjectFolder>,
    doc_documents: Vec<ProjectDocument>,
    docs_search: String,
    docs_selected_id: Option<String>,
    docs_current: Option<ProjectDocument>,
    docs_editing: bool,
    docs_loading_content: bool,
    docs_content_text: String,
    docs_content_bytes: Vec<u8>,
    docs_binary: bool,
    docs_status: Option<String>,
    docs_preview_kind: PreviewKind,
    docs_bitmap: Option<cpui::Bitmap>,
    docs_preview_engine: PreviewEngine,

    // Runner mode + external CLI adapter config.
    runner_mode: RunnerMode,
    cli_preset: CliPreset,
    cli_adapter_name: String,
    cli_program: String,
    cli_args_input: String,

    // Runner repo binding.
    repo_root_input: String,
    repo_enabled: bool,
    repo_bound: bool,

    status_message: Option<String>,
}

impl GTeamApp {
    fn new() -> Self {
        let settings = session_store::load_settings().unwrap_or_default();
        Self::with_settings(settings)
    }

    fn with_settings(settings: AppSettings) -> Self {
        let (native_tx, native_rx) = channel();
        let runner_mode = RunnerMode::from_str(&settings.runner_mode)
            .unwrap_or(RunnerMode::BuiltinReadonly);
        let cli_preset = parse_cli_preset(&settings.cli_preset);
        let cli_adapter_name = if settings.cli_adapter_name.trim().is_empty() {
            CliAdapterConfig::from_preset(cli_preset).adapter_name
        } else {
            settings.cli_adapter_name.clone()
        };
        let cli_program = if settings.cli_program.trim().is_empty() {
            CliAdapterConfig::from_preset(cli_preset).program
        } else {
            settings.cli_program.clone()
        };
        let cli_args_input = if settings.cli_args.trim().is_empty() {
            CliAdapterConfig::from_preset(cli_preset).args.join(" ")
        } else {
            settings.cli_args.clone()
        };
        let dark = settings.dark_mode;
        let server_url = settings.server_url.clone();
        let email = settings.email.clone();
        Self {
            dark,
            waker: None,
            client: None,
            screen: Screen::Login,
            logo: load_logo_bitmap(),
            settings,
            restoring_session: false,
            startup_restore_done: false,
            server_url,
            email,
            password: String::new(),
            login_error: None,
            login_loading: false,
            user_id: String::new(),
            user_name: String::new(),
            ws_status: WsStatus::Disconnected,
            projects: Vec::new(),
            selected_project: None,
            chat_messages: Vec::new(),
            decision_messages: Vec::new(),
            seats: Vec::new(),
            tasks: Vec::new(),
            active_tab: WorkspaceTab::Chat,
            decision_filter: DecisionFilter::Decisions,
            message_input: String::new(),
            pending_mentions: Vec::new(),
            reply_to_message: None,
            pending_attachments: Vec::new(),
            pending_upload_queue: VecDeque::new(),
            next_attachment_local_id: 1,
            attachment_bitmaps: HashMap::new(),
            cached_attachment_paths: HashMap::new(),
            attachment_requests: HashSet::new(),
            media_downloading: HashSet::new(),
            media_cache: MediaTempCache::new(),
            sending_message: false,
            send_error: None,
            messages_has_more: false,
            loading_older_messages: false,
            mention_picker_open: false,
            mention_highlight: 0,
            mention_dismissed_text: None,
            lightbox_image: None,
            clipboard_paste_latched: false,
            native_tx,
            native_rx,
            tutorial_open: false,
            tutorial_step: TutorialStep::Workspace,
            tutorial_mcp_client: McpClient::ClaudeCode,
            settings_open: false,
            settings_tab: SettingsTab::General,
            settings_mcp_client: McpClient::ClaudeCode,
            team_members: Vec::new(),
            work_roles: Vec::new(),
            member_role: None,
            member_role_team_id: None,
            is_admin: false,
            role_prompt: String::new(),
            agent_rules: None,
            update_info: None,
            update_error: None,
            update_checking: false,
            pending_open_docs_window: false,
            docs_loaded_project: None,
            doc_folders: Vec::new(),
            doc_documents: Vec::new(),
            docs_search: String::new(),
            docs_selected_id: None,
            docs_current: None,
            docs_editing: false,
            docs_loading_content: false,
            docs_content_text: String::new(),
            docs_content_bytes: Vec::new(),
            docs_binary: false,
            docs_status: None,
            docs_preview_kind: PreviewKind::Markdown,
            docs_bitmap: None,
            docs_preview_engine: PreviewEngine::new(),
            runner_mode,
            cli_preset,
            cli_adapter_name,
            cli_program,
            cli_args_input,
            repo_root_input: String::new(),
            repo_enabled: false,
            repo_bound: false,
            status_message: None,
        }
    }

    /// Loads a persisted token from the OS keyring and auto-restores the session on startup.
    fn startup_restore(&mut self) {
        let server_url = self.server_url.trim().to_string();
        if server_url.is_empty() {
            return;
        }
        match session_store::load_token(&server_url) {
            Ok(Some(token)) if !token.is_empty() => {
                if self.ensure_client() {
                    self.restoring_session = true;
                    self.login_loading = false;
                    self.login_error = None;
                    self.send_cmd(ClientCommand::RestoreSession { server_url, token });
                }
            }
            Ok(_) => {}
            Err(_) => {
                // Keyring unavailable (headless/sandbox): stay on the manual login screen.
            }
        }
    }

    fn save_settings(&mut self) {
        let _ = session_store::save_settings(&self.settings);
    }

    fn apply_theme(&mut self, dark: bool) {
        self.dark = dark;
        self.settings.dark_mode = dark;
        self.save_settings();
    }

    fn sync_runner_settings(&mut self) {
        self.settings.runner_mode = self.runner_mode.as_str().to_string();
        self.settings.cli_preset = match self.cli_preset {
            CliPreset::ClaudeCode => "claude-code",
            CliPreset::Codex => "codex",
            CliPreset::Custom => "custom",
        }
        .to_string();
        self.settings.cli_program = self.cli_program.clone();
        self.settings.cli_args = self.cli_args_input.clone();
        self.settings.cli_adapter_name = self.cli_adapter_name.clone();
        self.save_settings();
    }

    fn open_settings(&mut self, tab: SettingsTab) {
        self.settings_open = true;
        self.settings_tab = tab;
    }

    fn open_tutorial(&mut self) {
        self.tutorial_open = true;
        self.tutorial_step = TutorialStep::Workspace;
        self.settings_open = false;
        self.request_tutorial_context();
    }

    fn request_tutorial_context(&mut self) {
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        let team_id = self
            .projects
            .iter()
            .find(|project| project.id == project_id)
            .map(|project| project.team_id.clone())
            .filter(|id| !id.trim().is_empty())
            .or_else(|| self.member_role_team_id.clone());
        if self.work_roles.is_empty() {
            if let Some(team_id) = team_id {
                self.send_cmd(ClientCommand::FetchWorkRoles { team_id });
            }
        }
        if self.agent_rules.is_none() {
            self.send_cmd(ClientCommand::FetchAgentRules {
                project_id: project_id.clone(),
            });
        }
        if self.role_prompt.trim().is_empty() {
            if let Some(role) = self.member_role.clone() {
                self.send_cmd(ClientCommand::FetchRolePrompt { project_id, role });
            }
        }
    }

    fn ensure_client(&mut self) -> bool {
        if self.client.is_some() {
            return true;
        }
        let Some(waker) = self.waker.clone() else {
            return false;
        };
        self.client = Some(client::spawn(waker));
        true
    }

    fn send_cmd(&self, command: ClientCommand) {
        if let Some(client) = self.client.as_ref() {
            let _ = client.commands.send(command);
        }
    }

    fn pump_events(&mut self) {
        let mut events = Vec::new();
        if let Some(client) = self.client.as_ref() {
            while let Ok(event) = client.events.try_recv() {
                events.push(event);
            }
        }
        for event in events {
            self.handle_event(event);
        }
    }

    fn pump_native_io(&mut self) {
        let mut events = Vec::new();
        while let Ok(event) = self.native_rx.try_recv() {
            events.push(event);
        }
        for event in events {
            self.handle_native_io(event);
        }
    }

    /// Launches a native I/O background task and bridges its result back to the UI channel,
    /// waking the window so the result is rendered promptly.
    fn launch_native_io(&self, launcher: impl FnOnce(Sender<NativeIoEvent>) + Send + 'static) {
        let (local_tx, local_rx) = channel::<NativeIoEvent>();
        launcher(local_tx);
        let main_tx = self.native_tx.clone();
        let waker = self.waker.clone();
        let _ = std::thread::Builder::new()
            .name("gteam-native-bridge".to_string())
            .spawn(move || {
                if let Ok(event) = local_rx.recv() {
                    let _ = main_tx.send(event);
                    if let Some(waker) = waker {
                        waker.wake();
                    }
                }
            });
    }

    fn handle_native_io(&mut self, event: NativeIoEvent) {
        match event {
            NativeIoEvent::AttachmentFilePicked(path) => {
                self.start_upload_from_path(&path);
            }
            NativeIoEvent::ClipboardImageReady {
                filename,
                mime_type,
                bytes,
                thumbnail,
            } => {
                self.start_upload_bytes(filename, mime_type, bytes, Some(thumbnail));
            }
            NativeIoEvent::AttachmentThumbnailReady {
                local_id,
                width,
                height,
                rgba,
            } => {
                if let Some(bitmap) = cpui::Bitmap::from_rgba(width, height, rgba)
                    && let Some(pending) = self
                        .pending_attachments
                        .iter_mut()
                        .find(|pending| pending.local_id == local_id)
                {
                    pending.bitmap = Some(bitmap);
                }
            }
            NativeIoEvent::AttachmentCached {
                project_id,
                attachment_id,
                path,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.cached_attachment_paths.insert(attachment_id, path);
                }
            }
            NativeIoEvent::MediaTempOpened { attachment_id, path } => {
                self.media_downloading.remove(&attachment_id);
                match native_io::open_media_file(&path) {
                    Ok(()) => {
                        self.status_message =
                            Some(format!("已用系统播放器打开：{}", path.display()));
                    }
                    Err(error) => {
                        self.status_message = Some(format!("打开媒体文件失败：{error}"));
                    }
                }
            }
            NativeIoEvent::Error(message) => {
                self.status_message = Some(message);
            }
        }
    }

    fn handle_event(&mut self, event: ClientEvent) {
        match event {
            ClientEvent::LoginSuccess {
                user,
                token,
                server_url,
            } => {
                self.login_loading = false;
                self.restoring_session = false;
                self.login_error = None;
                self.screen = Screen::Workspace;
                self.user_id = user.id.clone();
                self.user_name = if user.name.trim().is_empty() {
                    user.email.clone()
                } else {
                    user.name.clone()
                };
                let normalized_server = session_store::canonical_server_url(&server_url);
                self.server_url = normalized_server.clone();
                self.settings.server_url = normalized_server.clone();
                if !user.email.trim().is_empty() {
                    self.settings.email = user.email.trim().to_string();
                    self.email = self.settings.email.clone();
                } else if !self.email.trim().is_empty() {
                    self.settings.email = self.email.trim().to_string();
                }
                let _ = session_store::save_token(&normalized_server, &token);
                // B-11: never keep the password in memory after a successful login.
                self.password.clear();
                self.save_settings();
                self.status_message = Some("登录成功，正在加载项目组…".into());
                self.send_cmd(ClientCommand::FetchProjects);
                self.send_cmd(ClientCommand::FetchMemberRole { team_id: None });
                if onboarding::should_auto_open(&self.settings) {
                    self.open_tutorial();
                }
            }
            ClientEvent::LoginFailed(error) => {
                self.login_loading = false;
                self.restoring_session = false;
                self.login_error = Some(error);
            }
            ClientEvent::ProjectsLoaded(projects) => {
                self.projects = projects;
                // Restore every persisted project repository binding in the worker.
                let saved_roots: Vec<(String, String)> = self
                    .settings
                    .repo_roots
                    .iter()
                    .map(|(project_id, path)| (project_id.clone(), path.clone()))
                    .collect();
                for (project_id, path) in saved_roots {
                    if !path.trim().is_empty() {
                        self.send_cmd(ClientCommand::SetProjectRepoRoot {
                            project_id,
                            repo_root: Some(path),
                        });
                    }
                }
                let keep_current = self
                    .selected_project
                    .as_ref()
                    .is_some_and(|id| self.projects.iter().any(|p| &p.id == id));
                if keep_current {
                    self.sync_repo_input_from_settings();
                } else {
                    let restored = self
                        .settings
                        .last_project_id
                        .clone()
                        .filter(|id| self.projects.iter().any(|p| &p.id == id));
                    let desired = restored
                        .or_else(|| self.projects.first().map(|project| project.id.clone()));
                    if let Some(id) = desired {
                        self.select_project(id);
                    } else {
                        self.selected_project = None;
                        self.chat_messages.clear();
                        self.decision_messages.clear();
                        self.seats.clear();
                        self.doc_folders.clear();
                        self.doc_documents.clear();
                        self.docs_loaded_project = None;
                    }
                }
            }
            ClientEvent::MessagesLoaded {
                project_id,
                filter,
                messages,
                has_more,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    if filter == "all" {
                        self.chat_messages = messages;
                        self.messages_has_more = has_more;
                        self.loading_older_messages = false;
                    } else {
                        self.decision_messages = messages
                            .into_iter()
                            .filter(|message| self.decision_filter.matches(message))
                            .collect();
                    }
                }
            }
            ClientEvent::MessageCreated(message) => {
                if self.selected_project.as_deref() == Some(message.project_id.as_str()) {
                    upsert_message(&mut self.chat_messages, message.clone());
                    if self.decision_filter.matches(&message) {
                        upsert_message(&mut self.decision_messages, message);
                    }
                }
            }
            ClientEvent::SeatsLoaded { project_id, seats } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.seats = seats;
                }
            }
            ClientEvent::SeatUpdated(seat) => {
                if self.selected_project.as_deref() == Some(seat.project_id.as_str()) {
                    if let Some(existing) = self.seats.iter_mut().find(|s| s.id == seat.id) {
                        *existing = seat;
                    } else {
                        self.seats.push(seat);
                    }
                }
            }
            ClientEvent::SeatPresence {
                project_id,
                seat_id,
                online,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    if let Some(seat_id) = seat_id {
                        for seat in &mut self.seats {
                            if seat.id == seat_id {
                                seat.online = online;
                            }
                        }
                    }
                }
            }
            ClientEvent::TaskUpdated(task) => {
                if let Some(existing) = self.tasks.iter_mut().find(|t| t.id == task.id) {
                    *existing = task;
                } else {
                    self.tasks.push(task);
                    if self.tasks.len() > 100 {
                        self.tasks.drain(0..self.tasks.len() - 100);
                    }
                }
            }
            ClientEvent::TaskCanceled {
                task_id,
                ok,
                error,
            } => {
                if ok {
                    self.status_message = Some(format!("已取消 Runner 任务 {}", short_id(&task_id)));
                } else {
                    self.status_message = Some(format!(
                        "取消 Runner 任务失败：{}",
                        error.unwrap_or_else(|| "未知错误".into())
                    ));
                }
            }
            ClientEvent::RepoBindingUpdated {
                project_id,
                repo_root,
                project_ids,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.repo_bound = repo_root.is_some();
                    if let Some(root) = repo_root {
                        self.repo_root_input = root;
                    }
                }
                self.status_message = Some(format!(
                    "Runner 已上线，本地仓库项目数：{}",
                    project_ids.len()
                ));
            }
            ClientEvent::AttachmentUploaded {
                project_id,
                attachment_ids,
            } => {
                let local_id = self.pending_upload_queue.pop_front();
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    let mut patched = false;
                    if let Some(local_id) = local_id
                        && let Some(pending) = self
                            .pending_attachments
                            .iter_mut()
                            .find(|pending| pending.local_id == local_id)
                    {
                        pending.uploading = false;
                        pending.error = None;
                        pending.attachment_id = attachment_ids.first().cloned();
                        if let (Some(id), Some(bitmap)) =
                            (pending.attachment_id.clone(), pending.bitmap.clone())
                        {
                            self.attachment_bitmaps.entry(id).or_insert(bitmap);
                        }
                        patched = true;
                    }
                    if patched {
                        self.status_message = Some("附件已上传，发送消息时将一并提交".into());
                    }
                }
            }
            ClientEvent::AttachmentUploadFailed { project_id, error } => {
                let local_id = self.pending_upload_queue.pop_front();
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    if let Some(local_id) = local_id
                        && let Some(pending) = self
                            .pending_attachments
                            .iter_mut()
                            .find(|pending| pending.local_id == local_id)
                    {
                        pending.uploading = false;
                        pending.error = Some(error.clone());
                    }
                    self.status_message = Some(error);
                }
            }
            ClientEvent::MediaDownloaded {
                attachment_id,
                filename,
                bytes,
            } => {
                self.media_downloading.remove(&attachment_id);
                match self
                    .media_cache
                    .write_media(&attachment_id, &filename, &bytes)
                {
                    Ok(path) => {
                        self.status_message =
                            Some(format!("媒体已缓存，正在打开：{filename}"));
                        let _ = self.native_tx.send(NativeIoEvent::MediaTempOpened {
                            attachment_id,
                            path,
                        });
                    }
                    Err(error) => {
                        self.status_message = Some(format!("媒体缓存失败：{error}"));
                    }
                }
            }
            ClientEvent::MediaDownloadFailed {
                attachment_id,
                error,
            } => {
                self.media_downloading.remove(&attachment_id);
                self.status_message = Some(format!(
                    "加载媒体 {} 失败：{error}",
                    short_id(&attachment_id)
                ));
            }
            ClientEvent::AttachmentFetched {
                project_id,
                attachment_id,
                bytes,
            } => {
                let active = self.selected_project.as_deref() == Some(project_id.as_str());
                match preview::decode_image_bitmap(&bytes) {
                    Ok(bitmap) => {
                        let label = short_id(&attachment_id).to_string();
                        let filename = self
                            .chat_messages
                            .iter()
                            .chain(self.decision_messages.iter())
                            .flat_map(|message| message.attachments.iter())
                            .find(|attachment| attachment.id == attachment_id)
                            .map(|attachment| attachment.filename.clone())
                            .filter(|name| !name.trim().is_empty())
                            .unwrap_or_else(|| format!("{attachment_id}.png"));
                        let cache_dir = self.media_cache.dir().to_path_buf();
                        let cache_project_id = project_id.clone();
                        let cache_attachment_id = attachment_id.clone();
                        self.launch_native_io(move |tx| {
                            native_io::spawn_cache_attachment(
                                cache_dir,
                                cache_project_id,
                                cache_attachment_id,
                                filename,
                                bytes,
                                tx,
                            );
                        });
                        self.attachment_bitmaps.insert(attachment_id, bitmap);
                        if active {
                            self.status_message = Some(format!("图片缩略图已加载：{label}"));
                        }
                    }
                    Err(error) => {
                        if active {
                            self.status_message = Some(format!("图片解码失败：{error}"));
                        }
                    }
                }
            }
            ClientEvent::AttachmentFetchFailed {
                project_id,
                attachment_id,
                error,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.status_message = Some(format!(
                        "加载图片附件 {} 失败：{error}",
                        short_id(&attachment_id)
                    ));
                }
            }
            ClientEvent::AuthExpired(message) => {
                self.login_loading = false;
                self.restoring_session = false;
                self.login_error = Some(if message.trim().is_empty() {
                    "登录已过期，请重新登录".into()
                } else {
                    message.clone()
                });
                self.status_message = None;
                self.screen = Screen::Login;
                self.tutorial_open = false;
                self.settings_open = false;
                let _ = session_store::delete_token(&self.server_url);
                self.clear_session_state();
            }
            ClientEvent::MessageSent {
                project_id,
                message,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    upsert_message(&mut self.chat_messages, message.clone());
                    if self.decision_filter.matches(&message) {
                        upsert_message(&mut self.decision_messages, message);
                    }
                    if self.sending_message {
                        self.complete_message_send();
                        self.status_message = Some("消息已发送".into());
                    }
                }
            }
            ClientEvent::MessageSendFailed { project_id, error } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.sending_message = false;
                    self.status_message = Some(error.clone());
                    self.send_error = Some(error);
                }
            }
            ClientEvent::OlderMessagesLoaded {
                project_id,
                messages,
                has_more,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    prepend_older_messages(&mut self.chat_messages, messages);
                    self.messages_has_more = has_more;
                    self.loading_older_messages = false;
                }
            }
            ClientEvent::LocalFileRead { path, bytes } => {
                self.status_message = Some(format!(
                    "已读取本地文件：{}（{} 字节）",
                    path.display(),
                    bytes.len()
                ));
            }
            ClientEvent::TeamMembersLoaded { team_id, members } => {
                let _ = team_id;
                self.team_members = members;
            }
            ClientEvent::ProjectDocsLoaded {
                project_id,
                folders,
                documents,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.doc_folders = folders;
                    self.doc_documents = documents;
                    self.docs_loaded_project = Some(project_id);
                    self.docs_status = Some(format!(
                        "已加载 {} 个文档",
                        self.doc_documents.len()
                    ));
                    let still_exists = self
                        .docs_selected_id
                        .as_ref()
                        .is_some_and(|id| self.doc_documents.iter().any(|doc| &doc.id == id));
                    if !still_exists {
                        self.reset_docs_selection();
                    }
                }
            }
            ClientEvent::DocumentContentLoaded {
                document,
                content_bytes,
                text_content,
            } => {
                if let Some(existing) = self
                    .doc_documents
                    .iter_mut()
                    .find(|doc| doc.id == document.id)
                {
                    if existing.content.is_empty() && !document.content.is_empty() {
                        existing.content = document.content.clone();
                    }
                }
                let matches_selection = self
                    .docs_selected_id
                    .as_ref()
                    .is_some_and(|id| id == &document.id)
                    || self.docs_selected_id.is_none();
                if matches_selection {
                    self.docs_loading_content = false;
                    self.docs_selected_id = Some(document.id.clone());
                    self.docs_current = Some(document.clone());
                    self.docs_content_bytes = content_bytes.clone();
                    self.docs_bitmap = None;
                    self.docs_binary = false;
                    if let Some(bitmap) =
                        decode_document_image(&document, &content_bytes)
                    {
                        self.docs_preview_kind = PreviewKind::Image;
                        self.docs_bitmap = Some(bitmap);
                        self.docs_content_text.clear();
                        self.docs_status = Some(format!("已加载图片：{}", document.title));
                    } else if let Some(text) = text_content {
                        self.docs_content_text = text;
                        self.docs_preview_kind = document_preview_kind(&document);
                        self.docs_status = Some(format!("已加载文档：{}", document.title));
                    } else {
                        self.docs_binary = true;
                        self.docs_content_text.clear();
                        self.docs_status = Some("该文件为二进制格式，可用系统默认应用打开".into());
                    }
                }
            }
            ClientEvent::DocumentSaved { document } => {
                if let Some(existing) = self
                    .doc_documents
                    .iter_mut()
                    .find(|doc| doc.id == document.id)
                {
                    *existing = document.clone();
                }
                if self.docs_selected_id.as_deref() == Some(document.id.as_str()) {
                    self.docs_current = Some(document.clone());
                    self.docs_content_text = document.content.clone();
                    self.docs_content_bytes = document.content.as_bytes().to_vec();
                    self.docs_preview_kind = PreviewKind::Markdown;
                    self.docs_editing = false;
                }
                self.status_message = Some(format!("文档已保存：{}", document.title));
                self.docs_status = Some(format!("文档已保存：{}", document.title));
            }
            ClientEvent::WorkRolesLoaded { team_id, roles } => {
                let _ = team_id;
                self.work_roles = roles;
            }
            ClientEvent::MemberRoleLoaded {
                role,
                team_id,
                is_admin,
            } => {
                self.member_role = role.clone().filter(|value| !value.trim().is_empty());
                self.member_role_team_id = team_id.or(self.member_role_team_id.clone());
                self.is_admin = is_admin;
                if let (Some(role), Some(project_id)) =
                    (self.member_role.clone(), self.selected_project.clone())
                {
                    self.send_cmd(ClientCommand::FetchRolePrompt { project_id, role });
                }
            }
            ClientEvent::MemberRoleUpdated { role, team_id } => {
                self.member_role = Some(role.clone());
                if team_id.is_some() {
                    self.member_role_team_id = team_id;
                }
                self.status_message = Some(format!("已更新工作角色：{role}"));
                if let Some(project_id) = self.selected_project.clone() {
                    self.send_cmd(ClientCommand::FetchRolePrompt {
                        project_id,
                        role,
                    });
                }
            }
            ClientEvent::RolePromptLoaded {
                project_id,
                role,
                prompt,
            } => {
                let _ = role;
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.role_prompt = prompt;
                }
            }
            ClientEvent::AgentRulesLoaded { project_id, rules } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.agent_rules = Some(rules);
                }
            }
            ClientEvent::UpdateCheckCompleted(result) => {
                self.update_checking = false;
                match result {
                    Ok(info) => {
                        self.status_message =
                            Some(format!("发现新版本：{}", info.latest_version));
                        self.update_error = None;
                        self.update_info = Some(info);
                    }
                    Err(error) => {
                        self.status_message = Some(error.clone());
                        self.update_info = None;
                        self.update_error = Some(error);
                    }
                }
            }
            ClientEvent::WsStatus(status) => {
                self.ws_status = status;
            }
            ClientEvent::Error(message) => {
                self.loading_older_messages = false;
                self.status_message = Some(message.clone());
                if self.login_loading {
                    self.login_loading = false;
                    self.login_error = Some(message);
                }
            }
            ClientEvent::Info(message) => {
                self.status_message = Some(message);
            }
        }
    }

    fn select_project(&mut self, project_id: String) {
        self.selected_project = Some(project_id.clone());
        self.settings.last_project_id = Some(project_id.clone());
        self.save_settings();
        let team_id = self
            .projects
            .iter()
            .find(|project| project.id == project_id)
            .map(|project| {
                if project.team_id.trim().is_empty() {
                    self.member_role_team_id.clone().unwrap_or_default()
                } else {
                    project.team_id.clone()
                }
            })
            .unwrap_or_default();
        self.chat_messages.clear();
        self.decision_messages.clear();
        self.seats.clear();
        self.pending_mentions.clear();
        self.reply_to_message = None;
        self.pending_attachments.clear();
        self.pending_upload_queue.clear();
        self.attachment_bitmaps.clear();
        self.cached_attachment_paths.clear();
        self.attachment_requests.clear();
        self.media_downloading.clear();
        self.media_cache.cleanup();
        self.sending_message = false;
        self.send_error = None;
        self.messages_has_more = false;
        self.loading_older_messages = false;
        self.mention_picker_open = false;
        self.mention_highlight = 0;
        self.mention_dismissed_text = None;
        self.lightbox_image = None;
        self.clipboard_paste_latched = false;
        self.team_members.clear();
        self.work_roles.clear();
        self.role_prompt.clear();
        self.agent_rules = None;
        self.doc_folders.clear();
        self.doc_documents.clear();
        self.docs_loaded_project = None;
        self.reset_docs_selection();
        self.sync_repo_input_from_settings();
        let filter = match self.active_tab {
            WorkspaceTab::Decisions => self.decision_filter.query(),
            _ => "all",
        };
        self.send_cmd(ClientCommand::FetchMessages {
            project_id: project_id.clone(),
            filter: filter.to_string(),
        });
        self.send_cmd(ClientCommand::FetchAgentSeats {
            project_id: project_id.clone(),
        });
        self.send_cmd(ClientCommand::FetchProjectDocs {
            project_id: project_id.clone(),
        });
        self.send_cmd(ClientCommand::FetchAgentRules {
            project_id: project_id.clone(),
        });
        if !team_id.trim().is_empty() {
            self.send_cmd(ClientCommand::FetchTeamMembers {
                team_id: team_id.clone(),
            });
            self.send_cmd(ClientCommand::FetchWorkRoles { team_id });
        }
        if let Some(role) = self.member_role.clone() {
            if !role.trim().is_empty() {
                self.send_cmd(ClientCommand::FetchRolePrompt { project_id, role });
            }
        }
        self.docs_status = Some("正在加载项目文档…".into());
    }

    fn sync_repo_input_from_settings(&mut self) {
        let Some(project_id) = self.selected_project.as_deref() else {
            self.repo_root_input.clear();
            self.repo_enabled = false;
            self.repo_bound = false;
            return;
        };
        let saved = self
            .settings
            .repo_roots
            .get(project_id)
            .cloned()
            .unwrap_or_default();
        self.repo_root_input = saved;
        self.repo_enabled = !self.repo_root_input.trim().is_empty();
        self.repo_bound = self.repo_enabled;
    }

    fn reset_docs_selection(&mut self) {
        self.docs_selected_id = None;
        self.docs_current = None;
        self.docs_editing = false;
        self.docs_loading_content = false;
        self.docs_content_text.clear();
        self.docs_content_bytes.clear();
        self.docs_binary = false;
        self.docs_bitmap = None;
        self.docs_preview_kind = PreviewKind::Markdown;
    }

    fn open_docs_window(&mut self) {
        self.pending_open_docs_window = true;
        let Some(project_id) = self.selected_project.clone() else {
            self.docs_status = Some("请先选择项目组".into());
            return;
        };
        if self.docs_loaded_project.as_deref() != Some(project_id.as_str()) {
            self.docs_status = Some("正在加载项目文档…".into());
            self.send_cmd(ClientCommand::FetchProjectDocs { project_id });
        }
    }

    fn select_document(&mut self, document: ProjectDocument) {
        self.docs_selected_id = Some(document.id.clone());
        self.docs_editing = false;
        self.docs_current = Some(document.clone());
        self.docs_content_bytes.clear();
        self.docs_bitmap = None;
        self.docs_binary = false;
        self.docs_preview_kind = document_preview_kind(&document);
        let is_file = document.kind.as_deref() == Some("file");
        let needs_fetch = is_file || document.content.trim().is_empty();
        if needs_fetch {
            self.docs_loading_content = true;
            self.docs_content_text.clear();
            self.docs_status = Some(format!("正在加载文档：{}", document.title));
            self.send_cmd(ClientCommand::FetchDocumentContent { document });
        } else {
            self.docs_loading_content = false;
            self.docs_content_text = document.content.clone();
            self.docs_content_bytes = document.content.as_bytes().to_vec();
            self.docs_status = Some(format!("已打开文档：{}", document.title));
        }
    }

    fn refresh_messages(&mut self, filter: &str) {
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        self.send_cmd(ClientCommand::FetchMessages {
            project_id,
            filter: filter.to_string(),
        });
    }

    fn switch_tab(&mut self, tab: WorkspaceTab) {
        self.active_tab = tab;
        if self.selected_project.is_some() {
            match tab {
                WorkspaceTab::Chat => self.refresh_messages("all"),
                WorkspaceTab::Decisions => {
                    let query = self.decision_filter.query();
                    self.refresh_messages(query);
                }
            }
        }
    }

    fn begin_login(&mut self) {
        let server = self.server_url.trim().to_string();
        let email = self.email.trim().to_string();
        if server.is_empty() {
            self.login_error = Some("服务器地址不能为空".into());
            return;
        }
        if email.is_empty() || self.password.is_empty() {
            self.login_error = Some("请输入邮箱和密码".into());
            return;
        }
        if !self.ensure_client() {
            self.login_error = Some("客户端线程尚未就绪".into());
            return;
        }
        self.login_loading = true;
        self.restoring_session = false;
        self.login_error = None;
        self.send_cmd(ClientCommand::Login {
            server_url: server,
            email,
            password: self.password.clone(),
        });
    }

    fn clear_session_state(&mut self) {
        self.projects.clear();
        self.selected_project = None;
        self.chat_messages.clear();
        self.decision_messages.clear();
        self.seats.clear();
        self.tasks.clear();
        self.pending_mentions.clear();
        self.reply_to_message = None;
        self.pending_attachments.clear();
        self.pending_upload_queue.clear();
        self.sending_message = false;
        self.send_error = None;
        self.messages_has_more = false;
        self.loading_older_messages = false;
        self.mention_picker_open = false;
        self.mention_highlight = 0;
        self.mention_dismissed_text = None;
        self.lightbox_image = None;
        self.clipboard_paste_latched = false;
        self.media_downloading.clear();
        self.media_cache.cleanup();
        self.attachment_bitmaps.clear();
        self.cached_attachment_paths.clear();
        self.attachment_requests.clear();
        self.password.clear();
        self.user_id.clear();
        self.user_name.clear();
        self.team_members.clear();
        self.work_roles.clear();
        self.member_role = None;
        self.member_role_team_id = None;
        self.is_admin = false;
        self.role_prompt.clear();
        self.agent_rules = None;
        self.update_info = None;
        self.update_error = None;
        self.update_checking = false;
        self.doc_folders.clear();
        self.doc_documents.clear();
        self.docs_loaded_project = None;
        self.reset_docs_selection();
        self.repo_root_input.clear();
        self.repo_enabled = false;
        self.repo_bound = false;
        self.ws_status = WsStatus::Disconnected;
    }

    fn logout(&mut self) {
        let _ = session_store::delete_token(&self.server_url);
        self.send_cmd(ClientCommand::Logout);
        self.screen = Screen::Login;
        self.login_error = None;
        self.login_loading = false;
        self.restoring_session = false;
        self.tutorial_open = false;
        self.settings_open = false;
        self.status_message = None;
        self.clear_session_state();
    }

    fn update_seat(&mut self, enabled: bool) {
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        if !self.apply_runner_mode() {
            return;
        }
        let own = self
            .seats
            .iter()
            .find(|s| !self.user_id.is_empty() && s.owner_user_id == self.user_id)
            .cloned();
        let display_name = own
            .as_ref()
            .map(|s| s.display_name.clone())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| {
                if self.user_name.trim().is_empty() {
                    "Agent".to_string()
                } else {
                    self.user_name.clone()
                }
            });
        let role_label = own
            .as_ref()
            .map(|s| s.role_label.clone())
            .unwrap_or_default();
        self.send_cmd(ClientCommand::UpdateSeat {
            project_id,
            display_name,
            role_label,
            runner_mode: self.runner_mode.as_str().to_string(),
            enabled,
        });
    }

    fn build_cli_config(&self) -> Result<CliAdapterConfig, String> {
        let adapter_name = cli_adapter::sanitize_adapter_name(&self.cli_adapter_name)?;
        let program = self.cli_program.trim().to_string();
        cli_adapter::validate_cli_program(&program)?;
        let args = cli_adapter::split_args_safely(&self.cli_args_input)?;
        let config = CliAdapterConfig {
            adapter_name,
            program,
            args,
            timeout_secs: CliAdapterConfig::DEFAULT_TIMEOUT_SECS,
        };
        config.validate()?;
        Ok(config)
    }

    fn apply_runner_mode(&mut self) -> bool {
        let cli_config = if self.runner_mode == RunnerMode::ExternalCli {
            match self.build_cli_config() {
                Ok(config) => Some(config),
                Err(error) => {
                    self.status_message = Some(format!("外部 CLI 配置无效：{error}"));
                    return false;
                }
            }
        } else {
            None
        };
        self.send_cmd(ClientCommand::ConfigureRunnerMode {
            runner_mode: self.runner_mode,
            cli_config,
        });
        true
    }

    fn select_preset(&mut self, preset: CliPreset) {
        self.cli_preset = preset;
        let defaults = CliAdapterConfig::from_preset(preset);
        self.cli_adapter_name = defaults.adapter_name;
        if preset != CliPreset::Custom {
            self.cli_program = defaults.program;
            self.cli_args_input = defaults.args.join(" ");
        } else {
            if self.cli_program.trim().is_empty()
                || matches!(self.cli_program.trim(), "claude" | "codex")
            {
                self.cli_program = "my-cli".to_string();
            }
            if self.cli_args_input.trim() == "-p"
                || self.cli_args_input.trim() == "exec -"
            {
                self.cli_args_input.clear();
            }
        }
    }

    fn apply_repo_binding(&mut self) {
        let Some(project_id) = self.selected_project.clone() else {
            self.status_message = Some("请先选择项目组".into());
            return;
        };
        let path = self.repo_root_input.trim().to_string();
        if self.repo_enabled && path.is_empty() {
            self.status_message = Some("请填写本地仓库的绝对路径".into());
            return;
        }
        if self.repo_enabled {
            self.settings
                .repo_roots
                .insert(project_id.clone(), path.clone());
            self.repo_bound = true;
            self.save_settings();
            self.send_cmd(ClientCommand::SetProjectRepoRoot {
                project_id,
                repo_root: Some(path.clone()),
            });
            self.status_message = Some(format!("已绑定本地仓库：{path}"));
        } else {
            self.settings.repo_roots.remove(&project_id);
            self.repo_bound = false;
            self.save_settings();
            self.send_cmd(ClientCommand::SetProjectRepoRoot {
                project_id,
                repo_root: None,
            });
            self.status_message = Some("已解除本地仓库绑定".into());
        }
    }

    fn unbind_repo_root(&mut self) {
        self.repo_root_input.clear();
        self.repo_enabled = false;
        self.apply_repo_binding();
    }

    fn request_attachment_fetch(&mut self, project_id: &str, attachment_id: &str, url: &str) {
        if attachment_id.is_empty() || url.is_empty() {
            return;
        }
        if self.attachment_bitmaps.contains_key(attachment_id)
            || self.attachment_requests.contains(attachment_id)
        {
            return;
        }
        self.attachment_requests.insert(attachment_id.to_string());
        self.send_cmd(ClientCommand::FetchAttachment {
            project_id: project_id.to_string(),
            attachment_id: attachment_id.to_string(),
            url: url.to_string(),
        });
    }

    fn allocate_attachment_local_id(&mut self) -> u64 {
        let id = self.next_attachment_local_id;
        self.next_attachment_local_id = self.next_attachment_local_id.wrapping_add(1).max(1);
        id
    }

    fn start_upload_bytes(
        &mut self,
        filename: String,
        mime_type: String,
        bytes: Vec<u8>,
        thumbnail: Option<cpui::Bitmap>,
    ) {
        let Some(project_id) = self.selected_project.clone() else {
            self.status_message = Some("请先选择项目组再上传附件".into());
            return;
        };
        let spec = match client::validate_attachment_bytes(&filename, &mime_type, &bytes) {
            Ok(spec) => spec,
            Err(error) => {
                self.status_message = Some(format!("附件校验失败：{error}"));
                return;
            }
        };
        let is_image = spec.media_kind == MediaKind::Image;
        let bitmap = thumbnail.or_else(|| {
            if is_image {
                preview::decode_image_bitmap(&bytes).ok()
            } else {
                None
            }
        });
        let local_id = self.allocate_attachment_local_id();
        self.pending_attachments.push(PendingAttachment {
            local_id,
            attachment_id: None,
            filename: filename.clone(),
            is_image,
            uploading: true,
            error: None,
            bitmap,
        });
        self.pending_upload_queue.push_back(local_id);
        self.send_cmd(ClientCommand::UploadAttachmentBytes {
            project_id,
            filename: filename.clone(),
            mime_type: spec.mime_type.to_string(),
            bytes,
        });
        self.status_message = Some(format!("正在上传附件：{filename}"));
    }

    fn start_upload_from_path(&mut self, path: &Path) {
        let Some(project_id) = self.selected_project.clone() else {
            self.status_message = Some("请先选择项目组再上传附件".into());
            return;
        };
        let filename = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .to_string();
        if filename.trim().is_empty() {
            self.status_message = Some("附件校验失败：文件名无效".into());
            return;
        }
        let spec = match native_io::media_spec_for(&filename, None) {
            Ok(spec) => spec,
            Err(error) => {
                self.status_message = Some(format!("附件校验失败：{error}"));
                return;
            }
        };
        let is_image = spec.media_kind == MediaKind::Image;
        let local_id = self.allocate_attachment_local_id();
        self.pending_attachments.push(PendingAttachment {
            local_id,
            attachment_id: None,
            filename: filename.clone(),
            is_image,
            uploading: true,
            error: None,
            bitmap: None,
        });
        self.pending_upload_queue.push_back(local_id);
        if is_image {
            let preview_path = path.to_path_buf();
            self.launch_native_io(move |tx| {
                native_io::spawn_attachment_thumbnail(preview_path, local_id, tx);
            });
        }
        self.send_cmd(ClientCommand::UploadAttachmentFromPath {
            project_id,
            path: path.to_path_buf(),
        });
        self.status_message = Some(format!("正在上传附件：{filename}"));
    }

    fn send_chat_message(&mut self) {
        if self.sending_message {
            return;
        }
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        if self.pending_attachments.iter().any(|pending| pending.uploading) {
            self.status_message = Some("附件仍在上传中，请稍候再发送".into());
            return;
        }
        if self
            .pending_attachments
            .iter()
            .any(|pending| pending.error.is_some() || pending.attachment_id.is_none())
        {
            self.send_error = Some("有附件上传失败，请先移除失败附件后再发送".into());
            return;
        }
        let content = self.message_input.trim().to_string();
        let attachment_ids: Vec<String> = self
            .pending_attachments
            .iter()
            .filter_map(|pending| pending.attachment_id.clone())
            .collect();
        if content.is_empty() && attachment_ids.is_empty() {
            return;
        }
        let mentions = active_mentions(&self.pending_mentions, &content);
        let reply_to_message_id = self
            .reply_to_message
            .as_ref()
            .map(|message| message.id.clone());
        self.send_cmd(ClientCommand::SendMessage {
            project_id,
            content,
            message_kind: "chat".into(),
            reply_to_message_id,
            as_agent_seat_id: None,
            runner_task_id: None,
            mentions,
            attachment_ids,
        });
        self.sending_message = true;
        self.send_error = None;
        self.status_message = Some("正在发送消息…".into());
    }

    /// Clears the composer only after the server confirms the message was sent.
    fn complete_message_send(&mut self) {
        for pending in &self.pending_attachments {
            if let (Some(id), Some(bitmap)) = (&pending.attachment_id, &pending.bitmap) {
                self.attachment_bitmaps
                    .entry(id.clone())
                    .or_insert_with(|| bitmap.clone());
            }
        }
        self.message_input.clear();
        self.pending_mentions.clear();
        self.reply_to_message = None;
        self.pending_attachments.clear();
        self.pending_upload_queue.clear();
        self.sending_message = false;
        self.send_error = None;
        self.mention_picker_open = false;
        self.mention_highlight = 0;
        self.mention_dismissed_text = None;
    }

    fn request_media_open(&mut self, project_id: &str, attachment: &ChatAttachment) {
        let project_id = if project_id.trim().is_empty() {
            self.selected_project.clone().unwrap_or_default()
        } else {
            project_id.to_string()
        };
        if project_id.trim().is_empty() {
            self.status_message = Some("尚未选择项目组，无法下载媒体".into());
            return;
        }
        if attachment.id.trim().is_empty() || attachment.url.trim().is_empty() {
            self.status_message = Some("媒体地址无效，无法打开".into());
            return;
        }
        if !self.media_downloading.insert(attachment.id.clone()) {
            return;
        }
        self.send_cmd(ClientCommand::DownloadMediaToCache {
            project_id,
            attachment_id: attachment.id.clone(),
            filename: attachment.filename.clone(),
            url: attachment.url.clone(),
        });
        self.status_message = Some(format!("正在下载并缓存媒体：{}", attachment.filename));
    }

    fn quote_document_to_chat(&mut self) {
        let title = self
            .docs_current
            .as_ref()
            .map(|doc| doc.title.clone())
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| "未命名文档".to_string());
        if !self.message_input.trim().is_empty() && !self.message_input.ends_with('\n') {
            self.message_input.push('\n');
        }
        self.message_input
            .push_str(&format!("> 【文档引用】《{title}》\n"));
        self.active_tab = WorkspaceTab::Chat;
        self.status_message = Some("已将文档引用插入到群聊输入框（未发送）".into());
    }

    // -----------------------------------------------------------------------
    // Login screen
    // -----------------------------------------------------------------------

    fn login_ui(&mut self, ui: &mut Ui<'_>) {
        let login_error = self.login_error.clone();
        let login_loading = self.login_loading;
        let restoring = self.restoring_session;
        let mut request_login = false;
        let mut toggle_theme = false;

        ui.column().w_fill().h_fill().center().p(24).children(|ui| {
            ui.column()
                .w(440)
                .max_w(560)
                .p(24)
                .gap(12)
                .bg_surface()
                .bordered()
                .rounded_lg()
                .children(|ui| {
                    ui.row()
                        .w_fill()
                        .items_center()
                        .justify_between()
                        .children(|ui| {
                            ui.row().items_center().gap(10).children(|ui| {
                                ui.image(&self.logo).size(40.0, 40.0).alt("GTeam Logo");
                                ui.column().gap(2).children(|ui| {
                                    ui.title("GTeam");
                                    ui.text("团队协作原生桌面客户端").text_sm().muted();
                                });
                            });
                            if ui
                                .button(if self.dark { "浅色主题" } else { "深色主题" })
                                .ghost()
                                .small()
                                .icon(if self.dark {
                                    IconName::Sun
                                } else {
                                    IconName::Moon
                                })
                                .clicked()
                            {
                                toggle_theme = true;
                            }
                        });
                    if restoring {
                        ui.alert("正在恢复登录态…").warning();
                    }
                    if let Some(error) = &login_error {
                        ui.alert(error).danger();
                    }
                    ui.text("服务器地址").text_sm().muted();
                    ui.text_input(&mut self.server_url)
                        .placeholder("https://gteam.example.com");
                    ui.text("邮箱").text_sm().muted();
                    ui.text_input(&mut self.email).placeholder("you@example.com");
                    ui.text("密码").text_sm().muted();
                    let password_submitted = ui
                        .text_input(&mut self.password)
                        .password()
                        .placeholder("密码")
                        .submitted();
                    let can_login = !self.email.trim().is_empty()
                        && !self.password.is_empty()
                        && !login_loading
                        && !restoring;
                    if ui
                        .button(if login_loading { "登录中…" } else { "登录" })
                        .primary()
                        .w_fill()
                        .loading(login_loading)
                        .disabled(!can_login)
                        .clicked()
                        || password_submitted
                    {
                        request_login = true;
                    }
                });
        });

        if toggle_theme {
            self.apply_theme(!self.dark);
        }
        if request_login {
            self.begin_login();
        }
    }

    // -----------------------------------------------------------------------
    // Workspace shell
    // -----------------------------------------------------------------------

    fn workspace_ui(&mut self, ui: &mut Ui<'_>) {
        let theme = ui.theme();
        let ws_label = self.ws_status.label().to_string();
        let ws_level = match self.ws_status {
            WsStatus::Authenticated => 1,
            WsStatus::Error(_) => 3,
            WsStatus::Connecting | WsStatus::Connected => 2,
            WsStatus::Disconnected => 0,
        };
        let mut tab = self.active_tab;
        let mut open_docs = false;
        let mut open_help = false;

        ui.column().w_fill().h_fill().children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .px(14)
                .py(8)
                .gap(10)
                .bg(theme.surface)
                .border(1, theme.border)
                .children(|ui| {
                    ui.segmented(&mut tab).children(|group| {
                        group.item(WorkspaceTab::Chat, "群聊");
                        group.item(WorkspaceTab::Decisions, "待我拍板");
                    });
                    ui.spacer();
                    if ws_level == 1 {
                        ui.badge(&ws_label).success();
                    } else if ws_level == 2 {
                        ui.badge(&ws_label).warning();
                    } else if ws_level == 3 {
                        ui.badge(&ws_label).danger();
                    } else {
                        ui.badge(&ws_label);
                    }
                    if ui
                        .button("项目文档")
                        .primary()
                        .small()
                        .icon(IconName::FolderOpen)
                        .clicked()
                    {
                        open_docs = true;
                    }
                    if ui
                        .button("?")
                        .ghost()
                        .small()
                        .tooltip("重新打开新手引导教程")
                        .clicked()
                    {
                        open_help = true;
                    }
                });

            ui.row().w_fill().h_fill().children(|ui| {
                self.sidebar_ui(ui);
                ui.column()
                    .w_fill()
                    .h_fill()
                    .p(12)
                    .gap(8)
                    .children(|ui| match self.active_tab {
                        WorkspaceTab::Chat => self.chat_ui(ui),
                        WorkspaceTab::Decisions => self.decisions_ui(ui),
                    });
            });
        });

        if tab != self.active_tab {
            self.switch_tab(tab);
        }
        if open_docs {
            self.open_docs_window();
        }
        if open_help {
            self.open_tutorial();
        }
        self.image_lightbox_ui(ui);
        self.settings_modal_ui(ui);
        self.tutorial_modal_ui(ui);
    }

    fn settings_modal_ui(&mut self, ui: &mut Ui<'_>) {
        if !self.settings_open {
            return;
        }
        ui.open_dialog("settings");
        let server_url = session_store::canonical_server_url(&self.server_url);
        let status = self.status_message.clone();
        let mut tab = self.settings_tab;
        let mut actions = SettingsActions::default();
        let work_roles = self.work_roles.clone();
        let agent_rules_markdown = self
            .agent_rules
            .as_ref()
            .map(|rules| rules.markdown.clone())
            .unwrap_or_default();
        let role_prompt = self.role_prompt.clone();
        let member_role = self.member_role.clone().unwrap_or_default();
        let user_name = self.user_name.clone();
        let user_email = if self.email.trim().is_empty() {
            self.settings.email.clone()
        } else {
            self.email.clone()
        };
        let is_admin = self.is_admin;
        let selected_project = self.selected_project.clone();
        let bound_path = selected_project
            .as_deref()
            .and_then(|project_id| self.settings.repo_roots.get(project_id))
            .cloned()
            .unwrap_or_default();
        let has_project = selected_project.is_some();
        let own_seat = self
            .seats
            .iter()
            .find(|seat| !self.user_id.is_empty() && seat.owner_user_id == self.user_id)
            .cloned();
        let own_seat_enabled = own_seat.as_ref().is_some_and(|seat| seat.enabled);
        let has_own_seat = own_seat.is_some();
        let update_info = self.update_info.clone();
        let update_error = self.update_error.clone();
        let update_checking = self.update_checking;
        let mut mcp_client = self.settings_mcp_client;
        let mut mode = self.runner_mode;
        let preset = self.cli_preset;
        let mut dark = self.dark;
        let version = env!("CARGO_PKG_VERSION");

        ui.dialog("settings").title("设置").children(|ui| {
            ui.flow().w_fill().gap(6).children(|ui| {
                for entry in SettingsTab::ALL {
                    let clicked = if entry == tab {
                        ui.button(entry.label()).primary().small().clicked()
                    } else {
                        ui.button(entry.label()).outline().small().clicked()
                    };
                    if clicked {
                        tab = entry;
                    }
                }
            });
            ui.separator();
            if let Some(message) = &status {
                ui.text(message).text_sm().muted();
            }
            match tab {
                SettingsTab::General => {
                    if ui.switch(&mut dark, "深色主题").changed() {
                        actions.theme = Some(dark);
                    }
                    ui.text(format!("当前服务器：{server_url}"))
                        .text_sm()
                        .selectable();
                    ui.row().w_fill().gap(8).children(|ui| {
                        if ui.button("清理媒体缓存").outline().small().clicked() {
                            actions.cleanup_cache = true;
                        }
                        if ui
                            .button("重新打开新手引导教程")
                            .outline()
                            .small()
                            .clicked()
                        {
                            actions.open_tutorial = true;
                        }
                    });
                }
                SettingsTab::Account => {
                    ui.text(format!("姓名：{user_name}")).selectable();
                    ui.text(format!("邮箱：{user_email}")).selectable();
                    let role_label = if member_role.trim().is_empty() {
                        "未设置".to_string()
                    } else {
                        member_role.clone()
                    };
                    ui.row().w_fill().items_center().gap(8).children(|ui| {
                        ui.text(format!("工作角色：{role_label}")).selectable();
                        if is_admin {
                            ui.badge("管理员").primary();
                        }
                    });
                    if ui.button("退出登录").danger().small().clicked() {
                        actions.logout = true;
                    }
                }
                SettingsTab::RolesAndPrompts => {
                    ui.text("团队角色").font_semibold();
                    ui.text("点击角色即可切换你的工作角色并自动加载对应 AI 提示词。")
                        .text_sm()
                        .muted();
                    if work_roles.is_empty() {
                        ui.text("暂无角色列表，请稍后刷新项目或等待加载完成。")
                            .text_sm()
                            .muted();
                    } else {
                        ui.flow().w_fill().gap(6).children(|ui| {
                            for role in &work_roles {
                                let active = member_role == role.name;
                                let clicked = if active {
                                    ui.button(&role.name).primary().small().clicked()
                                } else {
                                    ui.button(&role.name).outline().small().clicked()
                                };
                                if clicked {
                                    actions.select_role = Some(role.name.clone());
                                }
                            }
                        });
                    }
                    ui.separator();
                    ui.row().w_fill().items_center().gap(8).children(|ui| {
                        ui.text("角色 AI 提示词").font_semibold();
                        ui.spacer();
                        if ui
                            .button("一键复制提示词")
                            .outline()
                            .small()
                            .disabled(role_prompt.trim().is_empty())
                            .clicked()
                        {
                            actions.copy = Some((
                                "已复制角色提示词".to_string(),
                                role_prompt.clone(),
                            ));
                        }
                    });
                    ui.column()
                        .w_fill()
                        .p(8)
                        .bg_muted()
                        .bordered()
                        .rounded_md()
                        .children(|ui| {
                            ui.scroll().w_fill().max_h(120).children(|ui| {
                                let text = if role_prompt.trim().is_empty() {
                                    "选择角色后将在这里显示对应提示词。".to_string()
                                } else {
                                    role_prompt.clone()
                                };
                                ui.text(text).text_sm().selectable();
                            });
                        });
                    ui.row().w_fill().items_center().gap(8).children(|ui| {
                        ui.text("项目 AI 规则").font_semibold();
                        ui.spacer();
                        if ui
                            .button("一键复制规则")
                            .outline()
                            .small()
                            .disabled(agent_rules_markdown.trim().is_empty())
                            .clicked()
                        {
                            actions.copy = Some((
                                "已复制项目 AI 规则".to_string(),
                                agent_rules_markdown.clone(),
                            ));
                        }
                    });
                    ui.column()
                        .w_fill()
                        .p(8)
                        .bg_muted()
                        .bordered()
                        .rounded_md()
                        .children(|ui| {
                            ui.scroll().w_fill().max_h(120).children(|ui| {
                                let text = if agent_rules_markdown.trim().is_empty() {
                                    "暂无项目 AI 规则。".to_string()
                                } else {
                                    agent_rules_markdown.clone()
                                };
                                ui.text(text).text_sm().selectable();
                            });
                        });
                }
                SettingsTab::McpAndAgent => {
                    ui.text("MCP 接入指引").font_semibold();
                    ui.text("配置中仅使用 ${GTEAM_TOKEN} 环境变量占位符，不会写入真实令牌。")
                        .text_sm()
                        .muted();
                    ui.segmented(&mut mcp_client).children(|group| {
                        for client in McpClient::ALL {
                            group.item(client, client.label());
                        }
                    });
                    ui.text(mcp_client.hint()).text_sm().muted();
                    let snippet = onboarding::mcp_config_snippet(mcp_client, &server_url);
                    ui.column()
                        .w_fill()
                        .p(8)
                        .bg_muted()
                        .bordered()
                        .rounded_md()
                        .children(|ui| {
                            ui.scroll().w_fill().max_h(140).children(|ui| {
                                ui.text(&snippet).mono().text_sm().selectable();
                            });
                        });
                    if ui.button("一键复制 MCP 配置").outline().small().clicked() {
                        actions.copy = Some(("已复制 MCP 配置".to_string(), snippet));
                    }
                    ui.separator();
                    ui.text("本机 Agent 席位").font_semibold();
                    ui.row().w_fill().items_center().gap(8).children(|ui| {
                        let label = if !has_project {
                            "请先选择项目组".to_string()
                        } else if !has_own_seat {
                            "尚未开启本机席位".to_string()
                        } else if own_seat_enabled {
                            "本机席位已开启".to_string()
                        } else {
                            "本机席位已关闭".to_string()
                        };
                        ui.text(label).text_sm().muted();
                        ui.spacer();
                        if has_project {
                            let button_label = if has_own_seat && own_seat_enabled {
                                "关闭席位"
                            } else {
                                "开启席位"
                            };
                            if ui.button(button_label).outline().small().clicked() {
                                actions.seat_toggle = Some(!(has_own_seat && own_seat_enabled));
                            }
                        }
                    });
                    ui.separator();
                    ui.text("本地仓库绑定").font_semibold();
                    let bound_label = if bound_path.trim().is_empty() {
                        "当前项目尚未绑定本地仓库".to_string()
                    } else {
                        format!("已绑定：{bound_path}")
                    };
                    ui.text(bound_label).text_sm().muted().selectable();
                    ui.text_input(&mut self.repo_root_input)
                        .placeholder("/abs/path/to/repo")
                        .mono()
                        .small()
                        .w_fill();
                    ui.row().w_fill().gap(6).children(|ui| {
                        if ui
                            .button("选择目录")
                            .outline()
                            .small()
                            .icon(IconName::FolderOpen)
                            .clicked()
                        {
                            actions.pick_repo = true;
                        }
                        if ui
                            .button(if bound_path.trim().is_empty() {
                                "绑定"
                            } else {
                                "更新绑定"
                            })
                            .primary()
                            .small()
                            .disabled(!has_project)
                            .clicked()
                        {
                            actions.bind_repo = true;
                        }
                        if !bound_path.trim().is_empty()
                            && ui.button("解绑").outline().small().clicked()
                        {
                            actions.unbind_repo = true;
                        }
                    });
                    ui.separator();
                    ui.text("执行器模式").font_semibold();
                    ui.segmented(&mut mode).children(|group| {
                        group.item(
                            RunnerMode::BuiltinReadonly,
                            RunnerMode::BuiltinReadonly.label(),
                        );
                        group.item(RunnerMode::ExternalCli, RunnerMode::ExternalCli.label());
                    });
                    if mode == RunnerMode::ExternalCli {
                        ui.row().w_fill().gap(4).children(|ui| {
                            for option in [
                                CliPreset::ClaudeCode,
                                CliPreset::Codex,
                                CliPreset::Custom,
                            ] {
                                let clicked = if preset == option {
                                    ui.button(option.label()).primary().small().clicked()
                                } else {
                                    ui.button(option.label()).outline().small().clicked()
                                };
                                if clicked {
                                    actions.preset = Some(option);
                                }
                            }
                        });
                        ui.text("程序 program").text_sm().muted();
                        ui.text_input(&mut self.cli_program)
                            .placeholder("claude / codex / my-cli")
                            .mono()
                            .small();
                        ui.text("参数 args（空格分隔，不经 Shell）")
                            .text_sm()
                            .muted();
                        ui.text_input(&mut self.cli_args_input)
                            .placeholder("-p 或 exec -")
                            .mono()
                            .small();
                        ui.text("适配器名称").text_sm().muted();
                        ui.text_input(&mut self.cli_adapter_name)
                            .placeholder("claude-code")
                            .mono()
                            .small();
                    }
                    if ui
                        .button("保存并应用执行器配置")
                        .outline()
                        .small()
                        .clicked()
                    {
                        actions.apply_runner = true;
                    }
                }
                SettingsTab::About => {
                    ui.row().w_fill().items_center().gap(12).children(|ui| {
                        ui.image(&self.logo)
                            .size(64.0, 64.0)
                            .alt("GTeam Logo");
                        ui.column().gap(4).children(|ui| {
                            ui.title("GTeam");
                            ui.text(format!("版本 {version}")).text_sm().muted();
                            ui.text("团队协作原生桌面客户端").text_sm().muted();
                        });
                    });
                    if update_checking {
                        ui.text("正在检查更新…").text_sm().muted();
                    }
                    if ui
                        .button(if update_checking { "检查中…" } else { "检查更新" })
                        .primary()
                        .small()
                        .disabled(update_checking)
                        .clicked()
                    {
                        actions.check_update = true;
                    }
                    if let Some(error) = &update_error {
                        ui.alert(error).danger();
                    }
                    if let Some(info) = &update_info {
                        ui.text(format!("最新版本：{}", info.latest_version))
                            .font_semibold();
                        if !info.notes.trim().is_empty() {
                            ui.scroll().w_fill().max_h(140).children(|ui| {
                                ui.text(&info.notes).text_sm().selectable();
                            });
                        }
                        if !info.release_url.trim().is_empty()
                            && ui.button("打开下载页").outline().small().clicked()
                        {
                            actions.open_url = Some(info.release_url.clone());
                        }
                    }
                }
            }
            ui.separator();
            if ui.button("关闭").outline().small().clicked() {
                actions.close = true;
            }
        });

        if ui.dialog_dismissed("settings") {
            actions.close = true;
        }
        if tab != self.settings_tab {
            self.settings_tab = tab;
        }
        if mcp_client != self.settings_mcp_client {
            self.settings_mcp_client = mcp_client;
        }
        if mode != self.runner_mode {
            self.runner_mode = mode;
            actions.apply_runner = true;
        }
        if let Some(dark) = actions.theme {
            self.apply_theme(dark);
        }
        if actions.cleanup_cache {
            self.media_cache.cleanup();
            self.status_message = Some("已清理媒体缓存".into());
        }
        if actions.open_tutorial {
            self.settings_open = false;
            ui.close_dialog("settings");
            self.open_tutorial();
            return;
        }
        if let Some(preset) = actions.preset {
            self.select_preset(preset);
            self.sync_runner_settings();
            if self.runner_mode == RunnerMode::ExternalCli {
                self.apply_runner_mode();
            }
        }
        if actions.apply_runner {
            self.sync_runner_settings();
            self.apply_runner_mode();
        }
        if let Some(role) = actions.select_role {
            self.update_member_role(role);
        }
        if let Some((note, text)) = actions.copy {
            match copy_text_to_clipboard(&text) {
                Ok(()) => self.status_message = Some(note),
                Err(error) => self.status_message = Some(format!("复制失败：{error}")),
            }
        }
        if let Some(enabled) = actions.seat_toggle {
            self.update_seat(enabled);
        }
        if actions.pick_repo {
            self.pick_repo_folder_dialog(false);
        }
        if actions.bind_repo {
            self.repo_enabled = true;
            self.apply_repo_binding();
        }
        if actions.unbind_repo {
            self.unbind_repo_root();
        }
        if actions.check_update {
            if self.ensure_client() {
                self.update_checking = true;
                self.update_error = None;
                self.update_info = None;
                self.send_cmd(ClientCommand::CheckForUpdates);
            } else {
                self.update_error = Some("客户端尚未就绪".into());
            }
        }
        if let Some(url) = actions.open_url {
            if let Err(error) = open::that(&url) {
                self.status_message = Some(format!("打开下载页失败：{error}"));
            }
        }
        if actions.logout {
            self.logout();
            ui.close_dialog("settings");
            return;
        }
        if actions.close {
            self.sync_runner_settings();
            self.settings_open = false;
            ui.close_dialog("settings");
        }
    }

    fn tutorial_modal_ui(&mut self, ui: &mut Ui<'_>) {
        if !self.tutorial_open {
            return;
        }
        ui.open_dialog("tutorial");
        let step = self.tutorial_step;
        let step_index = step.step_index();
        let step_label = step.label();
        let server_url = session_store::canonical_server_url(&self.server_url);
        let work_roles = self.work_roles.clone();
        let member_role = self.member_role.clone().unwrap_or_default();
        let role_prompt = self.role_prompt.clone();
        let rules_markdown = self
            .agent_rules
            .as_ref()
            .map(|rules| rules.markdown.clone())
            .unwrap_or_default();
        let bound_path = self
            .selected_project
            .as_deref()
            .and_then(|project_id| self.settings.repo_roots.get(project_id))
            .cloned()
            .unwrap_or_default();
        let status = self.status_message.clone();
        let mut mcp_client = self.tutorial_mcp_client;
        let mut actions = TutorialActions::default();

        ui.dialog("tutorial")
            .title("欢迎使用 GTeam")
            .children(|ui| {
                ui.row()
                    .w_fill()
                    .items_center()
                    .justify_between()
                    .children(|ui| {
                        ui.row().items_center().gap(6).children(|ui| {
                            ui.text(format!(
                                "第 {step_index}/{} 步 · {step_label}",
                                TutorialStep::COUNT
                            ))
                            .font_semibold();
                            ui.row().items_center().gap(4).children(|ui| {
                                for item in TutorialStep::ALL {
                                    let marker = if item == step { "●" } else { "○" };
                                    ui.text(marker).text_sm().muted();
                                }
                            });
                        });
                        if ui.button("跳过引导").ghost().small().clicked() {
                            actions.skip = true;
                        }
                    });
                ui.separator();
                match step {
                    TutorialStep::Workspace => {
                        ui.text("1. 认识工作台").font_semibold();
                        ui.text("• 群聊采用对话式消息流，团队成员与 Agent 的回复集中呈现。")
                            .text_sm()
                            .selectable();
                        ui.text("• 在输入框按 Ctrl+V 可直接粘贴截图并作为附件发送。")
                            .text_sm()
                            .selectable();
                        ui.text("• 输入 @ 可提及团队成员或本机 Agent 席位以发起协作。")
                            .text_sm()
                            .selectable();
                    }
                    TutorialStep::RoleAndPrompt => {
                        ui.text("2. 设定角色与 AI 提示词").font_semibold();
                        ui.text("选择你的团队角色，系统会自动加载对应的 AI 提示词。")
                            .text_sm()
                            .muted();
                        if work_roles.is_empty() {
                            ui.text("暂无角色列表，请稍候或刷新项目。")
                                .text_sm()
                                .muted();
                        } else {
                            ui.flow().w_fill().gap(6).children(|ui| {
                                for role in &work_roles {
                                    let active = member_role == role.name;
                                    let clicked = if active {
                                        ui.button(&role.name).primary().small().clicked()
                                    } else {
                                        ui.button(&role.name).outline().small().clicked()
                                    };
                                    if clicked {
                                        actions.select_role = Some(role.name.clone());
                                    }
                                }
                            });
                        }
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            ui.text("角色提示词预览").text_sm().muted();
                            ui.spacer();
                            if ui
                                .button("一键复制")
                                .outline()
                                .small()
                                .disabled(role_prompt.trim().is_empty())
                                .clicked()
                            {
                                actions.copy = Some((
                                    "已复制角色提示词".to_string(),
                                    role_prompt.clone(),
                                ));
                            }
                        });
                        ui.column()
                            .w_fill()
                            .p(8)
                            .bg_muted()
                            .bordered()
                            .rounded_md()
                            .children(|ui| {
                                ui.scroll().w_fill().max_h(130).children(|ui| {
                                    let text = if role_prompt.trim().is_empty() {
                                        "选择角色后将实时显示对应提示词。".to_string()
                                    } else {
                                        role_prompt.clone()
                                    };
                                    ui.text(text).text_sm().selectable();
                                });
                            });
                    }
                    TutorialStep::McpAndRules => {
                        ui.text("3. 接入 MCP 与项目 AI 规则").font_semibold();
                        ui.text("复制下方零明文令牌配置到你的 AI 工具，令牌仅通过 ${GTEAM_TOKEN} 环境变量提供。")
                            .text_sm()
                            .muted();
                        ui.segmented(&mut mcp_client).children(|group| {
                            for client in McpClient::ALL {
                                group.item(client, client.label());
                            }
                        });
                        ui.text(mcp_client.hint()).text_sm().muted();
                        let snippet =
                            onboarding::mcp_config_snippet(mcp_client, &server_url);
                        ui.column()
                            .w_fill()
                            .p(8)
                            .bg_muted()
                            .bordered()
                            .rounded_md()
                            .children(|ui| {
                                ui.scroll().w_fill().max_h(120).children(|ui| {
                                    ui.text(&snippet).mono().text_sm().selectable();
                                });
                            });
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            if ui.button("一键复制 MCP 配置").outline().small().clicked() {
                                actions.copy =
                                    Some(("已复制 MCP 配置".to_string(), snippet));
                            }
                            ui.spacer();
                            if ui
                                .button("选择本地仓库目录")
                                .outline()
                                .small()
                                .icon(IconName::FolderOpen)
                                .clicked()
                            {
                                actions.pick_repo = true;
                            }
                        });
                        let bound_label = if bound_path.trim().is_empty() {
                            "尚未绑定本地仓库".to_string()
                        } else {
                            format!("已绑定本地仓库：{bound_path}")
                        };
                        ui.text(bound_label).text_sm().muted();
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            ui.text("项目 AI 规则").text_sm().muted();
                            ui.spacer();
                            if ui
                                .button("一键复制规则")
                                .outline()
                                .small()
                                .disabled(rules_markdown.trim().is_empty())
                                .clicked()
                            {
                                actions.copy = Some((
                                    "已复制项目 AI 规则".to_string(),
                                    rules_markdown.clone(),
                                ));
                            }
                        });
                        ui.column()
                            .w_fill()
                            .p(8)
                            .bg_muted()
                            .bordered()
                            .rounded_md()
                            .children(|ui| {
                                ui.scroll().w_fill().max_h(110).children(|ui| {
                                    let text = if rules_markdown.trim().is_empty() {
                                        "暂无项目 AI 规则。".to_string()
                                    } else {
                                        rules_markdown.clone()
                                    };
                                    ui.text(text).text_sm().selectable();
                                });
                            });
                    }
                    TutorialStep::DocsAndTips => {
                        ui.text("4. 项目文档与常用操作").font_semibold();
                        ui.text("• 顶栏「项目文档」可打开独立的项目文档窗口，支持预览、编辑、保存与引用到群聊。")
                            .text_sm()
                            .selectable();
                        ui.text("• 群聊消息支持引用回复；文档中可一键「引用到群聊」。")
                            .text_sm()
                            .selectable();
                        ui.text("• 随时可点击顶栏 ? 重新打开本教程，或点击左下角「设置」调整账号、角色、MCP 与更新。")
                            .text_sm()
                            .selectable();
                    }
                }
                if let Some(message) = &status {
                    ui.text(message).text_sm().muted();
                }
                ui.separator();
                ui.row()
                    .w_fill()
                    .items_center()
                    .justify_between()
                    .children(|ui| {
                        if ui
                            .button("上一步")
                            .ghost()
                            .small()
                            .disabled(step == TutorialStep::Workspace)
                            .clicked()
                        {
                            actions.prev = true;
                        }
                        ui.spacer();
                        if step == TutorialStep::DocsAndTips {
                            if ui.button("完成引导").primary().small().clicked() {
                                actions.complete = true;
                            }
                        } else if ui.button("下一步").primary().small().clicked() {
                            actions.next = true;
                        }
                    });
            });

        if ui.dialog_dismissed("tutorial") {
            actions.skip = true;
        }
        if mcp_client != self.tutorial_mcp_client {
            self.tutorial_mcp_client = mcp_client;
        }
        if let Some(role) = actions.select_role {
            self.update_member_role(role);
        }
        if let Some((note, text)) = actions.copy {
            match copy_text_to_clipboard(&text) {
                Ok(()) => self.status_message = Some(note),
                Err(error) => self.status_message = Some(format!("复制失败：{error}")),
            }
        }
        if actions.pick_repo {
            self.pick_repo_folder_dialog(true);
        }
        if actions.prev {
            self.tutorial_step = step.prev();
        }
        if actions.next {
            self.tutorial_step = step.next();
        }
        if actions.skip {
            onboarding::mark_tutorial_dismissed(&mut self.settings);
            self.tutorial_open = false;
            ui.close_dialog("tutorial");
        }
        if actions.complete {
            onboarding::mark_tutorial_completed(&mut self.settings);
            self.tutorial_open = false;
            ui.close_dialog("tutorial");
        }
    }

    fn update_member_role(&mut self, role: String) {
        let Some(project_id) = self.selected_project.clone() else {
            self.status_message = Some("请先选择项目组".into());
            return;
        };
        let team_id = self.current_team_id();
        self.member_role = Some(role.clone());
        self.send_cmd(ClientCommand::UpdateMemberRole {
            team_id,
            role: role.clone(),
        });
        self.send_cmd(ClientCommand::FetchRolePrompt { project_id, role });
    }

    fn current_team_id(&self) -> Option<String> {
        let team_id = self
            .selected_project
            .as_ref()
            .and_then(|selected| self.projects.iter().find(|p| &p.id == selected))
            .map(|project| project.team_id.clone())
            .filter(|id| !id.trim().is_empty());
        team_id.or_else(|| self.member_role_team_id.clone())
    }

    fn pick_repo_folder_dialog(&mut self, auto_bind: bool) {
        let picked = rfd::FileDialog::new()
            .set_title("选择本地仓库目录")
            .pick_folder();
        if let Some(path) = picked {
            self.repo_root_input = path.to_string_lossy().to_string();
            self.repo_enabled = true;
            if auto_bind {
                self.apply_repo_binding();
            } else {
                self.status_message =
                    Some("已选择本地仓库目录，请点击「绑定」保存并生效".into());
            }
        }
    }

    fn sidebar_ui(&mut self, ui: &mut Ui<'_>) {
        let theme = ui.theme();
        let projects = self.projects.clone();
        let selected = self.selected_project.clone();
        let user_name = self.user_name.clone();
        let user_id = self.user_id.clone();
        let status_message = self.status_message.clone();
        let own_seat_online = self
            .seats
            .iter()
            .find(|seat| !user_id.is_empty() && seat.owner_user_id == user_id)
            .is_some_and(|seat| seat.online);
        let mut select_project: Option<String> = None;
        let mut refresh_projects = false;
        let mut open_settings_mcp = false;
        let mut open_settings_general = false;

        ui.column()
            .w(220)
            .h_fill()
            .p(12)
            .gap(8)
            .bg(theme.muted)
            .border(1, theme.border)
            .children(|ui| {
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(8)
                    .children(|ui| {
                        ui.image(&self.logo).size(26.0, 26.0).alt("GTeam Logo");
                        ui.text("GTeam").font_bold();
                    });

                ui.row()
                    .w_fill()
                    .items_center()
                    .justify_between()
                    .children(|ui| {
                        ui.sidebar_label("项目");
                        if ui
                            .button("刷新")
                            .ghost()
                            .small()
                            .icon(IconName::Refresh)
                            .clicked()
                        {
                            refresh_projects = true;
                        }
                    });

                ui.scroll().w_fill().h_fill().gap(4).children(|ui| {
                    if projects.is_empty() {
                        ui.text("暂无项目组").text_sm().muted();
                    }
                    for project in &projects {
                        let is_selected = selected.as_deref() == Some(project.id.as_str());
                        let clicked = if is_selected {
                            ui.button(&project.name)
                                .primary()
                                .w_fill()
                                .small()
                                .clicked()
                        } else {
                            ui.button(&project.name)
                                .ghost()
                                .w_fill()
                                .small()
                                .clicked()
                        };
                        if clicked {
                            select_project = Some(project.id.clone());
                        }
                    }
                });

                ui.spacer();
                if let Some(message) = &status_message {
                    ui.text(message).text_sm().muted();
                }
                ui.separator();
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(8)
                    .children(|ui| {
                        let initials = user_initials(&user_name);
                        let display_name = if user_name.trim().is_empty() {
                            "未登录".to_string()
                        } else {
                            user_name.clone()
                        };
                        ui.column()
                            .w(28)
                            .h(28)
                            .center()
                            .bg(theme.accent)
                            .rounded_full()
                            .children(|ui| {
                                ui.text(initials)
                                    .text_size(12.0)
                                    .text_color(theme.accent_foreground);
                            });
                        ui.column().w_fill().gap(2).children(|ui| {
                            ui.text(display_name).font_medium().text_sm();
                            ui.row().items_center().gap(6).children(|ui| {
                                ui.text("●")
                                    .text_size(10.0)
                                    .text_color(if own_seat_online {
                                        theme.success
                                    } else {
                                        theme.muted_foreground
                                    });
                                if ui
                                    .button(if own_seat_online {
                                        "本机 Agent 在线"
                                    } else {
                                        "本机 Agent 离线"
                                    })
                                    .ghost()
                                    .small()
                                    .clicked()
                                {
                                    open_settings_mcp = true;
                                }
                            });
                        });
                    });
                if ui
                    .button("⚙️ 设置")
                    .outline()
                    .small()
                    .w_fill()
                    .clicked()
                {
                    open_settings_general = true;
                }
            });

        if open_settings_mcp {
            self.open_settings(SettingsTab::McpAndAgent);
        }
        if open_settings_general {
            self.open_settings(SettingsTab::General);
        }
        if refresh_projects {
            self.send_cmd(ClientCommand::FetchProjects);
        }
        if let Some(project_id) = select_project {
            self.select_project(project_id);
        }
    }

    // -----------------------------------------------------------------------
    // Chat / decisions views
    // -----------------------------------------------------------------------

    fn apply_mention_candidate(&mut self, candidate: &MentionCandidate) {
        let start = trailing_mention_query(&self.message_input).map(|(at, _)| at);
        apply_mention_replacement(&mut self.message_input, start, &candidate.label);
        push_pending_mention(&mut self.pending_mentions, candidate.to_mention());
        self.mention_picker_open = false;
        self.mention_highlight = 0;
        self.mention_dismissed_text = None;
    }

    fn chat_ui(&mut self, ui: &mut Ui<'_>) {
        let Some(project_id) = self.selected_project.clone() else {
            ui.empty("尚未选择项目组")
                .description("请在左侧选择一个项目组，或点击刷新加载项目列表。");
            return;
        };
        let project_name = self
            .projects
            .iter()
            .find(|project| project.id == project_id)
            .map(|project| project.name.clone())
            .unwrap_or_else(|| short_id(&project_id).to_string());
        let active_tasks: Vec<RunnerTask> = self
            .tasks
            .iter()
            .filter(|task| task.project_id == project_id && task.is_active())
            .cloned()
            .collect();
        let messages: Vec<ChatMessage> = self.chat_messages.clone();
        let seats = self.seats.clone();
        let team_members = self.team_members.clone();
        let reply_to = self.reply_to_message.clone();
        let pending_attachments = self.pending_attachments.clone();
        let theme = ui.theme();
        let sending = self.sending_message;
        let send_error = self.send_error.clone();
        let messages_has_more = self.messages_has_more;
        let loading_older = self.loading_older_messages;
        let mention_open = self.mention_picker_open;
        let mention_query = trailing_mention_query(&self.message_input)
            .map(|(_, query)| query.to_string())
            .unwrap_or_default();
        let mention_candidates =
            filtered_mention_candidates(&team_members, &seats, &mention_query);
        let mention_highlight = self
            .mention_highlight
            .min(mention_candidates.len().saturating_sub(1));
        let blocked_by_modal =
            self.settings_open || self.tutorial_open || self.lightbox_image.is_some();

        // P-07: Ctrl+V / Cmd+V on the chat view checks the clipboard for an image first. Text
        // paste is left untouched; when no image is present the background check stays silent.
        let paste_shortcut = Shortcut::command('v');
        let paste_now = ui.shortcut_pressed(paste_shortcut)
            || ui.input().shortcuts.contains(&paste_shortcut);
        let mut paste_triggered = false;
        if paste_now {
            if !self.clipboard_paste_latched && !blocked_by_modal {
                self.clipboard_paste_latched = true;
                paste_triggered = true;
            }
        } else {
            self.clipboard_paste_latched = false;
        }

        let shift_held = ui.input().shift
            || ui.input().shortcuts.iter().any(|shortcut| {
                shortcut.key == KeyCode::Named(Key::Enter) && shortcut.mods.shift
            });

        // Mention picker keyboard handling happens before the textarea claims Enter/Tab/arrows.
        let mut mention_pick_idx: Option<usize> = None;
        let mut close_mention_picker = false;
        let mut mention_highlight_delta: i32 = 0;
        if self.mention_picker_open && !blocked_by_modal {
            if !mention_candidates.is_empty() {
                if ui.take_key(Key::Enter) || ui.take_key(Key::Tab) {
                    mention_pick_idx = Some(mention_highlight);
                } else if ui.take_key(Key::Escape) {
                    close_mention_picker = true;
                } else if ui.take_key(Key::Up) {
                    mention_highlight_delta = -1;
                } else if ui.take_key(Key::Down) {
                    mention_highlight_delta = 1;
                }
            } else if ui.take_key(Key::Escape) {
                close_mention_picker = true;
            }
        }

        let mut refresh = false;
        let mut send_requested = false;
        let mut cancel_task: Option<String> = None;
        let mut quote_target: Option<ChatMessage> = None;
        let mut clear_reply = false;
        let mut remove_attachment: Option<u64> = None;
        let mut pick_attachment_file = false;
        let mut read_clipboard = false;
        let mut toggle_mention = false;
        let mut mention_clicked: Option<MentionCandidate> = None;
        let mut dismiss_send_error = false;
        let mut load_older_requested = false;
        let mut fetch_requests: Vec<(String, String)> = Vec::new();
        let mut open_media_request: Option<(String, ChatAttachment)> = None;
        let mut open_image_request: Option<(String, String)> = None;
        let mut open_docs_requested = false;

        ui.column().w_fill().h_fill().gap(8).children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .justify_between()
                .children(|ui| {
                    ui.heading(format!("群聊 · {project_name}"));
                    if ui
                        .button("刷新")
                        .small()
                        .outline()
                        .icon(IconName::Refresh)
                        .clicked()
                    {
                        refresh = true;
                    }
                });

            for task in &active_tasks {
                ui.row()
                    .w_fill()
                    .items_center()
                    .p(8)
                    .gap(8)
                    .bg(theme.warning.alpha(0.14))
                    .border(1, theme.warning.alpha(0.5))
                    .rounded_md()
                    .children(|ui| {
                        ui.text(format!(
                            "Runner 任务运行中：{} · 第 {} 轮",
                            short_id(&task.id),
                            task.round
                        ))
                        .text_sm();
                        ui.spacer();
                        if ui.button("取消任务").danger().small().clicked() {
                            cancel_task = Some(task.id.clone());
                        }
                    });
            }

            ui.scroll()
                .w_fill()
                .h_fill()
                .gap(10)
                .stick_to_end()
                .children(|ui| {
                    if messages_has_more {
                        ui.row().w_fill().justify_center().children(|ui| {
                            if ui
                                .button(if loading_older {
                                    "加载中…"
                                } else {
                                    "加载更早消息"
                                })
                                .small()
                                .outline()
                                .disabled(loading_older)
                                .clicked()
                            {
                                load_older_requested = true;
                            }
                        });
                    }
                    if messages.is_empty() {
                        ui.text("暂无消息。在下方输入消息，输入 @ 可提及成员或 Agent。")
                            .muted();
                    }
                    for (index, message) in messages.iter().enumerate() {
                        let previous = index
                            .checked_sub(1)
                            .and_then(|previous| messages.get(previous));
                        if should_show_timestamp_header(previous, message)
                            && let Some(created) = message.created_at.as_deref()
                        {
                            ui.row().w_fill().justify_center().children(|ui| {
                                ui.text(short_time(created)).text_sm().muted();
                            });
                        }
                        let card = chat_message_bubble(
                            ui,
                            message,
                            &self.user_id,
                            &self.user_name,
                            &self.attachment_bitmaps,
                            &self.media_downloading,
                        );
                        if card.quote_requested {
                            quote_target = Some(message.clone());
                        }
                        fetch_requests.extend(card.attachment_fetches);
                        if let Some(attachment) = card.open_media {
                            open_media_request =
                                Some((message.project_id.clone(), attachment));
                        }
                        if let Some(image) = card.open_image {
                            open_image_request = Some(image);
                        }
                        if card.open_docs {
                            open_docs_requested = true;
                        }
                    }
                });

            if let Some(reply) = &reply_to {
                let sender = if reply.sender_name.trim().is_empty() {
                    "未知成员"
                } else {
                    reply.sender_name.as_str()
                };
                let excerpt = message_excerpt(reply, 80);
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(8)
                    .p(8)
                    .bg(theme.muted)
                    .border(1, theme.border)
                    .rounded_md()
                    .children(|ui| {
                        ui.text(format!("回复 {sender}：{excerpt}")).text_sm().muted();
                        ui.spacer();
                        if ui
                            .button("取消回复")
                            .ghost()
                            .small()
                            .icon(IconName::Close)
                            .clicked()
                        {
                            clear_reply = true;
                        }
                    });
            }

            if let Some(error) = &send_error
                && ui
                    .alert(error.clone())
                    .title("发送失败")
                    .danger()
                    .closable()
                    .closed()
            {
                dismiss_send_error = true;
            }

            if !pending_attachments.is_empty() {
                ui.flow()
                    .w_fill()
                    .gap(6)
                    .children(|ui| {
                        for attachment in &pending_attachments {
                            ui.row()
                                .p(5)
                                .gap(6)
                                .items_center()
                                .bg(theme.muted)
                                .border(1, theme.border)
                                .rounded_md()
                                .children(|ui| {
                                    if let Some(bitmap) = &attachment.bitmap {
                                        let (bw, bh) = bitmap.size();
                                        let max = 40.0_f32;
                                        let scale = if bw > 0 && bh > 0 {
                                            (max / bw as f32)
                                                .min(max / bh as f32)
                                                .min(1.0)
                                        } else {
                                            1.0
                                        };
                                        ui.image(bitmap)
                                            .size(
                                                (bw as f32 * scale).max(1.0),
                                                (bh as f32 * scale).max(1.0),
                                            )
                                            .alt(attachment.filename.as_str());
                                    } else {
                                        ui.text(if attachment.is_image { "🖼" } else { "📎" })
                                            .text_size(18.0);
                                    }
                                    ui.column().gap(1).children(|ui| {
                                        ui.text(&attachment.filename).text_sm().truncate();
                                        if attachment.uploading {
                                            ui.text("上传中…").text_sm().muted();
                                        } else if let Some(error) = &attachment.error {
                                            ui.text(error.clone())
                                                .text_sm()
                                                .text_color(theme.danger);
                                        } else {
                                            ui.text("已就绪").text_sm().muted();
                                        }
                                    });
                                    if ui
                                        .button("×")
                                        .ghost()
                                        .small()
                                        .tooltip("移除附件")
                                        .clicked()
                                    {
                                        remove_attachment = Some(attachment.local_id);
                                    }
                                });
                        }
                    });
            }

            let (_, composer_response) = ui
                .column()
                .w_fill()
                .p(10)
                .gap(8)
                .bg(theme.surface)
                .border(1, theme.border)
                .rounded_lg()
                .children_with_response(|ui| {
                    ui.row()
                        .w_fill()
                        .items_center()
                        .gap(6)
                        .children(|ui| {
                            if ui
                                .button("📎 文件")
                                .outline()
                                .small()
                                .tooltip("选择本地文件并上传")
                                .clicked()
                            {
                                pick_attachment_file = true;
                            }
                            if ui
                                .button("📷 截图")
                                .outline()
                                .small()
                                .tooltip("粘贴剪贴板中的截图")
                                .clicked()
                            {
                                read_clipboard = true;
                            }
                            if ui
                                .button(if mention_open {
                                    "@ 成员/Agent ▾"
                                } else {
                                    "@ 成员/Agent"
                                })
                                .outline()
                                .small()
                                .clicked()
                            {
                                toggle_mention = true;
                            }
                            ui.spacer();
                            ui.text("Enter 发送 · Shift+Enter 换行")
                                .text_sm()
                                .muted();
                        });
                    ui.row()
                        .w_fill()
                        .items_end()
                        .gap(8)
                        .children(|ui| {
                            let textarea = ui
                                .textarea(&mut self.message_input)
                                .placeholder("输入消息… 输入 @ 提及成员或 Agent")
                                .multiline(1)
                                .max_rows(6)
                                .w_fill()
                                .response();
                            let enter_pressed =
                                !shift_held && ui.key_pressed_on(&textarea, Key::Enter);
                            if enter_pressed && self.message_input.ends_with('\n') {
                                self.message_input.pop();
                            }
                            let uploading = pending_attachments
                                .iter()
                                .any(|attachment| attachment.uploading);
                            let failed = pending_attachments
                                .iter()
                                .any(|attachment| attachment.error.is_some());
                            let can_send = !sending
                                && !uploading
                                && !failed
                                && (!self.message_input.trim().is_empty()
                                    || !pending_attachments.is_empty());
                            if ui
                                .button(if sending { "发送中…" } else { "发送" })
                                .primary()
                                .icon(IconName::Send)
                                .disabled(!can_send)
                                .clicked()
                                || (enter_pressed && can_send)
                            {
                                send_requested = true;
                            }
                        });
                });

            if mention_open {
                let place = Place::Anchored {
                    anchor: composer_response.rect(),
                    side: Side::Top,
                    align: Align::Start,
                };
                ui.overlay_for(&composer_response, place)
                    .w(340.0)
                    .p(6)
                    .gap(4)
                    .bg_surface()
                    .bordered()
                    .rounded_lg()
                    .shadow_lg()
                    .children(|ui| {
                        if mention_candidates.is_empty() {
                            ui.text("没有匹配的成员或 Agent").text_sm().muted();
                        }
                        let mut last_kind: Option<MentionCandidateKind> = None;
                        for (index, candidate) in mention_candidates.iter().enumerate() {
                            if last_kind != Some(candidate.kind) {
                                let title = match candidate.kind {
                                    MentionCandidateKind::Member => "项目成员",
                                    MentionCandidateKind::AgentSeat => "Agent 席位",
                                };
                                ui.text(title).text_sm().muted();
                                last_kind = Some(candidate.kind);
                            }
                            let selected = index == mention_highlight;
                            let (_, row_response) = ui
                                .row()
                                .w_fill()
                                .items_center()
                                .gap(6)
                                .px(8)
                                .py(4)
                                .rounded_md()
                                .when(selected, |style| style.bg(theme.accent.alpha(0.16)))
                                .hover(|style| style.bg(theme.muted))
                                .children_with_response(|ui| {
                                    ui.avatar(candidate.label.clone()).size(22.0);
                                    if candidate.kind == MentionCandidateKind::AgentSeat {
                                        ui.text("●")
                                            .text_size(10.0)
                                            .text_color(if candidate.online {
                                                theme.success
                                            } else {
                                                theme.muted_foreground
                                            });
                                    }
                                    ui.text(&candidate.label).text_sm();
                                    if candidate.kind == MentionCandidateKind::AgentSeat {
                                        ui.text(if candidate.online {
                                            "在线"
                                        } else {
                                            "离线"
                                        })
                                        .text_sm()
                                        .muted();
                                    }
                                });
                            if row_response.clicked() {
                                mention_clicked = Some(candidate.clone());
                            }
                        }
                    });
            }
        });

        if let Some(message) = quote_target {
            self.reply_to_message = Some(message);
        }
        if clear_reply {
            self.reply_to_message = None;
        }
        if dismiss_send_error {
            self.send_error = None;
        }
        if let Some(local_id) = remove_attachment {
            self.pending_attachments
                .retain(|attachment| attachment.local_id != local_id);
        }
        if pick_attachment_file {
            self.launch_native_io(|tx| native_io::spawn_pick_attachment_file(tx));
        }
        if read_clipboard {
            self.launch_native_io(|tx| native_io::spawn_read_clipboard_image(tx, true));
        }
        if paste_triggered {
            self.launch_native_io(|tx| native_io::spawn_read_clipboard_image(tx, false));
        }
        if toggle_mention {
            if self.mention_picker_open {
                self.mention_picker_open = false;
                self.mention_dismissed_text = Some(self.message_input.clone());
            } else {
                if trailing_mention_query(&self.message_input).is_none() {
                    if !self.message_input.is_empty()
                        && !self
                            .message_input
                            .chars()
                            .last()
                            .is_some_and(|ch| ch.is_whitespace())
                    {
                        self.message_input.push(' ');
                    }
                    self.message_input.push('@');
                }
                self.mention_picker_open = true;
                self.mention_highlight = 0;
                self.mention_dismissed_text = None;
            }
        }
        if let Some(candidate) = mention_clicked {
            self.apply_mention_candidate(&candidate);
        }
        if let Some(index) = mention_pick_idx
            && let Some(candidate) = mention_candidates.get(index)
        {
            self.apply_mention_candidate(candidate);
        }
        if close_mention_picker {
            self.mention_picker_open = false;
            self.mention_highlight = 0;
            self.mention_dismissed_text = Some(self.message_input.clone());
        }
        if mention_highlight_delta != 0
            && self.mention_picker_open
            && !mention_candidates.is_empty()
        {
            let len = mention_candidates.len() as i32;
            let next = (self.mention_highlight as i32 + mention_highlight_delta).rem_euclid(len);
            self.mention_highlight = next as usize;
        }
        if self.mention_picker_open {
            if trailing_mention_query(&self.message_input).is_none() {
                self.mention_picker_open = false;
            }
        } else if trailing_mention_query(&self.message_input).is_some() {
            let current = self.message_input.clone();
            if self.mention_dismissed_text.as_deref() != Some(current.as_str()) {
                self.mention_picker_open = true;
                self.mention_highlight = 0;
            }
        } else {
            self.mention_dismissed_text = None;
        }
        if let Some((media_project_id, attachment)) = open_media_request {
            self.request_media_open(&media_project_id, &attachment);
        }
        if let Some((attachment_id, filename)) = open_image_request
            && let Some(bitmap) = self.attachment_bitmaps.get(&attachment_id).cloned()
        {
            self.lightbox_image = Some(LightboxImage {
                attachment_id,
                filename,
                bitmap,
            });
        }
        if open_docs_requested {
            self.open_docs_window();
        }
        if load_older_requested
            && !self.loading_older_messages
            && let Some(before_id) = self.chat_messages.first().map(|message| message.id.clone())
        {
            self.loading_older_messages = true;
            self.send_cmd(ClientCommand::FetchOlderMessages {
                project_id: project_id.clone(),
                before_id,
            });
        }
        for (attachment_id, url) in fetch_requests {
            self.request_attachment_fetch(&project_id, &attachment_id, &url);
        }
        if refresh {
            self.refresh_messages("all");
        }
        if let Some(task_id) = cancel_task {
            self.send_cmd(ClientCommand::CancelTask {
                project_id,
                task_id,
            });
        }
        if send_requested && !self.sending_message {
            self.send_chat_message();
        }
    }

    fn decisions_ui(&mut self, ui: &mut Ui<'_>) {
        let Some(project_id) = self.selected_project.clone() else {
            ui.empty("尚未选择项目组")
                .description("请在左侧选择一个项目组。");
            return;
        };
        let mut filter = self.decision_filter;
        let mut refresh = false;
        let messages: Vec<ChatMessage> = self
            .decision_messages
            .iter()
            .filter(|message| filter.matches(message))
            .cloned()
            .collect();
        let tasks: Vec<RunnerTask> = self
            .tasks
            .iter()
            .filter(|task| task.project_id == project_id)
            .cloned()
            .collect();
        let theme = ui.theme();
        let mut quote_target: Option<ChatMessage> = None;
        let mut fetch_requests: Vec<(String, String)> = Vec::new();
        let mut open_media_request: Option<(String, ChatAttachment)> = None;
        let mut open_image_request: Option<(String, String)> = None;
        let mut open_docs_requested = false;

        ui.column().w_fill().h_fill().gap(8).children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .justify_between()
                .children(|ui| {
                    ui.heading("待我拍板 / 产出");
                    ui.row().items_center().gap(8).children(|ui| {
                        ui.segmented(&mut filter).children(|group| {
                            group.item(DecisionFilter::Decisions, "待我拍板");
                            group.item(DecisionFilter::Artifacts, "产出");
                        });
                        if ui.button("刷新").small().outline().clicked() {
                            refresh = true;
                        }
                    });
                });

            ui.scroll().w_fill().h_fill().gap(8).children(|ui| {
                if messages.is_empty() {
                    ui.text("暂无符合条件的消息。").muted();
                }
                for message in &messages {
                    let card = message_card(
                        ui,
                        message,
                        &self.attachment_bitmaps,
                        &self.media_downloading,
                    );
                    if card.quote_requested {
                        quote_target = Some(message.clone());
                    }
                    fetch_requests.extend(card.attachment_fetches);
                    if let Some(attachment) = card.open_media {
                        open_media_request = Some((message.project_id.clone(), attachment));
                    }
                    if let Some(image) = card.open_image {
                        open_image_request = Some(image);
                    }
                    if card.open_docs {
                        open_docs_requested = true;
                    }
                }
                if !tasks.is_empty() {
                    ui.separator();
                    ui.text("Runner 任务").font_bold().text_sm();
                    for task in &tasks {
                        ui.row()
                            .w_fill()
                            .items_center()
                            .gap(8)
                            .p(8)
                            .bg(theme.surface)
                            .border(1, theme.border)
                            .rounded_md()
                            .children(|ui| {
                                ui.text(format!(
                                    "{} · 第 {} 轮 · {}",
                                    short_id(&task.id),
                                    task.round,
                                    task.status
                                ))
                                .text_sm();
                                if let Some(error) = &task.error_message {
                                    ui.text(error).text_sm().muted();
                                }
                            });
                    }
                }
            });
        });

        if let Some(message) = quote_target {
            self.reply_to_message = Some(message);
        }
        for (attachment_id, url) in fetch_requests {
            self.request_attachment_fetch(&project_id, &attachment_id, &url);
        }
        if let Some((media_project_id, attachment)) = open_media_request {
            self.request_media_open(&media_project_id, &attachment);
        }
        if let Some((attachment_id, filename)) = open_image_request
            && let Some(bitmap) = self.attachment_bitmaps.get(&attachment_id).cloned()
        {
            self.lightbox_image = Some(LightboxImage {
                attachment_id,
                filename,
                bitmap,
            });
        }
        if open_docs_requested {
            self.open_docs_window();
        }
        if filter != self.decision_filter {
            self.decision_filter = filter;
            self.refresh_messages(filter.query());
        } else if refresh {
            self.refresh_messages(self.decision_filter.query());
        }
    }

    // -----------------------------------------------------------------------
    // Image lightbox overlay
    // -----------------------------------------------------------------------

    fn image_lightbox_ui(&mut self, ui: &mut Ui<'_>) {
        let Some(lightbox) = self.lightbox_image.clone() else {
            return;
        };
        let cached_path = self
            .cached_attachment_paths
            .get(&lightbox.attachment_id)
            .cloned();
        ui.open_dialog("image-lightbox");
        let mut close = false;
        let mut open_system = false;
        ui.dialog("image-lightbox")
            .title(format!("图片预览 · {}", lightbox.filename))
            .children(|ui| {
                let (bw, bh) = lightbox.bitmap.size();
                let max_width = 440.0_f32;
                let max_height = 420.0_f32;
                let scale = if bw > 0 && bh > 0 {
                    (max_width / bw as f32)
                        .min(max_height / bh as f32)
                        .min(1.0)
                } else {
                    1.0
                };
                let dw = (bw as f32 * scale).max(1.0);
                let dh = (bh as f32 * scale).max(1.0);
                ui.column()
                    .w_fill()
                    .items_center()
                    .gap(8)
                    .children(|ui| {
                        ui.image(&lightbox.bitmap)
                            .size(dw, dh)
                            .alt(lightbox.filename.as_str());
                        ui.text(&lightbox.filename).text_sm().muted();
                        ui.row()
                            .w_fill()
                            .items_center()
                            .justify_end()
                            .gap(8)
                            .children(|ui| {
                                if cached_path.is_some()
                                    && ui
                                        .button("用系统默认应用打开")
                                        .outline()
                                        .small()
                                        .clicked()
                                {
                                    open_system = true;
                                }
                                if ui.button("关闭").primary().small().clicked() {
                                    close = true;
                                }
                            });
                    });
            });
        if ui.dialog_dismissed("image-lightbox") {
            close = true;
        }
        if open_system
            && let Some(path) = &cached_path
        {
            match native_io::open_with_system(path) {
                Ok(()) => {
                    self.status_message = Some(format!(
                        "已用系统默认应用打开：{}",
                        lightbox.filename
                    ));
                }
                Err(error) => {
                    self.status_message = Some(format!("打开图片失败：{error}"));
                }
            }
        }
        if close {
            self.lightbox_image = None;
            ui.close_dialog("image-lightbox");
        }
    }

    // -----------------------------------------------------------------------
    // Independent 「项目文档」 window
    // -----------------------------------------------------------------------

    fn docs_window_ui(&mut self, ui: &mut Ui<'_>) {
        let theme = ui.theme();
        if self.screen != Screen::Workspace {
            ui.empty("尚未登录")
                .description("请先在主窗口登录后查看项目文档。");
            return;
        }
        let Some(project_id) = self.selected_project.clone() else {
            ui.empty("尚未选择项目组")
                .description("请在主窗口左侧选择一个项目组。");
            return;
        };
        let project_name = self
            .projects
            .iter()
            .find(|project| project.id == project_id)
            .map(|project| project.name.clone())
            .unwrap_or_else(|| short_id(&project_id).to_string());
        let folders = self.doc_folders.clone();
        let documents = self.doc_documents.clone();
        let rows = build_doc_list_rows(&folders, &documents, self.docs_search.trim());
        let selected_id = self.docs_selected_id.clone();
        let current = self.docs_current.clone();
        let editing = self.docs_editing;
        let loading_content = self.docs_loading_content;
        let binary = self.docs_binary;
        let preview_kind = self.docs_preview_kind;
        let docs_status = self.docs_status.clone();
        let window_width = ui.window_size().0;
        let can_edit = current.is_some()
            && !loading_content
            && !binary
            && preview_kind != PreviewKind::Image;
        let right_width = (window_width - 260.0 - 48.0).max(220.0);
        let markdown_width = if editing {
            ((right_width - 24.0) / 2.0).max(160.0)
        } else {
            right_width.max(200.0)
        };
        if current.is_some() && !binary && preview_kind == PreviewKind::Markdown {
            let palette = PreviewPalette::from_theme(&theme);
            self.docs_preview_engine.layout(
                &self.docs_content_text,
                markdown_width,
                16.0,
                palette,
            );
        }
        let code_doc = if current.is_some() && !binary && preview_kind == PreviewKind::Code {
            let file_name = current
                .as_ref()
                .map(document_display_name)
                .unwrap_or_else(|| "file.txt".to_string());
            Some(preview::tokenize_code(&file_name, &self.docs_content_text))
        } else {
            None
        };
        let mut fetch_docs = false;
        let mut toggle_edit = false;
        let mut save_doc = false;
        let mut quote_doc = false;
        let mut select_doc: Option<ProjectDocument> = None;
        let mut open_binary = false;

        ui.column().w_fill().h_fill().children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .px(12)
                .py(8)
                .gap(8)
                .bg(theme.surface)
                .border(1, theme.border)
                .children(|ui| {
                    ui.text(format!("项目文档 · {project_name}")).font_semibold();
                    ui.text_input(&mut self.docs_search)
                        .placeholder("搜索文档…")
                        .small()
                        .w(200);
                    ui.spacer();
                    if ui
                        .button("刷新")
                        .outline()
                        .small()
                        .icon(IconName::Refresh)
                        .clicked()
                    {
                        fetch_docs = true;
                    }
                    if can_edit {
                        if ui
                            .button(if editing { "预览" } else { "编辑" })
                            .outline()
                            .small()
                            .clicked()
                        {
                            toggle_edit = true;
                        }
                    }
                    if editing
                        && ui.button("保存").primary().small().clicked()
                    {
                        save_doc = true;
                    }
                    if current.is_some()
                        && ui
                            .button("引用到群聊")
                            .outline()
                            .small()
                            .icon(IconName::Quote)
                            .clicked()
                    {
                        quote_doc = true;
                    }
                });
            if let Some(status) = &docs_status {
                ui.row().w_fill().px(12).py(4).children(|ui| {
                    ui.text(status).text_sm().muted();
                });
            }
            ui.row().w_fill().h_fill().children(|ui| {
                ui.column()
                    .w(260)
                    .h_fill()
                    .p(8)
                    .gap(4)
                    .bg(theme.muted)
                    .border(1, theme.border)
                    .children(|ui| {
                        ui.text("文档目录").font_bold().text_sm().muted();
                        ui.scroll().w_fill().h_fill().gap(2).children(|ui| {
                            if rows.is_empty() {
                                ui.text("暂无文档").text_sm().muted();
                            }
                            for row in &rows {
                                match row {
                                    DocListRow::Folder { name, depth } => {
                                        let indent = "  ".repeat(*depth);
                                        ui.text(format!("{indent}{name} /"))
                                            .text_sm()
                                            .muted();
                                    }
                                    DocListRow::Document(doc) => {
                                        let is_active =
                                            selected_id.as_deref() == Some(doc.id.as_str());
                                        let marker = if doc.kind.as_deref() == Some("file") {
                                            "📄"
                                        } else {
                                            "📝"
                                        };
                                        let label = format!("{marker} {}", doc_title(doc));
                                        let clicked = if is_active {
                                            ui.button(label)
                                                .primary()
                                                .small()
                                                .w_fill()
                                                .clicked()
                                        } else {
                                            ui.button(label)
                                                .ghost()
                                                .small()
                                                .w_fill()
                                                .clicked()
                                        };
                                        if clicked {
                                            select_doc = Some(doc.clone());
                                        }
                                    }
                                }
                            }
                        });
                    });

                ui.column()
                    .w_fill()
                    .h_fill()
                    .p(12)
                    .gap(8)
                    .children(|ui| {
                        let Some(doc) = current.as_ref() else {
                            ui.empty("请选择文档")
                                .description("从左侧目录选择一篇文档进行预览或编辑。");
                            return;
                        };
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            ui.text(doc_title(doc)).font_semibold();
                            if doc.kind.as_deref() == Some("file") {
                                ui.badge("文件").primary();
                            } else {
                                ui.badge("文档");
                            }
                            if binary {
                                ui.badge("二进制");
                            } else if preview_kind == PreviewKind::Image {
                                ui.badge("图片").success();
                            } else if preview_kind == PreviewKind::Code {
                                ui.badge("代码").primary();
                            } else {
                                ui.badge("Markdown").success();
                            }
                            if let Some(size) = doc.size {
                                ui.text(format_human_size(size)).text_sm().muted();
                            }
                        });
                        if loading_content {
                            ui.text("正在加载文档内容…").muted();
                        } else if binary {
                            let file_name = document_display_name(doc);
                            ui.text(format!("文件：{file_name}")).text_sm().selectable();
                            if !doc.mime_type.trim().is_empty() {
                                ui.text(format!("类型：{}", doc.mime_type))
                                    .text_sm()
                                    .muted();
                            }
                            ui.text(format!(
                                "大小：{}",
                                format_human_size(
                                    doc.size.unwrap_or(self.docs_content_bytes.len() as u64)
                                )
                            ))
                            .text_sm()
                            .muted();
                            if ui
                                .button("用系统默认应用打开")
                                .primary()
                                .small()
                                .icon(IconName::FolderOpen)
                                .clicked()
                            {
                                open_binary = true;
                            }
                        } else if preview_kind == PreviewKind::Image {
                            if let Some(bitmap) = &self.docs_bitmap {
                                let (bw, bh) = bitmap.size();
                                let max_width = right_width.min(860.0);
                                let scale = if bw > 0 {
                                    (max_width / bw as f32).min(1.0)
                                } else {
                                    1.0
                                };
                                let dw = (bw as f32 * scale).max(1.0);
                                let dh = (bh as f32 * scale).max(1.0);
                                ui.scroll().w_fill().h_fill().children(|ui| {
                                    ui.image(bitmap).size(dw, dh).alt(doc_title(doc));
                                });
                            } else {
                                ui.text("图片尚未加载完成。").muted();
                            }
                        } else if editing && can_edit {
                            ui.row().w_fill().h_fill().gap(10).children(|ui| {
                                ui.column()
                                    .w_fill()
                                    .h_fill()
                                    .gap(4)
                                    .children(|ui| {
                                        ui.text(format!(
                                            "源码编辑 · {} 行",
                                            self.docs_content_text.lines().count().max(1)
                                        ))
                                        .font_semibold()
                                        .text_sm();
                                        ui.textarea(&mut self.docs_content_text)
                                            .multiline(16)
                                            .h_fill()
                                            .mono();
                                    });
                                ui.column()
                                    .w_fill()
                                    .h_fill()
                                    .gap(4)
                                    .children(|ui| {
                                        ui.text("实时预览").font_semibold().text_sm();
                                        render_doc_preview(
                                            ui,
                                            preview_kind,
                                            &self.docs_preview_engine,
                                            code_doc.as_ref(),
                                        );
                                    });
                            });
                        } else {
                            render_doc_preview(
                                ui,
                                preview_kind,
                                &self.docs_preview_engine,
                                code_doc.as_ref(),
                            );
                        }
                    });
            });
        });

        if let Some(doc) = select_doc {
            self.select_document(doc);
        }
        if fetch_docs {
            self.docs_status = Some("正在加载项目文档…".into());
            self.docs_loaded_project = None;
            self.send_cmd(ClientCommand::FetchProjectDocs { project_id });
        }
        if toggle_edit && can_edit {
            self.docs_editing = !self.docs_editing;
        }
        if save_doc {
            if let Some(doc) = self.docs_current.clone() {
                self.docs_status = Some(format!("正在保存文档：{}", doc_title(&doc)));
                self.send_cmd(ClientCommand::SaveDocumentContent {
                    document_id: doc.id.clone(),
                    title: doc_title(&doc),
                    content: self.docs_content_text.clone(),
                });
            }
        }
        if quote_doc {
            self.quote_document_to_chat();
        }
        if open_binary {
            if let Some(doc) = self.docs_current.clone() {
                let filename = document_display_name(&doc);
                match self.media_cache.write_media(
                    &doc.id,
                    &filename,
                    &self.docs_content_bytes,
                ) {
                    Ok(path) => match native_io::open_with_system(&path) {
                        Ok(()) => {
                            self.docs_status =
                                Some(format!("已用系统默认应用打开：{filename}"));
                        }
                        Err(error) => {
                            self.docs_status = Some(format!("打开文件失败：{error}"));
                        }
                    },
                    Err(error) => {
                        self.docs_status = Some(format!("缓存文件失败：{error}"));
                    }
                }
            }
        }
    }
}

struct MessageCardResult {
    quote_requested: bool,
    attachment_fetches: Vec<(String, String)>,
    open_media: Option<ChatAttachment>,
    open_image: Option<(String, String)>,
    open_docs: bool,
}

fn attachment_media_kind(attachment: &ChatAttachment) -> Option<MediaKind> {
    match attachment.media_kind.trim().to_ascii_lowercase().as_str() {
        "image" => return Some(MediaKind::Image),
        "audio" => return Some(MediaKind::Audio),
        "video" => return Some(MediaKind::Video),
        _ => {}
    }
    let mime = attachment.mime_type.to_ascii_lowercase();
    let mime = mime.split(';').next().unwrap_or("").trim();
    if mime.starts_with("image/") {
        return Some(MediaKind::Image);
    }
    if mime.starts_with("audio/") {
        return Some(MediaKind::Audio);
    }
    if mime.starts_with("video/") {
        return Some(MediaKind::Video);
    }
    native_io::media_spec_for(&attachment.filename, None)
        .ok()
        .map(|spec| spec.media_kind)
}

fn format_human_size(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn message_excerpt(message: &ChatMessage, max_chars: usize) -> String {
    let source = if !message.content.trim().is_empty() {
        message.content.trim().to_string()
    } else if let Some(first) = message.attachments.first() {
        let label = attachment_media_kind(first)
            .map(|kind| kind.label())
            .unwrap_or("附件");
        format!("[{label}] {}", first.filename)
    } else {
        "(空消息)".to_string()
    };
    let cleaned: String = source
        .chars()
        .map(|ch| if matches!(ch, '\n' | '\r') { ' ' } else { ch })
        .collect();
    if cleaned.chars().count() <= max_chars {
        cleaned
    } else {
        let truncated: String = cleaned.chars().take(max_chars).collect();
        format!("{truncated}…")
    }
}

fn message_is_agent(message: &ChatMessage) -> bool {
    message.is_agent()
        || message.sender_type.eq_ignore_ascii_case("runner")
        || message
            .sender_agent_seat_id
            .as_deref()
            .is_some_and(|seat| !seat.trim().is_empty())
}

fn is_self_message(message: &ChatMessage, self_user_id: &str) -> bool {
    let self_user_id = self_user_id.trim();
    !self_user_id.is_empty()
        && message
            .sender_user_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|sender| sender == self_user_id)
}

fn sender_display_name(
    message: &ChatMessage,
    self_user_id: &str,
    self_user_name: &str,
) -> String {
    let sender = message.sender_name.trim();
    if !sender.is_empty() {
        return sender.to_string();
    }
    if is_self_message(message, self_user_id) && !self_user_name.trim().is_empty() {
        return self_user_name.trim().to_string();
    }
    "未知成员".to_string()
}

fn extract_document_reference_title(content: &str) -> Option<String> {
    let marker = "【文档引用】";
    let index = content.find(marker)?;
    let rest = &content[index + marker.len()..];
    let first_line = rest.lines().next().unwrap_or("").trim();
    let title = first_line
        .trim_matches(|ch: char| matches!(ch, '《' | '》' | '【' | '】' | ' ' | '\t'))
        .trim();
    Some(title.to_string())
}

fn attachment_looks_like_document(attachment: &ChatAttachment) -> bool {
    let mime = attachment
        .mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.starts_with("text/") || mime.contains("document") || mime.contains("pdf") {
        return true;
    }
    let name = attachment.filename.to_ascii_lowercase();
    [".md", ".markdown", ".txt", ".doc", ".docx", ".pdf", ".xlsx", ".pptx"]
        .iter()
        .any(|ext| name.ends_with(ext))
}

fn render_message_content(
    ui: &mut Ui<'_>,
    message: &ChatMessage,
    bitmaps: &HashMap<String, cpui::Bitmap>,
    media_downloading: &HashSet<String>,
    result: &mut MessageCardResult,
) {
    let theme = ui.theme();
    if let Some(reply) = &message.reply_to {
        ui.column()
            .w_fill()
            .p(6)
            .gap(2)
            .bg(theme.muted)
            .rounded_md()
            .children(|ui| {
                ui.text(format!(
                    "回复 {}：{}",
                    reply.sender_name, reply.excerpt
                ))
                .text_sm()
                .muted();
            });
    }
    if !message.content.is_empty() {
        ui.text(&message.content).selectable();
    }
    for attachment in &message.attachments {
        match attachment_media_kind(attachment) {
            Some(MediaKind::Image) => {
                if let Some(bitmap) = bitmaps.get(&attachment.id) {
                    let (bw, bh) = bitmap.size();
                    let max_width = 240.0_f32;
                    let max_height = 180.0_f32;
                    let scale = if bw > 0 && bh > 0 {
                        (max_width / bw as f32)
                            .min(max_height / bh as f32)
                            .min(1.0)
                    } else {
                        1.0
                    };
                    let dw = (bw as f32 * scale).max(1.0);
                    let dh = (bh as f32 * scale).max(1.0);
                    let (_, image_response) = ui
                        .column()
                        .gap(3)
                        .hover(|s| s.opacity(0.88))
                        .children_with_response(|ui| {
                            ui.image(bitmap)
                                .size(dw, dh)
                                .alt(attachment.filename.as_str());
                            ui.text(&attachment.filename).text_sm().muted();
                        });
                    if image_response.clicked() {
                        result.open_image = Some((
                            attachment.id.clone(),
                            attachment.filename.clone(),
                        ));
                    }
                } else {
                    ui.text(format!("[图片] {}（加载中…）", attachment.filename))
                        .text_sm()
                        .muted();
                    if !attachment.id.is_empty() && !attachment.url.is_empty() {
                        result
                            .attachment_fetches
                            .push((attachment.id.clone(), attachment.url.clone()));
                    }
                }
            }
            Some(kind @ (MediaKind::Audio | MediaKind::Video)) => {
                let downloading = media_downloading.contains(&attachment.id);
                let downloadable = !attachment.id.is_empty() && !attachment.url.is_empty();
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(8)
                    .p(6)
                    .bg(theme.muted)
                    .border(1, theme.border)
                    .rounded_md()
                    .children(|ui| {
                        ui.badge(kind.label()).primary();
                        ui.text(&attachment.filename).text_sm();
                        ui.text(format_human_size(attachment.size_bytes))
                            .text_sm()
                            .muted();
                        ui.spacer();
                        if ui
                            .button(if downloading { "下载中…" } else { "播放 / 打开" })
                            .outline()
                            .small()
                            .disabled(downloading || !downloadable)
                            .clicked()
                        {
                            result.open_media = Some(attachment.clone());
                        }
                    });
            }
            None => {
                let is_doc = attachment_looks_like_document(attachment);
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(6)
                    .p(6)
                    .bg(theme.muted)
                    .rounded_md()
                    .children(|ui| {
                        ui.badge(if is_doc { "文档" } else { "附件" });
                        ui.text(&attachment.filename).text_sm();
                        if !attachment.mime_type.trim().is_empty() {
                            ui.text(&attachment.mime_type).text_sm().muted();
                        }
                        ui.spacer();
                        if is_doc && ui.button("查看文档").ghost().small().clicked() {
                            result.open_docs = true;
                        }
                    });
            }
        }
    }
    if let Some(title) = extract_document_reference_title(&message.content) {
        let label = if title.trim().is_empty() {
            "查看项目文档".to_string()
        } else {
            format!("查看文档《{}》", title.trim())
        };
        if ui.button(label).ghost().small().clicked() {
            result.open_docs = true;
        }
    }
}

/// WeChat-style message row: own messages right-aligned with an accent bubble, others left-aligned
/// with an avatar and neutral surface bubble.
fn chat_message_bubble(
    ui: &mut Ui<'_>,
    message: &ChatMessage,
    self_user_id: &str,
    self_user_name: &str,
    bitmaps: &HashMap<String, cpui::Bitmap>,
    media_downloading: &HashSet<String>,
) -> MessageCardResult {
    let theme = ui.theme();
    let is_self = is_self_message(message, self_user_id);
    let is_agent = message_is_agent(message);
    let sender_name = sender_display_name(message, self_user_id, self_user_name);
    let bubble_max = (ui.available_width() * 0.62).clamp(240.0, 560.0);
    let mut result = MessageCardResult {
        quote_requested: false,
        attachment_fetches: Vec::new(),
        open_media: None,
        open_image: None,
        open_docs: false,
    };
    ui.row()
        .w_fill()
        .items_start()
        .gap(8)
        .when(is_self, |s| s.justify_end())
        .children(|ui| {
            if !is_self {
                ui.avatar(sender_name.clone()).size(32.0);
            }
            ui.column()
                .max_w(bubble_max)
                .gap(4)
                .when(is_self, |s| s.items_end())
                .children(|ui| {
                    if !is_self {
                        ui.row()
                            .items_center()
                            .gap(6)
                            .children(|ui| {
                                ui.text(&sender_name).text_sm().font_medium();
                                if is_agent {
                                    ui.badge("Agent").primary();
                                }
                                if message.message_kind == "decision_needed" {
                                    ui.badge("待拍板").warning();
                                } else if message.message_kind == "artifact" {
                                    ui.badge("产出").success();
                                } else if message.message_kind == "handoff" {
                                    ui.badge("交接");
                                }
                                if message.round > 0 {
                                    ui.badge(format!("第 {} 轮", message.round));
                                }
                            });
                    } else if is_agent
                        || message.message_kind != "chat"
                        || message.round > 0
                    {
                        ui.row()
                            .items_center()
                            .gap(6)
                            .children(|ui| {
                                if is_agent {
                                    ui.badge("Agent").primary();
                                }
                                if message.message_kind == "decision_needed" {
                                    ui.badge("待拍板").warning();
                                } else if message.message_kind == "artifact" {
                                    ui.badge("产出").success();
                                } else if message.message_kind == "handoff" {
                                    ui.badge("交接");
                                }
                                if message.round > 0 {
                                    ui.badge(format!("第 {} 轮", message.round));
                                }
                            });
                    }
                    let bubble_bg = if is_self {
                        theme.accent.alpha(0.14)
                    } else {
                        theme.surface
                    };
                    let bubble_border = if is_self {
                        theme.accent.alpha(0.30)
                    } else {
                        theme.border
                    };
                    ui.column()
                        .max_w(bubble_max)
                        .p(10)
                        .gap(6)
                        .bg(bubble_bg)
                        .border(1, bubble_border)
                        .rounded_lg()
                        .children(|ui| {
                            render_message_content(
                                ui,
                                message,
                                bitmaps,
                                media_downloading,
                                &mut result,
                            );
                        });
                    ui.row()
                        .items_center()
                        .gap(6)
                        .when(is_self, |s| s.justify_end())
                        .children(|ui| {
                            if ui.button("回复").ghost().small().clicked() {
                                result.quote_requested = true;
                            }
                        });
                });
            if is_self {
                let avatar_name = if sender_name.trim().is_empty() {
                    self_user_name.trim().to_string()
                } else {
                    sender_name
                };
                let avatar_name = if avatar_name.trim().is_empty() {
                    "我".to_string()
                } else {
                    avatar_name
                };
                ui.avatar(avatar_name)
                    .size(32.0)
                    .bg(theme.accent)
                    .text_color(theme.accent_foreground);
            }
        });
    result
}

/// Clean card layout used by the 待我拍板 / 产出 view.
fn message_card(
    ui: &mut Ui<'_>,
    message: &ChatMessage,
    bitmaps: &HashMap<String, cpui::Bitmap>,
    media_downloading: &HashSet<String>,
) -> MessageCardResult {
    let theme = ui.theme();
    let is_agent = message_is_agent(message);
    let background = if is_agent {
        theme.accent.alpha(0.08)
    } else {
        theme.surface
    };
    let sender_name = if message.sender_name.trim().is_empty() {
        "未知成员".to_string()
    } else {
        message.sender_name.trim().to_string()
    };
    let mut result = MessageCardResult {
        quote_requested: false,
        attachment_fetches: Vec::new(),
        open_media: None,
        open_image: None,
        open_docs: false,
    };
    ui.column()
        .w_fill()
        .p(10)
        .gap(6)
        .bg(background)
        .border(1, theme.border)
        .rounded_md()
        .children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .gap(6)
                .children(|ui| {
                    ui.avatar(sender_name.clone()).size(24.0);
                    ui.text(&sender_name).font_semibold();
                    if is_agent {
                        ui.badge("Agent").primary();
                    }
                    if message.message_kind == "decision_needed" {
                        ui.badge("待拍板").warning();
                    } else if message.message_kind == "artifact" {
                        ui.badge("产出").success();
                    } else if message.message_kind == "handoff" {
                        ui.badge("交接");
                    }
                    if message.round > 0 {
                        ui.badge(format!("第 {} 轮", message.round));
                    }
                    ui.spacer();
                    if let Some(created) = &message.created_at {
                        ui.text(short_time(created)).text_sm().muted();
                    }
                    if ui.button("回复").ghost().small().clicked() {
                        result.quote_requested = true;
                    }
                });
            render_message_content(ui, message, bitmaps, media_downloading, &mut result);
        });
    result
}

fn upsert_message(messages: &mut Vec<ChatMessage>, message: ChatMessage) {
    if let Some(existing) = messages.iter_mut().find(|existing| existing.id == message.id) {
        *existing = message;
    } else {
        messages.push(message);
    }
}

/// Filters pending mentions to those whose `@label` is still present in `content`, deduplicated by
/// `(kind, id)`.
fn active_mentions(pending: &[ChatMention], content: &str) -> Vec<ChatMention> {
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut active = Vec::new();
    for mention in pending {
        if mention.label.is_empty() {
            continue;
        }
        if !content.contains(&format!("@{}", mention.label)) {
            continue;
        }
        if seen.insert((mention.kind.clone(), mention.id.clone())) {
            active.push(mention.clone());
        }
    }
    active
}

fn short_id(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

/// Adds newly fetched older messages to the front of the timeline, deduplicating by message id.
fn prepend_older_messages(existing: &mut Vec<ChatMessage>, older: Vec<ChatMessage>) {
    let mut seen: HashSet<String> = existing.iter().map(|message| message.id.clone()).collect();
    let mut prepended: Vec<ChatMessage> = Vec::with_capacity(older.len());
    for message in older {
        if seen.insert(message.id.clone()) {
            prepended.push(message);
        }
    }
    prepended.append(existing);
    *existing = prepended;
}

/// Returns the byte offset of the trailing `@` and the query text after it.
fn trailing_mention_query(text: &str) -> Option<(usize, &str)> {
    let at = text.rfind('@')?;
    let before_ok = text[..at].chars().next_back().is_none_or(|ch| {
        ch.is_whitespace()
            || matches!(
                ch,
                '(' | '（' | '[' | '【' | '，' | ',' | '：' | ':' | ';' | '；'
            )
    });
    if !before_ok {
        return None;
    }
    let query = &text[at + 1..];
    if query.chars().any(char::is_whitespace) {
        return None;
    }
    Some((at, query))
}

/// Replaces the trailing `@query` with `@name ` (or appends it when no mention token is present).
fn apply_mention_replacement(text: &mut String, mention_start: Option<usize>, name: &str) {
    match mention_start {
        Some(at) => text.truncate(at),
        None => {
            if !text.is_empty() && !text.chars().last().is_some_and(|ch| ch.is_whitespace()) {
                text.push(' ');
            }
        }
    }
    text.push('@');
    text.push_str(name);
    text.push(' ');
}

fn push_pending_mention(pending: &mut Vec<ChatMention>, mention: ChatMention) {
    if !pending
        .iter()
        .any(|existing| existing.kind == mention.kind && existing.id == mention.id)
    {
        pending.push(mention);
    }
}

/// Builds the grouped `@` candidates (human members first, then agent seats) for `query`.
fn filtered_mention_candidates(
    members: &[TeamMember],
    seats: &[AgentSeat],
    query: &str,
) -> Vec<MentionCandidate> {
    let needle = query.trim().to_ascii_lowercase();
    let matches = |name: &str| needle.is_empty() || name.to_ascii_lowercase().contains(&needle);
    let mut candidates = Vec::new();
    for member in members {
        let is_agent = member.is_agent
            || member
                .kind
                .as_deref()
                .is_some_and(|kind| kind.eq_ignore_ascii_case("agent"));
        if is_agent || member.user_id.trim().is_empty() {
            continue;
        }
        let label = member.name.trim();
        if label.is_empty() || !matches(label) {
            continue;
        }
        candidates.push(MentionCandidate {
            kind: MentionCandidateKind::Member,
            id: member.user_id.clone(),
            label: label.to_string(),
            online: false,
        });
    }
    for seat in seats {
        if seat.id.trim().is_empty() {
            continue;
        }
        let label = seat.display_name.trim();
        if label.is_empty() || !matches(label) {
            continue;
        }
        candidates.push(MentionCandidate {
            kind: MentionCandidateKind::AgentSeat,
            id: seat.id.clone(),
            label: label.to_string(),
            online: seat.online,
        });
    }
    candidates
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { y + 1 } else { y }, month, day)
}

fn timestamp_utc_seconds(timestamp: &str) -> Option<i64> {
    let ts = timestamp.trim();
    let bytes = ts.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't' | b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = ts.get(0..4)?.parse().ok()?;
    let month: i64 = ts.get(5..7)?.parse().ok()?;
    let day: i64 = ts.get(8..10)?.parse().ok()?;
    let hour: i64 = ts.get(11..13)?.parse().ok()?;
    let minute: i64 = ts.get(14..16)?.parse().ok()?;
    let second: i64 = ts.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut rest = &ts[19..];
    if rest.starts_with('.') || rest.starts_with(',') {
        let digits = rest[1..]
            .bytes()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        rest = &rest[1 + digits..];
    }
    let offset_seconds: i64 = if rest.is_empty() || rest.eq_ignore_ascii_case("z") {
        0
    } else {
        let sign = match rest.as_bytes().first().copied()? {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        let digits = &rest[1..];
        let (offset_hours, offset_minutes) = if digits.len() == 5 && digits.as_bytes()[2] == b':' {
            (
                digits.get(0..2)?.parse::<i64>().ok()?,
                digits.get(3..5)?.parse::<i64>().ok()?,
            )
        } else if digits.len() == 4 {
            (
                digits.get(0..2)?.parse::<i64>().ok()?,
                digits.get(2..4)?.parse::<i64>().ok()?,
            )
        } else {
            return None;
        };
        if offset_hours > 23 || offset_minutes > 59 {
            return None;
        }
        sign * (offset_hours * 3600 + offset_minutes * 60)
    };
    let days = days_from_civil(year, month, day);
    Some(days * 86400 + hour * 3600 + minute * 60 + second - offset_seconds)
}

fn format_shanghai_time(timestamp: &str) -> Option<String> {
    let utc_seconds = timestamp_utc_seconds(timestamp)?;
    let shanghai_seconds = utc_seconds + 8 * 3600;
    let day_number = shanghai_seconds.div_euclid(86400);
    let second_of_day = shanghai_seconds.rem_euclid(86400);
    let (_, out_month, out_day) = civil_from_days(day_number);
    let out_hour = second_of_day / 3600;
    let out_minute = (second_of_day % 3600) / 60;
    Some(format!(
        "{out_month:02}-{out_day:02} {out_hour:02}:{out_minute:02}"
    ))
}

/// Whether a centered timestamp/date header belongs above `current` in the chat timeline.
fn should_show_timestamp_header(previous: Option<&ChatMessage>, current: &ChatMessage) -> bool {
    let Some(current_ts) = current
        .created_at
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    else {
        return false;
    };
    let Some(previous) = previous else {
        return true;
    };
    let Some(previous_ts) = previous
        .created_at
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    else {
        return true;
    };
    match (
        timestamp_utc_seconds(previous_ts),
        timestamp_utc_seconds(current_ts),
    ) {
        (Some(previous_seconds), Some(current_seconds)) => {
            const GROUP_GAP_SECONDS: i64 = 5 * 60;
            let previous_day = (previous_seconds + 8 * 3600).div_euclid(86400);
            let current_day = (current_seconds + 8 * 3600).div_euclid(86400);
            previous_day != current_day
                || current_seconds < previous_seconds
                || current_seconds - previous_seconds >= GROUP_GAP_SECONDS
        }
        _ => true,
    }
}

/// Formats an ISO-8601/RFC3339 timestamp in Asia/Shanghai (UTC+8) as `MM-DD HH:MM`.
fn short_time(timestamp: &str) -> String {
    format_shanghai_time(timestamp).unwrap_or_else(|| timestamp.to_string())
}

enum DocListRow {
    Folder { name: String, depth: usize },
    Document(ProjectDocument),
}

fn build_doc_list_rows(
    folders: &[ProjectFolder],
    documents: &[ProjectDocument],
    query: &str,
) -> Vec<DocListRow> {
    let needle = query.trim().to_ascii_lowercase();
    let matches = |doc: &ProjectDocument| {
        if needle.is_empty() {
            return true;
        }
        doc_title(doc).to_ascii_lowercase().contains(&needle)
            || doc.file_name.to_ascii_lowercase().contains(&needle)
    };
    if !needle.is_empty() {
        return documents
            .iter()
            .filter(|doc| matches(doc))
            .cloned()
            .map(DocListRow::Document)
            .collect();
    }
    let mut rows = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for folder in folders {
        if folder.id.trim().is_empty() && folder.name.trim().is_empty() {
            continue;
        }
        let depth = folder_depth(folder, folders).min(6);
        rows.push(DocListRow::Folder {
            name: folder.name.clone(),
            depth,
        });
        for doc in documents {
            let parent_is_folder = doc.parent_type.is_empty() || doc.parent_type == "folder";
            if parent_is_folder
                && doc.parent_id == folder.id
                && seen.insert(doc.id.clone())
            {
                rows.push(DocListRow::Document(doc.clone()));
            }
        }
    }
    for doc in documents {
        if seen.insert(doc.id.clone()) {
            rows.push(DocListRow::Document(doc.clone()));
        }
    }
    rows
}

fn folder_depth(folder: &ProjectFolder, folders: &[ProjectFolder]) -> usize {
    let mut depth = 0;
    let mut current = folder;
    let mut visited: HashSet<&str> = HashSet::new();
    visited.insert(current.id.as_str());
    while depth < 8 {
        let parent_id = current.parent_id.as_str();
        if parent_id.trim().is_empty() || parent_id == current.id.as_str() {
            break;
        }
        let Some(parent) = folders.iter().find(|candidate| candidate.id == parent_id) else {
            break;
        };
        if !visited.insert(parent.id.as_str()) {
            break;
        }
        depth += 1;
        current = parent;
    }
    depth
}

fn doc_title(doc: &ProjectDocument) -> String {
    if !doc.title.trim().is_empty() {
        doc.title.trim().to_string()
    } else if !doc.file_name.trim().is_empty() {
        doc.file_name.trim().to_string()
    } else {
        "未命名文档".to_string()
    }
}

fn document_display_name(doc: &ProjectDocument) -> String {
    if !doc.file_name.trim().is_empty() {
        doc.file_name.trim().to_string()
    } else {
        doc_title(doc)
    }
}

fn document_preview_kind(doc: &ProjectDocument) -> PreviewKind {
    if doc.kind.as_deref() == Some("file") {
        let name = document_display_name(doc);
        let path = Path::new(&name);
        if preview::is_markdown_path(path) || preview::is_svg_path(path) {
            PreviewKind::Markdown
        } else {
            PreviewKind::Code
        }
    } else {
        PreviewKind::Markdown
    }
}

fn decode_document_image(doc: &ProjectDocument, bytes: &[u8]) -> Option<cpui::Bitmap> {
    let name = document_display_name(doc);
    let path = Path::new(&name);
    let is_svg = doc.mime_type.to_ascii_lowercase().contains("svg")
        || preview::is_svg_path(path);
    if is_svg {
        let text = String::from_utf8_lossy(bytes);
        return preview::decode_svg_bitmap(&text).ok();
    }
    let mime = doc.mime_type.to_ascii_lowercase();
    if mime.starts_with("image/") || preview::is_image_path(path) {
        return preview::decode_image_bitmap(bytes).ok();
    }
    None
}

fn render_doc_preview(
    ui: &mut Ui<'_>,
    kind: PreviewKind,
    engine: &PreviewEngine,
    code_doc: Option<&preview::CodeDoc>,
) {
    match kind {
        PreviewKind::Code => {
            if let Some(code) = code_doc {
                let height = preview::code_doc_height(code);
                ui.scroll().w_fill().h_fill().children(|ui| {
                    ui.canvas(Sizing::FILL, height).paint(|p| {
                        preview::paint_code(p, code, (10.0, 10.0));
                    });
                });
            } else {
                ui.text("暂无内容").muted();
            }
        }
        PreviewKind::Image => {}
        PreviewKind::Markdown => {
            if let Some(error) = engine.render_error() {
                ui.alert(error).danger();
            }
            let height = engine.total_height() + 32.0;
            ui.scroll().w_fill().h_fill().children(|ui| {
                ui.canvas(Sizing::FILL, height).paint(|p| {
                    engine.paint(p, (14.0, 14.0));
                });
            });
        }
    }
}

fn parse_cli_preset(value: &str) -> CliPreset {
    match value.trim().to_ascii_lowercase().as_str() {
        "codex" => CliPreset::Codex,
        "custom" => CliPreset::Custom,
        _ => CliPreset::ClaudeCode,
    }
}

fn user_initials(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return "G".to_string();
    }
    let mut chars = trimmed.chars();
    let first = chars.next().unwrap_or('G');
    if first.is_ascii_alphanumeric() {
        let rest = trimmed
            .split_whitespace()
            .nth(1)
            .and_then(|part| part.chars().next());
        match rest {
            Some(second) => format!(
                "{}{}",
                first.to_ascii_uppercase(),
                second.to_ascii_uppercase()
            ),
            None => first.to_ascii_uppercase().to_string(),
        }
    } else {
        let second = chars.next();
        match second {
            Some(second) => format!("{first}{second}"),
            None => first.to_string(),
        }
    }
}

fn copy_text_to_clipboard(text: &str) -> Result<(), String> {
    let mut clipboard =
        arboard::Clipboard::new().map_err(|error| format!("无法访问剪贴板：{error}"))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|error| format!("写入剪贴板失败：{error}"))
}

fn decode_png_rgba(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().ok()?;
    let buffer_size = reader.output_buffer_size()?;
    let mut buffer = vec![0_u8; buffer_size];
    let info = reader.next_frame(&mut buffer).ok()?;
    let width = info.width;
    let height = info.height;
    let pixels = (width as usize).checked_mul(height as usize)?;
    let data = &buffer[..info.buffer_size()];
    let mut rgba = Vec::with_capacity(pixels.checked_mul(4)?);
    match info.color_type {
        png::ColorType::Rgba => {
            if data.len() < pixels * 4 {
                return None;
            }
            rgba.extend_from_slice(&data[..pixels * 4]);
        }
        png::ColorType::Rgb => {
            if data.len() < pixels * 3 {
                return None;
            }
            for pixel in data[..pixels * 3].chunks_exact(3) {
                rgba.extend_from_slice(pixel);
                rgba.push(255);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            if data.len() < pixels * 2 {
                return None;
            }
            for pixel in data[..pixels * 2].chunks_exact(2) {
                rgba.extend_from_slice(&[pixel[0], pixel[0], pixel[0], pixel[1]]);
            }
        }
        png::ColorType::Grayscale => {
            if data.len() < pixels {
                return None;
            }
            for &value in &data[..pixels] {
                rgba.extend_from_slice(&[value, value, value, 255]);
            }
        }
        png::ColorType::Indexed => return None,
    }
    Some((width, height, rgba))
}

fn load_logo_bitmap() -> cpui::Bitmap {
    if let Some((width, height, rgba)) = decode_png_rgba(LOGO_PNG) {
        if let Some(bitmap) = cpui::Bitmap::from_rgba(width, height, rgba) {
            return bitmap;
        }
    }
    let fallback = [0x25_u8, 0x63, 0xeb, 0xff].repeat(4);
    cpui::Bitmap::from_rgba(2, 2, fallback)
        .unwrap_or_else(|| cpui::Bitmap::from_rgba(1, 1, vec![0, 0, 0, 255]).expect("1x1"))
}

impl Drop for GTeamApp {
    fn drop(&mut self) {
        self.media_cache.cleanup();
    }
}

impl App for GTeamApp {
    fn ui(&mut self, ui: &mut Ui<'_>) {
        if self.waker.is_none() {
            self.waker = Some(ui.waker());
        }
        ui.set_appearance(if self.dark {
            Appearance::Dark
        } else {
            Appearance::Light
        });
        self.pump_events();
        self.pump_native_io();
        if !self.startup_restore_done {
            self.startup_restore_done = true;
            if self.screen == Screen::Login {
                self.startup_restore();
            }
        }

        if ui.window() == Window::named("project-docs") {
            self.docs_window_ui(ui);
            return;
        }
        match self.screen {
            Screen::Login => self.login_ui(ui),
            Screen::Workspace => self.workspace_ui(ui),
        }
    }

    fn update(&mut self, app: &mut AppControl<'_>) {
        if self.pending_open_docs_window {
            self.pending_open_docs_window = false;
            let window = Window::named("project-docs");
            if app.windows().contains(&window) {
                app.focus_window(window);
            } else {
                let options = Options::new("GTeam · 项目文档")
                    .size(1040.0, 720.0)
                    .icon(self.logo.clone());
                app.open_window(window, options);
            }
        }
    }
}

fn main() -> Result<(), cpui::Error> {
    let logo = load_logo_bitmap();
    let options = Options::new("GTeam")
        .size(1180.0, 780.0)
        .min_size(920.0, 620.0)
        .icon(logo);
    cpui::run(options, GTeamApp::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_helpers_handle_unicode_and_short_values() {
        assert_eq!(short_id("1234567890abcdef"), "12345678");
        assert_eq!(short_id("短"), "短");
        assert_eq!(short_time("short"), "short");
    }

    #[test]
    fn short_time_converts_utc_to_shanghai_with_rollover() {
        assert_eq!(short_time("2026-12-23T09:30:00.000Z"), "12-23 17:30");
        assert_eq!(short_time("2026-12-23T18:30:00Z"), "12-24 02:30");
        // Explicit offsets: +00:00 matches Z, +08:00 is already Shanghai local time.
        assert_eq!(short_time("2026-12-23T18:30:00+00:00"), "12-24 02:30");
        assert_eq!(short_time("2026-12-23T18:30:00+08:00"), "12-23 18:30");
        // Cross month and year boundaries.
        assert_eq!(short_time("2026-12-31T20:00:00Z"), "01-01 04:00");
        assert_eq!(short_time("2026-11-30T18:00:00Z"), "12-01 02:00");
        // Negative offset input is normalized back to UTC then +8.
        assert_eq!(short_time("2026-12-23T10:00:00-05:00"), "12-23 23:00");
        // Unparseable input is preserved verbatim.
        assert_eq!(short_time("short"), "short");
    }

    #[test]
    fn active_mentions_filters_and_deduplicates() {
        let pending = vec![
            ChatMention::agent_seat("seat-1", "Ada"),
            ChatMention::agent_seat("seat-2", "Bob"),
            ChatMention::agent_seat("seat-1", "Ada"),
            ChatMention::agent_seat("seat-3", "Ada"),
        ];
        let mentions = active_mentions(&pending, "@Ada 请看下这个 PR");
        assert_eq!(mentions.len(), 2);
        assert_eq!(mentions[0].id, "seat-1");
        assert_eq!(mentions[0].label, "Ada");
        assert_eq!(mentions[0].kind, "agent_seat");
        assert_eq!(mentions[1].id, "seat-3");

        // Removed @mention text is not sent.
        assert!(active_mentions(&pending, "没有提及任何人").is_empty());
        assert_eq!(
            active_mentions(&pending, "@Bob hi")
                .into_iter()
                .map(|mention| mention.id)
                .collect::<Vec<_>>(),
            vec!["seat-2".to_string()]
        );
    }

    #[test]
    fn sample_markdown_contains_required_features() {
        assert!(SAMPLE_MARKDOWN.contains("## 数学公式"));
        assert!(SAMPLE_MARKDOWN.contains("$E=mc^2$"));
        assert!(SAMPLE_MARKDOWN.contains("```mermaid"));
        assert!(SAMPLE_MARKDOWN.contains("```rust"));
        let outline = preview::parse_outline(SAMPLE_MARKDOWN);
        assert!(outline.iter().any(|entry| entry.title == "数学公式"));
    }

    #[test]
    fn human_size_formats_kb_and_mb() {
        assert_eq!(format_human_size(0), "0 B");
        assert_eq!(format_human_size(1024), "1.0 KB");
        assert_eq!(format_human_size(1536), "1.5 KB");
        assert_eq!(format_human_size(25 * 1024 * 1024), "25.0 MB");
    }

    #[test]
    fn attachment_kind_uses_media_kind_mime_and_extension() {
        let declared = ChatAttachment {
            media_kind: "audio".into(),
            filename: "voice.bin".into(),
            ..ChatAttachment::default()
        };
        assert_eq!(attachment_media_kind(&declared), Some(MediaKind::Audio));

        let by_mime = ChatAttachment {
            mime_type: "video/mp4".into(),
            filename: "clip".into(),
            ..ChatAttachment::default()
        };
        assert_eq!(attachment_media_kind(&by_mime), Some(MediaKind::Video));

        let by_ext = ChatAttachment {
            filename: "shot.png".into(),
            ..ChatAttachment::default()
        };
        assert_eq!(attachment_media_kind(&by_ext), Some(MediaKind::Image));

        assert_eq!(attachment_media_kind(&ChatAttachment::default()), None);
    }

    #[test]
    fn decision_filter_matches_message_kinds() {
        let decision = ChatMessage {
            message_kind: "decision_needed".into(),
            ..ChatMessage::default()
        };
        let artifact = ChatMessage {
            message_kind: "artifact".into(),
            ..ChatMessage::default()
        };
        let chat = ChatMessage {
            message_kind: "chat".into(),
            ..ChatMessage::default()
        };
        assert!(DecisionFilter::Decisions.matches(&decision));
        assert!(!DecisionFilter::Decisions.matches(&artifact));
        assert!(DecisionFilter::Artifacts.matches(&artifact));
        assert!(!DecisionFilter::Artifacts.matches(&chat));
    }
    #[test]
    fn embedded_logo_png_decodes_to_bitmap() {
        let bitmap = load_logo_bitmap();
        assert_eq!(bitmap.size(), (128, 128));
        assert_eq!(bitmap.rgba().len(), 128 * 128 * 4);
    }

    #[test]
    fn doc_list_rows_build_hierarchy_and_search_flat() {
        let folders = vec![
            ProjectFolder {
                id: "f1".into(),
                project_id: "p1".into(),
                name: "设计".into(),
                ..ProjectFolder::default()
            },
            ProjectFolder {
                id: "f2".into(),
                project_id: "p1".into(),
                name: "子目录".into(),
                parent_type: "folder".into(),
                parent_id: "f1".into(),
                ..ProjectFolder::default()
            },
        ];
        let documents = vec![
            ProjectDocument {
                id: "d1".into(),
                project_id: "p1".into(),
                title: "架构".into(),
                parent_type: "folder".into(),
                parent_id: "f1".into(),
                ..ProjectDocument::default()
            },
            ProjectDocument {
                id: "d2".into(),
                project_id: "p1".into(),
                title: "发布说明".into(),
                ..ProjectDocument::default()
            },
        ];
        let rows = build_doc_list_rows(&folders, &documents, "");
        let folder_depths: Vec<usize> = rows
            .iter()
            .filter_map(|row| match row {
                DocListRow::Folder { depth, .. } => Some(*depth),
                _ => None,
            })
            .collect();
        assert_eq!(folder_depths, vec![0, 1]);
        assert_eq!(
            rows.iter()
                .filter(|row| matches!(row, DocListRow::Document(_)))
                .count(),
            2
        );
        let filtered = build_doc_list_rows(&folders, &documents, "发布");
        assert_eq!(filtered.len(), 1);
        assert!(matches!(&filtered[0], DocListRow::Document(doc) if doc.id == "d2"));
    }

    #[test]
    fn trailing_mention_query_and_replacement_handle_unicode() {
        assert_eq!(trailing_mention_query("hi @ada"), Some((3, "ada")));
        assert_eq!(trailing_mention_query("你好 @小明"), Some((7, "小明")));
        assert_eq!(trailing_mention_query("@"), Some((0, "")));
        assert_eq!(trailing_mention_query("email a@b.com"), None);
        assert_eq!(trailing_mention_query("@ada hello"), None);
        assert_eq!(trailing_mention_query("no mention"), None);

        let mut text = String::from("hi @ad");
        apply_mention_replacement(&mut text, Some(3), "Ada");
        assert_eq!(text, "hi @Ada ");

        let mut unicode = String::from("你好 @小");
        apply_mention_replacement(&mut unicode, Some(7), "小明");
        assert_eq!(unicode, "你好 @小明 ");

        let mut appended = String::from("hi");
        apply_mention_replacement(&mut appended, None, "Bob");
        assert_eq!(appended, "hi @Bob ");
    }

    #[test]
    fn mention_candidates_group_members_then_seats_and_filter_live() {
        let members = vec![
            TeamMember {
                user_id: "u1".into(),
                name: "Alice".into(),
                ..TeamMember::default()
            },
            TeamMember {
                user_id: "u2".into(),
                name: "Agent Bob".into(),
                is_agent: true,
                ..TeamMember::default()
            },
        ];
        let seats = vec![
            AgentSeat {
                id: "s1".into(),
                display_name: "Builder".into(),
                online: true,
                ..AgentSeat::default()
            },
            AgentSeat {
                id: "s2".into(),
                display_name: "Reviewer".into(),
                online: false,
                ..AgentSeat::default()
            },
        ];
        let all = filtered_mention_candidates(&members, &seats, "");
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].kind, MentionCandidateKind::Member);
        assert_eq!(all[0].label, "Alice");
        assert_eq!(all[1].kind, MentionCandidateKind::AgentSeat);
        assert!(all[1].online);
        assert!(!all[2].online);

        let upper = filtered_mention_candidates(&members, &seats, "ALI");
        assert_eq!(upper.len(), 1);
        assert_eq!(upper[0].id, "u1");
        assert_eq!(upper[0].to_mention().kind, "user");

        let agent_only = filtered_mention_candidates(&members, &seats, "bob");
        assert!(agent_only.is_empty(), "agent team members must be excluded");

        let seat_match = filtered_mention_candidates(&members, &seats, "build");
        assert_eq!(seat_match.len(), 1);
        assert_eq!(seat_match[0].to_mention().kind, "agent_seat");

        let mut pending = Vec::new();
        push_pending_mention(&mut pending, ChatMention::agent_seat("s1", "Builder"));
        push_pending_mention(&mut pending, ChatMention::agent_seat("s1", "Builder"));
        push_pending_mention(&mut pending, ChatMention::user("u1", "Alice"));
        assert_eq!(pending.len(), 2);
    }

    #[test]
    fn prepend_older_messages_deduplicates_by_id() {
        let existing = vec![
            ChatMessage {
                id: "m2".into(),
                ..ChatMessage::default()
            },
            ChatMessage {
                id: "m3".into(),
                ..ChatMessage::default()
            },
        ];
        let older = vec![
            ChatMessage {
                id: "m1".into(),
                ..ChatMessage::default()
            },
            ChatMessage {
                id: "m1".into(),
                ..ChatMessage::default()
            },
            ChatMessage {
                id: "m2".into(),
                ..ChatMessage::default()
            },
        ];
        let mut timeline = existing;
        prepend_older_messages(&mut timeline, older);
        let ids: Vec<&str> = timeline.iter().map(|message| message.id.as_str()).collect();
        assert_eq!(ids, vec!["m1", "m2", "m3"]);
    }

    #[test]
    fn timestamp_headers_group_by_gap_and_shanghai_day() {
        let first = ChatMessage {
            created_at: Some("2026-12-23T09:00:00Z".into()),
            ..ChatMessage::default()
        };
        let same_group = ChatMessage {
            created_at: Some("2026-12-23T09:03:00Z".into()),
            ..ChatMessage::default()
        };
        let next_group = ChatMessage {
            created_at: Some("2026-12-23T09:09:00Z".into()),
            ..ChatMessage::default()
        };
        let next_day = ChatMessage {
            created_at: Some("2026-12-23T16:00:00Z".into()),
            ..ChatMessage::default()
        };
        let no_time = ChatMessage::default();
        assert!(should_show_timestamp_header(None, &first));
        assert!(!should_show_timestamp_header(Some(&first), &same_group));
        assert!(should_show_timestamp_header(Some(&same_group), &next_group));
        assert!(should_show_timestamp_header(Some(&next_group), &next_day));
        assert!(!should_show_timestamp_header(Some(&first), &no_time));
        // UTC+8 day rollover counts as a new group even within five minutes.
        let before_midnight = ChatMessage {
            created_at: Some("2026-12-23T15:58:00Z".into()),
            ..ChatMessage::default()
        };
        let after_midnight = ChatMessage {
            created_at: Some("2026-12-23T16:00:00Z".into()),
            ..ChatMessage::default()
        };
        assert!(should_show_timestamp_header(
            Some(&before_midnight),
            &after_midnight
        ));
    }

    #[test]
    fn draft_survives_send_failure_and_clears_on_sent() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.selected_project = Some("p1".into());
        app.user_id = "u1".into();
        app.message_input = "草稿内容".into();
        app.pending_mentions
            .push(ChatMention::agent_seat("s1", "Builder"));
        app.reply_to_message = Some(ChatMessage {
            id: "m0".into(),
            ..ChatMessage::default()
        });
        app.pending_attachments.push(PendingAttachment {
            local_id: 1,
            attachment_id: Some("att-1".into()),
            filename: "shot.png".into(),
            is_image: true,
            uploading: false,
            error: None,
            bitmap: None,
        });

        app.send_chat_message();
        assert!(app.sending_message);
        assert_eq!(app.message_input, "草稿内容");
        assert_eq!(app.pending_mentions.len(), 1);
        assert_eq!(app.pending_attachments.len(), 1);
        assert!(app.reply_to_message.is_some());

        app.handle_event(ClientEvent::MessageSendFailed {
            project_id: "p1".into(),
            error: "网络中断".into(),
        });
        assert!(!app.sending_message);
        assert_eq!(app.send_error.as_deref(), Some("网络中断"));
        assert_eq!(app.message_input, "草稿内容");
        assert_eq!(app.pending_mentions.len(), 1);
        assert_eq!(app.pending_attachments.len(), 1);
        assert!(app.reply_to_message.is_some());

        app.send_chat_message();
        assert!(app.sending_message);
        app.handle_event(ClientEvent::MessageSent {
            project_id: "p1".into(),
            message: ChatMessage {
                id: "m1".into(),
                project_id: "p1".into(),
                content: "草稿内容".into(),
                ..ChatMessage::default()
            },
        });
        assert!(!app.sending_message);
        assert!(app.send_error.is_none());
        assert!(app.message_input.is_empty());
        assert!(app.pending_mentions.is_empty());
        assert!(app.pending_attachments.is_empty());
        assert!(app.reply_to_message.is_none());
        assert_eq!(app.chat_messages.len(), 1);
    }

    #[test]
    fn self_and_agent_message_classification() {
        let mine = ChatMessage {
            sender_user_id: Some("u1".into()),
            ..ChatMessage::default()
        };
        let other = ChatMessage {
            sender_user_id: Some("u2".into()),
            ..ChatMessage::default()
        };
        assert!(is_self_message(&mine, "u1"));
        assert!(!is_self_message(&mine, ""));
        assert!(!is_self_message(&mine, "u2"));
        assert!(!is_self_message(&other, "u1"));
        let runner = ChatMessage {
            sender_type: "runner".into(),
            ..ChatMessage::default()
        };
        assert!(message_is_agent(&runner));
        let seat = ChatMessage {
            sender_agent_seat_id: Some("s1".into()),
            ..ChatMessage::default()
        };
        assert!(message_is_agent(&seat));
        assert!(!message_is_agent(&mine));
        assert_eq!(
            extract_document_reference_title("> 【文档引用】《架构设计》\n> 正文"),
            Some("架构设计".to_string())
        );
    }

}
