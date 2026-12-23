//! GTeam v0.6 CPUI Native Client — Phase 1 PoC.

mod client;
mod preview;
mod protocol;
mod runner_engine;
mod runner_sandbox;

use std::collections::{HashMap, HashSet};
use std::path::Path;

use cpui::{App, Appearance, IconName, Options, Sizing, Ui, Waker};

use crate::client::{ClientCommand, ClientEvent, ClientHandle, WsStatus};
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

    // Chat composer state: mentions, reply quote, image attachments.
    pending_mentions: Vec<ChatMention>,
    reply_to_message: Option<ChatMessage>,
    attachment_path_input: String,
    attachment_uploading: bool,
    pending_attachments: Vec<String>,
    attachment_bitmaps: HashMap<String, cpui::Bitmap>,
    attachment_requests: HashSet<String>,

    // Runner repo binding.
    repo_root_input: String,
    repo_enabled: bool,
    repo_bound: bool,

    // Winc preview + editor.
    preview_engine: PreviewEngine,
    preview_source: String,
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
            attachment_uploading: false,
            pending_attachments: Vec::new(),
            attachment_bitmaps: HashMap::new(),
            attachment_requests: HashSet::new(),
            repo_root_input: String::new(),
            repo_enabled: false,
            repo_bound: false,
            preview_engine: PreviewEngine::new(),
            preview_source: SAMPLE_MARKDOWN.to_string(),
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
                self.attachment_uploading = false;
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    for id in attachment_ids {
                        if !self.pending_attachments.contains(&id) {
                            self.pending_attachments.push(id);
                        }
                    }
                    self.attachment_path_input.clear();
                    self.status_message = Some("图片已上传，发送消息时将一并提交".into());
                }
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
                self.attachment_uploading = false;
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
        self.attachment_uploading = false;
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
        self.attachment_uploading = false;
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
            runner_mode: "builtin_readonly".into(),
            enabled,
        });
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
            self.status_message = Some("请输入图片文件路径".into());
            return;
        }
        match client::validate_attachment_path(Path::new(&path_str)) {
            Ok((_filename, _mime, _size)) => {
                self.attachment_uploading = true;
                self.send_cmd(ClientCommand::UploadAttachment {
                    project_id,
                    file_path: path_str,
                });
            }
            Err(error) => {
                self.status_message = Some(format!("附件校验失败：{error}"));
            }
        }
    }

    fn send_chat_message(&mut self) {
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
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
        let path = Path::new(&path_str);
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
                self.preview_status = Some(format!("已加载代码文件：{path_str}"));
            }
            Err(_) => self.preview_status = Some("文件不是有效 UTF-8，无法预览".into()),
        }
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
                    .children(|ui| match self.active_tab {
                        WorkspaceTab::Chat => self.chat_ui(ui),
                        WorkspaceTab::Decisions => self.decisions_ui(ui),
                        WorkspaceTab::Preview => self.preview_ui(ui),
                    });
            });
        });

        if tab != self.active_tab {
            self.switch_tab(tab);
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

        let mut select_project: Option<String> = None;
        let mut refresh_projects = false;
        let mut return_login = false;
        let mut enable_seat = false;
        let mut toggle_seat = false;
        let mut bind_clicked = false;
        let mut unbind_clicked = false;
        let mut binding_changed = false;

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
                        if !offline && ui.button("刷新").small().ghost().clicked() {
                            refresh_projects = true;
                        }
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

        if refresh_projects {
            self.send_cmd(ClientCommand::FetchProjects);
        }
        if let Some(project_id) = select_project {
            self.select_project(project_id);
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
        let messages = self.chat_messages.clone();
        let seats = self.seats.clone();
        let reply_to = self.reply_to_message.clone();
        let pending_attachments = self.pending_attachments.clone();
        let theme = ui.theme();
        let needs_repo_hint = !self.repo_bound;
        let needs_seat_hint = !self.has_enabled_own_seat();
        let mut refresh = false;
        let mut send_requested = false;
        let mut cancel_task: Option<String> = None;
        let mut quote_target: Option<ChatMessage> = None;
        let mut add_mention: Option<ChatMention> = None;
        let mut clear_reply = false;
        let mut remove_attachment: Option<String> = None;
        let mut upload_requested = false;
        let mut fetch_requests: Vec<(String, String)> = Vec::new();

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

            if needs_repo_hint || needs_seat_hint {
                let mut hints: Vec<&str> = Vec::new();
                if needs_repo_hint {
                    hints.push("尚未绑定本地仓库：在左侧「本地仓库绑定」填写仓库路径并点击「绑定并上线」");
                }
                if needs_seat_hint {
                    hints.push("我的 Agent 席位尚未启用：在左侧「Agent 席位」点击「启用我的席位」");
                }
                ui.alert(hints.join("；"))
                    .title("快速开始 · 聊天仍可正常使用")
                    .primary();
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
                        ui.text("暂无消息。在下方输入消息，使用 @Agent 名称 可触发内置只读 Runner。")
                            .muted();
                    }
                    for message in &messages {
                        let card = message_card(ui, message, &self.attachment_bitmaps);
                        if card.quote_requested {
                            quote_target = Some(message.clone());
                        }
                        fetch_requests.extend(card.attachment_fetches);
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

            if !pending_attachments.is_empty() {
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(6)
                    .children(|ui| {
                        ui.text("待发送图片").text_sm().muted();
                        for id in &pending_attachments {
                            let label = format!("图片 {} ×", short_id(id));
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
                        .placeholder("/path/to/image.png · PNG/JPEG/WEBP/GIF ≤10MB")
                        .mono()
                        .small()
                        .w(320);
                    let can_upload = !self.attachment_uploading
                        && !self.attachment_path_input.trim().is_empty();
                    if ui
                        .button(if self.attachment_uploading {
                            "上传中…"
                        } else {
                            "上传图片"
                        })
                        .outline()
                        .small()
                        .icon(IconName::Paperclip)
                        .disabled(!can_upload)
                        .loading(self.attachment_uploading)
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
                        .placeholder("输入消息… 使用 @Agent 名称 触发内置 Runner")
                        .submitted();
                    if ui
                        .button("发送")
                        .primary()
                        .icon(IconName::Send)
                        .clicked()
                        || submitted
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
                    let card = message_card(ui, message, &self.attachment_bitmaps);
                    if card.quote_requested {
                        quote_target = Some(message.clone());
                    }
                    fetch_requests.extend(card.attachment_fetches);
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
        let mut mode = self.preview_mode;
        let mut load_requested = false;
        let mut sample_requested = false;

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
                    ui.spacer();
                    ui.text_input(&mut self.preview_file_path)
                        .placeholder("/path/to/file.md / .rs / .png")
                        .mono()
                        .small()
                        .w(260);
                    if ui
                        .button("加载文件")
                        .outline()
                        .small()
                        .icon(IconName::FolderOpen)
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
}

fn is_previewable_image_attachment(attachment: &ChatAttachment) -> bool {
    let mime = attachment.mime_type.to_ascii_lowercase();
    let mime = mime.split(';').next().unwrap_or("").trim();
    matches!(mime, "image/png" | "image/jpeg" | "image/webp" | "image/gif")
}

fn message_excerpt(message: &ChatMessage, max_chars: usize) -> String {
    let source = if !message.content.trim().is_empty() {
        message.content.trim().to_string()
    } else if let Some(first) = message.attachments.first() {
        format!("[图片] {}", first.filename)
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
                if is_previewable_image_attachment(attachment) {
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
                        ui.text(&attachment.filename).text_sm().muted();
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
                } else {
                    ui.text(format!(
                        "[附件] {} ({})",
                        attachment.filename, attachment.mime_type
                    ))
                    .text_sm()
                    .muted();
                }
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
