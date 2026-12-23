//! GTeam v0.6 CPUI Native Client — Phase 1 PoC.

mod cli_adapter;
mod client;
mod native_io;
mod onboarding;
mod preview;
mod protocol;
mod runner_engine;
mod runner_sandbox;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, Sender, channel};

use cpui::{App, Appearance, IconName, Options, Sizing, Ui, Waker};

use crate::cli_adapter::{CliAdapterConfig, CliPreset, RunnerMode};
use crate::client::{ClientCommand, ClientEvent, ClientHandle, WsStatus};
use crate::native_io::{MediaKind, MediaTempCache, NativeIoEvent};
use crate::onboarding::{OnboardingState, OnboardingStep};
use crate::preview::{PreviewEngine, PreviewPalette};
use crate::protocol::{AgentSeat, ChatAttachment, ChatMention, ChatMessage, Project, RunnerTask};

const SAMPLE_MARKDOWN: &str = r#"# GTeam v0.6 CPUI 预览演示

这是内置的 Markdown 示例文档，用来快速验证 **Winc 解析 + 排版 + CPUI 绘制** 链路。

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
    println!("GTeam CPUI PoC: {answer}");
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

- [x] 接入 CPUI 原生窗口
- [x] 集成 Winc Markdown 排版
- [ ] 后续接入更多 Winc 编辑能力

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
    Preview,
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
enum PreviewMode {
    Split,
    PreviewOnly,
    EditOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PreviewKind {
    Markdown,
    Code,
    Image,
}

struct GTeamApp {
    dark: bool,
    waker: Option<Waker>,
    client: Option<ClientHandle>,
    screen: Screen,
    offline: bool,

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
    attachment_path_input: String,
    uploading_attachments: usize,
    uploading_filenames: VecDeque<String>,
    pending_attachments: Vec<String>,
    attachment_names: HashMap<String, String>,
    attachment_bitmaps: HashMap<String, cpui::Bitmap>,
    attachment_requests: HashSet<String>,
    media_downloading: HashSet<String>,
    media_cache: MediaTempCache,

    // Native I/O (file pickers / clipboard / media temp open events).
    native_tx: Sender<NativeIoEvent>,
    native_rx: Receiver<NativeIoEvent>,

    // Onboarding wizard state.
    onboarding: OnboardingState,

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

    // Winc preview + editor.
    preview_engine: PreviewEngine,
    preview_source: String,
    preview_source_label: String,
    preview_kind: PreviewKind,
    preview_mode: PreviewMode,
    preview_file_path: String,
    preview_status: Option<String>,
    preview_bitmap: Option<cpui::Bitmap>,
    preview_code: Option<preview::CodeDoc>,
    preview_scroll_to: Option<f32>,

    status_message: Option<String>,
}

impl GTeamApp {
    fn new() -> Self {
        let (native_tx, native_rx) = channel();
        Self {
            dark: false,
            waker: None,
            client: None,
            screen: Screen::Login,
            offline: false,
            server_url: "http://localhost:3000".to_string(),
            email: String::new(),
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
            attachment_path_input: String::new(),
            uploading_attachments: 0,
            uploading_filenames: VecDeque::new(),
            pending_attachments: Vec::new(),
            attachment_names: HashMap::new(),
            attachment_bitmaps: HashMap::new(),
            attachment_requests: HashSet::new(),
            media_downloading: HashSet::new(),
            media_cache: MediaTempCache::new(),
            native_tx,
            native_rx,
            onboarding: OnboardingState::load(),
            runner_mode: RunnerMode::BuiltinReadonly,
            cli_preset: CliPreset::ClaudeCode,
            cli_adapter_name: "claude-code".to_string(),
            cli_program: "claude".to_string(),
            cli_args_input: "-p".to_string(),
            repo_root_input: String::new(),
            repo_enabled: false,
            repo_bound: false,
            preview_engine: PreviewEngine::new(),
            preview_source: SAMPLE_MARKDOWN.to_string(),
            preview_source_label: "内置示例文档".to_string(),
            preview_kind: PreviewKind::Markdown,
            preview_mode: PreviewMode::Split,
            preview_file_path: String::new(),
            preview_status: None,
            preview_bitmap: None,
            preview_code: None,
            preview_scroll_to: None,
            status_message: None,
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
    /// waking the CPUI window so the result is rendered promptly.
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
            NativeIoEvent::RepoFolderPicked(path) => {
                self.repo_root_input = path.to_string_lossy().to_string();
                self.repo_enabled = true;
                self.status_message =
                    Some("已选择本地仓库目录，请点击「应用绑定」或「绑定并上线」".into());
            }
            NativeIoEvent::PreviewFilePicked(path) => {
                self.preview_file_path = path.to_string_lossy().to_string();
                self.load_preview_path(&path, Some(format!("本地文件：{}", path.display())));
                self.active_tab = WorkspaceTab::Preview;
            }
            NativeIoEvent::ClipboardImageReady {
                filename,
                mime_type,
                bytes,
            } => {
                self.start_upload_bytes(filename, mime_type, bytes);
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
                token: _,
                server_url,
            } => {
                self.login_loading = false;
                self.login_error = None;
                self.screen = Screen::Workspace;
                self.offline = false;
                self.user_id = user.id.clone();
                self.user_name = if user.name.trim().is_empty() {
                    user.email
                } else {
                    user.name
                };
                self.server_url = server_url;
                self.status_message = Some("登录成功，正在加载项目组…".into());
                self.send_cmd(ClientCommand::FetchProjects);
            }
            ClientEvent::LoginFailed(error) => {
                self.login_loading = false;
                self.login_error = Some(error);
            }
            ClientEvent::ProjectsLoaded(projects) => {
                self.projects = projects;
                let keep_current = self
                    .selected_project
                    .as_ref()
                    .is_some_and(|id| self.projects.iter().any(|p| &p.id == id));
                if !keep_current {
                    if let Some(first) = self.projects.first() {
                        let id = first.id.clone();
                        self.select_project(id);
                    } else {
                        self.selected_project = None;
                        self.chat_messages.clear();
                        self.decision_messages.clear();
                        self.seats.clear();
                    }
                }
            }
            ClientEvent::MessagesLoaded {
                project_id,
                filter,
                messages,
                has_more: _,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    if filter == "all" {
                        self.chat_messages = messages;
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
                self.uploading_attachments = self.uploading_attachments.saturating_sub(1);
                let uploaded_name = self.uploading_filenames.pop_front();
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    for id in attachment_ids {
                        if let Some(name) = uploaded_name.as_ref() {
                            self.attachment_names.insert(id.clone(), name.clone());
                        }
                        if !self.pending_attachments.contains(&id) {
                            self.pending_attachments.push(id);
                        }
                    }
                    self.attachment_path_input.clear();
                    self.status_message = Some("附件已上传，发送消息时将一并提交".into());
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
            ClientEvent::WsStatus(status) => {
                self.ws_status = status;
            }
            ClientEvent::Error(message) => {
                if self.uploading_attachments > 0 {
                    self.uploading_attachments -= 1;
                    self.uploading_filenames.pop_front();
                }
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
        self.chat_messages.clear();
        self.decision_messages.clear();
        self.seats.clear();
        self.pending_mentions.clear();
        self.reply_to_message = None;
        self.pending_attachments.clear();
        self.attachment_names.clear();
        self.attachment_bitmaps.clear();
        self.attachment_requests.clear();
        self.media_downloading.clear();
        self.media_cache.cleanup();
        self.uploading_attachments = 0;
        self.uploading_filenames.clear();
        self.attachment_path_input.clear();
        self.repo_root_input.clear();
        self.repo_enabled = false;
        self.repo_bound = false;
        let filter = match self.active_tab {
            WorkspaceTab::Decisions => self.decision_filter.query(),
            _ => "all",
        };
        self.send_cmd(ClientCommand::FetchMessages {
            project_id: project_id.clone(),
            filter: filter.to_string(),
        });
        self.send_cmd(ClientCommand::FetchAgentSeats { project_id });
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
        if !self.offline && self.selected_project.is_some() {
            match tab {
                WorkspaceTab::Chat => self.refresh_messages("all"),
                WorkspaceTab::Decisions => {
                    let query = self.decision_filter.query();
                    self.refresh_messages(query);
                }
                WorkspaceTab::Preview => {}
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
        self.login_error = None;
        self.send_cmd(ClientCommand::Login {
            server_url: server,
            email,
            password: self.password.clone(),
        });
    }

    fn enter_offline_demo(&mut self) {
        self.offline = true;
        self.screen = Screen::Workspace;
        self.active_tab = WorkspaceTab::Preview;
        self.load_sample_markdown();
        self.status_message = Some("离线预览演示：无需服务器即可测试 Winc 预览与编辑".into());
    }

    fn logout(&mut self) {
        if let Some(client) = self.client.take() {
            let _ = client.commands.send(ClientCommand::Shutdown);
        }
        self.screen = Screen::Login;
        self.offline = false;
        self.projects.clear();
        self.selected_project = None;
        self.chat_messages.clear();
        self.decision_messages.clear();
        self.seats.clear();
        self.tasks.clear();
        self.pending_mentions.clear();
        self.reply_to_message = None;
        self.pending_attachments.clear();
        self.attachment_names.clear();
        self.uploading_attachments = 0;
        self.uploading_filenames.clear();
        self.media_downloading.clear();
        self.media_cache.cleanup();
        self.attachment_bitmaps.clear();
        self.attachment_requests.clear();
        self.password.clear();
        self.login_error = None;
        self.login_loading = false;
        self.ws_status = WsStatus::Disconnected;
        self.status_message = None;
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
            return;
        };
        let path = self.repo_root_input.trim().to_string();
        let repo_root = if self.repo_enabled && !path.is_empty() {
            Some(path)
        } else {
            None
        };
        if self.repo_enabled && repo_root.is_none() {
            self.status_message = Some("请填写本地仓库的绝对路径".into());
            return;
        }
        if repo_root.is_none() {
            self.repo_bound = false;
        }
        self.send_cmd(ClientCommand::SetRepoBinding {
            project_id,
            repo_root,
        });
    }

    fn has_enabled_own_seat(&self) -> bool {
        !self.user_id.is_empty()
            && self
                .seats
                .iter()
                .any(|seat| seat.owner_user_id == self.user_id && seat.enabled)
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

    fn upload_attachment(&mut self) {
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        let path_str = self.attachment_path_input.trim().to_string();
        if path_str.is_empty() {
            self.status_message = Some("请输入附件文件路径".into());
            return;
        }
        match client::validate_attachment_path(Path::new(&path_str)) {
            Ok((filename, _mime, _size)) => {
                self.uploading_attachments += 1;
                self.uploading_filenames.push_back(filename.clone());
                self.send_cmd(ClientCommand::UploadAttachment {
                    project_id,
                    file_path: path_str,
                });
                self.status_message = Some(format!("正在上传附件：{filename}"));
            }
            Err(error) => {
                self.status_message = Some(format!("附件校验失败：{error}"));
            }
        }
    }

    fn start_upload_bytes(&mut self, filename: String, mime_type: String, bytes: Vec<u8>) {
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
        self.uploading_attachments += 1;
        self.uploading_filenames.push_back(filename.clone());
        self.send_cmd(ClientCommand::UploadAttachmentBytes {
            project_id,
            filename: filename.clone(),
            mime_type: spec.mime_type.to_string(),
            bytes,
        });
        self.status_message = Some(format!("正在上传附件：{filename}"));
    }

    fn start_upload_from_path(&mut self, path: &Path) {
        if self.selected_project.is_none() {
            self.status_message = Some("请先选择项目组再上传附件".into());
            return;
        }
        let (filename, mime, _size) = match client::validate_attachment_path(path) {
            Ok(validated) => validated,
            Err(error) => {
                self.status_message = Some(format!("附件校验失败：{error}"));
                return;
            }
        };
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) => {
                self.status_message = Some(format!("读取附件失败：{error}"));
                return;
            }
        };
        self.start_upload_bytes(filename, mime.to_string(), bytes);
    }

    fn effective_repo_root(&self) -> Option<PathBuf> {
        if !self.repo_bound {
            return None;
        }
        let trimmed = self.repo_root_input.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(PathBuf::from(trimmed))
        }
    }

    fn onboarding_sync(&mut self) {
        let has_project = self.selected_project.is_some() && !self.projects.is_empty();
        let has_repo = self.repo_bound;
        let has_seat = self.has_enabled_own_seat();
        self.onboarding
            .sync_with_status(has_project, has_repo, has_seat, self.offline);
    }

    fn send_chat_message(&mut self) {
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        if self.uploading_attachments > 0 {
            self.status_message = Some("附件仍在上传中，请稍候再发送".into());
            return;
        }
        let content = self.message_input.trim().to_string();
        if content.is_empty() && self.pending_attachments.is_empty() {
            return;
        }
        let mentions = active_mentions(&self.pending_mentions, &content);
        let attachment_ids = self.pending_attachments.clone();
        let reply_to_message_id = self.reply_to_message.as_ref().map(|message| message.id.clone());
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
        self.message_input.clear();
        self.pending_mentions.clear();
        self.pending_attachments.clear();
        self.reply_to_message = None;
    }

    fn load_sample_markdown(&mut self) {
        self.preview_source = SAMPLE_MARKDOWN.to_string();
        self.preview_source_label = "内置示例文档".to_string();
        self.preview_kind = PreviewKind::Markdown;
        self.preview_code = None;
        self.preview_bitmap = None;
        self.preview_status = Some("已载入内置 Markdown 示例".into());
        self.preview_scroll_to = Some(0.0);
    }

    fn load_preview_file(&mut self) {
        let path_str = self.preview_file_path.trim().to_string();
        if path_str.is_empty() {
            self.preview_status = Some("请输入本地文件路径".into());
            return;
        }
        let path = PathBuf::from(&path_str);
        self.load_preview_path(&path, Some(format!("本地文件：{path_str}")));
    }

    fn load_preview_path(&mut self, path: &Path, label: Option<String>) {
        let path_str = path.to_string_lossy().to_string();
        let source_label = label.unwrap_or_else(|| format!("本地文件：{path_str}"));
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) => {
                self.preview_status = Some(format!("读取文件失败：{error}"));
                return;
            }
        };
        if preview::is_svg_path(path) {
            match String::from_utf8(bytes)
                .map_err(|_| "SVG 文件不是有效 UTF-8".to_string())
                .and_then(|text| preview::decode_svg_bitmap(&text))
            {
                Ok(bitmap) => {
                    self.preview_kind = PreviewKind::Image;
                    self.preview_bitmap = Some(bitmap);
                    self.preview_code = None;
                    self.preview_source_label = source_label;
                    self.preview_status = Some(format!("已加载 SVG 图片：{path_str}"));
                }
                Err(error) => self.preview_status = Some(format!("SVG 解码失败：{error}")),
            }
            return;
        }
        if preview::is_image_path(path) {
            match preview::decode_image_bitmap(&bytes) {
                Ok(bitmap) => {
                    self.preview_kind = PreviewKind::Image;
                    self.preview_bitmap = Some(bitmap);
                    self.preview_code = None;
                    self.preview_source_label = source_label;
                    self.preview_status = Some(format!("已加载图片：{path_str}"));
                }
                Err(error) => self.preview_status = Some(format!("图片解码失败：{error}")),
            }
            return;
        }
        if preview::is_markdown_path(path) {
            match String::from_utf8(bytes) {
                Ok(text) => {
                    self.preview_source = text;
                    self.preview_kind = PreviewKind::Markdown;
                    self.preview_bitmap = None;
                    self.preview_code = None;
                    self.preview_scroll_to = Some(0.0);
                    self.preview_source_label = source_label;
                    self.preview_status = Some(format!("已加载 Markdown：{path_str}"));
                }
                Err(_) => self.preview_status = Some("文件不是有效 UTF-8，无法预览".into()),
            }
            return;
        }
        match String::from_utf8(bytes) {
            Ok(text) => {
                if text.contains('\0') {
                    self.preview_status = Some("二进制文件不支持直接预览".into());
                    return;
                }
                let file_name = path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("file.txt");
                let doc = preview::tokenize_code(file_name, &text);
                self.preview_source = text;
                self.preview_kind = PreviewKind::Code;
                self.preview_code = Some(doc);
                self.preview_bitmap = None;
                self.preview_source_label = source_label;
                self.preview_status = Some(format!("已加载代码文件：{path_str}"));
            }
            Err(_) => self.preview_status = Some("文件不是有效 UTF-8，无法预览".into()),
        }
    }

    fn open_message_in_winc(&mut self, message: &ChatMessage) {
        let sender = if message.sender_name.trim().is_empty() {
            "未知成员".to_string()
        } else {
            message.sender_name.clone()
        };
        self.preview_source = message.content.clone();
        self.preview_kind = PreviewKind::Markdown;
        self.preview_code = None;
        self.preview_bitmap = None;
        self.preview_mode = PreviewMode::Split;
        self.preview_scroll_to = Some(0.0);
        self.preview_source_label = format!("聊天消息 · {sender}");
        self.preview_status = Some("已从群聊载入消息到 Winc 预览/编辑器".into());
        self.active_tab = WorkspaceTab::Preview;
    }

    fn open_image_in_winc(&mut self, attachment_id: &str) {
        let Some(bitmap) = self.attachment_bitmaps.get(attachment_id).cloned() else {
            self.status_message = Some("图片尚未加载完成，请稍后再试".into());
            return;
        };
        let name = self
            .attachment_names
            .get(attachment_id)
            .cloned()
            .unwrap_or_else(|| short_id(attachment_id).to_string());
        self.preview_kind = PreviewKind::Image;
        self.preview_bitmap = Some(bitmap);
        self.preview_code = None;
        self.preview_mode = PreviewMode::Split;
        self.preview_source_label = format!("聊天图片：{name}");
        self.preview_status = Some("已从群聊加载图片到 Winc".into());
        self.active_tab = WorkspaceTab::Preview;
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

    fn open_repo_file_in_winc(&mut self, rel_path: &str) {
        let Some(root) = self.effective_repo_root() else {
            self.status_message = Some("尚未绑定本地仓库目录".into());
            return;
        };
        match runner_sandbox::resolve_safe_path(&root, rel_path) {
            Ok(path) => {
                self.preview_file_path = path.to_string_lossy().to_string();
                self.load_preview_path(&path, Some(format!("仓库文件：{rel_path}")));
                self.active_tab = WorkspaceTab::Preview;
            }
            Err(error) => {
                self.status_message = Some(format!("无法打开仓库文件：{error}"));
            }
        }
    }

    fn quote_preview_to_chat(&mut self) {
        let content = if self.preview_kind == PreviewKind::Image {
            format!("[图片] {}", self.preview_source_label)
        } else {
            self.preview_source.clone()
        };
        let title = if self.preview_source_label.trim().is_empty() {
            "Winc".to_string()
        } else {
            self.preview_source_label.clone()
        };
        let snippet = preview::format_winc_snippet_for_chat(&title, &content, 1200);
        if !self.message_input.trim().is_empty() {
            if !self.message_input.ends_with('\n') {
                self.message_input.push('\n');
            }
            self.message_input.push('\n');
        }
        self.message_input.push_str(&snippet);
        self.active_tab = WorkspaceTab::Chat;
        if !self.offline && self.selected_project.is_some() {
            self.refresh_messages("all");
        }
        self.status_message = Some("已将 Winc 内容引用到聊天输入框（未发送）".into());
    }

    // -----------------------------------------------------------------------
    // Login screen
    // -----------------------------------------------------------------------

    fn login_ui(&mut self, ui: &mut Ui<'_>) {
        let login_error = self.login_error.clone();
        let login_loading = self.login_loading;
        let mut request_login = false;
        let mut request_offline = false;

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
                            ui.title("GTeam");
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
                                self.dark = !self.dark;
                            }
                        });
                    ui.text("v0.6 CPUI 原生客户端 Phase 1 PoC").muted();
                    if let Some(error) = &login_error {
                        ui.alert(error).danger();
                    }
                    ui.text("服务器地址").text_sm().muted();
                    ui.text_input(&mut self.server_url)
                        .placeholder("http://localhost:3000");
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
                        && !login_loading;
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
                    ui.separator();
                    if ui
                        .button("离线预览演示（无需服务器）")
                        .outline()
                        .w_fill()
                        .icon(IconName::FolderOpen)
                        .clicked()
                    {
                        request_offline = true;
                    }
                    ui.text("离线模式可直接打开内置 Markdown 示例，测试 Winc 排版预览、大纲跳转、源码编辑、代码高亮与图片解码。")
                        .text_sm()
                        .muted();
                });
        });

        if request_login {
            self.begin_login();
        }
        if request_offline {
            self.enter_offline_demo();
        }
    }

    // -----------------------------------------------------------------------
    // Workspace shell
    // -----------------------------------------------------------------------

    fn workspace_ui(&mut self, ui: &mut Ui<'_>) {
        self.onboarding_sync();
        let theme = ui.theme();
        let ws_label = if self.offline {
            "离线演示".to_string()
        } else {
            self.ws_status.label().to_string()
        };
        let ws_level = if self.offline {
            2
        } else {
            match self.ws_status {
                WsStatus::Authenticated => 1,
                WsStatus::Error(_) => 3,
                WsStatus::Connecting | WsStatus::Connected => 2,
                WsStatus::Disconnected => 0,
            }
        };
        let mut tab = self.active_tab;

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
                    ui.title("GTeam");
                    ui.segmented(&mut tab).children(|group| {
                        group.item(WorkspaceTab::Chat, "群聊");
                        group.item(WorkspaceTab::Decisions, "待我拍板 / 产出");
                        group.item(WorkspaceTab::Preview, "预览与编辑 (Winc)");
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
                        .button(if self.dark { "浅色" } else { "深色" })
                        .ghost()
                        .small()
                        .icon(if self.dark {
                            IconName::Sun
                        } else {
                            IconName::Moon
                        })
                        .clicked()
                    {
                        self.dark = !self.dark;
                    }
                });

            ui.row().w_fill().h_fill().children(|ui| {
                self.sidebar_ui(ui);
                ui.column()
                    .w_fill()
                    .h_fill()
                    .p(12)
                    .gap(8)
                    .children(|ui| {
                        self.onboarding_ui(ui);
                        match self.active_tab {
                            WorkspaceTab::Chat => self.chat_ui(ui),
                            WorkspaceTab::Decisions => self.decisions_ui(ui),
                            WorkspaceTab::Preview => self.preview_ui(ui),
                        }
                    });
            });
        });

        if tab != self.active_tab {
            self.switch_tab(tab);
        }
    }

    fn onboarding_ui(&mut self, ui: &mut Ui<'_>) {
        if !self.onboarding.visible {
            return;
        }
        let theme = ui.theme();
        let step = self.onboarding.step;
        let step_index = self.onboarding.step_index();
        let step_label = step.label();
        let projects = self.projects.clone();
        let selected = self.selected_project.clone();
        let repo_bound = self.repo_bound;
        let has_seat = self.has_enabled_own_seat();
        let cli_preset = self.cli_preset;
        let mut mode = self.runner_mode;

        let mut select_project: Option<String> = None;
        let mut refresh_projects = false;
        let mut pick_repo = false;
        let mut apply_bind = false;
        let mut preset_clicked: Option<CliPreset> = None;
        let mut apply_runner = false;
        let mut enable_seat = false;
        let mut next_requested = false;
        let mut prev_requested = false;
        let mut skip_requested = false;
        let mut enter_chat = false;
        let mut complete_requested = false;

        ui.column()
            .w_fill()
            .p(12)
            .gap(8)
            .bg(theme.surface)
            .bordered()
            .rounded_lg()
            .children(|ui| {
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(8)
                    .children(|ui| {
                        ui.text("快速上手 · 30 秒完成引导").font_semibold();
                        ui.badge(format!("第 {step_index}/3 步")).primary();
                        ui.text(step_label).text_sm().muted();
                        ui.spacer();
                        if ui.button("跳过引导").ghost().small().clicked() {
                            skip_requested = true;
                        }
                        if ui.button("直接进入群聊").outline().small().clicked() {
                            enter_chat = true;
                        }
                    });
                match step {
                    OnboardingStep::SelectProject => {
                        ui.text("1. 选择或确认要协作的项目组").text_sm().muted();
                        if projects.is_empty() {
                            ui.row().w_fill().items_center().gap(8).children(|ui| {
                                ui.text("暂无项目组，请刷新项目列表").text_sm().muted();
                                if ui
                                    .button("刷新项目组")
                                    .outline()
                                    .small()
                                    .icon(IconName::Refresh)
                                    .clicked()
                                {
                                    refresh_projects = true;
                                }
                            });
                        } else {
                            ui.row().w_fill().items_center().gap(6).children(|ui| {
                                for project in projects.iter().take(6) {
                                    let is_selected =
                                        selected.as_deref() == Some(project.id.as_str());
                                    let label = format!(
                                        "{} {}",
                                        if is_selected { "●" } else { "○" },
                                        project.name
                                    );
                                    let clicked = if is_selected {
                                        ui.button(label).primary().small().clicked()
                                    } else {
                                        ui.button(label).outline().small().clicked()
                                    };
                                    if clicked {
                                        select_project = Some(project.id.clone());
                                    }
                                }
                            });
                            ui.row().w_fill().items_center().gap(8).children(|ui| {
                                if let Some(id) = &selected {
                                    let name = projects
                                        .iter()
                                        .find(|project| &project.id == id)
                                        .map(|project| project.name.clone())
                                        .unwrap_or_else(|| short_id(id).to_string());
                                    ui.text(format!("当前项目：{name}")).text_sm().muted();
                                } else {
                                    ui.text("请先选择一个项目组").text_sm().muted();
                                }
                                ui.spacer();
                                if ui
                                    .button("确认当前项目并继续")
                                    .primary()
                                    .small()
                                    .disabled(selected.is_none())
                                    .clicked()
                                {
                                    next_requested = true;
                                }
                            });
                        }
                    }
                    OnboardingStep::BindRepo => {
                        ui.text("2. 选择本地仓库目录（Runner 工作目录将锁定在此目录）")
                            .text_sm()
                            .muted();
                        ui.row().w_fill().items_center().gap(6).children(|ui| {
                            ui.text_input(&mut self.repo_root_input)
                                .placeholder("/abs/path/to/repo")
                                .mono()
                                .small()
                                .w(360);
                            if ui
                                .button("选择目录")
                                .outline()
                                .small()
                                .icon(IconName::FolderOpen)
                                .clicked()
                            {
                                pick_repo = true;
                            }
                            if ui.button("应用绑定").primary().small().clicked() {
                                apply_bind = true;
                            }
                        });
                        if repo_bound {
                            ui.badge("仓库已绑定").success();
                        } else {
                            ui.badge("未绑定仓库");
                        }
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            if ui.button("上一步").ghost().small().clicked() {
                                prev_requested = true;
                            }
                            if ui.button("下一步").primary().small().clicked() {
                                next_requested = true;
                            }
                        });
                    }
                    OnboardingStep::EnableSeat => {
                        ui.text("3. 开启本机 Agent 席位").text_sm().muted();
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            ui.text("Runner 模式").text_sm().muted();
                            ui.segmented(&mut mode).children(|group| {
                                group.item(
                                    RunnerMode::BuiltinReadonly,
                                    RunnerMode::BuiltinReadonly.label(),
                                );
                                group.item(
                                    RunnerMode::ExternalCli,
                                    RunnerMode::ExternalCli.label(),
                                );
                            });
                            if has_seat {
                                ui.badge("席位已启用").success();
                            } else {
                                ui.badge("席位未启用");
                            }
                        });
                        if mode == RunnerMode::ExternalCli {
                            ui.row().w_fill().items_center().gap(6).children(|ui| {
                                for preset in [
                                    CliPreset::ClaudeCode,
                                    CliPreset::Codex,
                                    CliPreset::Custom,
                                ] {
                                    let clicked = if cli_preset == preset {
                                        ui.button(preset.label()).primary().small().clicked()
                                    } else {
                                        ui.button(preset.label()).outline().small().clicked()
                                    };
                                    if clicked {
                                        preset_clicked = Some(preset);
                                    }
                                }
                            });
                            ui.row().w_fill().items_center().gap(6).children(|ui| {
                                ui.text("程序").text_sm().muted();
                                ui.text_input(&mut self.cli_program)
                                    .placeholder("claude / codex / my-cli")
                                    .mono()
                                    .small()
                                    .w(160);
                                ui.text("参数").text_sm().muted();
                                ui.text_input(&mut self.cli_args_input)
                                    .placeholder("-p 或 exec -")
                                    .mono()
                                    .small()
                                    .w(180);
                            });
                            ui.row().w_fill().items_center().gap(6).children(|ui| {
                                ui.text("适配器名称").text_sm().muted();
                                ui.text_input(&mut self.cli_adapter_name)
                                    .placeholder("claude-code")
                                    .mono()
                                    .small()
                                    .w(140);
                                if ui.button("应用 Runner 配置").outline().small().clicked() {
                                    apply_runner = true;
                                }
                            });
                        }
                        ui.text("工作目录锁定在绑定仓库内 · 严禁落盘任何密钥/Token")
                            .text_sm()
                            .muted();
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            if ui.button("上一步").ghost().small().clicked() {
                                prev_requested = true;
                            }
                            if ui.button("一键开启席位").primary().small().clicked() {
                                enable_seat = true;
                            }
                            if ui.button("完成引导").outline().small().clicked() {
                                complete_requested = true;
                            }
                        });
                    }
                }
            });

        if let Some(preset) = preset_clicked {
            self.select_preset(preset);
            if self.runner_mode == RunnerMode::ExternalCli {
                apply_runner = true;
            }
        }
        if mode != self.runner_mode {
            self.runner_mode = mode;
            apply_runner = true;
        }
        if refresh_projects {
            self.send_cmd(ClientCommand::FetchProjects);
        }
        if let Some(project_id) = select_project {
            self.select_project(project_id);
        }
        if pick_repo {
            self.launch_native_io(|tx| native_io::spawn_pick_repo_folder(tx));
        }
        if apply_bind {
            self.repo_enabled = true;
            self.apply_repo_binding();
        }
        if apply_runner {
            self.apply_runner_mode();
        }
        if enable_seat {
            self.update_seat(true);
        }
        if complete_requested {
            self.onboarding.complete();
            self.onboarding.save();
        }
        if next_requested {
            self.onboarding.next();
        }
        if prev_requested {
            self.onboarding.prev();
        }
        if skip_requested {
            self.onboarding.dismiss();
            self.onboarding.save();
        }
        if enter_chat {
            self.onboarding.dismiss();
            self.onboarding.save();
            if self.active_tab != WorkspaceTab::Chat {
                self.switch_tab(WorkspaceTab::Chat);
            }
        }
    }

    fn sidebar_ui(&mut self, ui: &mut Ui<'_>) {
        let theme = ui.theme();
        let offline = self.offline;
        let projects = self.projects.clone();
        let selected = self.selected_project.clone();
        let seats = self.seats.clone();
        let user_id = self.user_id.clone();
        let user_name = self.user_name.clone();
        let status_message = self.status_message.clone();
        let repo_bound = self.repo_bound;
        let runner_mode_start = self.runner_mode;
        let cli_preset = self.cli_preset;

        let mut select_project: Option<String> = None;
        let mut refresh_projects = false;
        let mut return_login = false;
        let mut enable_seat = false;
        let mut toggle_seat = false;
        let mut bind_clicked = false;
        let mut unbind_clicked = false;
        let mut binding_changed = false;
        let mut open_onboarding = false;
        let mut preset_clicked: Option<CliPreset> = None;
        let mut apply_runner_clicked = false;

        ui.column()
            .w(252)
            .h_fill()
            .p(12)
            .gap(8)
            .bg(theme.muted)
            .border(1, theme.border)
            .children(|ui| {
                ui.row()
                    .w_fill()
                    .items_center()
                    .justify_between()
                    .children(|ui| {
                        ui.text("项目组").font_bold();
                        ui.row().items_center().gap(4).children(|ui| {
                            if ui.button("引导向导").small().ghost().clicked() {
                                open_onboarding = true;
                            }
                            if !offline && ui.button("刷新").small().ghost().clicked() {
                                refresh_projects = true;
                            }
                        });
                    });

                if offline {
                    ui.text("离线预览演示模式").font_semibold();
                    ui.text("聊天与 Runner 需要登录服务器；预览与编辑可直接使用。")
                        .text_sm()
                        .muted();
                    if ui.button("返回登录").outline().w_fill().small().clicked() {
                        return_login = true;
                    }
                    return;
                }

                ui.scroll().w_fill().max_h(200).gap(4).children(|ui| {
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

                ui.separator();
                ui.sidebar_label("Agent 席位");
                if selected.is_none() {
                    ui.text("请先选择项目组").text_sm().muted();
                } else if seats.is_empty() {
                    ui.text("尚无席位").text_sm().muted();
                    if ui
                        .button("启用我的席位")
                        .primary()
                        .small()
                        .w_fill()
                        .clicked()
                    {
                        enable_seat = true;
                    }
                } else {
                    for seat in &seats {
                        let online = seat.online;
                        ui.column()
                            .w_fill()
                            .p(8)
                            .gap(2)
                            .bg_surface()
                            .bordered()
                            .rounded_md()
                            .children(|ui| {
                                ui.row()
                                    .w_fill()
                                    .items_center()
                                    .justify_between()
                                    .children(|ui| {
                                        ui.text(&seat.display_name).font_medium();
                                        if online {
                                            ui.badge("在线").success();
                                        } else {
                                            ui.badge("离线");
                                        }
                                    });
                                if !seat.role_label.is_empty() {
                                    ui.text(&seat.role_label).text_sm().muted();
                                }
                            });
                    }
                    let own = seats
                        .iter()
                        .find(|seat| !user_id.is_empty() && seat.owner_user_id == user_id);
                    if let Some(own) = own {
                        let label = if own.enabled {
                            "停用我的席位"
                        } else {
                            "启用我的席位"
                        };
                        if ui.button(label).outline().small().w_fill().clicked() {
                            toggle_seat = true;
                        }
                    } else if ui
                        .button("启用我的席位")
                        .primary()
                        .small()
                        .w_fill()
                        .clicked()
                    {
                        enable_seat = true;
                    }
                }

                ui.separator();
                ui.sidebar_label("Runner 模式");
                ui.segmented(&mut self.runner_mode).children(|group| {
                    group.item(
                        RunnerMode::BuiltinReadonly,
                        RunnerMode::BuiltinReadonly.label(),
                    );
                    group.item(
                        RunnerMode::ExternalCli,
                        RunnerMode::ExternalCli.label(),
                    );
                });
                ui.text("工作目录锁定在绑定仓库内 · 严禁落盘任何密钥/Token")
                    .text_sm()
                    .muted();
                if self.runner_mode == RunnerMode::ExternalCli {
                    ui.row().w_fill().gap(4).children(|ui| {
                        for preset in [
                            CliPreset::ClaudeCode,
                            CliPreset::Codex,
                            CliPreset::Custom,
                        ] {
                            let clicked = if cli_preset == preset {
                                ui.button(preset.label()).primary().small().clicked()
                            } else {
                                ui.button(preset.label()).outline().small().clicked()
                            };
                            if clicked {
                                preset_clicked = Some(preset);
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
                    if ui
                        .button("应用 Runner 模式")
                        .outline()
                        .small()
                        .w_fill()
                        .clicked()
                    {
                        apply_runner_clicked = true;
                    }
                }

                ui.separator();
                ui.sidebar_label("本地仓库绑定");
                let switch_changed = ui
                    .switch(&mut self.repo_enabled, "允许只读 Runner 读取本地仓库")
                    .changed();
                if switch_changed {
                    binding_changed = true;
                }
                ui.text_input(&mut self.repo_root_input)
                    .placeholder("/abs/path/to/repo")
                    .mono()
                    .small();
                ui.row().w_fill().gap(6).children(|ui| {
                    if ui
                        .button(if repo_bound { "更新绑定" } else { "绑定并上线" })
                        .primary()
                        .small()
                        .clicked()
                    {
                        bind_clicked = true;
                    }
                    if repo_bound
                        && ui.button("解除绑定").outline().small().clicked()
                    {
                        unbind_clicked = true;
                    }
                });
                if repo_bound {
                    ui.badge("仓库已绑定").success();
                } else {
                    ui.badge("未绑定仓库");
                }

                ui.spacer();
                if let Some(message) = &status_message {
                    ui.text(message).text_sm().muted();
                }
                if !user_name.is_empty() {
                    ui.text(format!("当前用户：{user_name}"))
                        .text_sm()
                        .muted();
                }
                if ui.button("退出登录").ghost().small().clicked() {
                    return_login = true;
                }
            });

        if open_onboarding {
            let has_project =
                self.selected_project.is_some() && !self.projects.is_empty();
            let has_seat = self.has_enabled_own_seat();
            self.onboarding
                .open(has_project, self.repo_bound, has_seat);
            self.onboarding.save();
        }
        if refresh_projects {
            self.send_cmd(ClientCommand::FetchProjects);
        }
        if let Some(project_id) = select_project {
            self.select_project(project_id);
        }
        if let Some(preset) = preset_clicked {
            self.select_preset(preset);
            if self.runner_mode == RunnerMode::ExternalCli {
                self.apply_runner_mode();
            }
        }
        if self.runner_mode != runner_mode_start {
            self.apply_runner_mode();
        }
        if apply_runner_clicked {
            self.apply_runner_mode();
        }
        if enable_seat {
            self.update_seat(true);
        }
        if toggle_seat {
            let enabled = self
                .seats
                .iter()
                .find(|seat| !user_id.is_empty() && seat.owner_user_id == user_id)
                .map(|seat| !seat.enabled)
                .unwrap_or(true);
            self.update_seat(enabled);
        }
        if unbind_clicked {
            self.repo_enabled = false;
            self.repo_bound = false;
            self.apply_repo_binding();
        } else if bind_clicked || binding_changed {
            self.apply_repo_binding();
        }
        if return_login {
            self.logout();
        }
    }

    // -----------------------------------------------------------------------
    // Chat / decisions views
    // -----------------------------------------------------------------------

    fn chat_ui(&mut self, ui: &mut Ui<'_>) {
        if self.offline {
            let mut open_preview = false;
            ui.column().w_fill().h_fill().p(24).gap(12).children(|ui| {
                ui.heading("离线预览演示模式");
                ui.alert("当前未连接服务器，聊天与内置 Runner 不可用。可以切换到「预览与编辑 (Winc)」测试原生预览能力。")
                    .warning();
                if ui
                    .button("打开预览与编辑 (Winc)")
                    .primary()
                    .icon(IconName::FolderOpen)
                    .clicked()
                {
                    open_preview = true;
                }
            });
            if open_preview {
                self.active_tab = WorkspaceTab::Preview;
            }
            return;
        }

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
        let repo_root_path = self.effective_repo_root();
        let messages: Vec<(ChatMessage, Vec<String>)> = self
            .chat_messages
            .iter()
            .map(|message| {
                let refs = repo_root_path
                    .as_deref()
                    .map(|root| preview::extract_repo_file_refs(&message.content, root))
                    .unwrap_or_default();
                (message.clone(), refs)
            })
            .collect();
        let seats = self.seats.clone();
        let reply_to = self.reply_to_message.clone();
        let pending_attachments = self.pending_attachments.clone();
        let attachment_names = self.attachment_names.clone();
        let uploading_attachments = self.uploading_attachments;
        let theme = ui.theme();
        let needs_repo_hint = !self.repo_bound;
        let needs_seat_hint = !self.has_enabled_own_seat();
        let show_onboarding_hint =
            self.onboarding.hint_visible(needs_repo_hint, needs_seat_hint);
        let hint_collapsed = self.onboarding.hint_collapsed;
        let mut refresh = false;
        let mut send_requested = false;
        let mut cancel_task: Option<String> = None;
        let mut quote_target: Option<ChatMessage> = None;
        let mut add_mention: Option<ChatMention> = None;
        let mut clear_reply = false;
        let mut remove_attachment: Option<String> = None;
        let mut upload_requested = false;
        let mut pick_attachment_file = false;
        let mut read_clipboard = false;
        let mut hint_toggle = false;
        let mut reopen_wizard = false;
        let mut fetch_requests: Vec<(String, String)> = Vec::new();
        let mut open_winc_message: Option<ChatMessage> = None;
        let mut open_image_attachment: Option<String> = None;
        let mut open_media_request: Option<(String, ChatAttachment)> = None;
        let mut open_repo_file: Option<String> = None;

        ui.column().w_fill().h_fill().gap(8).children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .justify_between()
                .children(|ui| {
                    ui.heading(format!("群聊 · {project_name}"));
                    if ui.button("刷新").small().outline().icon(IconName::Refresh).clicked() {
                        refresh = true;
                    }
                });

            if show_onboarding_hint {
                ui.column()
                    .w_fill()
                    .p(8)
                    .gap(4)
                    .bg(theme.surface)
                    .border(1, theme.border)
                    .rounded_md()
                    .children(|ui| {
                        ui.row()
                            .w_fill()
                            .items_center()
                            .gap(8)
                            .children(|ui| {
                                ui.text("快速开始提示 · 本地仓库或 Agent 席位尚未配置")
                                    .text_sm()
                                    .muted();
                                ui.spacer();
                                if ui
                                    .button(if hint_collapsed { "展开引导" } else { "收起" })
                                    .ghost()
                                    .small()
                                    .clicked()
                                {
                                    hint_toggle = true;
                                }
                            });
                        if !hint_collapsed {
                            if needs_repo_hint {
                                ui.text("尚未绑定本地仓库：在左侧「本地仓库绑定」填写仓库路径并点击「绑定并上线」")
                                    .text_sm()
                                    .muted();
                            }
                            if needs_seat_hint {
                                ui.text("我的 Agent 席位尚未启用：在左侧「Agent 席位」点击「启用我的席位」")
                                    .text_sm()
                                    .muted();
                            }
                            if ui.button("打开引导向导").small().outline().clicked() {
                                reopen_wizard = true;
                            }
                        }
                    });
            }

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
                .gap(8)
                .stick_to_end()
                .children(|ui| {
                    if messages.is_empty() {
                        ui.text("暂无消息。在下方输入消息，使用 @Agent 名称 可触发 Runner。")
                            .muted();
                    }
                    for (message, refs) in &messages {
                        let card = message_card(
                            ui,
                            message,
                            &self.attachment_bitmaps,
                            refs,
                            &self.media_downloading,
                        );
                        if card.quote_requested {
                            quote_target = Some(message.clone());
                        }
                        fetch_requests.extend(card.attachment_fetches);
                        if card.open_in_winc {
                            open_winc_message = Some(message.clone());
                        }
                        if let Some(id) = card.open_image_attachment {
                            open_image_attachment = Some(id);
                        }
                        if let Some(attachment) = card.open_media {
                            open_media_request =
                                Some((message.project_id.clone(), attachment));
                        }
                        if let Some(rel) = card.open_repo_file {
                            open_repo_file = Some(rel);
                        }
                    }
                });

            if !seats.is_empty() {
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(6)
                    .children(|ui| {
                        ui.text("快速 @").text_sm().muted();
                        for seat in &seats {
                            let dot = if seat.online { "●" } else { "○" };
                            let label = format!("{dot} {}", seat.display_name);
                            if ui.button(label).small().outline().clicked() {
                                add_mention = Some(ChatMention::agent_seat(
                                    seat.id.clone(),
                                    seat.display_name.clone(),
                                ));
                            }
                        }
                    });
            }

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
                        ui.text(format!("引用 {sender}：{excerpt}")).text_sm().muted();
                        ui.spacer();
                        if ui
                            .button("取消引用")
                            .ghost()
                            .small()
                            .icon(IconName::Close)
                            .clicked()
                        {
                            clear_reply = true;
                        }
                    });
            }

            if uploading_attachments > 0 {
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(8)
                    .children(|ui| {
                        ui.badge(format!("上传中（{uploading_attachments}）")).warning();
                        ui.text("附件上传完成后才能发送消息").text_sm().muted();
                    });
            }

            if !pending_attachments.is_empty() {
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(6)
                    .children(|ui| {
                        ui.text("待发送附件").text_sm().muted();
                        for id in &pending_attachments {
                            let name = attachment_names
                                .get(id)
                                .cloned()
                                .unwrap_or_else(|| short_id(id).to_string());
                            let label = format!("{name} ×");
                            if ui.button(label).small().outline().clicked() {
                                remove_attachment = Some(id.clone());
                            }
                        }
                    });
            }

            ui.row()
                .w_fill()
                .items_center()
                .gap(8)
                .children(|ui| {
                    ui.text_input(&mut self.attachment_path_input)
                        .placeholder("/path/to/media · 图片≤10MB 音频≤25MB 视频≤50MB")
                        .mono()
                        .small()
                        .w(300);
                    if ui
                        .button("选文件")
                        .outline()
                        .small()
                        .icon(IconName::Paperclip)
                        .clicked()
                    {
                        pick_attachment_file = true;
                    }
                    if ui.button("粘贴截图").outline().small().clicked() {
                        read_clipboard = true;
                    }
                    let can_upload = !self.attachment_path_input.trim().is_empty();
                    if ui
                        .button("上传附件")
                        .outline()
                        .small()
                        .icon(IconName::Paperclip)
                        .disabled(!can_upload)
                        .clicked()
                    {
                        upload_requested = true;
                    }
                });

            ui.row()
                .w_fill()
                .items_center()
                .gap(8)
                .children(|ui| {
                    let submitted = ui
                        .text_input(&mut self.message_input)
                        .placeholder("输入消息… 使用 @Agent 名称 触发 Runner")
                        .submitted();
                    let can_send = uploading_attachments == 0
                        && (!self.message_input.trim().is_empty()
                            || !pending_attachments.is_empty());
                    if ui
                        .button("发送")
                        .primary()
                        .icon(IconName::Send)
                        .disabled(!can_send)
                        .clicked()
                        || (submitted && can_send)
                    {
                        send_requested = true;
                    }
                });
        });

        if let Some(message) = quote_target {
            self.reply_to_message = Some(message);
        }
        if clear_reply {
            self.reply_to_message = None;
        }
        if let Some(mention) = add_mention {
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
            self.message_input.push_str(&mention.label);
            self.message_input.push(' ');
            self.pending_mentions.push(mention);
        }
        if let Some(id) = remove_attachment {
            self.pending_attachments.retain(|attachment| attachment != &id);
            self.attachment_names.remove(&id);
        }
        if hint_toggle {
            self.onboarding.toggle_hint();
        }
        if reopen_wizard {
            let has_project =
                self.selected_project.is_some() && !self.projects.is_empty();
            let has_seat = self.has_enabled_own_seat();
            self.onboarding
                .open(has_project, self.repo_bound, has_seat);
            self.onboarding.save();
        }
        if pick_attachment_file {
            self.launch_native_io(|tx| native_io::spawn_pick_attachment_file(tx));
        }
        if read_clipboard {
            self.launch_native_io(|tx| native_io::spawn_read_clipboard_image(tx));
        }
        if let Some(message) = open_winc_message {
            self.open_message_in_winc(&message);
        }
        if let Some(id) = open_image_attachment {
            self.open_image_in_winc(&id);
        }
        if let Some((media_project_id, attachment)) = open_media_request {
            self.request_media_open(&media_project_id, &attachment);
        }
        if let Some(rel) = open_repo_file {
            self.open_repo_file_in_winc(&rel);
        }
        if upload_requested {
            self.upload_attachment();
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
        if send_requested {
            self.send_chat_message();
        }
    }

    fn decisions_ui(&mut self, ui: &mut Ui<'_>) {
        if self.offline {
            ui.alert("离线演示模式下没有项目消息。").warning();
            return;
        }
        let Some(project_id) = self.selected_project.clone() else {
            ui.empty("尚未选择项目组")
                .description("请在左侧选择一个项目组。");
            return;
        };
        let mut filter = self.decision_filter;
        let mut refresh = false;
        let repo_root_path = self.effective_repo_root();
        let messages: Vec<(ChatMessage, Vec<String>)> = self
            .decision_messages
            .iter()
            .filter(|message| filter.matches(message))
            .map(|message| {
                let refs = repo_root_path
                    .as_deref()
                    .map(|root| preview::extract_repo_file_refs(&message.content, root))
                    .unwrap_or_default();
                (message.clone(), refs)
            })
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
        let mut open_winc_message: Option<ChatMessage> = None;
        let mut open_image_attachment: Option<String> = None;
        let mut open_media_request: Option<(String, ChatAttachment)> = None;
        let mut open_repo_file: Option<String> = None;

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
                for (message, refs) in &messages {
                    let card = message_card(
                        ui,
                        message,
                        &self.attachment_bitmaps,
                        refs,
                        &self.media_downloading,
                    );
                    if card.quote_requested {
                        quote_target = Some(message.clone());
                    }
                    fetch_requests.extend(card.attachment_fetches);
                    if card.open_in_winc {
                        open_winc_message = Some(message.clone());
                    }
                    if let Some(id) = card.open_image_attachment {
                        open_image_attachment = Some(id);
                    }
                    if let Some(attachment) = card.open_media {
                        open_media_request = Some((message.project_id.clone(), attachment));
                    }
                    if let Some(rel) = card.open_repo_file {
                        open_repo_file = Some(rel);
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
        if let Some(message) = open_winc_message {
            self.open_message_in_winc(&message);
        }
        if let Some(id) = open_image_attachment {
            self.open_image_in_winc(&id);
        }
        if let Some((media_project_id, attachment)) = open_media_request {
            self.request_media_open(&media_project_id, &attachment);
        }
        if let Some(rel) = open_repo_file {
            self.open_repo_file_in_winc(&rel);
        }
        if filter != self.decision_filter {
            self.decision_filter = filter;
            self.refresh_messages(filter.query());
        } else if refresh {
            self.refresh_messages(self.decision_filter.query());
        }
    }

    // -----------------------------------------------------------------------
    // Winc preview + editor view
    // -----------------------------------------------------------------------

    fn preview_ui(&mut self, ui: &mut Ui<'_>) {
        let theme = ui.theme();
        let window_width = ui.window_size().0;
        let status = self.preview_status.clone();
        let source_label = self.preview_source_label.clone();
        let mut mode = self.preview_mode;
        let mut load_requested = false;
        let mut sample_requested = false;
        let mut pick_file_requested = false;
        let mut quote_requested = false;

        ui.column().w_fill().h_fill().gap(8).children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .gap(8)
                .children(|ui| {
                    ui.heading("预览与编辑 (Winc)");
                    ui.segmented(&mut mode).children(|group| {
                        group.item(PreviewMode::Split, "分栏");
                        group.item(PreviewMode::PreviewOnly, "仅预览");
                        group.item(PreviewMode::EditOnly, "仅编辑");
                    });
                    ui.text(format!("来源：{source_label}"))
                        .text_sm()
                        .muted();
                    ui.spacer();
                    if ui
                        .button("选择文件")
                        .outline()
                        .small()
                        .icon(IconName::FolderOpen)
                        .clicked()
                    {
                        pick_file_requested = true;
                    }
                    if ui
                        .button("引用到聊天室")
                        .outline()
                        .small()
                        .icon(IconName::Quote)
                        .clicked()
                    {
                        quote_requested = true;
                    }
                    ui.text_input(&mut self.preview_file_path)
                        .placeholder("/path/to/file.md / .rs / .png")
                        .mono()
                        .small()
                        .w(220);
                    if ui
                        .button("加载文件")
                        .outline()
                        .small()
                        .clicked()
                    {
                        load_requested = true;
                    }
                    if ui.button("载入示例").ghost().small().clicked() {
                        sample_requested = true;
                    }
                });
            if let Some(status) = &status {
                ui.text(status).text_sm().muted();
            }
            self.preview_body(ui, theme, window_width, mode);
        });

        if mode != self.preview_mode {
            self.preview_mode = mode;
        }
        if pick_file_requested {
            self.launch_native_io(|tx| native_io::spawn_pick_preview_file(tx));
        }
        if quote_requested {
            self.quote_preview_to_chat();
        }
        if load_requested {
            self.load_preview_file();
        }
        if sample_requested {
            self.load_sample_markdown();
        }
    }

    fn preview_body(
        &mut self,
        ui: &mut Ui<'_>,
        theme: cpui::Theme,
        window_width: f32,
        mode: PreviewMode,
    ) {
        let kind = self.preview_kind;
        let avail_width = match mode {
            PreviewMode::Split => ((window_width - 248.0 - 48.0) * 0.5 - 200.0).max(260.0),
            PreviewMode::PreviewOnly => (window_width - 248.0 - 48.0 - 200.0).max(260.0),
            PreviewMode::EditOnly => 420.0,
        };

        if kind == PreviewKind::Markdown && mode != PreviewMode::EditOnly {
            let palette = PreviewPalette::from_theme(&theme);
            self.preview_engine
                .layout(&self.preview_source, avail_width, 16.0, palette);
        }

        let outline = self.preview_engine.outline().to_vec();
        let preview_height = self.preview_engine.total_height() + 32.0;
        let line_count = self.preview_source.lines().count().max(1);
        let preview_title = match kind {
            PreviewKind::Markdown => "Winc Markdown 预览",
            PreviewKind::Code => "Winc 语法高亮",
            PreviewKind::Image => "图片预览",
        };
        let mut outline_jump: Option<f32> = None;

        ui.row().w_fill().h_fill().gap(10).children(|ui| {
            if mode != PreviewMode::EditOnly {
                ui.column()
                    .w_fill()
                    .h_fill()
                    .gap(6)
                    .children(|ui| {
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            ui.text(preview_title).font_semibold().text_sm();
                            if kind == PreviewKind::Code {
                                if let Some(code) = &self.preview_code {
                                    ui.badge(&code.language_name).primary();
                                }
                            }
                            if let Some(error) = self.preview_engine.render_error() {
                                ui.badge(error).danger();
                            }
                        });

                        ui.row().w_fill().h_fill().gap(8).children(|ui| {
                            if kind == PreviewKind::Markdown && !outline.is_empty() {
                                ui.column()
                                    .w(180)
                                    .h_fill()
                                    .p(6)
                                    .gap(2)
                                    .bg(theme.muted)
                                    .border(1, theme.border)
                                    .rounded_md()
                                    .children(|ui| {
                                        ui.text("大纲").text_sm().font_bold().muted();
                                        ui.scroll().w_fill().h_fill().gap(2).children(|ui| {
                                            for entry in &outline {
                                                let indent =
                                                    "  ".repeat(entry.level.saturating_sub(1) as usize);
                                                let label = format!("{indent}{}", entry.title);
                                                if ui
                                                    .button(label)
                                                    .ghost()
                                                    .small()
                                                    .w_fill()
                                                    .clicked()
                                                {
                                                    outline_jump =
                                                        Some(self.preview_engine.block_top(entry.block_index));
                                                }
                                            }
                                        });
                                    });
                            }

                            ui.column()
                                .w_fill()
                                .h_fill()
                                .gap(4)
                                .children(|ui| match kind {
                                    PreviewKind::Markdown => {
                                        let preview = &self.preview_engine;
                                        let (_, scroll_response) = ui
                                            .scroll()
                                            .w_fill()
                                            .h_fill()
                                            .children_with_response(|ui| {
                                                ui.canvas(Sizing::FILL, preview_height).paint(|p| {
                                                    preview.paint(p, (14.0, 14.0));
                                                });
                                            });
                                        if let Some(target) = self.preview_scroll_to.take() {
                                            ui.set_scroll_offset(
                                                &scroll_response,
                                                target.max(0.0),
                                            );
                                        }
                                    }
                                    PreviewKind::Code => {
                                        if let Some(code) = &self.preview_code {
                                            let height = preview::code_doc_height(code);
                                            let code_ref = code;
                                            ui.scroll().w_fill().h_fill().children(|ui| {
                                                ui.canvas(Sizing::FILL, height).paint(|p| {
                                                    preview::paint_code(
                                                        p,
                                                        code_ref,
                                                        (10.0, 10.0),
                                                    );
                                                });
                                            });
                                        } else {
                                            ui.text("请加载一个代码文件").muted();
                                        }
                                    }
                                    PreviewKind::Image => {
                                        if let Some(bitmap) = &self.preview_bitmap {
                                            let (bw, bh) = bitmap.size();
                                            let max_width = avail_width.min(900.0);
                                            let scale = if bw > 0 {
                                                (max_width / bw as f32).min(1.0)
                                            } else {
                                                1.0
                                            };
                                            let dw = (bw as f32 * scale).max(1.0);
                                            let dh = (bh as f32 * scale).max(1.0);
                                            ui.scroll().w_fill().h_fill().children(|ui| {
                                                ui.image(bitmap)
                                                    .size(dw, dh)
                                                    .alt("预览图片");
                                            });
                                        } else {
                                            ui.text("尚未加载图片").muted();
                                        }
                                    }
                                });
                        });
                    });
            }

            if mode != PreviewMode::PreviewOnly {
                ui.column()
                    .w_fill()
                    .h_fill()
                    .gap(4)
                    .children(|ui| {
                        ui.text(format!("源码编辑 · {line_count} 行"))
                            .font_semibold()
                            .text_sm();
                        ui.textarea(&mut self.preview_source)
                            .multiline(16)
                            .h_fill()
                            .mono();
                    });
            }
        });

        if let Some(target) = outline_jump {
            self.preview_scroll_to = Some(target);
        }
    }
}

struct MessageCardResult {
    quote_requested: bool,
    attachment_fetches: Vec<(String, String)>,
    open_in_winc: bool,
    open_image_attachment: Option<String>,
    open_media: Option<ChatAttachment>,
    open_repo_file: Option<String>,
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

fn message_card(
    ui: &mut Ui<'_>,
    message: &ChatMessage,
    bitmaps: &HashMap<String, cpui::Bitmap>,
    repo_file_refs: &[String],
    media_downloading: &HashSet<String>,
) -> MessageCardResult {
    let theme = ui.theme();
    let is_agent = message.is_agent();
    let background = if is_agent {
        theme.accent.alpha(0.08)
    } else {
        theme.surface
    };
    let sender_name = if message.sender_name.trim().is_empty() {
        "未知成员"
    } else {
        message.sender_name.as_str()
    };
    let mut result = MessageCardResult {
        quote_requested: false,
        attachment_fetches: Vec::new(),
        open_in_winc: false,
        open_image_attachment: None,
        open_media: None,
        open_repo_file: None,
    };
    ui.column()
        .w_fill()
        .p(10)
        .gap(4)
        .bg(background)
        .border(1, theme.border)
        .rounded_md()
        .children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .gap(6)
                .children(|ui| {
                    ui.text(sender_name).font_semibold();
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
                    if !message.content.trim().is_empty()
                        && ui
                            .button("在 Winc 中打开")
                            .ghost()
                            .small()
                            .icon(IconName::FolderOpen)
                            .clicked()
                    {
                        result.open_in_winc = true;
                    }
                    if ui
                        .button("引用")
                        .ghost()
                        .small()
                        .icon(IconName::Quote)
                        .clicked()
                    {
                        result.quote_requested = true;
                    }
                    if let Some(created) = &message.created_at {
                        ui.text(short_time(created)).text_sm().muted();
                    }
                });
            if let Some(reply) = &message.reply_to {
                ui.text(format!(
                    "回复 {}：{}",
                    reply.sender_name, reply.excerpt
                ))
                .text_sm()
                .muted();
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
                            ui.image(bitmap)
                                .size(dw, dh)
                                .alt(attachment.filename.as_str());
                            ui.row()
                                .w_fill()
                                .items_center()
                                .gap(6)
                                .children(|ui| {
                                    ui.text(&attachment.filename).text_sm().muted();
                                    if ui
                                        .button("在 Winc 查看")
                                        .ghost()
                                        .small()
                                        .icon(IconName::FolderOpen)
                                        .clicked()
                                    {
                                        result.open_image_attachment =
                                            Some(attachment.id.clone());
                                    }
                                });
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
                        let downloadable =
                            !attachment.id.is_empty() && !attachment.url.is_empty();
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
                                    .button(if downloading {
                                        "下载中…"
                                    } else {
                                        "播放 / 打开"
                                    })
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
                        ui.text(format!(
                            "[附件] {} ({})",
                            attachment.filename, attachment.mime_type
                        ))
                        .text_sm()
                        .muted();
                    }
                }
            }
            if !repo_file_refs.is_empty() {
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(6)
                    .children(|ui| {
                        ui.text("仓库文件").text_sm().muted();
                        for rel in repo_file_refs {
                            if ui
                                .button(format!("打开 {rel}"))
                                .outline()
                                .small()
                                .clicked()
                            {
                                result.open_repo_file = Some(rel.clone());
                            }
                        }
                    });
            }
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

fn format_shanghai_time(timestamp: &str) -> Option<String> {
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
    let utc_seconds = days * 86400 + hour * 3600 + minute * 60 + second - offset_seconds;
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

/// Formats an ISO-8601/RFC3339 timestamp in Asia/Shanghai (UTC+8) as `MM-DD HH:MM`.
fn short_time(timestamp: &str) -> String {
    format_shanghai_time(timestamp).unwrap_or_else(|| timestamp.to_string())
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

        match self.screen {
            Screen::Login => self.login_ui(ui),
            Screen::Workspace => self.workspace_ui(ui),
        }
    }
}

fn main() -> Result<(), cpui::Error> {
    let options = Options::new("GTeam")
        .size(1180.0, 780.0)
        .min_size(920.0, 620.0);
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
}
