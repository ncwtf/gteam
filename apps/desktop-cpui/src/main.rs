#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! GTeam native desktop client.

mod chat_markdown;
mod docs_ux;
mod cli_adapter;
mod client;
mod project_doc_upload;
mod live_markdown;
mod native_io;
mod notify;
mod office_preview;
mod onboarding;
mod preview;
mod protocol;
mod runner_engine;
mod runner_sandbox;
mod session_store;
mod invite_prompt;
mod tray;
mod update;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use cpui::{
    Align, App, AppControl, Appearance, CursorIcon, IconName, Key, KeyCode, Options, Place,
    Shortcut, Side, Ui, Waker, Window,
};

use crate::chat_markdown::{ChatMarkdown, ChatMarkdownCache, ChatMdBlock, ChatMdLine, ChatMdRun};
use crate::cli_adapter::{CliAdapterConfig, CliPreset, RunnerMode};
use crate::client::{
    ClientCommand, ClientEvent, ClientHandle, WsStatus, message_mentions_user,
};
use crate::native_io::{MediaKind, MediaTempCache, NativeIoEvent};
use crate::live_markdown::{
    apply_live_block_edit, normalize_newlines, split_markdown_blocks,
};
use crate::office_preview::OfficePreview;
use crate::onboarding::{McpClient, McpPathMode, TutorialStep};
use crate::preview::{DocLinkTarget, DocumentFileKind, PreviewEngine, resolve_doc_link};
use crate::protocol::{
    AgentRulesResponse, AgentSeat, ChatAttachment, ChatMention, ChatMessage, ChatMessageReaction,
    BotWebhook, BotWebhookProjectOption, BotWebhookTestResult, ChatTopic,
    PersonalBotTask, PersonalBotSummary, Project, ProjectDocument, ProjectFolder, RunnerTask, TeamInvite,
    TeamMember, UpdateCheckInfo, User, WorkRole, extract_chat_topics, parse_gteam_invite_link,
};
use crate::runner_engine::RunnerProgress;
use crate::session_store::{AppSettings, NotificationMode};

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
    A[群聊消息 @Agent] --> B[内置只读 AI 助手]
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
enum LoginView {
    Login,
    ForgotPassword,
    JoinInvite,
}

/// A folder or document target for the docs tree's rename/delete dialogs.
#[derive(Clone)]
enum DocsManageTarget {
    Folder(ProjectFolder),
    Document(ProjectDocument),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WorkspaceTab {
    Chat,
    BotTasks,
}

const PROJECT_ACCENT_PRESETS: [(&str, &str); 8] = [
    ("#2563EB", "晴空蓝"),
    ("#0891B2", "湖泊青"),
    ("#059669", "翡翠绿"),
    ("#D97706", "琥珀橙"),
    ("#DC2626", "朱砂红"),
    ("#7C3AED", "暮光紫"),
    ("#DB2777", "莓果粉"),
    ("#4F46E5", "靛青蓝"),
];

fn parse_hex_color(raw: &str) -> Option<cpui::Color> {
    let s = raw.trim();
    let hex = s.strip_prefix('#').unwrap_or(s);
    if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(hex, 16).ok().map(cpui::Color::hex)
}

fn deterministic_project_accent_hex(project_id: &str) -> &'static str {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in project_id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    PROJECT_ACCENT_PRESETS[(hash as usize) % PROJECT_ACCENT_PRESETS.len()].0
}

fn project_accent_color(project: &Project) -> cpui::Color {
    if let Some(color) = project.accent_color.as_deref().and_then(parse_hex_color) {
        return color;
    }
    parse_hex_color(deterministic_project_accent_hex(&project.id))
        .unwrap_or_else(|| cpui::Color::hex(0x2563eb))
}

fn project_accent_color_for_task(task: &PersonalBotTask, projects: &[Project]) -> cpui::Color {
    if let Some(color) = task.project_accent_color.as_deref().and_then(parse_hex_color) {
        return color;
    }
    if let Some(proj) = projects.iter().find(|p| p.id == task.project_id) {
        return project_accent_color(proj);
    }
    parse_hex_color(deterministic_project_accent_hex(&task.project_id))
        .unwrap_or_else(|| cpui::Color::hex(0x2563eb))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SettingsTab {
    General,
    RolesAndPrompts,
    McpAndAgent,
    PersonalBot,
    About,
}

impl SettingsTab {
    const ALL: [SettingsTab; 5] = [
        SettingsTab::General,
        SettingsTab::RolesAndPrompts,
        SettingsTab::McpAndAgent,
        SettingsTab::PersonalBot,
        SettingsTab::About,
    ];

    fn label(self) -> &'static str {
        match self {
            SettingsTab::General => "通用",
            SettingsTab::RolesAndPrompts => "角色与提示词",
            SettingsTab::McpAndAgent => "MCP 与本机 Agent",
            SettingsTab::PersonalBot => "个人 Bot",
            SettingsTab::About => "关于与更新",
        }
    }
}

/// Active team display info shown in the bottom-left user card and profile popup.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ProfileTeamInfo {
    team_name: String,
    role: String,
}

/// Resolves the active team name/role from `user.teams`, falling back to the member-role state
/// and a sensible default role.
fn resolve_profile_team_info(
    me: &User,
    active_team_id: Option<&str>,
    fallback_role: Option<&str>,
    is_admin: bool,
) -> ProfileTeamInfo {
    let active_team_id = active_team_id.map(str::trim).filter(|id| !id.is_empty());
    let team = active_team_id
        .and_then(|id| me.teams.iter().find(|team| team.team_id.trim() == id))
        .or_else(|| {
            active_team_id.and_then(|_| {
                me.teams
                    .iter()
                    .find(|team| !team.team_id.trim().is_empty())
            })
        })
        .or_else(|| me.teams.first());
    let fallback_role = fallback_role
        .map(str::trim)
        .filter(|role| !role.is_empty())
        .map(str::to_string);
    if let Some(team) = team {
        let role = if !team.role.trim().is_empty() {
            team.role.trim().to_string()
        } else if team.is_admin || is_admin {
            "管理员".to_string()
        } else {
            fallback_role.unwrap_or_else(|| "成员".to_string())
        };
        let team_name = if !team.team_name.trim().is_empty() {
            team.team_name.trim().to_string()
        } else {
            "当前团队".to_string()
        };
        return ProfileTeamInfo { team_name, role };
    }
    let role = if let Some(role) = fallback_role {
        role
    } else if is_admin {
        "管理员".to_string()
    } else {
        "成员".to_string()
    };
    ProfileTeamInfo {
        team_name: "未加入团队".to_string(),
        role,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DecisionFilter {
    Decisions,
    Artifacts,
}

/// Normalized lifecycle stage of a personal-bot task shown in the task queue view.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BotTaskStage {
    PendingClaim,
    InProgress,
    ReadyForReview,
    Approved,
    Dismissed,
    Unknown,
}

impl BotTaskStage {
    fn is_open(self) -> bool {
        matches!(
            self,
            BotTaskStage::PendingClaim | BotTaskStage::InProgress | BotTaskStage::ReadyForReview
        )
    }

    fn label(self) -> &'static str {
        match self {
            BotTaskStage::PendingClaim => "待认领",
            BotTaskStage::InProgress => "处理中",
            BotTaskStage::ReadyForReview => "待拍板",
            BotTaskStage::Approved => "已采纳",
            BotTaskStage::Dismissed => "已忽略",
            BotTaskStage::Unknown => "待处理",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BotTaskFilter {
    All,
    PendingClaim,
    InProgress,
    ReadyForReview,
    Done,
    GroupDecisions,
    GroupArtifacts,
}

impl BotTaskFilter {
    const ALL: [BotTaskFilter; 7] = [
        BotTaskFilter::All,
        BotTaskFilter::PendingClaim,
        BotTaskFilter::InProgress,
        BotTaskFilter::ReadyForReview,
        BotTaskFilter::Done,
        BotTaskFilter::GroupDecisions,
        BotTaskFilter::GroupArtifacts,
    ];

    fn label(self) -> &'static str {
        match self {
            BotTaskFilter::All => "全部",
            BotTaskFilter::PendingClaim => "待认领",
            BotTaskFilter::InProgress => "处理中",
            BotTaskFilter::ReadyForReview => "待我拍板",
            BotTaskFilter::Done => "已处理",
            BotTaskFilter::GroupDecisions => "群内决策",
            BotTaskFilter::GroupArtifacts => "群内产出",
        }
    }

    fn decision_filter(self) -> Option<DecisionFilter> {
        match self {
            BotTaskFilter::GroupDecisions => Some(DecisionFilter::Decisions),
            BotTaskFilter::GroupArtifacts => Some(DecisionFilter::Artifacts),
            _ => None,
        }
    }

    fn matches(self, task: &PersonalBotTask) -> bool {
        let stage = bot_task_stage(task);
        match self {
            BotTaskFilter::All => true,
            BotTaskFilter::PendingClaim => stage == BotTaskStage::PendingClaim,
            BotTaskFilter::InProgress => stage == BotTaskStage::InProgress,
            BotTaskFilter::ReadyForReview => stage == BotTaskStage::ReadyForReview,
            BotTaskFilter::Done => {
                matches!(stage, BotTaskStage::Approved | BotTaskStage::Dismissed)
            }
            BotTaskFilter::GroupDecisions | BotTaskFilter::GroupArtifacts => false,
        }
    }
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
    Office,
    Media,
    Binary,
}

/// A document link activation captured while rendering Markdown/Office content.
#[derive(Debug, Clone, PartialEq, Eq)]
struct DocLinkClick {
    target: String,
    new_window: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DocsCreateMode {
    Document,
    Folder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OfficeViewAction {
    PrevPage,
    NextPage,
    SelectSheet(usize),
    OpenSystem,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ProjectModalMode {
    Create,
    Edit(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum BotWebhookUiAction {
    Refresh,
    Select(Option<String>),
    Save,
    Delete,
    Test,
    SetIdentityMode(String),
}

#[derive(Default)]
struct SettingsActions {
    theme: Option<bool>,
    notification_mode: Option<NotificationMode>,
    cleanup_cache: bool,
    open_tutorial: bool,
    open_server_switcher: bool,
    select_role: Option<String>,
    copy: Option<(String, String)>,
    seat_toggle: Option<bool>,
    pick_repo: bool,
    bind_repo: bool,
    unbind_repo: bool,
    apply_runner: bool,
    preset: Option<CliPreset>,
    check_update: bool,
    download_update: Option<(String, String, String)>,
    sync_mcp_paths: bool,
    open_url: Option<String>,
    mcp_copy: bool,
    mcp_write: bool,
    close: bool,
    load_bot_webhooks: bool,
    bot_webhook: Option<BotWebhookUiAction>,
}

#[derive(Default)]
struct TutorialActions {
    skip: bool,
    next: bool,
    prev: bool,
    complete: bool,
    select_role: Option<String>,
    copy: Option<(String, String)>,
    mcp_copy: bool,
    mcp_write: bool,
    pick_repo: bool,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct McpPanelActions {
    copy: bool,
    write: bool,
}

/// Shared MCP configuration panel used by both Settings and the first-login tutorial.
fn render_mcp_config_panel(
    ui: &mut Ui<'_>,
    client: &mut McpClient,
    mode: &mut McpPathMode,
    enable_channel: &mut bool,
    server_url: &str,
    team_name: &str,
) -> McpPanelActions {
    let mut actions = McpPanelActions::default();
    ui.flow().w_fill().gap(4).children(|ui| {
        for option in McpClient::ALL {
            let active = *client == option;
            let clicked = if active {
                ui.button(option.label()).primary().small().clicked()
            } else {
                ui.button(option.label()).outline().small().clicked()
            };
            if clicked && !active {
                *client = option;
            }
        }
    });
    ui.text(client.hint()).text_sm().muted();
    ui.text("运行模式").text_sm().muted();
    ui.segmented(mode).children(|group| {
        group.item(McpPathMode::Native, "本机模式");
        group.item(McpPathMode::WslLinux, "WSL (Linux) 模式");
    });
    let binary_path = onboarding::detect_gteam_mcp_binary(*mode);
    let target_path = onboarding::agent_config_path(*client, *mode);
    ui.text(format!("gteam-mcp 路径：{binary_path}"))
        .text_sm()
        .mono()
        .selectable();
    ui.text(format!("目标配置文件：{}", target_path.display()))
        .text_sm()
        .muted()
        .selectable();
    if *client == McpClient::ClaudeCode {
        ui.checkbox(enable_channel, "启用 Channel / Events 实时推送");
    }
    let channel_enabled = *client == McpClient::ClaudeCode && *enable_channel;
    let snippet_options = onboarding::McpConfigOptions::new(server_url)
        .with_channel(channel_enabled)
        .with_mode(*mode)
        .with_team_name(team_name);
    let snippet = onboarding::mcp_config_snippet_for_options(*client, &snippet_options);
    ui.text("配置只写入 GTEAM_TEAMS（服务器地址与团队名）和 GTEAM_CRED_HELPER，不写入任何令牌；令牌由 GTeam 客户端保存在系统凭据库，gteam-mcp 通过 gteam-cred 自动读取。")
        .text_sm()
        .muted()
        .selectable();
    ui.column()
        .w_fill()
        .p(8)
        .bg_muted()
        .bordered()
        .rounded_md()
        .children(|ui| {
            ui.scroll().w_fill().max_h(160).children(|ui| {
                ui.text(&snippet).mono().text_sm().selectable();
            });
        });
    ui.row().w_fill().items_center().gap(8).children(|ui| {
        if ui.button("复制配置").outline().small().clicked() {
            actions.copy = true;
        }
        if ui.button("一键写入配置").primary().small().clicked() {
            actions.write = true;
        }
    });
    actions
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

/// Serialized upload work item so attachment responses always match the pending entry.
enum PendingUploadJob {
    Bytes {
        project_id: String,
        local_id: u64,
        filename: String,
        mime_type: String,
        bytes: Vec<u8>,
    },
    Path {
        project_id: String,
        local_id: u64,
        path: PathBuf,
    },
}

impl PendingUploadJob {
    fn local_id(&self) -> u64 {
        match self {
            PendingUploadJob::Bytes { local_id, .. } | PendingUploadJob::Path { local_id, .. } => {
                *local_id
            }
        }
    }
}

/// Per-project composer draft saved when switching projects.
#[derive(Clone, Default)]
struct ProjectDraftState {
    chat_draft: String,
    pending_attachments: Vec<PendingAttachment>,
    reply_target: Option<ChatMessage>,
}

/// Auxiliary composer state persisted alongside a project draft.
#[derive(Clone, Default)]
struct ProjectDraftExtras {
    pending_upload_queue: VecDeque<u64>,
    pending_mentions: Vec<ChatMention>,
    send_error: Option<String>,
    sending: bool,
}

/// Local AI task currently executing on this client (never derived from stale server history).
#[derive(Clone)]
struct ActiveAiTask {
    task_id: String,
    project_id: String,
    adapter_or_name: String,
    prompt_summary: String,
    round: u32,
    step_label: Option<String>,
    tool_calls: Vec<String>,
    output_summary: Option<String>,
    status: String,
    started_at_ms: u64,
    last_update_ms: u64,
}

/// Remote/local task progress is considered stale after two minutes without an update.
const AI_TASK_STALE_TIMEOUT_MS: u64 = 120_000;

/// Full-size image shown in the centered lightbox overlay.
#[derive(Clone)]
struct LightboxImage {
    attachment_id: String,
    filename: String,
    bitmap: Option<cpui::Bitmap>,
}

/// One image attachment in the chat lightbox gallery.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ChatImageGalleryEntry {
    project_id: String,
    attachment_id: String,
    filename: String,
    url: String,
}

/// Grouping of `@` mention candidates in the picker popup.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MentionCandidateKind {
    PersonalBot,
    Member,
    AgentSeat,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MentionCandidate {
    kind: MentionCandidateKind,
    id: String,
    label: String,
    /// Personal-bot handle used as the inserted `@handle` token when in default bot mode.
    handle: String,
    /// True when a personal Bot is configured to display as its bound account identity.
    uses_account_identity: bool,
    online: bool,
    avatar_url: Option<String>,
}

impl MentionCandidate {
    fn insert_label(&self) -> &str {
        if self.kind == MentionCandidateKind::PersonalBot
            && !self.uses_account_identity
            && !self.handle.trim().is_empty()
        {
            self.handle.trim()
        } else {
            self.label.trim()
        }
    }

    fn to_mention(&self) -> ChatMention {
        let label = self.insert_label();
        match self.kind {
            MentionCandidateKind::Member => ChatMention::user(&self.id, label),
            MentionCandidateKind::PersonalBot | MentionCandidateKind::AgentSeat => {
                ChatMention::agent_seat(&self.id, label)
            }
        }
    }
}

/// One row displayed in the member list modal.
#[derive(Clone)]
struct MemberRowData {
    name: String,
    role: String,
    badges: Vec<&'static str>,
    avatar_url: Option<String>,
    is_ai: bool,
    online: Option<bool>,
    adapter: Option<String>,
    mention: ChatMention,
}

/// State for a secondary project-document window (`project-doc-<doc_id>`).
#[derive(Debug, Clone)]
struct DocsTreeDragState {
    item: docs_ux::DocMoveItem,
    start_pos: (f32, f32),
    active: bool,
}

struct ExtraDocWindowState {
    doc_id: String,
    document: ProjectDocument,
    loading: bool,
    error: Option<String>,
    content_text: String,
    content_bytes: Vec<u8>,
    preview_kind: PreviewKind,
    bitmap: Option<cpui::Bitmap>,
    office: Option<OfficePreview>,
    office_markdown: Option<(String, winc_preview::markdown::Markdown)>,
    office_zoom: f32,
    sheet_index: usize,
    pdf_page: usize,
    pdf_bitmap: Option<cpui::Bitmap>,
    pdf_notice: Option<String>,
    media_kind: Option<MediaKind>,
    image_preview: preview::ImagePreviewState,
    status: Option<String>,
}

impl ExtraDocWindowState {
    fn new(document: ProjectDocument) -> Self {
        let preview_kind = document_preview_kind(&document);
        Self {
            doc_id: document.id.clone(),
            document,
            loading: true,
            error: None,
            content_text: String::new(),
            content_bytes: Vec::new(),
            preview_kind,
            bitmap: None,
            office: None,
            office_markdown: None,
            office_zoom: 1.0,
            sheet_index: 0,
            pdf_page: 0,
            pdf_bitmap: None,
            pdf_notice: None,
            media_kind: None,
            image_preview: preview::ImagePreviewState::new(),
            status: None,
        }
    }

    fn apply_content(
        &mut self,
        document: ProjectDocument,
        content_bytes: Vec<u8>,
        text_content: Option<String>,
    ) {
        self.loading = false;
        self.error = None;
        self.doc_id = document.id.clone();
        self.document = document.clone();
        self.content_bytes = content_bytes.clone();
        self.content_text = text_content.clone().unwrap_or_default();
        self.bitmap = None;
        self.office = None;
        self.office_markdown = None;
        self.pdf_bitmap = None;
        self.pdf_notice = None;
        self.media_kind = None;
        self.office_zoom = 1.0;
        self.sheet_index = 0;
        self.pdf_page = 0;
        self.image_preview.reset_fit();

        let file_name = document_display_name(&document);
        let mime = document.mime_type.as_deref().unwrap_or("");
        let is_file = document.kind.as_deref() == Some("file");
        if !is_file {
            let text = text_content.unwrap_or_else(|| {
                preview::sniff_text_content(&content_bytes)
                    .unwrap_or_else(|| String::from_utf8_lossy(&content_bytes).into_owned())
            });
            self.content_text = text;
            self.preview_kind = if is_markdown_document(&document) {
                PreviewKind::Markdown
            } else {
                PreviewKind::Code
            };
            self.status = Some(format!("已打开文档：{}", doc_title(&document)));
            return;
        }
        match preview::classify_document_file(&file_name, mime, &content_bytes) {
            DocumentFileKind::Image => {
                if let Some(bitmap) = decode_document_image(&document, &content_bytes) {
                    self.preview_kind = PreviewKind::Image;
                    self.bitmap = Some(bitmap);
                } else {
                    self.preview_kind = PreviewKind::Binary;
                    self.status = Some("图片解码失败，可用系统默认应用打开".into());
                }
            }
            DocumentFileKind::Svg
            | DocumentFileKind::Pdf
            | DocumentFileKind::Office
            | DocumentFileKind::Html => {
                let parsed = office_preview::parse_office_or_pdf(&file_name, &content_bytes);
                self.preview_kind = PreviewKind::Office;
                if let OfficePreview::DocxMarkdown { markdown, .. }
                | OfficePreview::HtmlSafe { markdown, .. } = &parsed
                {
                    self.office_markdown =
                        Some((document.id.clone(), winc_preview::markdown::parse(markdown)));
                }
                if let OfficePreview::Pdf {
                    rendered_pages,
                    notice,
                    ..
                } = &parsed
                {
                    self.pdf_bitmap = rendered_pages
                        .first()
                        .and_then(|page| pdf_page_to_bitmap(page));
                    self.pdf_notice = notice.clone();
                }
                self.office = Some(parsed);
            }
            DocumentFileKind::AudioVideo => {
                self.preview_kind = PreviewKind::Media;
                self.media_kind = document_media_kind(&document);
            }
            DocumentFileKind::Text => {
                let text = text_content
                    .or_else(|| preview::sniff_text_content(&content_bytes))
                    .unwrap_or_else(|| String::from_utf8_lossy(&content_bytes).into_owned());
                self.content_text = text;
                self.preview_kind = if is_markdown_document(&document) {
                    PreviewKind::Markdown
                } else {
                    PreviewKind::Code
                };
            }
            DocumentFileKind::Binary => {
                self.preview_kind = PreviewKind::Binary;
            }
        }
    }
}

/// 5px vertical drag handle placed on the right edge of a sidebar. Updates `width` live while
/// dragging and returns `true` on the frame the mouse is released (caller should persist it).
fn sidebar_resize_handle_ui(
    ui: &mut Ui<'_>,
    width: &mut f32,
    drag: &mut Option<(f32, f32)>,
    window_width: f32,
    min_width: f32,
    max_width: f32,
) -> bool {
    let theme = ui.theme();
    let dragging = drag.is_some();
    let (_, response) = ui
        .column()
        .w(5.0)
        .h_fill()
        .when(dragging, |style| style.bg(theme.accent.alpha(0.45)))
        .hover(|style| style.bg(theme.accent.alpha(0.32)))
        .children_with_response(|_| {});
    if response.hovered() || dragging {
        ui.set_cursor(CursorIcon::ResizeHorizontal);
    }
    let pointer = ui.pointer();
    let pressed = ui.input().pressed;
    let down = ui.input().down;
    let released = ui.input().released;
    if drag.is_none() && ((pressed && response.hovered()) || response.pressed()) {
        if let Some((x, _)) = pointer {
            *drag = Some((x, *width));
        }
    }
    let mut persist = false;
    if let Some((start_x, start_width)) = *drag {
        if let Some((x, _)) = pointer {
            *width = session_store::clamp_sidebar_width(
                start_width + (x - start_x),
                window_width,
                min_width,
                max_width,
            );
        }
        if !down || released {
            *drag = None;
            persist = true;
        }
    }
    *width = session_store::clamp_sidebar_width(*width, window_width, min_width, max_width);
    persist
}

/// How a chat attachment's "打开" action should be handled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChatAttachmentOpenRoute {
    /// Open in the built-in attachment preview window (code/text, Markdown, HTML, SVG,
    /// spreadsheet, Word, PPT, PDF).
    BuiltinPreview,
    /// Hand off to the OS default application (archives, executables, other binaries).
    SystemOpen,
}

/// Pending open operation waiting for an attachment's bytes to download.
#[derive(Clone)]
struct PendingAttachmentOpen {
    route: ChatAttachmentOpenRoute,
    attachment: ChatAttachment,
}

/// Independent built-in preview window state for a chat attachment.
struct ChatAttachmentPreviewState {
    attachment: ChatAttachment,
    filename: String,
    mime_type: String,
    bytes: Vec<u8>,
    preview_kind: PreviewKind,
    content_text: String,
    bitmap: Option<cpui::Bitmap>,
    office: Option<OfficePreview>,
    office_markdown: Option<winc_preview::markdown::Markdown>,
    office_zoom: f32,
    sheet_index: usize,
    pdf_page: usize,
    pdf_bitmap: Option<cpui::Bitmap>,
    pdf_notice: Option<String>,
    image_preview: preview::ImagePreviewState,
    status: Option<String>,
}

impl ChatAttachmentPreviewState {
    fn new(attachment: ChatAttachment, bytes: Vec<u8>) -> Self {
        let filename = attachment.filename.trim().to_string();
        let filename = if filename.is_empty() {
            "附件".to_string()
        } else {
            filename
        };
        let mime_type = attachment.mime_type.clone();
        let mut state = Self {
            attachment,
            filename,
            mime_type,
            bytes,
            preview_kind: PreviewKind::Binary,
            content_text: String::new(),
            bitmap: None,
            office: None,
            office_markdown: None,
            office_zoom: 1.0,
            sheet_index: 0,
            pdf_page: 0,
            pdf_bitmap: None,
            pdf_notice: None,
            image_preview: preview::ImagePreviewState::new(),
            status: None,
        };
        state.apply_content();
        state
    }

    fn parse_office_into_state(&mut self) {
        let parsed = office_preview::parse_office_or_pdf(&self.filename, &self.bytes);
        if let OfficePreview::DocxMarkdown { markdown, .. }
        | OfficePreview::HtmlSafe { markdown, .. } = &parsed
        {
            self.office_markdown = Some(winc_preview::markdown::parse(markdown));
        }
        if let OfficePreview::SvgRaster { source, .. } = &parsed {
            self.content_text = source.clone();
        }
        if let OfficePreview::Pdf {
            rendered_pages,
            notice,
            ..
        } = &parsed
        {
            self.pdf_bitmap = rendered_pages.first().and_then(pdf_page_to_bitmap);
            self.pdf_notice = notice.clone();
        }
        self.office = Some(parsed);
        self.preview_kind = PreviewKind::Office;
    }

    fn apply_content(&mut self) {
        self.bitmap = None;
        self.office = None;
        self.office_markdown = None;
        self.office_zoom = 1.0;
        self.sheet_index = 0;
        self.pdf_page = 0;
        self.pdf_bitmap = None;
        self.pdf_notice = None;
        self.image_preview.reset_fit();
        self.content_text.clear();
        self.status = Some(format!("已打开附件：{}", self.filename));

        let name = self.filename.clone();
        let mime = self.mime_type.clone();
        let ext = attachment_extension_lower(&name);
        if matches!(
            ext.as_str(),
            "docx"
                | "docm"
                | "dotx"
                | "dotm"
                | "xlsx"
                | "xlsm"
                | "csv"
                | "tsv"
                | "tab"
                | "pptx"
                | "pptm"
                | "pdf"
                | "html"
                | "htm"
                | "xhtml"
                | "svg"
                | "xls"
                | "doc"
                | "ppt"
                | "epub"
        ) {
            self.parse_office_into_state();
            return;
        }
        if is_markdown_file_name(&name) {
            self.content_text = preview::sniff_text_content(&self.bytes)
                .unwrap_or_else(|| String::from_utf8_lossy(&self.bytes).into_owned());
            self.preview_kind = PreviewKind::Markdown;
            return;
        }
        match preview::classify_document_file(&name, &mime, &self.bytes) {
            DocumentFileKind::Image => match decode_attachment_image(&name, &mime, &self.bytes) {
                Ok(bitmap) => {
                    self.bitmap = Some(bitmap);
                    self.preview_kind = PreviewKind::Image;
                }
                Err(_) => {
                    self.preview_kind = PreviewKind::Binary;
                    self.status = Some("图片解码失败，可用系统程序打开".into());
                }
            },
            DocumentFileKind::AudioVideo => {
                self.preview_kind = PreviewKind::Binary;
                self.status = Some("音视频附件请用系统程序打开".into());
            }
            DocumentFileKind::Svg
            | DocumentFileKind::Pdf
            | DocumentFileKind::Office
            | DocumentFileKind::Html => {
                self.parse_office_into_state();
            }
            DocumentFileKind::Text => {
                self.content_text = preview::decode_file_text(&name, &mime, &self.bytes)
                    .or_else(|| preview::sniff_text_content(&self.bytes))
                    .unwrap_or_else(|| String::from_utf8_lossy(&self.bytes).into_owned());
                self.preview_kind = PreviewKind::Code;
            }
            DocumentFileKind::Binary => {
                self.preview_kind = PreviewKind::Binary;
            }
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
    /// Isolated feedback for the login / forgot-password / invite-join cards.
    auth_feedback: Option<(bool, String)>,
    login_loading: bool,
    login_view: LoginView,
    reset_code: String,
    reset_password: String,
    reset_confirm: String,
    reset_sending_code: bool,
    reset_submitting: bool,
    reset_cooldown_until_ms: u64,
    join_invite_input: String,
    join_name: String,
    join_password: String,

    // Auth/session.
    me: User,
    user_id: String,
    user_name: String,
    user_email: String,
    ws_status: WsStatus,
    avatar_cache: HashMap<String, Option<cpui::Bitmap>>,
    avatar_fetching: HashSet<String>,
    nickname_input: String,

    // Workspace data.
    projects: Vec<Project>,
    selected_project: Option<String>,
    chat_fetch_gen: u64,
    /// Full chat timeline for the 群聊 view (kept isolated from decisions/artifacts).
    chat_messages: Vec<ChatMessage>,
    /// Per-project chat cache so switching projects shows cached history immediately.
    chat_cache: HashMap<String, Vec<ChatMessage>>,
    chat_has_more_cache: HashMap<String, bool>,
    /// Per-project composer drafts (text, pending attachments, reply target, mentions).
    project_drafts: HashMap<String, ProjectDraftState>,
    project_draft_extras: HashMap<String, ProjectDraftExtras>,
    /// ID of the first unread message while the "以下为新消息" divider is visible.
    new_messages_divider_before_id: Option<String>,
    pending_unread_divider: bool,
    pending_unread_divider_from: Option<String>,
    /// Message IDs mentioning the user in the active project before they were viewed.
    active_unread_mention_ids: Vec<String>,
    unread_counts: HashMap<String, usize>,
    unread_mentions: HashMap<String, Vec<String>>,
    /// Whether the main window currently has OS keyboard focus and is visible.
    window_focused: bool,
    /// Pending cross-platform window attention request while unfocused.
    pending_attention: Option<cpui::Attention>,
    /// Requests `ui.cancel_attention()` on the next frame (e.g. when focus returns).
    pending_cancel_attention: bool,
    /// Last window title sent to CPUI, to avoid redundant OS title updates.
    last_window_title: String,
    /// Last Dock / taskbar badge sent to CPUI, to avoid redundant OS badge updates.
    last_badge_text: Option<String>,
    /// Messages cache for the 待我拍板 / 产出 view, filtered by `decision_filter`.
    decision_messages: Vec<ChatMessage>,
    seats: Vec<AgentSeat>,
    tasks: Vec<RunnerTask>,
    active_runner_task: Option<ActiveAiTask>,
    ai_task_drawer_open: bool,
    active_tab: WorkspaceTab,
    decision_filter: DecisionFilter,
    message_input: String,
    /// Message id whose hover action bar was visible on the previous frame.
    hovered_chat_message_id: Option<String>,
    /// Floating hover action bar rect from the previous frame (keeps it open while clicked).
    hover_action_bar_rect: Option<cpui::Rect>,
    /// Bubble rects of visible chat messages from the latest frame (jump-to-quote).
    chat_message_rects: HashMap<String, cpui::Rect>,
    /// Message to scroll to (clicked quote), retried while older pages load.
    pending_jump_message_id: Option<String>,
    pending_jump_loading: bool,
    /// Temporarily highlighted message and when the highlight expires.
    highlighted_message: Option<(String, std::time::Instant)>,
    /// User has scrolled away from the newest message.
    chat_scrolled_away: bool,
    /// New messages that arrived while scrolled up.
    chat_new_below_count: usize,
    invite_ai_tab: bool,
    update_downloading: bool,
    update_downloaded_bytes: u64,
    update_total_bytes: Option<u64>,
    update_install_status: Option<(bool, String)>,
    quit_for_update: bool,
    mcp_sync_done: bool,

    // Personal-bot task queue（「待我拍板 / 产出」）.
    bot_tasks: Vec<PersonalBotTask>,
    bot_tasks_filter: BotTaskFilter,
    /// Isolated local feedback for the task queue view: `(message, is_error)`.
    bot_tasks_feedback: Option<(String, bool)>,
    bot_tasks_manual_refresh: bool,
    highlighted_bot_task_id: Option<String>,
    bot_task_result_inputs: HashMap<String, String>,
    bot_task_busy: HashSet<String>,
    pending_open_bot_doc_id: Option<String>,

    // Chat `#话题` autocomplete, filter dropdown and active filter.
    project_topics: Vec<ChatTopic>,
    topic_highlight: usize,
    topic_dismissed_text: Option<String>,
    topic_fetch_query: Option<String>,
    topic_filter_open: bool,
    active_topic_filter: Option<String>,

    // Chat composer state: mentions, reply quote, media attachments.
    pending_mentions: Vec<ChatMention>,
    reply_to_message: Option<ChatMessage>,
    pending_attachments: Vec<PendingAttachment>,
    pending_upload_queue: VecDeque<u64>,
    pending_upload_jobs: VecDeque<PendingUploadJob>,
    upload_in_flight: Option<(String, u64)>,
    next_attachment_local_id: u64,
    attachment_bitmaps: HashMap<String, cpui::Bitmap>,
    cached_attachment_paths: HashMap<String, PathBuf>,
    attachment_requests: HashSet<String>,
    /// Maps composer local attachment ids to server attachment ids so late thumbnails are
    /// never dropped after upload completion clears the pending entry.
    pending_attachment_id_by_local: HashMap<u64, String>,
    /// Image fetch/decode failures keyed by attachment id (never silently swallowed).
    attachment_bitmap_errors: HashMap<String, String>,
    /// Non-image attachment open failures keyed by attachment id.
    attachment_open_errors: HashMap<String, String>,
    /// Pending "打开" operations waiting for attachment bytes.
    attachment_open_requests: HashMap<String, PendingAttachmentOpen>,
    /// Independent built-in chat attachment preview windows keyed by attachment id.
    chat_attachment_preview_windows: HashMap<String, ChatAttachmentPreviewState>,
    /// Preview window keys to open/focus on the next frame (set from async events).
    pending_chat_preview_windows: Vec<String>,
    media_downloading: HashSet<String>,
    media_cache: MediaTempCache,
    sending_message: bool,
    send_error: Option<String>,
    messages_has_more: bool,
    loading_older_messages: bool,
    mention_picker_open: bool,
    mention_highlight: usize,
    mention_dismissed_text: Option<String>,
    pending_focus_chat_input: bool,
    pending_chat_cursor_end: bool,
    member_modal_open: bool,
    chat_markdown_cache: ChatMarkdownCache,
    chat_tail_id: Option<String>,
    chat_has_new_below: bool,
    lightbox_image: Option<LightboxImage>,
    clipboard_paste_latched: bool,

    // Native I/O (file pickers / clipboard / media temp open events).
    native_tx: Sender<NativeIoEvent>,
    native_rx: Receiver<NativeIoEvent>,

    // First-login tutorial + settings modal.
    tutorial_open: bool,
    tutorial_step: TutorialStep,
    tutorial_mcp_client: McpClient,
    tutorial_mcp_path_mode: McpPathMode,
    tutorial_mcp_enable_channel: bool,
    tutorial_feedback: Option<(bool, String)>,
    settings_open: bool,
    settings_tab: SettingsTab,
    settings_mcp_client: McpClient,
    settings_mcp_path_mode: McpPathMode,
    settings_mcp_enable_channel: bool,
    settings_feedback: Option<(bool, String)>,

    // Personal Bot outgoing Webhook settings (设置 → 个人 Bot).
    bot_webhooks_loading: bool,
    bot_webhooks_loaded: bool,
    bot_webhook_busy: bool,
    bot_webhook_personal_bot: PersonalBotSummary,
    bot_webhooks: Vec<BotWebhook>,
    bot_webhook_projects: Vec<BotWebhookProjectOption>,
    /// Selected rule id; None means "新建规则" draft.
    bot_webhook_selected: Option<String>,
    bot_webhook_name: String,
    /// Empty string = all projects.
    bot_webhook_project: String,
    bot_webhook_url: String,
    bot_webhook_enabled: bool,
    bot_webhook_event_mention: bool,
    bot_webhook_event_reply: bool,
    bot_webhook_event_task: bool,
    /// Write-only secret input; never filled from the server.
    bot_webhook_secret: String,
    bot_webhook_clear_secret: bool,
    bot_webhook_delete_confirm: bool,
    bot_webhook_feedback: Option<(bool, String)>,
    bot_webhook_test_result: Option<(String, BotWebhookTestResult)>,

    // Personal profile popup (moved out of Settings to the bottom-left sidebar entry).
    profile_open: bool,
    profile_feedback: Option<(bool, String)>,

    // Project management modals (create / edit / delete) & archived toggle.
    project_modal_mode: Option<ProjectModalMode>,
    project_modal_name: String,
    project_modal_desc: String,
    project_modal_git_url: String,
    project_modal_accent_color: String,
    project_modal_team_id: String,
    project_modal_error: Option<String>,
    project_modal_busy: bool,
    project_delete_target: Option<(String, String)>,
    project_delete_error: Option<String>,
    project_delete_busy: bool,
    show_archived_projects: bool,

    // Multi-server switcher modal.
    server_switcher_open: bool,
    server_switcher_url: String,
    server_switcher_label: String,
    server_switcher_error: Option<String>,

    // Persisted sidebar / doc-tree widths + live drag state (start pointer x, start width).
    main_sidebar_width: f32,
    docs_tree_width: f32,
    main_sidebar_drag: Option<(f32, f32)>,
    docs_tree_drag: Option<(f32, f32)>,

    // Member modal + admin invite management.
    members_feedback: Option<(bool, String)>,
    invites: Vec<TeamInvite>,
    invite_expires_days_input: String,
    invite_max_uses_input: String,
    invites_loading: bool,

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

    // System tray lifecycle.
    tray: Option<tray::TrayHandle>,
    quitting: bool,
    pending_hide_main: bool,
    main_opened: bool,
    main_hidden: bool,

    // Independent 「项目文档」 window state.
    docs_loaded_project: Option<String>,
    /// Set when the folder/document list fetch failed for the selected project, so the
    /// 「项目文档」 window leaves the loading state and shows the error (「刷新」 retries).
    docs_load_error: Option<(String, String)>,
    doc_folders: Vec<ProjectFolder>,
    doc_documents: Vec<ProjectDocument>,
    docs_search: String,
    expanded_folders: HashSet<String>,
    docs_selected_folder: Option<String>,
    docs_selected_id: Option<String>,
    docs_current: Option<ProjectDocument>,
    docs_editing: bool,
    /// Whether a code/config document is shown in the direct editor instead of the
    /// default read-only syntax-highlighted preview.
    doc_code_edit_mode: bool,
    docs_loading_content: bool,
    docs_content_error: Option<String>,
    docs_content_text: String,
    docs_content_bytes: Vec<u8>,
    docs_status: Option<String>,
    /// True while a manual project-docs upload batch is running.
    docs_uploading: bool,
    /// Failures collected during the current upload batch.
    docs_upload_failures: Vec<String>,
    /// Document to select once the list reloads after an upload.
    docs_select_after_upload: Option<String>,
    /// Upload result kept across the reload that follows an upload.
    docs_status_after_upload: Option<String>,
    docs_preview_kind: PreviewKind,
    docs_bitmap: Option<cpui::Bitmap>,
    docs_preview_engine: PreviewEngine,
    docs_markdown_parsed_text: Option<String>,
    docs_office: Option<OfficePreview>,
    docs_office_cache: HashMap<String, OfficePreview>,
    /// On-demand loaded text document contents keyed by document id.
    docs_text_cache: HashMap<String, String>,
    docs_office_markdown: Option<(String, winc_preview::markdown::Markdown)>,
    docs_office_zoom: f32,
    docs_sheet_index: usize,
    docs_pdf_page: usize,
    docs_pdf_bitmap: Option<cpui::Bitmap>,
    docs_pdf_notice: Option<String>,
    docs_media_kind: Option<MediaKind>,
    image_preview: preview::ImagePreviewState,
    lightbox_preview: preview::ImagePreviewState,
    docs_dirty: bool,
    docs_edit_gen: u64,
    docs_saving: bool,
    docs_saving_gen: u64,
    docs_last_saved_label: Option<String>,
    docs_save_error: Option<String>,
    docs_create_mode: Option<DocsCreateMode>,
    docs_create_name: String,
    docs_create_parent: Option<String>,
    docs_create_error: Option<String>,
    docs_rename_target: Option<DocsManageTarget>,
    docs_rename_input: String,
    docs_rename_error: Option<String>,
    docs_delete_target: Option<DocsManageTarget>,
    docs_move_target: Option<docs_ux::DocMoveItem>,
    docs_drag_state: Option<DocsTreeDragState>,
    /// Remote update arrived while the open document has unsaved edits.
    docs_remote_conflict: bool,
    /// Next content response should replace the editor even if dirty (「加载最新版」).
    docs_force_reload: bool,
    /// Background revalidation is in flight; keep showing the cached body.
    docs_background_refresh: bool,
    docs_window_was_focused: bool,
    docs_window_seen_open: bool,
    last_docs_freshness_ms: u64,
    docs_ws_was_authenticated: bool,
    docs_window_applied_maximized: bool,
    last_docs_window_size: (f32, f32),
    last_docs_window_size_save_ms: u64,
    expanded_chat_messages: HashSet<String>,
    bot_tasks_project_scope: docs_ux::AcceptanceProjectScope,
    /// Block index currently expanded for in-place live editing (WYSIWYG Markdown view).
    docs_live_editing_block: Option<usize>,
    /// Exact byte range `(start, end)` in `docs_content_text` owned by `docs_editor_buffer`.
    docs_live_editing_range: Option<(usize, usize)>,
    /// Text buffer bound to the currently edited Markdown block.
    docs_editor_buffer: String,
    /// Secondary document windows keyed by window name (`project-doc-<doc_id>`).
    extra_doc_windows: HashMap<String, ExtraDocWindowState>,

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

    // Main window geometry tracking for persistence.
    last_window_size: (f32, f32),
    last_window_size_save_ms: u64,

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
        let main_sidebar_width = session_store::clamp_sidebar_width(
            settings.main_sidebar_width(),
            settings.window_width,
            session_store::SIDEBAR_MIN_WIDTH,
            session_store::SIDEBAR_MAX_WIDTH,
        );
        let docs_tree_width = session_store::clamp_sidebar_width(
            settings.docs_tree_width(),
            settings.window_width,
            session_store::DOCS_TREE_MIN_WIDTH,
            session_store::DOCS_TREE_MAX_WIDTH,
        );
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
            auth_feedback: None,
            login_loading: false,
            login_view: LoginView::Login,
            reset_code: String::new(),
            reset_password: String::new(),
            reset_confirm: String::new(),
            reset_sending_code: false,
            reset_submitting: false,
            reset_cooldown_until_ms: 0,
            join_invite_input: String::new(),
            join_name: String::new(),
            join_password: String::new(),
            me: User::default(),
            user_id: String::new(),
            user_name: String::new(),
            user_email: String::new(),
            ws_status: WsStatus::Disconnected,
            avatar_cache: HashMap::new(),
            avatar_fetching: HashSet::new(),
            nickname_input: String::new(),
            projects: Vec::new(),
            selected_project: None,
            chat_fetch_gen: 0,
            chat_messages: Vec::new(),
            chat_cache: HashMap::new(),
            chat_has_more_cache: HashMap::new(),
            project_drafts: HashMap::new(),
            project_draft_extras: HashMap::new(),
            new_messages_divider_before_id: None,
            pending_unread_divider: false,
            pending_unread_divider_from: None,
            active_unread_mention_ids: Vec::new(),
            unread_counts: HashMap::new(),
            unread_mentions: HashMap::new(),
            window_focused: true,
            pending_attention: None,
            pending_cancel_attention: false,
            last_window_title: "GTeam".to_string(),
            last_badge_text: None,
            decision_messages: Vec::new(),
            seats: Vec::new(),
            tasks: Vec::new(),
            active_runner_task: None,
            ai_task_drawer_open: false,
            active_tab: WorkspaceTab::Chat,
            decision_filter: DecisionFilter::Decisions,
            message_input: String::new(),
            hovered_chat_message_id: None,
            hover_action_bar_rect: None,
            chat_message_rects: HashMap::new(),
            pending_jump_message_id: None,
            pending_jump_loading: false,
            highlighted_message: None,
            chat_scrolled_away: false,
            chat_new_below_count: 0,
            invite_ai_tab: false,
            update_downloading: false,
            update_downloaded_bytes: 0,
            update_total_bytes: None,
            update_install_status: None,
            quit_for_update: false,
            mcp_sync_done: false,
            bot_tasks: Vec::new(),
            bot_tasks_filter: BotTaskFilter::All,
            bot_tasks_feedback: None,
            bot_tasks_manual_refresh: false,
            highlighted_bot_task_id: None,
            bot_task_result_inputs: HashMap::new(),
            bot_task_busy: HashSet::new(),
            pending_open_bot_doc_id: None,
            project_topics: Vec::new(),
            topic_highlight: 0,
            topic_dismissed_text: None,
            topic_fetch_query: None,
            topic_filter_open: false,
            active_topic_filter: None,
            pending_mentions: Vec::new(),
            reply_to_message: None,
            pending_attachments: Vec::new(),
            pending_upload_queue: VecDeque::new(),
            pending_upload_jobs: VecDeque::new(),
            upload_in_flight: None,
            next_attachment_local_id: 1,
            attachment_bitmaps: HashMap::new(),
            cached_attachment_paths: HashMap::new(),
            attachment_requests: HashSet::new(),
            pending_attachment_id_by_local: HashMap::new(),
            attachment_bitmap_errors: HashMap::new(),
            attachment_open_errors: HashMap::new(),
            attachment_open_requests: HashMap::new(),
            chat_attachment_preview_windows: HashMap::new(),
            pending_chat_preview_windows: Vec::new(),
            media_downloading: HashSet::new(),
            media_cache: MediaTempCache::new(),
            sending_message: false,
            send_error: None,
            messages_has_more: false,
            loading_older_messages: false,
            mention_picker_open: false,
            mention_highlight: 0,
            mention_dismissed_text: None,
            pending_focus_chat_input: false,
            pending_chat_cursor_end: false,
            member_modal_open: false,
            chat_markdown_cache: ChatMarkdownCache::default(),
            chat_tail_id: None,
            chat_has_new_below: false,
            lightbox_image: None,
            clipboard_paste_latched: false,
            native_tx,
            native_rx,
            tutorial_open: false,
            tutorial_step: TutorialStep::Workspace,
            tutorial_mcp_client: McpClient::ClaudeCode,
            tutorial_mcp_path_mode: McpPathMode::Native,
            tutorial_mcp_enable_channel: false,
            tutorial_feedback: None,
            settings_open: false,
            settings_tab: SettingsTab::General,
            settings_mcp_client: McpClient::ClaudeCode,
            settings_mcp_path_mode: McpPathMode::Native,
            settings_mcp_enable_channel: false,
            settings_feedback: None,
            bot_webhooks_loading: false,
            bot_webhooks_loaded: false,
            bot_webhook_busy: false,
            bot_webhook_personal_bot: PersonalBotSummary::default(),
            bot_webhooks: Vec::new(),
            bot_webhook_projects: Vec::new(),
            bot_webhook_selected: None,
            bot_webhook_name: String::new(),
            bot_webhook_project: String::new(),
            bot_webhook_url: String::new(),
            bot_webhook_enabled: true,
            bot_webhook_event_mention: true,
            bot_webhook_event_reply: true,
            bot_webhook_event_task: true,
            bot_webhook_secret: String::new(),
            bot_webhook_clear_secret: false,
            bot_webhook_delete_confirm: false,
            bot_webhook_feedback: None,
            bot_webhook_test_result: None,
            profile_open: false,
            profile_feedback: None,
            project_modal_mode: None,
            project_modal_name: String::new(),
            project_modal_desc: String::new(),
            project_modal_git_url: String::new(),
            project_modal_accent_color: String::new(),
            project_modal_team_id: String::new(),
            project_modal_error: None,
            project_modal_busy: false,
            project_delete_target: None,
            project_delete_error: None,
            project_delete_busy: false,
            show_archived_projects: false,
            server_switcher_open: false,
            server_switcher_url: String::new(),
            server_switcher_label: String::new(),
            server_switcher_error: None,
            main_sidebar_width,
            docs_tree_width,
            main_sidebar_drag: None,
            docs_tree_drag: None,
            members_feedback: None,
            invites: Vec::new(),
            invite_expires_days_input: "7".to_string(),
            invite_max_uses_input: "20".to_string(),
            invites_loading: false,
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
            tray: None,
            quitting: false,
            pending_hide_main: false,
            main_opened: false,
            main_hidden: false,
            docs_loaded_project: None,
            docs_load_error: None,
            doc_folders: Vec::new(),
            doc_documents: Vec::new(),
            docs_search: String::new(),
            expanded_folders: HashSet::new(),
            docs_selected_folder: None,
            docs_selected_id: None,
            docs_current: None,
            docs_editing: false,
            doc_code_edit_mode: false,
            docs_loading_content: false,
            docs_content_error: None,
            docs_content_text: String::new(),
            docs_content_bytes: Vec::new(),
            docs_status: None,
            docs_uploading: false,
            docs_upload_failures: Vec::new(),
            docs_select_after_upload: None,
            docs_status_after_upload: None,
            docs_preview_kind: PreviewKind::Markdown,
            docs_bitmap: None,
            docs_preview_engine: PreviewEngine::new(),
            docs_markdown_parsed_text: None,
            docs_office: None,
            docs_office_cache: HashMap::new(),
            docs_text_cache: HashMap::new(),
            docs_office_markdown: None,
            docs_office_zoom: 1.0,
            docs_sheet_index: 0,
            docs_pdf_page: 0,
            docs_pdf_bitmap: None,
            docs_pdf_notice: None,
            docs_media_kind: None,
            image_preview: preview::ImagePreviewState::new(),
            lightbox_preview: preview::ImagePreviewState::new(),
            docs_dirty: false,
            docs_edit_gen: 0,
            docs_saving: false,
            docs_saving_gen: 0,
            docs_last_saved_label: None,
            docs_save_error: None,
            docs_create_mode: None,
            docs_create_name: String::new(),
            docs_create_parent: None,
            docs_create_error: None,
            docs_rename_target: None,
            docs_rename_input: String::new(),
            docs_rename_error: None,
            docs_delete_target: None,
            docs_move_target: None,
            docs_drag_state: None,
            docs_remote_conflict: false,
            docs_force_reload: false,
            docs_background_refresh: false,
            docs_window_was_focused: false,
            docs_window_seen_open: false,
            last_docs_freshness_ms: 0,
            docs_ws_was_authenticated: false,
            docs_window_applied_maximized: false,
            last_docs_window_size: (0.0, 0.0),
            last_docs_window_size_save_ms: 0,
            expanded_chat_messages: HashSet::new(),
            bot_tasks_project_scope: docs_ux::AcceptanceProjectScope::AllProjects,
            docs_live_editing_block: None,
            docs_live_editing_range: None,
            docs_editor_buffer: String::new(),
            extra_doc_windows: HashMap::new(),
            runner_mode,
            cli_preset,
            cli_adapter_name,
            cli_program,
            cli_args_input,
            repo_root_input: String::new(),
            repo_enabled: false,
            repo_bound: false,
            last_window_size: (session_store::DEFAULT_WINDOW_WIDTH, session_store::DEFAULT_WINDOW_HEIGHT),
            last_window_size_save_ms: 0,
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
                    self.auth_feedback = None;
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

    fn set_status(&mut self, message: impl Into<String>) {
        self.status_message = Some(sanitize_user_feedback(&message.into()));
    }

    fn set_auth_feedback(&mut self, is_error: bool, message: impl Into<String>) {
        self.auth_feedback = Some((is_error, sanitize_user_feedback(&message.into())));
    }

    fn set_settings_feedback(&mut self, is_error: bool, message: impl Into<String>) {
        self.settings_feedback = Some((is_error, sanitize_user_feedback(&message.into())));
    }

    fn set_profile_feedback(&mut self, is_error: bool, message: impl Into<String>) {
        self.profile_feedback = Some((is_error, sanitize_user_feedback(&message.into())));
    }

    fn set_members_feedback(&mut self, is_error: bool, message: impl Into<String>) {
        self.members_feedback = Some((is_error, sanitize_user_feedback(&message.into())));
    }

    fn set_tutorial_feedback(&mut self, is_error: bool, message: impl Into<String>) {
        self.tutorial_feedback = Some((is_error, sanitize_user_feedback(&message.into())));
    }

    fn can_manage_invites(&self) -> bool {
        self.is_admin
            || self.team_members.iter().any(|member| {
                member.user_id == self.user_id && (member.is_owner || member.is_admin)
            })
    }

    // -----------------------------------------------------------------------
    // Per-project drafts, unread tracking, profile/avatar, AI task state
    // -----------------------------------------------------------------------

    fn record_project_last_read(&mut self, project_id: &str, message: &ChatMessage) {
        if message.id.trim().is_empty() {
            return;
        }
        if self.settings.last_read_message_ids.get(project_id).map(String::as_str)
            == Some(message.id.as_str())
        {
            return;
        }
        let new_ts = message.created_at.clone().unwrap_or_default();
        if let Some(existing_ts) = self.settings.last_read_timestamps.get(project_id)
            && !existing_ts.trim().is_empty()
            && !new_ts.trim().is_empty()
            && new_ts.as_str() < existing_ts.as_str()
        {
            return;
        }
        self.settings
            .last_read_message_ids
            .insert(project_id.to_string(), message.id.clone());
        if !new_ts.is_empty() {
            self.settings
                .last_read_timestamps
                .insert(project_id.to_string(), new_ts);
        }
        self.save_settings();
    }

    fn save_outgoing_project_draft(&mut self, project_id: &str) {
        self.chat_cache
            .insert(project_id.to_string(), self.chat_messages.clone());
        self.chat_has_more_cache
            .insert(project_id.to_string(), self.messages_has_more);
        let draft = ProjectDraftState {
            chat_draft: std::mem::take(&mut self.message_input),
            pending_attachments: std::mem::take(&mut self.pending_attachments),
            reply_target: self.reply_to_message.take(),
        };
        let extras = ProjectDraftExtras {
            pending_upload_queue: std::mem::take(&mut self.pending_upload_queue),
            pending_mentions: std::mem::take(&mut self.pending_mentions),
            send_error: self.send_error.take(),
            sending: self.sending_message,
        };
        self.project_drafts.insert(project_id.to_string(), draft);
        self.project_draft_extras
            .insert(project_id.to_string(), extras);
        self.sending_message = false;
    }

    fn restore_project_draft(&mut self, project_id: &str) {
        self.message_input.clear();
        self.pending_attachments.clear();
        self.pending_upload_queue.clear();
        self.reply_to_message = None;
        self.pending_mentions.clear();
        self.send_error = None;
        self.sending_message = false;
        if let Some(draft) = self.project_drafts.remove(project_id) {
            self.message_input = draft.chat_draft;
            self.pending_attachments = draft.pending_attachments;
            self.reply_to_message = draft.reply_target;
        }
        if let Some(extras) = self.project_draft_extras.remove(project_id) {
            self.pending_upload_queue = extras.pending_upload_queue;
            self.pending_mentions = extras.pending_mentions;
            self.send_error = extras.send_error;
            self.sending_message = extras.sending;
        }
    }

    fn mark_project_read_on_enter(&mut self, project_id: &str) {
        let last_read = self
            .settings
            .last_read_message_ids
            .get(project_id)
            .cloned()
            .filter(|id| !id.trim().is_empty());
        let unread_count = self.unread_counts.get(project_id).copied().unwrap_or(0);
        let mention_ids = self.unread_mentions.remove(project_id).unwrap_or_default();
        let cached = self.chat_messages.clone();
        let latest_id = cached
            .iter()
            .rev()
            .find(|message| !message.id.trim().is_empty())
            .map(|message| message.id.clone());
        let has_unread = unread_count > 0
            || !mention_ids.is_empty()
            || last_read
                .as_deref()
                .is_some_and(|last| latest_id.as_deref().is_some_and(|latest| latest != last));
        self.unread_counts.remove(project_id);
        if !has_unread {
            self.active_unread_mention_ids.clear();
            return;
        }
        if let Some(first) = find_first_unread_id(&cached, last_read.as_deref()) {
            self.new_messages_divider_before_id = Some(first);
            self.pending_unread_divider = false;
            self.pending_unread_divider_from = None;
        } else {
            self.pending_unread_divider = true;
            self.pending_unread_divider_from = last_read.clone();
        }
        let mut active_mentions = mention_ids;
        if active_mentions.is_empty() && !cached.is_empty() {
            let start = last_read
                .as_deref()
                .and_then(|last| cached.iter().position(|message| message.id == last))
                .map(|index| index + 1)
                .unwrap_or(0);
            for message in cached.iter().skip(start) {
                if message_mentions_user(message, &self.me)
                    && !message.id.is_empty()
                    && !active_mentions.contains(&message.id)
                {
                    active_mentions.push(message.id.clone());
                }
            }
        }
        if let Some(last) = cached.last() {
            self.record_project_last_read(project_id, last);
        } else if let Some(last_mention) = active_mentions.last() {
            self.settings
                .last_read_message_ids
                .insert(project_id.to_string(), last_mention.clone());
            self.save_settings();
        }
        self.active_unread_mention_ids = active_mentions;
    }

    fn request_avatar_fetch(&mut self, avatar_url: &str) {
        let url = avatar_url.trim();
        if url.is_empty() || self.avatar_cache.contains_key(url) {
            return;
        }
        if self.avatar_fetching.insert(url.to_string()) {
            self.send_cmd(ClientCommand::FetchAvatar {
                avatar_url: url.to_string(),
            });
        }
    }

    fn request_visible_avatars(&mut self) {
        let mut urls: Vec<String> = Vec::new();
        if let Some(url) = self
            .me
            .avatar_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
        {
            urls.push(url.to_string());
        }
        for member in &self.team_members {
            if let Some(url) = member
                .avatar_url
                .as_deref()
                .map(str::trim)
                .filter(|url| !url.is_empty())
            {
                urls.push(url.to_string());
            }
        }
        for message in &self.chat_messages {
            if let Some(url) = message
                .sender_avatar_url
                .as_deref()
                .map(str::trim)
                .filter(|url| !url.is_empty())
            {
                urls.push(url.to_string());
            }
            if is_self_message(message, &self.user_id)
                && let Some(url) = self
                    .me
                    .avatar_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|url| !url.is_empty())
            {
                urls.push(url.to_string());
            }
        }
        for seat in &self.seats {
            if let Some(url) = seat
                .owner_avatar_url
                .as_deref()
                .map(str::trim)
                .filter(|url| !url.is_empty())
            {
                urls.push(url.to_string());
            }
        }
        for url in urls {
            self.request_avatar_fetch(&url);
        }
    }

    fn apply_profile_updated(&mut self, user: User) {
        let display_name = if user.name.trim().is_empty() {
            user.email.clone()
        } else {
            user.name.trim().to_string()
        };
        self.me = user.clone();
        self.user_id = user.id.clone();
        self.user_name = display_name.clone();
        self.user_email = user.email.clone();
        if !user.email.trim().is_empty() {
            self.settings.email = user.email.trim().to_string();
            self.email = self.settings.email.clone();
        }
        self.nickname_input = display_name.clone();
        for member in &mut self.team_members {
            if member.user_id == user.id {
                member.name = display_name.clone();
                if !user.email.trim().is_empty() {
                    member.email = Some(user.email.clone());
                }
                member.avatar_url = user.avatar_url.clone();
            }
        }
        update_user_messages(
            &mut self.chat_messages,
            &user.id,
            &display_name,
            user.avatar_url.as_deref(),
        );
        update_user_messages(
            &mut self.decision_messages,
            &user.id,
            &display_name,
            user.avatar_url.as_deref(),
        );
        for cache in self.chat_cache.values_mut() {
            update_user_messages(
                cache,
                &user.id,
                &display_name,
                user.avatar_url.as_deref(),
            );
        }
        if let Some(url) = user
            .avatar_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
        {
            // Refresh cached bytes in case the avatar mutated behind the same URL.
            self.avatar_cache.remove(url);
            self.avatar_fetching.remove(url);
            self.request_avatar_fetch(url);
        }
        self.request_visible_avatars();
        self.set_profile_feedback(false, "个人资料已更新");
    }

    fn save_nickname(&mut self) {
        match client::validate_nickname(&self.nickname_input) {
            Ok(name) => {
                self.nickname_input = name.clone();
                self.send_cmd(ClientCommand::UpdateNickname { name });
                self.set_profile_feedback(false, "正在保存昵称…");
            }
            Err(error) => {
                self.set_profile_feedback(true, format!("昵称保存失败：{error}"));
            }
        }
    }

    fn pick_avatar_file(&mut self) {
        let picked = rfd::FileDialog::new()
            .set_title("选择头像图片")
            .add_filter("图片 (PNG/JPG/WebP/GIF)", &["png", "jpg", "jpeg", "webp", "gif"])
            .pick_file();
        let Some(path) = picked else {
            return;
        };
        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("avatar.png")
            .to_string();
        let mime_type = match path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            _ => "",
        };
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) => {
                self.set_profile_feedback(true, format!("读取头像失败：{error}"));
                return;
            }
        };
        match client::validate_avatar_upload(&file_name, mime_type, &bytes) {
            Ok((file_name, mime_type)) => {
                self.send_cmd(ClientCommand::UploadAvatar {
                    file_name,
                    mime_type,
                    bytes,
                });
                self.set_profile_feedback(false, "正在上传头像…");
            }
            Err(error) => {
                self.set_profile_feedback(true, format!("头像校验失败：{error}"));
            }
        }
    }

    fn clear_active_task(&mut self, task_id: Option<&str>) {
        let should_clear = match task_id {
            None => true,
            Some(task_id) => self
                .active_runner_task
                .as_ref()
                .is_some_and(|task| task.task_id == task_id),
        };
        if should_clear {
            self.active_runner_task = None;
            self.ai_task_drawer_open = false;
        }
    }

    fn expire_stale_active_task(&mut self, now_ms: u64) {
        let Some(task) = self.active_runner_task.as_ref() else {
            return;
        };
        let wrong_project = self
            .selected_project
            .as_deref()
            .is_some_and(|selected| selected != task.project_id);
        let stale = now_ms.saturating_sub(task.last_update_ms) > AI_TASK_STALE_TIMEOUT_MS;
        if wrong_project || stale {
            self.active_runner_task = None;
            self.ai_task_drawer_open = false;
        }
    }

    fn apply_task_progress(&mut self, adapter_or_name: String, progress: RunnerProgress) {
        let now = current_epoch_ms();
        let terminal = matches!(progress.status.as_str(), "completed" | "failed" | "canceled");
        let same_project = self.selected_project.as_deref() == Some(progress.project_id.as_str());
        let active_match = self
            .active_runner_task
            .as_ref()
            .is_some_and(|task| task.task_id == progress.task_id);
        if terminal {
            if active_match {
                self.clear_active_task(None);
            }
            let _ = same_project;
            return;
        }
        let existing = self
            .active_runner_task
            .as_ref()
            .filter(|task| task.task_id == progress.task_id);
        let started_at_ms = existing.map(|task| task.started_at_ms).unwrap_or(now);
        let existing_tools = existing
            .map(|task| task.tool_calls.clone())
            .unwrap_or_default();
        let tool_calls = if progress.tool_calls.is_empty() {
            existing_tools
        } else {
            progress.tool_calls
        };
        let adapter_or_name = if adapter_or_name.trim().is_empty() {
            "AI 助手".to_string()
        } else {
            adapter_or_name
        };
        self.active_runner_task = Some(ActiveAiTask {
            task_id: progress.task_id,
            project_id: progress.project_id,
            adapter_or_name,
            prompt_summary: progress.prompt_summary,
            round: progress.round,
            step_label: progress.step_label,
            tool_calls,
            output_summary: progress.output_summary,
            status: progress.status,
            started_at_ms,
            last_update_ms: now,
        });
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
        self.settings_feedback = None;
        if tab == SettingsTab::PersonalBot {
            self.fetch_bot_webhooks();
        }
        self.request_visible_avatars();
    }

    fn active_profile_team_id(&self) -> Option<String> {
        if let Some(selected) = self.selected_project.as_deref()
            && let Some(team_id) = self
                .projects
                .iter()
                .find(|project| project.id == selected)
                .map(|project| project.team_id.trim().to_string())
                .filter(|team_id| !team_id.is_empty())
        {
            return Some(team_id);
        }
        if let Some(team_id) = self
            .member_role_team_id
            .as_deref()
            .map(str::trim)
            .filter(|team_id| !team_id.is_empty())
        {
            return Some(team_id.to_string());
        }
        self.me
            .teams
            .iter()
            .map(|team| team.team_id.trim())
            .find(|team_id| !team_id.is_empty())
            .map(str::to_string)
    }

    fn profile_team_info(&self) -> ProfileTeamInfo {
        resolve_profile_team_info(
            &self.me,
            self.active_profile_team_id().as_deref(),
            self.member_role.as_deref(),
            self.is_admin,
        )
    }

    fn open_profile(&mut self) {
        self.profile_open = true;
        self.profile_feedback = None;
        let display_name = if !self.user_name.trim().is_empty() {
            self.user_name.trim().to_string()
        } else if !self.me.name.trim().is_empty() {
            self.me.name.trim().to_string()
        } else {
            self.user_email.trim().to_string()
        };
        self.nickname_input = display_name;
        self.request_visible_avatars();
    }

    fn open_tutorial(&mut self) {
        self.tutorial_open = true;
        self.tutorial_step = TutorialStep::Workspace;
        self.tutorial_feedback = None;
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
                let Some(bitmap) = cpui::Bitmap::from_rgba(width, height, rgba) else {
                    if let Some(id) = self.pending_attachment_id_by_local.get(&local_id).cloned() {
                        self.attachment_bitmap_errors
                            .insert(id, "缩略图解码失败".to_string());
                    }
                    return;
                };
                let mut attachment_id = self.pending_attachment_id_by_local.get(&local_id).cloned();
                if let Some(pending) = self
                    .pending_attachments
                    .iter_mut()
                    .find(|pending| pending.local_id == local_id)
                {
                    pending.bitmap = Some(bitmap.clone());
                    if pending.attachment_id.is_some() {
                        attachment_id = pending.attachment_id.clone();
                    }
                } else {
                    for draft in self.project_drafts.values_mut() {
                        if let Some(pending) = draft
                            .pending_attachments
                            .iter_mut()
                            .find(|pending| pending.local_id == local_id)
                        {
                            pending.bitmap = Some(bitmap.clone());
                            if pending.attachment_id.is_some() {
                                attachment_id = pending.attachment_id.clone();
                            }
                            break;
                        }
                    }
                }
                // Even if upload already finished (or the composer was cleared), resolve the
                // server attachment id and keep the decoded thumbnail available for the bubble.
                if let Some(id) = attachment_id {
                    self.attachment_bitmaps.insert(id.clone(), bitmap);
                    self.attachment_bitmap_errors.remove(&id);
                    self.pending_attachment_id_by_local.remove(&local_id);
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
                self.cached_attachment_paths
                    .insert(attachment_id.clone(), path.clone());
                spawn_open_with_system(path);
            }
            NativeIoEvent::DocsAutosaveDue(generation) => {
                if generation == self.docs_edit_gen && self.docs_dirty && !self.docs_saving {
                    self.start_docs_save();
                }
            }
            NativeIoEvent::FileSaved { path } => {
                self.set_status(format!("已保存到本地：{}", path.display()));
                self.docs_status = Some(sanitize_user_feedback(&format!(
                    "已保存到本地：{}",
                    path.display()
                )));
            }
            NativeIoEvent::Error(message) => {
                self.set_status(message);
            }
        }
    }

    fn apply_attachment_uploaded_for_project(
        &mut self,
        project_id: &str,
        attachment_ids: Vec<String>,
    ) {
        let active = self.selected_project.as_deref() == Some(project_id);
        let mut uploaded_id: Option<String> = None;
        let mut uploaded_local: Option<(u64, String)> = None;
        let mut bitmap_to_cache: Option<(String, cpui::Bitmap)> = None;
        if active {
            let local_id = self
                .pending_upload_queue
                .pop_front()
                .or_else(|| {
                    self.pending_attachments
                        .iter()
                        .find(|pending| pending.uploading)
                        .map(|pending| pending.local_id)
                });
            if let Some(local_id) = local_id
                && let Some(pending) = self
                    .pending_attachments
                    .iter_mut()
                    .find(|pending| pending.local_id == local_id)
            {
                pending.uploading = false;
                pending.error = None;
                pending.attachment_id = attachment_ids.first().cloned();
                uploaded_id = pending.attachment_id.clone();
                if let Some(id) = pending.attachment_id.clone() {
                    uploaded_local = Some((local_id, id));
                }
                if let (Some(id), Some(bitmap)) =
                    (pending.attachment_id.clone(), pending.bitmap.clone())
                {
                    bitmap_to_cache = Some((id, bitmap));
                }
            }
        } else if self.project_drafts.contains_key(project_id) {
            let local_id = self
                .project_draft_extras
                .get_mut(project_id)
                .and_then(|extras| extras.pending_upload_queue.pop_front())
                .or_else(|| {
                    self.project_drafts
                        .get(project_id)
                        .and_then(|draft| {
                            draft
                                .pending_attachments
                                .iter()
                                .find(|pending| pending.uploading)
                                .map(|pending| pending.local_id)
                        })
                });
            if let Some(local_id) = local_id
                && let Some(draft) = self.project_drafts.get_mut(project_id)
                && let Some(pending) = draft
                    .pending_attachments
                    .iter_mut()
                    .find(|pending| pending.local_id == local_id)
            {
                pending.uploading = false;
                pending.error = None;
                pending.attachment_id = attachment_ids.first().cloned();
                uploaded_id = pending.attachment_id.clone();
                if let Some(id) = pending.attachment_id.clone() {
                    uploaded_local = Some((local_id, id));
                }
                if let (Some(id), Some(bitmap)) =
                    (pending.attachment_id.clone(), pending.bitmap.clone())
                {
                    bitmap_to_cache = Some((id, bitmap));
                }
            }
        }
        if let Some((local_id, id)) = uploaded_local {
            self.pending_attachment_id_by_local.insert(local_id, id);
        }
        if let Some((id, bitmap)) = bitmap_to_cache {
            self.attachment_bitmaps.entry(id.clone()).or_insert(bitmap);
            self.attachment_bitmap_errors.remove(&id);
        }
        let _ = (active, uploaded_id);
    }

    fn apply_attachment_upload_failed_for_project(&mut self, project_id: &str, error: &str) {
        let active = self.selected_project.as_deref() == Some(project_id);
        if active {
            let local_id = self
                .pending_upload_queue
                .pop_front()
                .or_else(|| {
                    self.pending_attachments
                        .iter()
                        .find(|pending| pending.uploading)
                        .map(|pending| pending.local_id)
                });
            if let Some(local_id) = local_id
                && let Some(pending) = self
                    .pending_attachments
                    .iter_mut()
                    .find(|pending| pending.local_id == local_id)
            {
                pending.uploading = false;
                pending.error = Some(error.to_string());
            }
            let message = format!("附件上传失败：{error}；草稿和已选附件已保留");
            self.send_error = Some(message);
        } else if self.project_drafts.contains_key(project_id) {
            let local_id = self
                .project_draft_extras
                .get_mut(project_id)
                .and_then(|extras| extras.pending_upload_queue.pop_front())
                .or_else(|| {
                    self.project_drafts.get(project_id).and_then(|draft| {
                        draft
                            .pending_attachments
                            .iter()
                            .find(|pending| pending.uploading)
                            .map(|pending| pending.local_id)
                    })
                });
            if let Some(local_id) = local_id
                && let Some(draft) = self.project_drafts.get_mut(project_id)
                && let Some(pending) = draft
                    .pending_attachments
                    .iter_mut()
                    .find(|pending| pending.local_id == local_id)
            {
                pending.uploading = false;
                pending.error = Some(error.to_string());
            }
            let message = format!("附件上传失败：{error}；草稿和已选附件已保留");
            self.project_draft_extras
                .entry(project_id.to_string())
                .or_default()
                .send_error = Some(message);
        }
    }

    fn apply_authenticated_session(&mut self, user: User, token: &str, server_url: &str) {
        self.login_loading = false;
        self.restoring_session = false;
        self.auth_feedback = None;
        self.login_view = LoginView::Login;
        self.reset_code.clear();
        self.reset_password.clear();
        self.reset_confirm.clear();
        self.reset_sending_code = false;
        self.reset_submitting = false;
        self.join_invite_input.clear();
        self.join_name.clear();
        self.join_password.clear();
        self.screen = Screen::Workspace;
        let display_name = if user.name.trim().is_empty() {
            user.email.clone()
        } else {
            user.name.trim().to_string()
        };
        self.me = user.clone();
        self.user_id = user.id.clone();
        self.user_name = display_name.clone();
        self.user_email = user.email.clone();
        self.nickname_input = display_name;
        self.chat_cache.clear();
        self.chat_has_more_cache.clear();
        self.project_drafts.clear();
        self.project_draft_extras.clear();
        self.unread_counts.clear();
        self.unread_mentions.clear();
        self.new_messages_divider_before_id = None;
        self.pending_unread_divider = false;
        self.pending_unread_divider_from = None;
        self.active_unread_mention_ids.clear();
        self.avatar_cache.clear();
        self.avatar_fetching.clear();
        self.active_runner_task = None;
        self.ai_task_drawer_open = false;
        self.bot_tasks.clear();
        self.bot_tasks_filter = BotTaskFilter::All;
        self.bot_tasks_feedback = None;
        self.bot_tasks_manual_refresh = false;
        self.highlighted_bot_task_id = None;
        self.bot_task_result_inputs.clear();
        self.bot_task_busy.clear();
        self.pending_open_bot_doc_id = None;
        self.project_topics.clear();
        self.topic_highlight = 0;
        self.topic_dismissed_text = None;
        self.topic_fetch_query = None;
        self.topic_filter_open = false;
        self.active_topic_filter = None;
        if let Some(url) = user
            .avatar_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
        {
            self.request_avatar_fetch(url);
        }
        let normalized_server = session_store::canonical_server_url(server_url);
        self.server_url = normalized_server.clone();
        self.settings.server_url = normalized_server.clone();
        if !user.email.trim().is_empty() {
            self.settings.email = user.email.trim().to_string();
            self.email = self.settings.email.clone();
        } else if !self.email.trim().is_empty() {
            self.settings.email = self.email.trim().to_string();
        }
        let _ = session_store::save_token(&normalized_server, token);
        // B-11: never keep the password in memory after a successful login.
        self.password.clear();
        self.join_password.clear();
        self.invites.clear();
        self.invites_loading = false;
        self.members_feedback = None;
        self.settings_feedback = None;
        self.profile_open = false;
        self.profile_feedback = None;
        self.tutorial_feedback = None;
        self.server_switcher_open = false;
        self.server_switcher_error = None;
        let profile_email = self.settings.email.clone();
        self.settings.upsert_server_profile(
            &normalized_server,
            None,
            if profile_email.trim().is_empty() {
                None
            } else {
                Some(profile_email.as_str())
            },
        );
        self.save_settings();
        self.send_cmd(ClientCommand::FetchProjects);
        self.send_cmd(ClientCommand::FetchMemberRole { team_id: None });
        self.refresh_bot_tasks(false);
        if onboarding::should_auto_open(&self.settings) {
            self.open_tutorial();
        }
    }

    fn handle_event(&mut self, event: ClientEvent) {
        match event {
            ClientEvent::LoginSuccess {
                user,
                token,
                server_url,
            } => {
                self.apply_authenticated_session(user, &token, &server_url);
            }
            ClientEvent::Connected {
                user,
                token,
                server_url,
                team_id,
                team_name: _,
                is_admin,
            } => {
                self.apply_authenticated_session(user, &token, &server_url);
                self.is_admin = is_admin;
                if let Some(team_id) = team_id.filter(|id| !id.trim().is_empty()) {
                    self.member_role_team_id = Some(team_id.clone());
                    self.send_cmd(ClientCommand::FetchMemberRole {
                        team_id: Some(team_id),
                    });
                }
            }
            ClientEvent::InviteJoined {
                user: _,
                server_url: _,
                team_id,
                team_name: _,
                is_admin,
            } => {
                self.is_admin = is_admin;
                if self.screen == Screen::Login {
                    self.login_loading = false;
                }
                if !team_id.trim().is_empty() {
                    self.member_role_team_id = Some(team_id.clone());
                    self.send_cmd(ClientCommand::FetchMemberRole {
                        team_id: Some(team_id),
                    });
                }
            }
            ClientEvent::InviteJoinFailed { error } => {
                self.login_loading = false;
                if self.screen == Screen::Login {
                    self.set_auth_feedback(true, error);
                }
            }
            ClientEvent::InviteCreated(invite) => {
                if !invite.id.trim().is_empty() {
                    self.invites.retain(|existing| existing.id != invite.id);
                }
                let code = invite.code.clone();
                let url = invite.invite_url.clone();
                self.invites.insert(0, invite);
                self.invites_loading = false;
                if url.trim().is_empty() {
                    self.set_members_feedback(false, format!("已生成邀请码：{code}"));
                } else {
                    self.set_members_feedback(false, format!("已生成邀请链接：{url}"));
                }
            }
            ClientEvent::InvitesLoaded(invites) => {
                self.invites = invites;
                self.invites_loading = false;
                self.set_members_feedback(false, format!("已加载 {} 个邀请码", self.invites.len()));
            }
            ClientEvent::InviteDeleted { invite_id } => {
                self.invites.retain(|invite| invite.id != invite_id);
                self.invites_loading = false;
                self.set_members_feedback(false, "邀请码已撤销");
            }
            ClientEvent::InviteActionFailed { error } => {
                self.invites_loading = false;
                self.set_members_feedback(true, error);
            }
            ClientEvent::LoginFailed(error) => {
                self.login_loading = false;
                self.restoring_session = false;
                self.set_auth_feedback(true, error);
            }
            ClientEvent::PasswordResetCodeSent {
                message,
                cooldown_seconds,
            } => {
                self.reset_sending_code = false;
                self.set_auth_feedback(false, message);
                self.reset_cooldown_until_ms = current_epoch_ms()
                    .saturating_add(cooldown_seconds.max(1).saturating_mul(1000));
            }
            ClientEvent::PasswordResetFailed {
                error,
                retry_after_seconds,
            } => {
                self.reset_sending_code = false;
                self.reset_submitting = false;
                self.set_auth_feedback(true, error);
                if let Some(seconds) = retry_after_seconds.filter(|seconds| *seconds > 0) {
                    self.reset_cooldown_until_ms =
                        current_epoch_ms().saturating_add(seconds.saturating_mul(1000));
                }
            }
            ClientEvent::PasswordResetSucceeded { message: _ } => {
                self.auth_feedback = None;
                self.reset_submitting = false;
                self.reset_sending_code = false;
                self.reset_code.clear();
                self.reset_password.clear();
                self.reset_confirm.clear();
                self.login_view = LoginView::Login;
                self.set_auth_feedback(false, "密码已重置，请使用新密码登录。");
            }
            ClientEvent::ProjectCreated(project) => {
                self.apply_project_created(project);
            }
            ClientEvent::ProjectUpdated(project) => {
                self.apply_project_updated(project);
            }
            ClientEvent::ProjectDeleted { project_id, name } => {
                self.apply_project_deleted(&project_id, name.as_deref());
            }
            ClientEvent::UpdateDownloadProgress { downloaded, total } => {
                self.update_downloading = true;
                self.update_downloaded_bytes = downloaded;
                self.update_total_bytes = total;
            }
            ClientEvent::UpdateDownloaded { path, file_name } => {
                self.update_downloading = false;
                self.install_downloaded_update(std::path::Path::new(&path), &file_name);
            }
            ClientEvent::UpdateDownloadFailed { error } => {
                self.update_downloading = false;
                self.update_install_status = Some((true, sanitize_user_feedback(&error)));
            }
            ClientEvent::UserUpdated(payload) => {
                self.apply_realtime_user_updated(&payload);
            }
            ClientEvent::UserLeft { user_id } => {
                self.apply_realtime_user_left(&user_id);
            }
            ClientEvent::RemoteFolderUpserted { project_id, folder } => {
                let project_id = if project_id.trim().is_empty() {
                    folder.project_id.clone()
                } else {
                    project_id
                };
                if self.selected_project.as_deref() == Some(project_id.as_str())
                    || (project_id.trim().is_empty()
                        && self.doc_folders.iter().any(|existing| existing.id == folder.id))
                {
                    if let Some(existing) = self
                        .doc_folders
                        .iter_mut()
                        .find(|existing| existing.id == folder.id)
                    {
                        *existing = folder;
                    } else {
                        self.doc_folders.push(folder);
                    }
                }
            }
            ClientEvent::RemoteFolderDeleted {
                project_id,
                folder_id,
            } => {
                if project_id.trim().is_empty()
                    || self.selected_project.as_deref() == Some(project_id.as_str())
                {
                    let mut deleted: HashSet<String> = HashSet::new();
                    deleted.insert(folder_id);
                    loop {
                        let before = deleted.len();
                        for folder in &self.doc_folders {
                            if folder.parent_type.as_deref() == Some("folder")
                                && folder
                                    .parent_id
                                    .as_deref()
                                    .is_some_and(|parent| deleted.contains(parent))
                            {
                                deleted.insert(folder.id.clone());
                            }
                        }
                        if deleted.len() == before {
                            break;
                        }
                    }
                    self.doc_folders
                        .retain(|folder| !deleted.contains(&folder.id));
                    self.doc_documents.retain(|document| {
                        !(document.parent_type.as_deref() == Some("folder")
                            && document
                                .parent_id
                                .as_deref()
                                .is_some_and(|parent| deleted.contains(parent)))
                    });
                    for id in &deleted {
                        self.expanded_folders.remove(id);
                    }
                    if self
                        .docs_selected_folder
                        .as_ref()
                        .is_some_and(|id| deleted.contains(id))
                    {
                        self.docs_selected_folder = None;
                    }
                    let selected_gone = self.docs_selected_id.as_ref().is_some_and(|id| {
                        !self.doc_documents.iter().any(|doc| &doc.id == id)
                    });
                    if selected_gone {
                        self.reset_docs_selection();
                    }
                }
            }
            ClientEvent::RemoteDocumentUpserted {
                project_id,
                document,
                content_truncated,
            } => {
                self.apply_remote_document_upsert(project_id, document, content_truncated);
            }
            ClientEvent::RemoteDocumentDeleted {
                project_id,
                document_id,
            } => {
                let active = project_id.trim().is_empty()
                    || self.selected_project.as_deref() == Some(project_id.as_str());
                if active {
                    self.doc_documents.retain(|doc| doc.id != document_id);
                    self.docs_text_cache.remove(&document_id);
                    self.docs_office_cache.remove(&document_id);
                    if self.docs_selected_id.as_deref() == Some(document_id.as_str()) {
                        self.reset_docs_selection();
                        self.docs_status = Some("当前文档已被删除".into());
                    }
                    self.extra_doc_windows
                        .retain(|_, state| state.doc_id != document_id);
                }
            }
            ClientEvent::ProjectMutationFailed { action, error } => {
                self.project_modal_busy = false;
                self.project_delete_busy = false;
                let msg = format!("{action}失败：{error}");
                if self.project_modal_mode.is_some() {
                    self.project_modal_error = Some(msg.clone());
                } else if self.project_delete_target.is_some() {
                    self.project_delete_error = Some(msg.clone());
                }
                self.status_message = Some(msg);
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
                        self.reset_docs_project_state();
                    }
                }
            }
            ClientEvent::MessagesLoaded {
                project_id,
                filter,
                messages,
                has_more,
                generation,
            } => {
                let active = self.selected_project.as_deref() == Some(project_id.as_str());
                if filter == "all" {
                    // Always refresh the project cache, even when the generation is stale or
                    // the project is not the active one.
                    self.chat_cache
                        .insert(project_id.clone(), messages.clone());
                    self.chat_has_more_cache.insert(project_id.clone(), has_more);
                    if generation == self.chat_fetch_gen && active {
                        if self.active_topic_filter.is_none() {
                            self.chat_messages = messages.clone();
                            self.messages_has_more = has_more;
                        }
                        self.loading_older_messages = false;
                        if self.pending_unread_divider {
                            let anchor = self.pending_unread_divider_from.take();
                            if self.new_messages_divider_before_id.is_none() {
                                self.new_messages_divider_before_id =
                                    find_first_unread_id(&messages, anchor.as_deref());
                            }
                            self.pending_unread_divider = false;
                        }
                        if let Some(last) = messages.last() {
                            self.record_project_last_read(&project_id, last);
                        }
                        self.request_visible_avatars();
                    }
                } else if generation == self.chat_fetch_gen && active {
                    self.decision_messages = messages
                        .into_iter()
                        .filter(|message| self.decision_filter.matches(message))
                        .collect();
                }
            }
            ClientEvent::MessageCreated(message) => {
                let project_id = message.project_id.clone();
                let active = self.selected_project.as_deref() == Some(project_id.as_str());
                let self_id = if self.user_id.trim().is_empty() {
                    self.me.id.clone()
                } else {
                    self.user_id.clone()
                };
                let own = is_self_message(&message, &self_id);
                let window_in_foreground = self.window_focused && !self.main_hidden;
                let known_messages: &[ChatMessage] = if active {
                    self.chat_messages.as_slice()
                } else {
                    self.chat_cache
                        .get(&project_id)
                        .map(Vec::as_slice)
                        .unwrap_or(&[])
                };
                let is_mention = !own && message_mentions_user(&message, &self.me);
                let is_reply_to_me =
                    !own && notify::message_replies_to_user(&message, &self.me, known_messages);
                let is_mention_or_reply = is_mention || is_reply_to_me;
                if active {
                    upsert_message(&mut self.chat_messages, message.clone());
                    if self.active_topic_filter.is_none() {
                        self.chat_cache
                            .insert(project_id.clone(), self.chat_messages.clone());
                    } else {
                        upsert_message(
                            self.chat_cache.entry(project_id.clone()).or_default(),
                            message.clone(),
                        );
                    }
                    if self.decision_filter.matches(&message) {
                        upsert_message(&mut self.decision_messages, message.clone());
                    }
                    if window_in_foreground {
                        self.record_project_last_read(&project_id, &message);
                    }
                    if is_mention_or_reply
                        && !message.id.is_empty()
                        && !self.active_unread_mention_ids.contains(&message.id)
                    {
                        self.active_unread_mention_ids.push(message.id.clone());
                    }
                } else {
                    upsert_message(
                        self.chat_cache.entry(project_id.clone()).or_default(),
                        message.clone(),
                    );
                }
                if !own && (!active || !window_in_foreground) {
                    *self.unread_counts.entry(project_id.clone()).or_insert(0) += 1;
                    if is_mention_or_reply && !message.id.is_empty() {
                        let list = self.unread_mentions.entry(project_id.clone()).or_default();
                        if !list.contains(&message.id) {
                            list.push(message.id.clone());
                        }
                    }
                }
                let alert = notify::evaluate_incoming_alert(
                    self.settings.notification_mode,
                    own,
                    is_mention_or_reply,
                    window_in_foreground,
                );
                if alert.should_notify {
                    let wanted = notify::attention_for_urgency(alert.urgency);
                    self.pending_attention = Some(match self.pending_attention {
                        Some(cpui::Attention::Critical) => cpui::Attention::Critical,
                        _ => wanted,
                    });
                    self.pending_cancel_attention = false;
                    let project_name = self
                        .projects
                        .iter()
                        .find(|project| project.id == project_id)
                        .map(|project| project.name.trim().to_string())
                        .filter(|name| !name.is_empty())
                        .unwrap_or_else(|| "GTeam".to_string());
                    let sender = if message.sender_name.trim().is_empty() {
                        "成员"
                    } else {
                        message.sender_name.trim()
                    };
                    let prefix = if is_mention {
                        "[@我] "
                    } else if is_reply_to_me {
                        "[回复我] "
                    } else {
                        ""
                    };
                    let body = format!("{prefix}{sender}: {}", message_excerpt(&message, 80));
                    notify::send_os_notification(&project_name, &body, alert.urgency);
                }
                let avatar_url = message
                    .sender_avatar_url
                    .clone()
                    .or_else(|| own.then(|| self.me.avatar_url.clone()).flatten());
                if let Some(url) = avatar_url {
                    self.request_avatar_fetch(&url);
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
                    *existing = task.clone();
                } else {
                    self.tasks.push(task.clone());
                    if self.tasks.len() > 100 {
                        self.tasks.drain(0..self.tasks.len() - 100);
                    }
                }
                let matches_active = self
                    .active_runner_task
                    .as_ref()
                    .is_some_and(|active| active.task_id == task.id);
                if matches_active {
                    if task.is_active() {
                        if let Some(active) = self.active_runner_task.as_mut() {
                            active.round = task.round;
                            active.status = task.status.clone();
                            active.last_update_ms = current_epoch_ms();
                        }
                    } else {
                        self.clear_active_task(Some(&task.id));
                    }
                }
                // Server-pushed active tasks that are not running locally are intentionally
                // ignored so stale multi-device history never becomes a zombie status bar.
            }
            ClientEvent::TaskCanceled {
                task_id,
                ok,
                error,
            } => {
                let _ = (ok, error);
                // Clear local state immediately regardless of HTTP outcome (404/409 included).
                self.clear_active_task(Some(&task_id));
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
                let message = format!(
                    "AI 助手已就绪，本地仓库项目数：{}",
                    project_ids.len()
                );
                if self.settings_open {
                    self.set_settings_feedback(false, message);
                } else if self.tutorial_open {
                    self.set_tutorial_feedback(false, message);
                }
            }
            ClientEvent::AttachmentUploaded {
                project_id,
                attachment_ids,
            } => {
                self.apply_attachment_uploaded_for_project(&project_id, attachment_ids);
                if self.upload_in_flight.is_some() {
                    self.upload_in_flight = None;
                }
                self.pump_attachment_uploads();
            }
            ClientEvent::AttachmentUploadFailed { project_id, error } => {
                self.apply_attachment_upload_failed_for_project(&project_id, &error);
                if self.upload_in_flight.is_some() {
                    self.upload_in_flight = None;
                }
                self.pump_attachment_uploads();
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
                        self.cached_attachment_paths
                            .insert(attachment_id.clone(), path.clone());
                        let _ = self.native_tx.send(NativeIoEvent::MediaTempOpened {
                            attachment_id,
                            path,
                        });
                    }
                    Err(error) => {
                        self.attachment_open_errors.insert(
                            attachment_id,
                            sanitize_user_feedback(&format!("缓存附件失败：{error}")),
                        );
                    }
                }
            }
            ClientEvent::MediaDownloadFailed {
                attachment_id,
                error,
            } => {
                let _ = error;
                self.media_downloading.remove(&attachment_id);
            }
            ClientEvent::AttachmentFetched {
                project_id,
                attachment_id,
                bytes,
            } => {
                self.attachment_requests.remove(&attachment_id);
                if let Some(open) = self.attachment_open_requests.remove(&attachment_id) {
                    self.media_downloading.remove(&attachment_id);
                    self.finish_pending_attachment_open(&open, &bytes);
                } else {
                    let found = self
                        .chat_messages
                        .iter()
                        .chain(self.decision_messages.iter())
                        .chain(self.chat_cache.values().flatten())
                        .flat_map(|message| message.attachments.iter())
                        .find(|attachment| attachment.id == attachment_id)
                        .cloned();
                    let filename = found
                        .as_ref()
                        .map(|attachment| attachment.filename.clone())
                        .filter(|name| !name.trim().is_empty())
                        .unwrap_or_else(|| format!("{attachment_id}.png"));
                    let mime = found
                        .as_ref()
                        .map(|attachment| attachment.mime_type.clone())
                        .unwrap_or_default();
                    match decode_attachment_image(&filename, &mime, &bytes) {
                        Ok(bitmap) => {
                            self.attachment_bitmap_errors.remove(&attachment_id);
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
                        }
                        Err(error) => {
                            self.attachment_bitmap_errors.insert(
                                attachment_id,
                                sanitize_user_feedback(&format!("图片解码失败：{error}")),
                            );
                        }
                    }
                }
            }
            ClientEvent::AttachmentFetchFailed {
                project_id,
                attachment_id,
                error,
            } => {
                let _ = &project_id;
                self.attachment_requests.remove(&attachment_id);
                let message = sanitize_user_feedback(&format!("附件加载失败：{error}"));
                self.attachment_bitmap_errors
                    .insert(attachment_id.clone(), message.clone());
                if let Some(open) = self.attachment_open_requests.remove(&attachment_id) {
                    self.media_downloading.remove(&attachment_id);
                    self.attachment_open_errors
                        .insert(open.attachment.id.clone(), message);
                }
            }
            ClientEvent::AuthExpired(message) => {
                self.login_loading = false;
                self.restoring_session = false;
                self.set_auth_feedback(
                    true,
                    if message.trim().is_empty() {
                        "登录已过期，请重新登录".to_string()
                    } else {
                        message.clone()
                    },
                );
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
                    if self.active_topic_filter.is_none() {
                        self.chat_cache
                            .insert(project_id.clone(), self.chat_messages.clone());
                    } else {
                        upsert_message(
                            self.chat_cache.entry(project_id.clone()).or_default(),
                            message.clone(),
                        );
                    }
                    if self.decision_filter.matches(&message) {
                        upsert_message(&mut self.decision_messages, message);
                    }
                    // Sending a new message ends the "new messages" divider even if the
                    // send confirmation arrived without a local sending flag.
                    self.new_messages_divider_before_id = None;
                    self.pending_unread_divider = false;
                    self.pending_unread_divider_from = None;
                    self.active_unread_mention_ids.clear();
                    if self.sending_message {
                        self.complete_message_send();
                    }
                } else {
                    if let Some(cache) = self.chat_cache.get_mut(&project_id) {
                        upsert_message(cache, message);
                    }
                    if let Some(draft) = self.project_drafts.get_mut(&project_id) {
                        draft.chat_draft.clear();
                        draft.pending_attachments.clear();
                        draft.reply_target = None;
                    }
                    if let Some(extras) = self.project_draft_extras.get_mut(&project_id) {
                        extras.pending_upload_queue.clear();
                        extras.pending_mentions.clear();
                        extras.send_error = None;
                        extras.sending = false;
                    }
                }
            }
            ClientEvent::MessageSendFailed { project_id, error } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.sending_message = false;
                    self.send_error = Some(sanitize_user_feedback(&error));
                } else if let Some(extras) = self.project_draft_extras.get_mut(&project_id) {
                    extras.sending = false;
                    extras.send_error = Some(sanitize_user_feedback(&error));
                }
            }
            ClientEvent::OlderMessagesLoaded {
                project_id,
                messages,
                has_more,
            } => {
                if let Some(cache) = self.chat_cache.get_mut(&project_id) {
                    prepend_older_messages(cache, messages.clone());
                }
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    if self.active_topic_filter.is_none() {
                        prepend_older_messages(&mut self.chat_messages, messages);
                        self.messages_has_more = has_more;
                        self.chat_cache
                            .insert(project_id.clone(), self.chat_messages.clone());
                    }
                    self.loading_older_messages = false;
                    self.chat_has_more_cache.insert(project_id, has_more);
                }
            }
            ClientEvent::LocalFileRead { path: _, bytes: _ } => {}
            ClientEvent::TeamMembersLoaded { team_id, members } => {
                let _ = team_id;
                self.team_members = members;
                self.request_visible_avatars();
            }
            ClientEvent::ProjectDocsLoaded {
                project_id,
                folders,
                documents,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    let folder_ids: HashSet<String> =
                        folders.iter().map(|folder| folder.id.clone()).collect();
                    let root_folders: Vec<String> = folders
                        .iter()
                        .filter(|folder| folder_parent_id(folder, &folder_ids).is_none())
                        .map(|folder| folder.id.clone())
                        .collect();
                    self.doc_folders = folders;
                    self.doc_documents = documents;
                    self.docs_loaded_project = Some(project_id);
                    self.docs_load_error = None;
                    for folder_id in root_folders {
                        self.expanded_folders.insert(folder_id);
                    }
                    if let Some(selected_folder) = &self.docs_selected_folder
                        && !self
                            .doc_folders
                            .iter()
                            .any(|folder| &folder.id == selected_folder)
                    {
                        self.docs_selected_folder = None;
                    }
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
                    let upload_status = self.docs_status_after_upload.take();
                    if let Some(uploaded_id) = self.docs_select_after_upload.take()
                        && let Some(doc) = self
                            .doc_documents
                            .iter()
                            .find(|doc| doc.id == uploaded_id)
                            .cloned()
                    {
                        let folder_ids: HashSet<String> = self
                            .doc_folders
                            .iter()
                            .map(|folder| folder.id.clone())
                            .collect();
                        let parent = doc_parent_folder_id(&doc, &folder_ids).map(str::to_string);
                        self.select_document(doc);
                        if let Some(parent) = parent {
                            self.expanded_folders.insert(parent.clone());
                            self.docs_selected_folder = Some(parent);
                        }
                    }
                    if let Some(status) = upload_status {
                        self.docs_status = Some(status);
                    }
                    if let Some(pending_id) = self.pending_open_bot_doc_id.take() {
                        if let Some(doc) = self
                            .doc_documents
                            .iter()
                            .find(|doc| doc.id == pending_id)
                            .cloned()
                        {
                            self.select_document(doc);
                        } else {
                            self.set_bot_tasks_feedback(true, "未找到该产出文档");
                        }
                    }
                }
            }
            ClientEvent::DocumentContentLoaded {
                document,
                content_bytes,
                text_content,
            } => {
                self.apply_document_content(
                    document.clone(),
                    content_bytes.clone(),
                    text_content.clone(),
                );
                self.apply_extra_doc_content(document, content_bytes, text_content);
            }
            ClientEvent::FolderCreated {
                project_id,
                folder,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    if !self
                        .doc_folders
                        .iter()
                        .any(|existing| existing.id == folder.id)
                    {
                        self.doc_folders.push(folder.clone());
                    }
                    let folder_ids: HashSet<String> = self
                        .doc_folders
                        .iter()
                        .map(|existing| existing.id.clone())
                        .collect();
                    if let Some(parent) = folder_parent_id(&folder, &folder_ids) {
                        self.expanded_folders.insert(parent.to_string());
                    }
                    self.expanded_folders.insert(folder.id.clone());
                    self.docs_selected_folder = Some(folder.id.clone());
                    self.docs_status = Some(format!("已创建文件夹：{}", folder.name));
                } else {
                    self.docs_status = Some("已创建文件夹".into());
                }
            }
            ClientEvent::DocumentCreated {
                project_id,
                document,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    if !self
                        .doc_documents
                        .iter()
                        .any(|existing| existing.id == document.id)
                    {
                        self.doc_documents.push(document.clone());
                    }
                    let folder_ids: HashSet<String> = self
                        .doc_folders
                        .iter()
                        .map(|folder| folder.id.clone())
                        .collect();
                    if let Some(parent) = doc_parent_folder_id(&document, &folder_ids) {
                        self.expanded_folders.insert(parent.to_string());
                        self.docs_selected_folder = Some(parent.to_string());
                    }
                    let created = self
                        .doc_documents
                        .iter()
                        .find(|existing| existing.id == document.id)
                        .cloned()
                        .unwrap_or(document);
                    if created.kind.as_deref() != Some("file") {
                        self.docs_text_cache
                            .insert(created.id.clone(), created.content.clone());
                    }
                    self.docs_status = Some(format!("已创建文档：{}", doc_title(&created)));
                    self.select_document(created);
                } else {
                    self.docs_status = Some("已创建文档".into());
                }
            }
            ClientEvent::DocumentContentFailed {
                document_id,
                error,
            } => {
                if self.docs_background_refresh
                    && self.docs_selected_id.as_deref() == Some(document_id.as_str())
                    && !self.docs_content_text.is_empty()
                {
                    self.docs_background_refresh = false;
                    self.docs_loading_content = false;
                    self.docs_status = Some(sanitize_user_feedback(&format!(
                        "核对最新内容失败，仍显示当前内容：{error}"
                    )));
                } else if self.docs_selected_id.as_deref() == Some(document_id.as_str())
                    || self.docs_selected_id.is_none()
                {
                    self.docs_loading_content = false;
                    self.docs_content_error = Some(sanitize_user_feedback(&error));
                    self.docs_status = Some(sanitize_user_feedback(&format!(
                        "获取文档内容失败：{error}"
                    )));
                }
                for state in self.extra_doc_windows.values_mut() {
                    if state.doc_id == document_id {
                        state.loading = false;
                        state.error = Some(sanitize_user_feedback(&error));
                    }
                }
            }
            ClientEvent::DocumentSaved {
                document,
                replaced_id,
            } => {
                if document.kind.as_deref() == Some("file") {
                    if let Some(old_id) = replaced_id.as_deref() {
                        self.docs_text_cache.remove(old_id);
                    }
                } else {
                    let cached = if document.content.is_empty() {
                        self.docs_content_text.clone()
                    } else {
                        document.content.clone()
                    };
                    self.docs_text_cache.insert(document.id.clone(), cached);
                }
                if let Some(old_id) = replaced_id.as_deref() {
                    if let Some(existing) = self
                        .doc_documents
                        .iter_mut()
                        .find(|doc| doc.id == old_id)
                    {
                        *existing = document.clone();
                    } else if !self
                        .doc_documents
                        .iter()
                        .any(|doc| doc.id == document.id)
                    {
                        self.doc_documents.push(document.clone());
                    }
                    if self.docs_selected_id.as_deref() == Some(old_id) {
                        self.docs_selected_id = Some(document.id.clone());
                    }
                    if let Some(cached) = self.docs_office_cache.remove(old_id) {
                        self.docs_office_cache.insert(document.id.clone(), cached);
                    }
                } else if let Some(existing) = self
                    .doc_documents
                    .iter_mut()
                    .find(|doc| doc.id == document.id)
                {
                    *existing = document.clone();
                } else {
                    self.doc_documents.push(document.clone());
                }
                let current_matches = self.docs_current.as_ref().is_some_and(|current| {
                    current.id == document.id
                        || replaced_id.as_deref() == Some(current.id.as_str())
                });
                self.docs_saving = false;
                if current_matches {
                    self.docs_selected_id = Some(document.id.clone());
                    self.docs_current = Some(document.clone());
                    if self.docs_edit_gen == self.docs_saving_gen {
                        self.docs_dirty = false;
                        self.docs_content_bytes = self.docs_content_text.as_bytes().to_vec();
                    } else {
                        // Newer edits arrived while the save was in flight: keep the buffer.
                        self.docs_dirty = true;
                    }
                    self.docs_save_error = None;
                    self.docs_last_saved_label = Some(current_shanghai_hhmm());
                    self.docs_status = Some(format!("已保存文档：{}", doc_title(&document)));
                }
                if self.docs_dirty && !self.docs_saving {
                    self.schedule_docs_autosave(self.docs_edit_gen);
                }
                for state in self.extra_doc_windows.values_mut() {
                    if state.doc_id == document.id || replaced_id == Some(state.doc_id.clone()) {
                        state.doc_id = document.id.clone();
                        state.document = document.clone();
                    }
                }
            }
            ClientEvent::DocumentSaveFailed { document_id, error } => {
                self.docs_saving = false;
                let current_matches = self
                    .docs_current
                    .as_ref()
                    .is_some_and(|doc| doc.id == document_id);
                if current_matches {
                    self.docs_dirty = true;
                    self.docs_save_error = Some(sanitize_user_feedback(&error));
                    self.docs_status = Some("保存失败 · 点击重试".into());
                }
            }
            ClientEvent::FolderUpdated(folder) => {
                let mut parent_changed = false;
                if let Some(existing) = self
                    .doc_folders
                    .iter_mut()
                    .find(|existing| existing.id == folder.id)
                {
                    parent_changed = existing.parent_type != folder.parent_type
                        || existing.parent_id != folder.parent_id;
                    *existing = folder.clone();
                } else {
                    self.doc_folders.push(folder.clone());
                }
                if parent_changed {
                    if let Some(pid) = docs_ux::folder_parent_folder_id(&folder) {
                        self.expanded_folders.insert(pid.to_string());
                    }
                    let target_label = docs_ux::format_target_dir_label(
                        &self.current_project_name_for_docs(),
                        docs_ux::folder_parent_folder_id(&folder),
                        &self.doc_folders,
                    );
                    self.docs_status = Some(sanitize_user_feedback(&format!(
                        "已移动目录「{}」到「{}」",
                        folder.name, target_label
                    )));
                } else {
                    self.docs_status = Some(sanitize_user_feedback(&format!(
                        "已重命名文件夹：{}",
                        folder.name
                    )));
                }
            }
            ClientEvent::FolderDeleted {
                project_id,
                folder_id,
            } => {
                let active = self.selected_project.as_deref() == Some(project_id.as_str());
                if active || self.selected_project.is_none() {
                    let mut deleted: HashSet<String> = HashSet::new();
                    deleted.insert(folder_id.clone());
                    loop {
                        let before = deleted.len();
                        for folder in &self.doc_folders {
                            if folder.parent_type.as_deref() == Some("folder")
                                && folder
                                    .parent_id
                                    .as_deref()
                                    .is_some_and(|parent| deleted.contains(parent))
                            {
                                deleted.insert(folder.id.clone());
                            }
                        }
                        if deleted.len() == before {
                            break;
                        }
                    }
                    self.doc_folders.retain(|folder| !deleted.contains(&folder.id));
                    self.doc_documents.retain(|document| {
                        !(document.parent_type.as_deref() == Some("folder")
                            && document
                                .parent_id
                                .as_deref()
                                .is_some_and(|parent| deleted.contains(parent)))
                    });
                    for id in &deleted {
                        self.expanded_folders.remove(id);
                    }
                    if self
                        .docs_selected_folder
                        .as_ref()
                        .is_some_and(|id| deleted.contains(id))
                    {
                        self.docs_selected_folder = None;
                    }
                    let selected_gone = self
                        .docs_selected_id
                        .as_ref()
                        .is_some_and(|id| !self.doc_documents.iter().any(|doc| &doc.id == id));
                    if selected_gone {
                        self.reset_docs_selection();
                    }
                    self.docs_status = Some("已删除文件夹".into());
                }
            }
            ClientEvent::DocumentUpdated(document) => {
                let mut parent_changed = false;
                if let Some(existing) = self
                    .doc_documents
                    .iter_mut()
                    .find(|existing| existing.id == document.id)
                {
                    parent_changed = existing.parent_type != document.parent_type
                        || existing.parent_id != document.parent_id;
                    let previous_content = existing.content.clone();
                    *existing = document.clone();
                    if existing.content.is_empty() && !previous_content.is_empty() {
                        existing.content = previous_content;
                    }
                } else {
                    self.doc_documents.push(document.clone());
                }
                if let Some(current) = self.docs_current.as_mut()
                    && current.id == document.id
                {
                    current.title = document.title.clone();
                    current.parent_type = document.parent_type.clone();
                    current.parent_id = document.parent_id.clone();
                    if !document.updated_at.is_empty() {
                        current.updated_at = document.updated_at.clone();
                    }
                }
                if parent_changed {
                    if let Some(pid) = docs_ux::document_parent_folder_id(&document) {
                        self.expanded_folders.insert(pid.to_string());
                    }
                    let target_label = docs_ux::format_target_dir_label(
                        &self.current_project_name_for_docs(),
                        docs_ux::document_parent_folder_id(&document),
                        &self.doc_folders,
                    );
                    self.docs_status = Some(sanitize_user_feedback(&format!(
                        "已移动文档「{}」到「{}」",
                        document.title, target_label
                    )));
                } else {
                    self.docs_status = Some(sanitize_user_feedback(&format!(
                        "已重命名文档：{}",
                        document.title
                    )));
                }
            }
            ClientEvent::DocumentDeleted {
                project_id,
                document_id,
            } => {
                let active = self.selected_project.as_deref() == Some(project_id.as_str());
                if active || self.selected_project.is_none() {
                    self.doc_documents.retain(|doc| doc.id != document_id);
                    self.docs_text_cache.remove(&document_id);
                    if self.docs_selected_id.as_deref() == Some(document_id.as_str()) {
                        self.reset_docs_selection();
                    }
                    self.docs_status = Some("已删除文档".into());
                    self.extra_doc_windows
                        .retain(|_, state| state.doc_id != document_id);
                }
            }
            ClientEvent::AttachmentSaveReady { filename, bytes } => {
                self.launch_native_io(move |tx| {
                    native_io::spawn_save_bytes_as(filename, bytes, tx);
                });
            }
            ClientEvent::AttachmentSaveFailed { error } => {
                self.send_error = Some(sanitize_user_feedback(&error));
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
                self.set_settings_feedback(false, format!("已更新工作角色：{role}"));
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
                        self.update_error = None;
                        self.update_info = Some(info);
                    }
                    Err(error) => {
                        self.update_info = None;
                        self.update_error = Some(sanitize_user_feedback(&error));
                    }
                }
            }
            ClientEvent::ProfileUpdated { user } => {
                self.apply_profile_updated(user);
            }
            ClientEvent::ProfileUpdateFailed { error } => {
                self.set_profile_feedback(true, format!("个人资料更新失败：{error}"));
            }
            ClientEvent::AvatarLoaded { avatar_url, bytes } => {
                self.avatar_fetching.remove(&avatar_url);
                let bitmap = if bytes.is_empty() {
                    None
                } else {
                    preview::decode_image_bitmap(&bytes).ok()
                };
                self.avatar_cache.insert(avatar_url, bitmap);
            }
            ClientEvent::TaskProgress {
                adapter_or_name,
                progress,
            } => {
                self.apply_task_progress(adapter_or_name, progress);
            }
            ClientEvent::WsStatus(status) => {
                let reset_task = matches!(status, WsStatus::Connecting | WsStatus::Disconnected);
                let now_auth = status == WsStatus::Authenticated;
                let reconnected = now_auth && !self.docs_ws_was_authenticated;
                self.docs_ws_was_authenticated = now_auth;
                self.ws_status = status;
                if reset_task && self.active_runner_task.is_some() {
                    self.clear_active_task(None);
                }
                if reconnected && self.docs_loaded_project.is_some() {
                    self.refresh_docs_freshness(true);
                }
            }
            ClientEvent::ProjectDocsFailed { project_id, error } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    let message = sanitize_user_feedback(&error);
                    self.docs_load_error = Some((project_id, message.clone()));
                    self.docs_status = Some(format!("{message} · 点击「刷新」重试"));
                    if self.pending_open_bot_doc_id.take().is_some() {
                        self.set_bot_tasks_feedback(
                            true,
                            "加载产出文档失败，请在项目文档窗口点击「刷新」重试",
                        );
                    }
                }
            }
            ClientEvent::Error(message) => {
                self.loading_older_messages = false;
                if self.login_loading || self.restoring_session {
                    self.login_loading = false;
                    self.restoring_session = false;
                    self.set_auth_feedback(true, message);
                } else if self.profile_open {
                    self.set_profile_feedback(true, message);
                } else if self.settings_open {
                    self.set_settings_feedback(true, message);
                } else if self.member_modal_open {
                    self.set_members_feedback(true, message);
                } else if self.tutorial_open {
                    self.set_tutorial_feedback(true, message);
                }
            }
            ClientEvent::Info(message) => {
                if self.profile_open {
                    self.set_profile_feedback(false, message);
                } else if self.settings_open {
                    self.set_settings_feedback(false, message);
                } else if self.tutorial_open {
                    self.set_tutorial_feedback(false, message);
                }
            }
            ClientEvent::PersonalBotTasksLoaded { tasks } => {
                self.bot_tasks = tasks;
                if self.bot_tasks_manual_refresh {
                    self.bot_tasks_manual_refresh = false;
                    let count = self.bot_tasks.len();
                    self.set_bot_tasks_feedback(false, format!("已刷新任务队列（{count} 条）"));
                }
            }
            ClientEvent::PersonalBotTasksFailed { error } => {
                self.bot_tasks_manual_refresh = false;
                self.set_bot_tasks_feedback(true, error);
            }
            ClientEvent::PersonalBotTaskClaimed { task } => {
                let key = bot_task_key(&task);
                self.upsert_bot_task(task);
                self.bot_task_busy.remove(&key);
                self.set_bot_tasks_feedback(false, "已认领任务，请提交产出");
            }
            ClientEvent::PersonalBotTaskClaimFailed {
                task_id,
                error,
                conflict,
            } => {
                self.bot_task_busy.remove(&task_id);
                if conflict {
                    let msg = if error.trim().is_empty() {
                        "该任务已被其他终端认领".to_string()
                    } else {
                        error
                    };
                    self.set_bot_tasks_feedback(true, msg);
                    self.refresh_bot_tasks(false);
                } else {
                    self.set_bot_tasks_feedback(true, error);
                }
            }
            ClientEvent::PersonalBotTaskCompleted { task } => {
                let key = bot_task_key(&task);
                self.upsert_bot_task(task);
                self.bot_task_busy.remove(&key);
                self.bot_task_result_inputs.remove(&key);
                self.set_bot_tasks_feedback(false, "已提交产出");
            }
            ClientEvent::PersonalBotTaskDecided {
                task_id,
                action,
                task,
                published_message,
            } => {
                self.bot_task_busy.remove(&task_id);
                if let Some(task) = task {
                    self.upsert_bot_task(task);
                } else {
                    self.refresh_bot_tasks(false);
                }
                if let Some(message) = published_message {
                    self.merge_published_message(message, &task_id);
                }
                let feedback = match action.as_str() {
                    "approve" => "已采纳该任务产出",
                    "publish_to_chat" => "已发布到群聊",
                    "dismiss" => "已忽略该任务",
                    _ => "已处理该任务",
                };
                self.set_bot_tasks_feedback(false, feedback);
            }
            ClientEvent::PersonalBotTaskActionFailed { task_id, error } => {
                self.bot_task_busy.remove(&task_id);
                self.set_bot_tasks_feedback(true, error);
            }
            ClientEvent::ProjectTopicsLoaded {
                project_id,
                query: _,
                topics,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    merge_project_topics(&mut self.project_topics, &topics);
                }
            }
            ClientEvent::TopicMessagesLoaded {
                project_id,
                topic,
                messages,
            } => {
                let matches_active = self.selected_project.as_deref() == Some(project_id.as_str())
                    && self
                        .active_topic_filter
                        .as_deref()
                        .is_some_and(|active| {
                            active.eq_ignore_ascii_case(&normalize_topic_name(&topic))
                        });
                if matches_active {
                    self.chat_messages = messages;
                    self.messages_has_more = false;
                    self.loading_older_messages = false;
                    self.pending_unread_divider = false;
                    self.new_messages_divider_before_id = None;
                    self.chat_tail_id = None;
                    self.request_visible_avatars();
                }
            }
            ClientEvent::BotWebhooksLoaded(data) => {
                self.bot_webhooks_loading = false;
                self.bot_webhooks_loaded = true;
                self.bot_webhook_personal_bot = data.personal_bot;
                self.bot_webhooks = data.webhooks;
                self.bot_webhook_projects = data.projects;
                let keep = self
                    .bot_webhook_selected
                    .clone()
                    .filter(|id| self.bot_webhooks.iter().any(|hook| &hook.id == id));
                let target = keep.or_else(|| self.bot_webhooks.first().map(|hook| hook.id.clone()));
                self.select_bot_webhook(target);
            }
            ClientEvent::BotWebhooksFailed { error } => {
                self.bot_webhooks_loading = false;
                self.bot_webhook_feedback = Some((true, error));
            }
            ClientEvent::BotWebhookSaved { webhook, created } => {
                self.bot_webhook_busy = false;
                self.bot_webhook_selected = Some(webhook.id.clone());
                if let Some(existing) = self.bot_webhooks.iter_mut().find(|h| h.id == webhook.id) {
                    *existing = webhook.clone();
                } else {
                    self.bot_webhooks.insert(0, webhook.clone());
                }
                self.select_bot_webhook(Some(webhook.id));
                self.bot_webhook_feedback = Some((
                    false,
                    if created {
                        "已创建个人 Bot Webhook 规则".to_string()
                    } else {
                        "已保存个人 Bot Webhook 规则".to_string()
                    },
                ));
            }
            ClientEvent::BotWebhookDeleted { webhook_id } => {
                self.bot_webhook_busy = false;
                self.bot_webhooks.retain(|hook| hook.id != webhook_id);
                if self
                    .bot_webhook_test_result
                    .as_ref()
                    .is_some_and(|(id, _)| id == &webhook_id)
                {
                    self.bot_webhook_test_result = None;
                }
                let next = self.bot_webhooks.first().map(|hook| hook.id.clone());
                self.select_bot_webhook(next);
                self.bot_webhook_feedback = Some((false, "已删除个人 Bot Webhook 规则".to_string()));
            }
            ClientEvent::BotWebhookTested { webhook_id, result } => {
                self.bot_webhook_busy = false;
                if let Some(hook) = self.bot_webhooks.iter_mut().find(|h| h.id == webhook_id) {
                    hook.last_status_code = result.status_code;
                    hook.last_latency_ms = Some(result.latency_ms);
                    hook.last_error = result.error.clone();
                    hook.last_delivered_at = result.delivered_at.clone();
                }
                self.bot_webhook_feedback = Some(if result.ok {
                    (false, "测试推送成功".to_string())
                } else {
                    (true, "测试推送未成功，请查看下方投递结果".to_string())
                });
                self.bot_webhook_test_result = Some((webhook_id, result));
            }
            ClientEvent::PersonalBotIdentityUpdated(summary) => {
                self.bot_webhook_busy = false;
                let mode = if summary.uses_bound_account_identity() {
                    "account".to_string()
                } else {
                    "bot".to_string()
                };
                self.bot_webhook_personal_bot = summary.clone();
                for seat in &mut self.seats {
                    if seat.is_personal_bot && seat.owner_user_id.trim() == self.user_id.trim() {
                        seat.display_identity_mode = mode.clone();
                        if !summary.owner_name.trim().is_empty() {
                            seat.owner_name = Some(summary.owner_name.clone());
                        }
                        if summary.owner_avatar_url.is_some() {
                            seat.owner_avatar_url = summary.owner_avatar_url.clone();
                        }
                    }
                }
                if let Some(project_id) = self.selected_project.clone() {
                    self.chat_fetch_gen = self.chat_fetch_gen.wrapping_add(1);
                    self.send_cmd(ClientCommand::FetchMessages {
                        project_id,
                        filter: "all".to_string(),
                        generation: self.chat_fetch_gen,
                    });
                }
                self.request_visible_avatars();
                self.bot_webhook_feedback = Some((
                    false,
                    if mode == "account" {
                        "已切换为「使用绑定账号身份」：Bot 消息和群聊 @ 列表将显示你的账号昵称与头像（附带 AI 标识）".to_string()
                    } else {
                        "已切换为默认 Bot 身份（昵称_bot）".to_string()
                    },
                ));
            }
            ClientEvent::BotWebhookActionFailed { error } => {
                self.bot_webhook_busy = false;
                self.bot_webhook_feedback = Some((true, error));
            }
            ClientEvent::ReactionUpdated {
                project_id,
                message_id,
                reactions,
            } => {
                let active = self.selected_project.as_deref() == Some(project_id.as_str());
                if active {
                    apply_reaction_update(&mut self.chat_messages, &message_id, &reactions);
                    apply_reaction_update(&mut self.decision_messages, &message_id, &reactions);
                }
                if let Some(cache) = self.chat_cache.get_mut(&project_id) {
                    apply_reaction_update(cache, &message_id, &reactions);
                }
                let has_task_update = reactions.iter().any(|reaction| {
                    reaction
                        .task_id
                        .as_deref()
                        .is_some_and(|id| !id.trim().is_empty())
                });
                if has_task_update {
                    self.refresh_bot_tasks(false);
                }
            }
            ClientEvent::ProjectDocUploadProgress {
                project_id,
                file_name,
                index,
                total,
                loaded,
                total_bytes,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.docs_uploading = true;
                    let mut text = format!("正在上传 {file_name} ({index}/{total})…");
                    if total_bytes > 0 {
                        let percent = (loaded.min(total_bytes) * 100) / total_bytes;
                        text.push_str(&format!("{percent}%"));
                    }
                    self.docs_status = Some(text);
                }
            }
            ClientEvent::ProjectDocUploaded {
                project_id,
                document,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    self.docs_select_after_upload = Some(document.id.clone());
                }
            }
            ClientEvent::ProjectDocUploadFailed {
                project_id,
                file_name,
                error,
            } => {
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    let error = sanitize_user_feedback(&error);
                    let detail = if error.starts_with(&file_name) {
                        error
                    } else {
                        format!("{file_name}：{error}")
                    };
                    self.docs_upload_failures.push(detail);
                }
            }
            ClientEvent::ProjectDocUploadFinished {
                project_id,
                uploaded,
                failed,
                last_document_id,
                notes,
            } => {
                self.docs_uploading = false;
                if self.selected_project.as_deref() == Some(project_id.as_str()) {
                    let mut parts = Vec::new();
                    if uploaded > 0 {
                        parts.push(format!("已上传 {uploaded} 个文件"));
                    } else if failed == 0 {
                        parts.push("没有上传任何文件".to_string());
                    }
                    if failed > 0 {
                        parts.push(format!("{failed} 个文件上传失败"));
                    }
                    let mut failures = std::mem::take(&mut self.docs_upload_failures);
                    failures.extend(notes.into_iter().map(|note| sanitize_user_feedback(&note)));
                    if !failures.is_empty() {
                        parts.push(failures.join("；"));
                    }
                    self.docs_status = Some(parts.join("，"));
                    if let Some(id) = last_document_id {
                        self.docs_select_after_upload = Some(id);
                    }
                    // Refresh so newly uploaded files (and folders created for dropped
                    // directories) show up in the tree.
                    self.docs_status_after_upload = self.docs_status.clone();
                    self.docs_load_error = None;
                    self.send_cmd(ClientCommand::FetchProjectDocs { project_id });
                } else {
                    self.docs_upload_failures.clear();
                    self.docs_select_after_upload = None;
                }
            }
        }
        self.expire_stale_active_task(current_epoch_ms());
    }

    fn select_project(&mut self, project_id: String) {
        // Preserve the outgoing project's cache + composer draft before switching.
        if let Some(outgoing) = self.selected_project.clone() {
            self.save_outgoing_project_draft(&outgoing);
        }
        self.selected_project = Some(project_id.clone());
        self.active_tab = WorkspaceTab::Chat;
        self.settings.last_project_id = Some(project_id.clone());
        self.save_settings();
        // Clear any zombie task belonging to another project or stale state.
        if self
            .active_runner_task
            .as_ref()
            .is_some_and(|task| task.project_id != project_id)
        {
            self.clear_active_task(None);
        }
        self.expire_stale_active_task(current_epoch_ms());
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
        self.decision_messages.clear();
        self.seats.clear();
        self.attachment_bitmaps.clear();
        self.cached_attachment_paths.clear();
        self.attachment_requests.clear();
        self.attachment_bitmap_errors.clear();
        self.attachment_open_errors.clear();
        self.attachment_open_requests.clear();
        self.chat_attachment_preview_windows.clear();
        self.pending_chat_preview_windows.clear();
        self.media_downloading.clear();
        self.media_cache.cleanup();
        self.loading_older_messages = false;
        self.mention_picker_open = false;
        self.mention_highlight = 0;
        self.mention_dismissed_text = None;
        self.topic_highlight = 0;
        self.topic_dismissed_text = None;
        self.topic_fetch_query = None;
        self.topic_filter_open = false;
        self.active_topic_filter = None;
        self.project_topics.clear();
        self.pending_open_bot_doc_id = None;
        self.pending_focus_chat_input = false;
        self.pending_chat_cursor_end = false;
        self.member_modal_open = false;
        self.chat_tail_id = None;
        self.chat_has_new_below = false;
        self.lightbox_image = None;
        self.clipboard_paste_latched = false;
        self.team_members.clear();
        self.work_roles.clear();
        self.role_prompt.clear();
        self.agent_rules = None;
        self.reset_docs_project_state();
        self.sync_repo_input_from_settings();
        // Restore cached messages immediately instead of blanking the chat.
        if let Some(cached) = self.chat_cache.get(&project_id) {
            self.chat_messages = cached.clone();
            self.messages_has_more = *self
                .chat_has_more_cache
                .get(&project_id)
                .unwrap_or(&false);
        } else {
            self.chat_messages.clear();
            self.messages_has_more = false;
        }
        self.restore_project_draft(&project_id);
        self.new_messages_divider_before_id = None;
        self.pending_unread_divider = false;
        self.pending_unread_divider_from = None;
        self.active_unread_mention_ids.clear();
        self.mark_project_read_on_enter(&project_id);
        self.request_visible_avatars();
        let filter = "all";
        self.chat_fetch_gen = self.chat_fetch_gen.wrapping_add(1);
        self.send_cmd(ClientCommand::FetchMessages {
            project_id: project_id.clone(),
            filter: filter.to_string(),
            generation: self.chat_fetch_gen,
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
        self.send_cmd(ClientCommand::FetchProjectTopics {
            project_id: project_id.clone(),
            query: String::new(),
            limit: 30,
        });
        self.topic_fetch_query = Some(String::new());
        self.refresh_bot_tasks(false);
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

    fn main_window_options(&self) -> Options {
        let (width, height) = session_store::clamp_window_size(
            self.settings.window_width,
            self.settings.window_height,
        );
        Options::new("GTeam")
            .size(width, height)
            .min_size(920.0, 620.0)
            .icon(self.logo.clone())
    }

    fn current_project_name_for_docs(&self) -> String {
        self.selected_project
            .as_deref()
            .and_then(|id| self.projects.iter().find(|project| project.id == id))
            .map(|project| project.name.clone())
            .unwrap_or_else(|| "当前项目".to_string())
    }

    fn docs_window_options(&self) -> Options {
        let (width, height) = self.settings.effective_docs_window_size();
        Options::new("GTeam · 项目文档")
            .size(width, height)
            .min_size(
                session_store::MIN_DOCS_WINDOW_WIDTH,
                session_store::MIN_DOCS_WINDOW_HEIGHT,
            )
            .icon(self.logo.clone())
    }

    fn reset_docs_selection(&mut self) {
        self.docs_selected_id = None;
        self.docs_current = None;
        self.docs_editing = false;
        self.doc_code_edit_mode = false;
        self.docs_loading_content = false;
        self.docs_content_error = None;
        self.docs_content_text.clear();
        self.docs_content_bytes.clear();
        self.docs_bitmap = None;
        self.docs_office = None;
        self.docs_office_markdown = None;
        self.docs_pdf_bitmap = None;
        self.docs_pdf_notice = None;
        self.docs_media_kind = None;
        self.docs_preview_kind = PreviewKind::Markdown;
        self.docs_markdown_parsed_text = None;
        self.docs_live_editing_block = None;
        self.docs_live_editing_range = None;
        self.docs_editor_buffer.clear();
        self.docs_dirty = false;
        self.docs_saving = false;
        self.docs_save_error = None;
        self.docs_last_saved_label = None;
        self.image_preview.reset_fit();
        self.docs_edit_gen = self.docs_edit_gen.wrapping_add(1);
    }

    fn reset_docs_project_state(&mut self) {
        self.doc_folders.clear();
        self.doc_documents.clear();
        self.docs_loaded_project = None;
        self.docs_load_error = None;
        self.expanded_folders.clear();
        self.docs_selected_folder = None;
        self.docs_office_cache.clear();
        self.docs_text_cache.clear();
        self.docs_rename_target = None;
        self.docs_rename_input.clear();
        self.docs_rename_error = None;
        self.docs_delete_target = None;
        self.docs_move_target = None;
        self.docs_drag_state = None;
        self.docs_remote_conflict = false;
        self.docs_force_reload = false;
        self.docs_background_refresh = false;
        self.reset_docs_selection();
    }

    fn ensure_docs_loaded(&mut self) {
        let Some(project_id) = self.selected_project.clone() else {
            self.docs_status = Some("请先选择项目组".into());
            return;
        };
        if self.docs_loaded_project.as_deref() != Some(project_id.as_str()) {
            self.docs_status = Some("正在加载项目文档…".into());
            self.docs_load_error = None;
            self.send_cmd(ClientCommand::FetchProjectDocs { project_id });
        }
    }

    fn docs_is_editable(&self) -> bool {
        self.docs_current.is_some()
            && !self.docs_loading_content
            && self.docs_content_error.is_none()
            && (matches!(
                self.docs_preview_kind,
                PreviewKind::Markdown | PreviewKind::Code
            ) || (self.docs_preview_kind == PreviewKind::Office
                && self.docs_office_source_editable()))
    }

    fn docs_office_source_editable(&self) -> bool {
        let Some(doc) = self.docs_current.as_ref() else {
            return false;
        };
        if doc.kind.as_deref() != Some("file") {
            return false;
        }
        let name = document_display_name(doc);
        let mime = doc.mime_type.as_deref().unwrap_or("").to_ascii_lowercase();
        let ext = Path::new(&name)
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        matches!(ext.as_str(), "html" | "htm" | "xhtml" | "svg")
            || mime.starts_with("text/html")
            || mime == "image/svg+xml"
    }

    fn reparse_current_office_preview(&mut self) {
        let Some(doc) = self.docs_current.clone() else {
            return;
        };
        if doc.kind.as_deref() != Some("file") {
            return;
        }
        let file_name = document_display_name(&doc);
        let bytes = if self.docs_content_text.is_empty() {
            self.docs_content_bytes.clone()
        } else {
            self.docs_content_text.as_bytes().to_vec()
        };
        self.docs_office_cache.remove(&doc.id);
        let parsed = office_preview::parse_office_or_pdf(&file_name, &bytes);
        self.docs_office_cache.insert(doc.id.clone(), parsed.clone());
        self.docs_office = Some(parsed);
        self.docs_office_markdown = None;
        self.docs_content_bytes = bytes;
        self.sync_pdf_state_from_preview();
    }

    fn select_document(&mut self, document: ProjectDocument) {
        if self.docs_dirty && !self.docs_saving && self.docs_is_editable() {
            self.start_docs_save();
        }
        self.docs_selected_id = Some(document.id.clone());
        self.docs_selected_folder = None;
        self.docs_editing = false;
        self.doc_code_edit_mode = !preview::is_code_preview_file(&document_display_name(&document));
        self.docs_current = Some(document.clone());
        self.docs_loading_content = false;
        self.docs_content_error = None;
        self.docs_content_bytes.clear();
        self.docs_bitmap = None;
        self.docs_office = None;
        self.docs_pdf_bitmap = None;
        self.docs_pdf_notice = None;
        self.docs_media_kind = None;
        self.docs_markdown_parsed_text = None;
        self.docs_live_editing_block = None;
        self.docs_live_editing_range = None;
        self.docs_editor_buffer.clear();
        self.docs_dirty = false;
        self.docs_save_error = None;
        self.docs_last_saved_label = None;
        self.docs_edit_gen = self.docs_edit_gen.wrapping_add(1);
        self.docs_office_zoom = 1.0;
        self.docs_sheet_index = 0;
        self.docs_pdf_page = 0;
        self.image_preview.reset_fit();
        self.docs_preview_kind = document_preview_kind(&document);
        self.docs_remote_conflict = false;
        self.docs_force_reload = false;
        let is_file = document.kind.as_deref() == Some("file");
        if !is_file {
            if let Some(text) = self.docs_text_cache.get(&document.id).cloned() {
                // Show the cached body immediately, then revalidate from the server.
                self.docs_preview_kind = if is_markdown_document(&document) {
                    PreviewKind::Markdown
                } else {
                    PreviewKind::Code
                };
                self.docs_content_text = text.clone();
                self.docs_content_bytes = text.into_bytes();
                self.docs_background_refresh = true;
                self.docs_status = Some(format!("已打开文档：{} · 正在核对最新内容", doc_title(&document)));
                self.send_cmd(ClientCommand::FetchDocumentContent { document });
            } else {
                self.docs_background_refresh = false;
                self.docs_loading_content = true;
                self.docs_content_text.clear();
                self.docs_status = Some(format!("正在加载文档：{}", document.title));
                self.send_cmd(ClientCommand::FetchDocumentContent { document });
            }
        } else {
            self.docs_background_refresh = false;
            self.docs_loading_content = true;
            self.docs_content_text.clear();
            self.docs_status = Some(format!("正在加载文档：{}", document.title));
            self.send_cmd(ClientCommand::FetchDocumentContent { document });
        }
    }

    fn apply_document_content(
        &mut self,
        document: ProjectDocument,
        content_bytes: Vec<u8>,
        text_content: Option<String>,
    ) {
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
        if !matches_selection {
            if document.kind.as_deref() != Some("file") {
                let text = text_content.clone().unwrap_or_else(|| document.content.clone());
                if !text.is_empty() || document.kind.as_deref() != Some("file") {
                    self.docs_text_cache.insert(document.id.clone(), text);
                }
            }
            return;
        }
        let incoming_text = text_content
            .clone()
            .unwrap_or_else(|| document.content.clone());
        let force = self.docs_force_reload;
        if !docs_ux::background_content_should_apply(self.docs_dirty, force) {
            self.docs_background_refresh = false;
            self.docs_loading_content = false;
            if incoming_text != self.docs_content_text {
                self.docs_remote_conflict = true;
                self.docs_status = Some("文档在云端已更新，当前有未保存修改".into());
            }
            return;
        }
        if self.docs_background_refresh
            && !force
            && !self.docs_dirty
            && incoming_text == self.docs_content_text
            && document.kind.as_deref() != Some("file")
        {
            self.docs_background_refresh = false;
            self.docs_loading_content = false;
            if let Some(current) = self.docs_current.as_mut() {
                current.title = document.title.clone();
                current.parent_type = document.parent_type.clone();
                current.parent_id = document.parent_id.clone();
                current.updated_at = document.updated_at.clone();
            }
            self.docs_status = Some(format!("已是最新：{}", doc_title(&document)));
            return;
        }
        self.docs_force_reload = false;
        self.docs_background_refresh = false;
        self.docs_remote_conflict = false;
        self.docs_loading_content = false;
        self.docs_content_error = None;
        self.docs_selected_id = Some(document.id.clone());
        self.docs_current = Some(document.clone());
        self.docs_content_bytes = content_bytes.clone();
        self.docs_bitmap = None;
        self.docs_office = None;
        self.docs_office_markdown = None;
        self.docs_pdf_bitmap = None;
        self.docs_pdf_notice = None;
        self.docs_media_kind = None;
        self.docs_live_editing_block = None;
        self.docs_live_editing_range = None;
        self.docs_editor_buffer.clear();
        let file_name = document_display_name(&document);
        let mime = document.mime_type.as_deref().unwrap_or("");
        self.docs_content_text = text_content
            .clone()
            .or_else(|| preview::decode_file_text(&file_name, mime, &content_bytes))
            .unwrap_or_default();
        self.docs_editing = false;
        self.doc_code_edit_mode = !preview::is_code_preview_file(&file_name);
        self.docs_dirty = false;
        self.docs_save_error = None;
        self.docs_last_saved_label = None;
        self.docs_edit_gen = self.docs_edit_gen.wrapping_add(1);
        self.docs_office_zoom = 1.0;
        self.docs_sheet_index = 0;
        self.docs_pdf_page = 0;
        self.docs_markdown_parsed_text = None;
        self.image_preview.reset_fit();

        let is_file = document.kind.as_deref() == Some("file");
        if !is_file {
            let text = text_content.unwrap_or_else(|| {
                preview::sniff_text_content(&content_bytes)
                    .unwrap_or_else(|| String::from_utf8_lossy(&content_bytes).into_owned())
            });
            self.docs_text_cache.insert(document.id.clone(), text.clone());
            self.docs_content_text = text;
            self.docs_preview_kind = if is_markdown_document(&document) {
                PreviewKind::Markdown
            } else {
                PreviewKind::Code
            };
            self.docs_status = Some(format!("已加载文档：{}", doc_title(&document)));
            return;
        }
        match preview::classify_document_file(&file_name, mime, &content_bytes) {
            DocumentFileKind::Image => {
                if let Some(bitmap) = decode_document_image(&document, &content_bytes) {
                    self.docs_preview_kind = PreviewKind::Image;
                    self.docs_bitmap = Some(bitmap);
                    self.docs_status = Some(format!("已加载图片：{}", doc_title(&document)));
                } else {
                    self.docs_preview_kind = PreviewKind::Binary;
                    self.docs_status = Some("图片解码失败，可用系统默认应用打开".into());
                }
            }
            DocumentFileKind::AudioVideo => {
                self.docs_preview_kind = PreviewKind::Media;
                self.docs_media_kind = document_media_kind(&document);
                self.docs_status = Some(format!("已加载媒体文件：{}", doc_title(&document)));
            }
            DocumentFileKind::Svg
            | DocumentFileKind::Pdf
            | DocumentFileKind::Office
            | DocumentFileKind::Html => {
                self.docs_preview_kind = PreviewKind::Office;
                let parsed = match self.docs_office_cache.get(&document.id) {
                    Some(cached) => cached.clone(),
                    None => {
                        let parsed =
                            office_preview::parse_office_or_pdf(&file_name, &content_bytes);
                        self.docs_office_cache
                            .insert(document.id.clone(), parsed.clone());
                        parsed
                    }
                };
                if let OfficePreview::SvgRaster { source, .. } = &parsed
                    && self.docs_content_text.trim().is_empty()
                {
                    self.docs_content_text = source.clone();
                }
                self.docs_office = Some(parsed);
                self.sync_pdf_state_from_preview();
                self.docs_status = Some(format!("已加载预览：{}", doc_title(&document)));
            }
            DocumentFileKind::Text => {
                let text = text_content
                    .or_else(|| preview::sniff_text_content(&content_bytes))
                    .unwrap_or_else(|| String::from_utf8_lossy(&content_bytes).into_owned());
                self.docs_text_cache.insert(document.id.clone(), text.clone());
                self.docs_content_text = text;
                self.docs_preview_kind = if is_markdown_document(&document) {
                    PreviewKind::Markdown
                } else {
                    PreviewKind::Code
                };
                self.docs_status = Some(format!("已加载文档：{}", doc_title(&document)));
            }
            DocumentFileKind::Binary => {
                self.docs_preview_kind = PreviewKind::Binary;
                self.docs_status = Some("该文件为二进制格式，可用系统默认应用打开".into());
            }
        }
    }

    fn apply_extra_doc_content(
        &mut self,
        document: ProjectDocument,
        content_bytes: Vec<u8>,
        text_content: Option<String>,
    ) {
        for state in self.extra_doc_windows.values_mut() {
            if state.doc_id == document.id {
                state.apply_content(document.clone(), content_bytes.clone(), text_content.clone());
            }
        }
    }

    fn sync_pdf_state_from_preview(&mut self) {
        let pdf = match &self.docs_office {
            Some(OfficePreview::Pdf {
                page_count,
                rendered_pages,
                notice,
            }) => Some((*page_count, rendered_pages.first().cloned(), notice.clone())),
            _ => None,
        };
        let Some((page_count, first_page, notice)) = pdf else {
            self.docs_pdf_bitmap = None;
            self.docs_pdf_notice = None;
            return;
        };
        self.docs_pdf_page = 0;
        self.docs_pdf_notice = notice;
        self.docs_pdf_bitmap = first_page.as_ref().and_then(pdf_page_to_bitmap);
        if self.docs_pdf_bitmap.is_none() && page_count > 0 && self.docs_pdf_notice.is_none() {
            self.refresh_pdf_page_bitmap();
        }
    }

    fn refresh_pdf_page_bitmap(&mut self) {
        let page_count = match &self.docs_office {
            Some(OfficePreview::Pdf { page_count, .. }) => *page_count,
            _ => {
                self.docs_pdf_bitmap = None;
                return;
            }
        };
        if page_count == 0 {
            self.docs_pdf_bitmap = None;
            return;
        }
        self.docs_pdf_page = self.docs_pdf_page.min(page_count - 1);
        let scale = 1.25 * self.docs_office_zoom.clamp(0.4, 3.0);
        match office_preview::render_pdf_page(&self.docs_content_bytes, self.docs_pdf_page, scale) {
            Ok(page) => {
                self.docs_pdf_bitmap = pdf_page_to_bitmap(&page);
                if self.docs_pdf_bitmap.is_none() {
                    self.docs_pdf_notice = Some("PDF 页面位图无效".into());
                } else {
                    self.docs_pdf_notice = None;
                }
            }
            Err(error) => {
                self.docs_pdf_bitmap = None;
                self.docs_pdf_notice = Some(format!("无法渲染 PDF 页面：{error}"));
            }
        }
    }

    fn start_docs_save(&mut self) {
        if self.docs_saving || !self.docs_is_editable() {
            return;
        }
        let Some(doc) = self.docs_current.clone() else {
            return;
        };
        let title = doc_title(&doc);
        self.docs_saving = true;
        self.docs_saving_gen = self.docs_edit_gen;
        self.docs_save_error = None;
        self.docs_status = Some(format!("正在保存文档：{title}"));
        self.send_cmd(ClientCommand::SaveDocumentContent {
            document: doc,
            title,
            content: self.docs_content_text.clone(),
        });
    }

    fn mark_docs_edited(&mut self) {
        self.docs_edit_gen = self.docs_edit_gen.wrapping_add(1);
        self.docs_dirty = true;
        self.docs_save_error = None;
        if matches!(self.docs_preview_kind, PreviewKind::Markdown) {
            self.docs_markdown_parsed_text = None;
        }
        self.schedule_docs_autosave(self.docs_edit_gen);
    }

    fn schedule_docs_autosave(&self, generation: u64) {
        let Some(waker) = self.waker.clone() else {
            return;
        };
        let tx = self.native_tx.clone();
        let _ = std::thread::Builder::new()
            .name("gteam-docs-autosave".to_string())
            .spawn(move || {
                let slept = tokio::runtime::Builder::new_current_thread()
                    .enable_time()
                    .build()
                    .ok()
                    .map(|runtime| {
                        runtime.block_on(async {
                            tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
                        });
                    });
                if slept.is_none() {
                    std::thread::sleep(std::time::Duration::from_millis(1000));
                }
                let _ = tx.send(NativeIoEvent::DocsAutosaveDue(generation));
                waker.wake();
            });
    }

    fn refresh_docs_freshness(&mut self, include_open_document: bool) {
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        self.last_docs_freshness_ms = current_epoch_ms();
        self.send_cmd(ClientCommand::FetchProjectDocs { project_id });
        if include_open_document
            && let Some(doc) = self.docs_current.clone()
        {
            self.docs_background_refresh = true;
            self.send_cmd(ClientCommand::FetchDocumentContent { document: doc });
        }
    }

    fn apply_remote_document_upsert(
        &mut self,
        project_id: String,
        document: ProjectDocument,
        content_truncated: bool,
    ) {
        let project_id = if project_id.trim().is_empty() {
            document.project_id.clone()
        } else {
            project_id
        };
        if !project_id.trim().is_empty()
            && self.selected_project.as_deref() != Some(project_id.as_str())
        {
            return;
        }
        if let Some(existing) = self
            .doc_documents
            .iter_mut()
            .find(|existing| existing.id == document.id)
        {
            let previous_content = existing.content.clone();
            *existing = document.clone();
            if (existing.content.is_empty() || content_truncated) && !previous_content.is_empty() {
                existing.content = previous_content;
            }
        } else {
            self.doc_documents.push(document.clone());
        }

        let is_open = self.docs_selected_id.as_deref() == Some(document.id.as_str());
        let is_file = document.kind.as_deref() == Some("file");
        if !is_open {
            if content_truncated || is_file {
                self.docs_text_cache.remove(&document.id);
                self.docs_office_cache.remove(&document.id);
            } else if !document.content.is_empty() || self.docs_text_cache.contains_key(&document.id) {
                // Keep cache coherent for the next open, but selection always revalidates.
                self.docs_text_cache
                    .insert(document.id.clone(), document.content.clone());
            }
        }

        let decision = docs_ux::decide_remote_document_update(
            is_open,
            self.docs_dirty,
            is_file,
            content_truncated,
            &document.content,
            &self.docs_content_text,
        );
        match decision {
            docs_ux::RemoteDocApply::Ignore => {}
            docs_ux::RemoteDocApply::ApplyInPlace => {
                self.docs_content_text = document.content.clone();
                self.docs_content_bytes = document.content.as_bytes().to_vec();
                self.docs_text_cache
                    .insert(document.id.clone(), document.content.clone());
                self.docs_markdown_parsed_text = None;
                self.docs_live_editing_block = None;
                self.docs_live_editing_range = None;
                if let Some(current) = self.docs_current.as_mut() {
                    current.title = document.title.clone();
                    current.parent_type = document.parent_type.clone();
                    current.parent_id = document.parent_id.clone();
                    current.updated_at = document.updated_at.clone();
                    current.content = document.content.clone();
                }
                self.docs_remote_conflict = false;
                self.docs_status = Some(format!("文档已更新：{}", doc_title(&document)));
            }
            docs_ux::RemoteDocApply::ShowConflictBanner => {
                self.docs_remote_conflict = true;
                self.docs_status = Some("文档在云端已更新，当前有未保存修改".into());
            }
            docs_ux::RemoteDocApply::Refetch => {
                self.docs_office_cache.remove(&document.id);
                self.docs_background_refresh = true;
                self.send_cmd(ClientCommand::FetchDocumentContent {
                    document: document.clone(),
                });
            }
        }

        for state in self.extra_doc_windows.values_mut() {
            if state.doc_id == document.id {
                state.loading = true;
            }
        }
        if self
            .extra_doc_windows
            .values()
            .any(|state| state.doc_id == document.id)
        {
            self.send_cmd(ClientCommand::FetchDocumentContent { document });
        }
    }

    fn refresh_current_document(&mut self) {
        let Some(doc) = self.docs_current.clone() else {
            self.ensure_docs_loaded();
            return;
        };
        self.docs_force_reload = true;
        self.docs_remote_conflict = false;
        self.docs_office_cache.remove(&doc.id);
        self.docs_content_error = None;
        self.docs_loading_content = true;
        self.docs_status = Some(format!("正在刷新文档：{}", doc_title(&doc)));
        self.send_cmd(ClientCommand::FetchDocumentContent { document: doc });
    }

    fn open_current_doc_with_system(&mut self) {
        let Some(doc) = self.docs_current.clone() else {
            return;
        };
        let filename = document_display_name(&doc);
        let bytes = if self.docs_preview_kind == PreviewKind::Office
            && self.docs_office_source_editable()
            && self.docs_editing
            && !self.docs_content_text.is_empty()
        {
            self.docs_content_text.as_bytes().to_vec()
        } else {
            self.docs_content_bytes.clone()
        };
        match office_preview::open_bytes_with_system_app(&filename, &bytes) {
            Ok(_) => {
                self.docs_status = Some(sanitize_user_feedback(&format!(
                    "已用系统默认应用打开：{filename}"
                )));
            }
            Err(error) => {
                self.docs_status = Some(sanitize_user_feedback(&format!(
                    "打开文件失败：{error}"
                )));
            }
        }
    }

    fn open_current_media_with_player(&mut self) {
        let Some(doc) = self.docs_current.clone() else {
            return;
        };
        let filename = document_display_name(&doc);
        match self
            .media_cache
            .write_media(&doc.id, &filename, &self.docs_content_bytes)
        {
            Ok(path) => match native_io::open_media_file(&path) {
                Ok(()) => {
                    self.docs_status = Some(format!("已用系统播放器打开：{filename}"));
                }
                Err(error) => {
                    self.docs_status = Some(format!("打开媒体失败：{error}"));
                }
            },
            Err(error) => {
                self.docs_status = Some(format!("缓存媒体失败：{error}"));
            }
        }
    }

    fn save_current_doc_locally(&mut self) {
        let Some(doc) = self.docs_current.clone() else {
            return;
        };
        let filename = document_display_name(&doc);
        let picked = rfd::FileDialog::new()
            .set_title("保存文件到本地")
            .set_file_name(&filename)
            .save_file();
        if let Some(path) = picked {
            match std::fs::write(&path, &self.docs_content_bytes) {
                Ok(()) => {
                    self.docs_status = Some(format!("已保存到本地：{}", path.display()));
                }
                Err(error) => {
                    self.docs_status = Some(format!("保存本地文件失败：{error}"));
                }
            }
        }
    }

    fn refresh_messages(&mut self, filter: &str) {
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        self.chat_fetch_gen = self.chat_fetch_gen.wrapping_add(1);
        self.send_cmd(ClientCommand::FetchMessages {
            project_id,
            filter: filter.to_string(),
            generation: self.chat_fetch_gen,
        });
    }

    fn switch_tab(&mut self, tab: WorkspaceTab) {
        self.active_tab = tab;
        if self.selected_project.is_some() {
            match tab {
                WorkspaceTab::Chat => {
                    if let Some(topic) = self.active_topic_filter.clone() {
                        if let Some(project_id) = self.selected_project.clone() {
                            self.send_cmd(ClientCommand::FetchMessagesByTopic {
                                project_id,
                                topic,
                            });
                        }
                    } else {
                        self.refresh_messages("all");
                    }
                }
                WorkspaceTab::BotTasks => {
                    self.refresh_bot_tasks(false);
                    if let Some(df) = self.bot_tasks_filter.decision_filter() {
                        self.decision_filter = df;
                        self.refresh_messages(df.query());
                    }
                }
            }
        } else if tab == WorkspaceTab::BotTasks {
            self.refresh_bot_tasks(false);
        }
    }

    fn begin_login(&mut self) {
        let server = self.server_url.trim().to_string();
        let email = self.email.trim().to_string();
        if server.is_empty() {
            self.set_auth_feedback(true, "服务器地址不能为空");
            return;
        }
        if email.is_empty() || self.password.is_empty() {
            self.set_auth_feedback(true, "请输入邮箱和密码");
            return;
        }
        if !self.ensure_client() {
            self.set_auth_feedback(true, "客户端线程尚未就绪");
            return;
        }
        self.login_loading = true;
        self.restoring_session = false;
        self.auth_feedback = None;
        self.send_cmd(ClientCommand::Login {
            server_url: server,
            email,
            password: self.password.clone(),
        });
    }

    fn submit_join_invite(&mut self) {
        if self.login_loading {
            return;
        }
        let mut server = self.server_url.trim().to_string();
        let raw_invite = self.join_invite_input.trim().to_string();
        let invite_code = match parse_gteam_invite_link(&raw_invite) {
            Some((link_server, code)) => {
                if let Some(link_server) = link_server.filter(|value| !value.trim().is_empty()) {
                    server = link_server;
                    self.server_url = server.clone();
                }
                code
            }
            None => {
                if raw_invite.is_empty() {
                    self.set_auth_feedback(true, "请输入邀请码或邀请链接");
                } else {
                    self.set_auth_feedback(true, "邀请码或邀请链接格式无效");
                }
                return;
            }
        };
        if server.is_empty() {
            self.set_auth_feedback(true, "服务器地址不能为空");
            return;
        }
        let email = self.email.trim().to_string();
        if email.is_empty() {
            self.set_auth_feedback(true, "请输入邮箱");
            return;
        }
        if self.join_password.chars().count() < 8 {
            self.set_auth_feedback(true, "密码长度至少 8 位");
            return;
        }
        if !self.ensure_client() {
            self.set_auth_feedback(true, "客户端线程尚未就绪");
            return;
        }
        let name = self.join_name.trim();
        let name = (!name.is_empty()).then(|| name.to_string());
        self.login_loading = true;
        self.restoring_session = false;
        self.auth_feedback = None;
        self.join_invite_input = invite_code.clone();
        self.send_cmd(ClientCommand::JoinInvite {
            server_url: server,
            invite_code,
            email,
            password: self.join_password.clone(),
            name,
        });
    }

    fn request_password_reset_code(&mut self) {
        let server = self.server_url.trim().to_string();
        let email = self.email.trim().to_string();
        if server.is_empty() {
            self.set_auth_feedback(true, "服务器地址不能为空");
            return;
        }
        if email.is_empty() {
            self.set_auth_feedback(true, "请输入注册邮箱");
            return;
        }
        if self.reset_sending_code {
            return;
        }
        if !self.ensure_client() {
            self.set_auth_feedback(true, "客户端线程尚未就绪");
            return;
        }
        self.auth_feedback = None;
        self.reset_sending_code = true;
        self.send_cmd(ClientCommand::RequestPasswordResetCode {
            server_url: server,
            email,
        });
    }

    fn submit_password_reset(&mut self) {
        if self.reset_submitting {
            return;
        }
        let server = self.server_url.trim().to_string();
        let email = self.email.trim().to_string();
        let code = self.reset_code.trim().to_string();
        if server.is_empty() {
            self.set_auth_feedback(true, "服务器地址不能为空");
            return;
        }
        if let Err(error) = validate_reset_passwords(&self.reset_password, &self.reset_confirm) {
            self.set_auth_feedback(true, error);
            return;
        }
        if let Err(error) = client::validate_reset_password_input(
            &email,
            &code,
            &self.reset_password,
        ) {
            self.set_auth_feedback(true, error);
            return;
        }
        if !self.ensure_client() {
            self.set_auth_feedback(true, "客户端线程尚未就绪");
            return;
        }
        self.auth_feedback = None;
        self.reset_submitting = true;
        self.send_cmd(ClientCommand::SubmitPasswordReset {
            server_url: server,
            email,
            code,
            new_password: self.reset_password.clone(),
        });
    }

    fn clear_session_state(&mut self) {
        self.projects.clear();
        self.selected_project = None;
        self.chat_messages.clear();
        self.chat_cache.clear();
        self.chat_has_more_cache.clear();
        self.project_drafts.clear();
        self.project_draft_extras.clear();
        self.new_messages_divider_before_id = None;
        self.pending_unread_divider = false;
        self.pending_unread_divider_from = None;
        self.active_unread_mention_ids.clear();
        self.unread_counts.clear();
        self.unread_mentions.clear();
        self.decision_messages.clear();
        self.seats.clear();
        self.tasks.clear();
        self.active_runner_task = None;
        self.ai_task_drawer_open = false;
        self.pending_mentions.clear();
        self.reply_to_message = None;
        self.pending_attachments.clear();
        self.pending_upload_queue.clear();
        self.pending_upload_jobs.clear();
        self.upload_in_flight = None;
        self.sending_message = false;
        self.send_error = None;
        self.messages_has_more = false;
        self.loading_older_messages = false;
        self.mention_picker_open = false;
        self.mention_highlight = 0;
        self.mention_dismissed_text = None;
        self.lightbox_image = None;
        self.clipboard_paste_latched = false;
        self.reset_bot_webhook_settings();
        self.bot_tasks.clear();
        self.bot_tasks_filter = BotTaskFilter::All;
        self.bot_tasks_feedback = None;
        self.bot_tasks_manual_refresh = false;
        self.highlighted_bot_task_id = None;
        self.bot_task_result_inputs.clear();
        self.bot_task_busy.clear();
        self.pending_open_bot_doc_id = None;
        self.project_topics.clear();
        self.topic_highlight = 0;
        self.topic_dismissed_text = None;
        self.topic_fetch_query = None;
        self.topic_filter_open = false;
        self.active_topic_filter = None;
        self.media_downloading.clear();
        self.media_cache.cleanup();
        self.attachment_bitmaps.clear();
        self.cached_attachment_paths.clear();
        self.attachment_requests.clear();
        self.pending_attachment_id_by_local.clear();
        self.attachment_bitmap_errors.clear();
        self.attachment_open_errors.clear();
        self.attachment_open_requests.clear();
        self.chat_attachment_preview_windows.clear();
        self.pending_chat_preview_windows.clear();
        self.password.clear();
        self.reset_code.clear();
        self.reset_password.clear();
        self.reset_confirm.clear();
        self.reset_sending_code = false;
        self.reset_submitting = false;
        self.reset_cooldown_until_ms = 0;
        self.join_password.clear();
        self.members_feedback = None;
        self.invites.clear();
        self.invites_loading = false;
        self.member_modal_open = false;
        self.chat_markdown_cache.clear();
        self.chat_tail_id = None;
        self.chat_has_new_below = false;
        self.pending_focus_chat_input = false;
        self.pending_chat_cursor_end = false;
        self.me = User::default();
        self.user_id.clear();
        self.user_name.clear();
        self.user_email.clear();
        self.nickname_input.clear();
        self.avatar_cache.clear();
        self.avatar_fetching.clear();
        self.pending_attachment_id_by_local.clear();
        self.attachment_bitmap_errors.clear();
        self.attachment_open_errors.clear();
        self.attachment_open_requests.clear();
        self.chat_attachment_preview_windows.clear();
        self.pending_chat_preview_windows.clear();
        self.profile_open = false;
        self.profile_feedback = None;
        self.project_modal_mode = None;
        self.project_modal_name.clear();
        self.project_modal_desc.clear();
        self.project_modal_git_url.clear();
        self.project_modal_accent_color.clear();
        self.project_modal_team_id.clear();
        self.project_modal_error = None;
        self.project_modal_busy = false;
        self.project_delete_target = None;
        self.project_delete_error = None;
        self.project_delete_busy = false;
        self.show_archived_projects = false;
        self.main_sidebar_drag = None;
        self.docs_tree_drag = None;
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
        self.reset_docs_project_state();
        self.extra_doc_windows.clear();
        self.repo_root_input.clear();
        self.repo_enabled = false;
        self.repo_bound = false;
        self.ws_status = WsStatus::Disconnected;
    }

    fn logout(&mut self) {
        let _ = session_store::delete_token(&self.server_url);
        self.send_cmd(ClientCommand::Logout);
        self.screen = Screen::Login;
        self.login_view = LoginView::Login;
        self.auth_feedback = None;
        self.login_loading = false;
        self.restoring_session = false;
        self.tutorial_open = false;
        self.settings_open = false;
        self.status_message = None;
        self.settings_feedback = None;
        self.tutorial_feedback = None;
        self.clear_session_state();
    }

    /// Picks the best default team ID for creating a new project:
    /// prefers an admin team matching the current project/role, then any admin team, then first team.
    fn default_create_project_team_id(&self) -> String {
        if let Some(current) = self.current_team_id() {
            if self
                .me
                .teams
                .iter()
                .any(|t| t.team_id == current && t.is_admin)
            {
                return current;
            }
        }
        if let Some(admin_team) = self.me.teams.iter().find(|t| t.is_admin && !t.team_id.trim().is_empty()) {
            return admin_team.team_id.clone();
        }
        if let Some(current) = self.current_team_id() {
            return current;
        }
        self.me
            .teams
            .first()
            .map(|t| t.team_id.clone())
            .unwrap_or_default()
    }

    fn open_create_project_modal(&mut self) {
        self.project_modal_mode = Some(ProjectModalMode::Create);
        self.project_modal_name.clear();
        self.project_modal_desc.clear();
        self.project_modal_git_url.clear();
        self.project_modal_accent_color.clear();
        self.project_modal_team_id = self.default_create_project_team_id();
        self.project_modal_error = None;
        self.project_modal_busy = false;
    }

    fn open_edit_project_modal(&mut self, project: &Project) {
        self.project_modal_mode = Some(ProjectModalMode::Edit(project.id.clone()));
        self.project_modal_name = project.name.clone();
        self.project_modal_desc = project.description.clone().unwrap_or_default();
        self.project_modal_git_url = project.git_repo_url.clone().unwrap_or_default();
        self.project_modal_accent_color = project.accent_color.clone().unwrap_or_default();
        self.project_modal_team_id = project.team_id.clone();
        self.project_modal_error = None;
        self.project_modal_busy = false;
    }

    fn open_delete_project_modal(&mut self, project: &Project) {
        self.project_delete_target = Some((project.id.clone(), project.name.clone()));
        self.project_delete_error = None;
        self.project_delete_busy = false;
    }

    /// Applies a realtime `user:updated` event to members, current user, seats and messages.
    fn apply_realtime_user_updated(&mut self, payload: &crate::protocol::UserUpdatedPayload) {
        let user_id = payload.user_id.trim().to_string();
        if user_id.is_empty() {
            return;
        }
        let is_me = user_id == self.user_id || user_id == self.me.id;
        let new_name = payload
            .name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string);
        let new_avatar: Option<Option<String>> = payload.avatar_url.clone();

        for member in &mut self.team_members {
            if member.user_id.trim() != user_id {
                continue;
            }
            if let Some(name) = &new_name {
                // Keep the mention text in sync when it mirrored the old display name.
                if member
                    .mention
                    .as_deref()
                    .map(str::trim)
                    .is_none_or(|mention| mention.is_empty() || mention == member.name.trim())
                {
                    member.mention = Some(name.clone());
                }
                member.name = name.clone();
            }
            if let Some(email) = payload.email.as_deref().map(str::trim).filter(|e| !e.is_empty()) {
                member.email = Some(email.to_string());
            }
            if let Some(avatar) = &new_avatar {
                member.avatar_url = avatar.clone();
            }
            if let Some(role) = payload.role.as_deref().filter(|role| !role.trim().is_empty()) {
                member.role = Some(role.to_string());
            }
        }

        if is_me {
            if let Some(name) = &new_name {
                self.me.name = name.clone();
                self.user_name = name.clone();
                if !self.profile_open {
                    self.nickname_input = name.clone();
                }
            }
            if let Some(email) = payload.email.as_deref().filter(|e| !e.trim().is_empty()) {
                self.me.email = email.to_string();
                self.user_email = email.to_string();
            }
            if let Some(avatar) = &new_avatar {
                self.me.avatar_url = avatar.clone();
            }
        }

        let display_for_messages = new_name.clone().unwrap_or_else(|| {
            self.team_members
                .iter()
                .find(|member| member.user_id.trim() == user_id)
                .map(|member| member.name.clone())
                .unwrap_or_default()
        });
        if !display_for_messages.trim().is_empty() {
            let avatar_for_messages: Option<Option<String>> = new_avatar.clone();
            let apply = |messages: &mut [ChatMessage]| {
                for message in messages.iter_mut() {
                    if message.is_agent() {
                        continue;
                    }
                    if message
                        .sender_user_id
                        .as_deref()
                        .map(str::trim)
                        .is_some_and(|sender| sender == user_id)
                    {
                        message.sender_name = display_for_messages.clone();
                        if let Some(avatar) = &avatar_for_messages {
                            message.sender_avatar_url = avatar.clone();
                        }
                    }
                    if let Some(reply) = message.reply_to.as_mut()
                        && reply
                            .sender_user_id
                            .as_deref()
                            .map(str::trim)
                            .is_some_and(|sender| sender == user_id)
                    {
                        reply.sender_name = display_for_messages.clone();
                    }
                }
            };
            apply(&mut self.chat_messages);
            apply(&mut self.decision_messages);
            for cache in self.chat_cache.values_mut() {
                apply(cache);
            }
        }

        if let Some(bot) = &payload.personal_bot {
            for seat in &mut self.seats {
                let matches_bot = (!bot.id.trim().is_empty() && seat.id == bot.id)
                    || (seat.is_personal_bot && seat.owner_user_id.trim() == user_id);
                if matches_bot {
                    if !bot.display_name.trim().is_empty() {
                        seat.display_name = bot.display_name.trim().to_string();
                    }
                    if !bot.handle.trim().is_empty() {
                        seat.handle = bot.handle.trim().to_string();
                    }
                    if let Some(mode) = bot.display_identity_mode.as_deref() {
                        seat.display_identity_mode = mode.trim().to_string();
                    }
                }
            }
            if user_id == self.user_id.trim()
                && let Some(mode) = bot.display_identity_mode.as_deref()
            {
                self.bot_webhook_personal_bot.display_identity_mode = mode.trim().to_string();
            }
        }
        if let Some(owner_name) = &new_name {
            for seat in &mut self.seats {
                if seat.owner_user_id.trim() == user_id {
                    seat.owner_name = Some(owner_name.clone());
                }
            }
        }
        if let Some(avatar) = &new_avatar {
            for seat in &mut self.seats {
                if seat.owner_user_id.trim() == user_id {
                    seat.owner_avatar_url = avatar.clone();
                }
            }
        }
        // Keep visible/cached agent messages from this user's personal Bot in sync when identity mode or profile changes.
        if let Some(seat) = self
            .seats
            .iter()
            .find(|s| s.is_personal_bot && s.owner_user_id.trim() == user_id)
            .cloned()
        {
            let use_account = seat.uses_bound_account_identity();
            let account_name = seat
                .owner_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| new_name.clone())
                .unwrap_or_default();
            let bot_name = if !seat.display_name.trim().is_empty() {
                seat.display_name.trim().to_string()
            } else {
                seat.handle.trim().to_string()
            };
            let target_avatar = if use_account {
                seat.owner_avatar_url.clone()
            } else {
                None
            };
            let apply_bot = |messages: &mut [ChatMessage]| {
                for message in messages.iter_mut() {
                    if !message.is_agent() {
                        continue;
                    }
                    let same_seat = message
                        .sender_agent_seat_id
                        .as_deref()
                        .map(str::trim)
                        .is_some_and(|sid| sid == seat.id)
                        || message
                            .sender_user_id
                            .as_deref()
                            .map(str::trim)
                            .is_some_and(|uid| uid == user_id);
                    if same_seat {
                        if use_account && !account_name.is_empty() {
                            message.sender_name = account_name.clone();
                        } else if !use_account && !bot_name.is_empty() {
                            message.sender_name = bot_name.clone();
                        }
                        message.sender_avatar_url = target_avatar.clone();
                    }
                }
            };
            apply_bot(&mut self.chat_messages);
            apply_bot(&mut self.decision_messages);
            for cache in self.chat_cache.values_mut() {
                apply_bot(cache);
            }
        }

        if let Some(Some(url)) = &new_avatar {
            // Refresh cached bytes in case the avatar changed behind the same URL.
            self.avatar_cache.remove(url);
            self.avatar_fetching.remove(url);
            self.request_avatar_fetch(url);
        }
        self.request_visible_avatars();
    }

    /// Applies a realtime `user:left` event: removes the user from members and owned seats.
    fn apply_realtime_user_left(&mut self, user_id: &str) {
        let user_id = user_id.trim();
        if user_id.is_empty() {
            return;
        }
        self.team_members
            .retain(|member| member.user_id.trim() != user_id);
        self.seats
            .retain(|seat| !(seat.is_personal_bot && seat.owner_user_id.trim() == user_id));
    }

    /// Installs a downloaded update package for the current platform.
    fn install_downloaded_update(&mut self, path: &std::path::Path, file_name: &str) {
        use crate::update::{UpdateTarget, dir_is_writable, find_app_bundle, find_linux_binary};
        let lower = file_name.to_ascii_lowercase();
        let target = UpdateTarget::current();
        let fail = |app: &mut Self, message: String| {
            app.update_install_status = Some((true, message));
        };
        match target {
            UpdateTarget::WindowsX64 if lower.ends_with(".exe") => {
                match std::process::Command::new(path).spawn() {
                    Ok(_) => {
                        self.update_install_status =
                            Some((false, "已启动安装程序，GTeam 即将退出以完成更新…".into()));
                        self.quit_for_update = true;
                    }
                    Err(error) => fail(self, format!("启动安装程序失败：{error}")),
                }
            }
            UpdateTarget::WindowsX64 => {
                let dir = path.with_extension("").with_file_name(format!(
                    "{}-extracted",
                    path.file_stem().and_then(|s| s.to_str()).unwrap_or("update")
                ));
                let _ = std::fs::create_dir_all(&dir);
                let status = std::process::Command::new("tar")
                    .arg("-xf")
                    .arg(path)
                    .arg("-C")
                    .arg(&dir)
                    .status();
                let _ = open::that(&dir);
                match status {
                    Ok(status) if status.success() => self.update_install_status = Some((
                        false,
                        format!("已解压到 {}，请关闭 GTeam 后用新版文件覆盖原目录。", dir.display()),
                    )),
                    _ => fail(self, "解压更新包失败，请点击「打开下载页」手动下载安装。".into()),
                }
            }
            UpdateTarget::MacOsAarch64 | UpdateTarget::MacOsX86_64 => {
                let dir = path.parent().unwrap_or(std::path::Path::new(".")).join("extracted");
                let _ = std::fs::remove_dir_all(&dir);
                if std::fs::create_dir_all(&dir).is_err() {
                    fail(self, "创建解压目录失败".into());
                    return;
                }
                let status = std::process::Command::new("/usr/bin/ditto")
                    .arg("-xk")
                    .arg(path)
                    .arg(&dir)
                    .status();
                if !matches!(status, Ok(status) if status.success()) {
                    fail(self, "解压更新包失败，请点击「打开下载页」手动下载安装。".into());
                    return;
                }
                let Some(new_app) = find_app_bundle(&dir) else {
                    let _ = open::that(&dir);
                    fail(self, "更新包中没有找到 GTeam.app，已打开解压目录，请手动替换。".into());
                    return;
                };
                let current_bundle = std::env::current_exe()
                    .ok()
                    .and_then(|exe| crate::update::app_bundle_for_exe(&exe));
                let destination = current_bundle.or_else(|| {
                    let apps = std::path::PathBuf::from("/Applications/GTeam.app");
                    apps.is_dir().then_some(apps)
                });
                let Some(destination) = destination else {
                    let _ = open::that(&dir);
                    self.update_install_status = Some((
                        false,
                        "已解压新版 GTeam.app，请退出 GTeam 后将它拖入「应用程序」文件夹替换旧版。".into(),
                    ));
                    return;
                };
                let parent_writable = destination.parent().is_some_and(dir_is_writable);
                if !parent_writable {
                    let _ = open::that(&dir);
                    self.update_install_status = Some((
                        false,
                        format!(
                            "没有权限替换 {}，已打开解压目录，请手动替换。",
                            destination.display()
                        ),
                    ));
                    return;
                }
                let script = dir.join("gteam-apply-update.sh");
                if std::fs::write(&script, crate::update::MACOS_SWAP_SCRIPT).is_err() {
                    fail(self, "写入更新脚本失败".into());
                    return;
                }
                let spawned = std::process::Command::new("/bin/sh")
                    .arg(&script)
                    .arg(std::process::id().to_string())
                    .arg(&new_app)
                    .arg(&destination)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn();
                match spawned {
                    Ok(_) => {
                        self.update_install_status =
                            Some((false, "更新已准备好，GTeam 即将重启以完成更新…".into()));
                        self.quit_for_update = true;
                    }
                    Err(error) => fail(self, format!("启动更新脚本失败：{error}")),
                }
            }
            UpdateTarget::LinuxX86_64 => {
                let dir = path.parent().unwrap_or(std::path::Path::new(".")).join("extracted");
                let _ = std::fs::remove_dir_all(&dir);
                if std::fs::create_dir_all(&dir).is_err() {
                    fail(self, "创建解压目录失败".into());
                    return;
                }
                let status = std::process::Command::new("tar")
                    .arg("-xzf")
                    .arg(path)
                    .arg("-C")
                    .arg(&dir)
                    .status();
                if !matches!(status, Ok(status) if status.success()) {
                    fail(self, "解压更新包失败，请点击「打开下载页」手动下载安装。".into());
                    return;
                }
                let Some(new_binary) = find_linux_binary(&dir) else {
                    let _ = open::that(&dir);
                    fail(self, "更新包中没有找到 gteam 程序，已打开解压目录，请手动替换。".into());
                    return;
                };
                let Ok(current) = std::env::current_exe() else {
                    let _ = open::that(&dir);
                    fail(self, "无法确定当前程序路径，已打开解压目录，请手动替换。".into());
                    return;
                };
                let parent = current.parent().map(std::path::Path::to_path_buf).unwrap_or_default();
                if !dir_is_writable(&parent) {
                    let _ = open::that(&dir);
                    self.update_install_status = Some((
                        false,
                        format!(
                            "当前安装目录 {} 不可写，已打开解压目录，请手动替换 gteam 后重新启动。",
                            parent.display()
                        ),
                    ));
                    return;
                }
                let staged = parent.join(format!(".gteam-update-{}", std::process::id()));
                let backup = current.with_extension("gteam-backup");
                let result = (|| -> std::io::Result<()> {
                    std::fs::copy(&new_binary, &staged)?;
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))?;
                    }
                    let _ = std::fs::remove_file(&backup);
                    std::fs::rename(&current, &backup)?;
                    if let Err(error) = std::fs::rename(&staged, &current) {
                        let _ = std::fs::rename(&backup, &current);
                        return Err(error);
                    }
                    Ok(())
                })();
                match result {
                    Ok(()) => {
                        // Copy bundled MCP sidecar if the package ships one next to gteam.
                        if let Some(src_dir) = new_binary.parent() {
                            for sidecar in ["gteam-mcp", "gteam-mcp-x86_64-unknown-linux-gnu"] {
                                let source = src_dir.join(sidecar);
                                if source.is_file() {
                                    let _ = std::fs::copy(&source, parent.join(sidecar));
                                }
                            }
                        }
                        match std::process::Command::new(&current).spawn() {
                            Ok(_) => {
                                self.update_install_status =
                                    Some((false, "更新完成，正在重启 GTeam…".into()));
                                self.quit_for_update = true;
                            }
                            Err(_) => self.update_install_status = Some((
                                false,
                                "更新完成，请重新启动 GTeam 以使用新版本。".into(),
                            )),
                        }
                    }
                    Err(error) => {
                        let _ = open::that(&dir);
                        fail(
                            self,
                            format!("替换程序失败：{error}。已打开解压目录，请手动替换。"),
                        );
                    }
                }
            }
            UpdateTarget::Unsupported => {
                if let Some(dir) = path.parent() {
                    let _ = open::that(dir);
                }
                self.update_install_status =
                    Some((false, "当前平台暂不支持自动安装，已打开下载目录，请手动安装。".into()));
            }
        }
    }

    /// Scans existing agent MCP configs and updates stale gteam-mcp command paths.
    fn sync_mcp_paths(&mut self, manual: bool) {
        let report = onboarding::sync_stale_mcp_paths();
        if let Some(notice) = report.notice() {
            self.status_message = Some(notice.clone());
            if manual {
                self.set_settings_feedback(false, notice);
            }
        } else if manual {
            if report.errors.is_empty() {
                self.set_settings_feedback(false, "本机 MCP 配置中的 GTeam 路径已是最新，无需同步");
            } else {
                self.set_settings_feedback(true, report.errors.join("；"));
            }
        }
    }

    fn apply_project_created(&mut self, project: Project) {
        let project_id = project.id.clone();
        let project_name = project.name.clone();
        if let Some(existing) = self.projects.iter_mut().find(|p| p.id == project_id) {
            *existing = project;
        } else {
            self.projects.insert(0, project);
        }
        let initiated_here = matches!(self.project_modal_mode, Some(ProjectModalMode::Create))
            && self.project_modal_busy;
        if initiated_here {
            self.project_modal_mode = None;
            self.project_modal_name.clear();
            self.project_modal_desc.clear();
            self.project_modal_git_url.clear();
            self.project_modal_error = None;
            self.project_modal_busy = false;
            self.status_message = Some(format!("已创建项目「{project_name}」"));
            self.select_project(project_id);
        } else if self.selected_project.is_none() {
            self.select_project(project_id);
        }
    }

    fn apply_project_updated(&mut self, project: Project) {
        let project_id = project.id.clone();
        let project_name = project.name.clone();
        let archived = project.is_archived();
        let was_archived = self
            .projects
            .iter()
            .find(|p| p.id == project_id)
            .map(Project::is_archived);
        if let Some(existing) = self.projects.iter_mut().find(|p| p.id == project_id) {
            *existing = project;
        } else {
            self.projects.insert(0, project);
        }
        if matches!(&self.project_modal_mode, Some(ProjectModalMode::Edit(id)) if id == &project_id) {
            self.project_modal_mode = None;
            self.project_modal_name.clear();
            self.project_modal_desc.clear();
            self.project_modal_git_url.clear();
            self.project_modal_error = None;
            self.project_modal_busy = false;
            self.status_message = Some(format!("已更新项目「{project_name}」"));
        } else if was_archived == Some(false) && archived {
            self.status_message = Some(format!("已归档项目「{project_name}」"));
        } else if was_archived == Some(true) && !archived {
            self.status_message = Some(format!("已取消归档项目「{project_name}」"));
        }
    }

    fn apply_project_deleted(&mut self, project_id: &str, name: Option<&str>) {
        let existing_name = self
            .projects
            .iter()
            .find(|p| p.id == project_id)
            .map(|p| p.name.clone());
        self.projects.retain(|p| p.id != project_id);
        self.chat_cache.remove(project_id);
        self.chat_has_more_cache.remove(project_id);
        self.unread_counts.remove(project_id);
        self.unread_mentions.remove(project_id);
        if self
            .project_delete_target
            .as_ref()
            .is_some_and(|(id, _)| id == project_id)
        {
            self.project_delete_target = None;
            self.project_delete_error = None;
            self.project_delete_busy = false;
        }
        let label = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or(existing_name)
            .unwrap_or_else(|| "该项目".to_string());
        self.status_message = Some(format!("已删除项目「{label}」"));
        if self.selected_project.as_deref() == Some(project_id) {
            let next_id = self
                .projects
                .iter()
                .find(|p| !p.is_archived())
                .or_else(|| self.projects.first())
                .map(|p| p.id.clone());
            if let Some(id) = next_id {
                self.select_project(id);
            } else {
                self.selected_project = None;
                self.chat_messages.clear();
                self.decision_messages.clear();
                self.seats.clear();
                self.reset_docs_project_state();
            }
        }
    }

    fn open_server_switcher(&mut self) {
        self.server_switcher_open = true;
        self.server_switcher_url.clear();
        self.server_switcher_label.clear();
        self.server_switcher_error = None;
    }

    /// Switches the active server to `raw_url`:
    /// 1. Normalizes & saves the server profile (non-secret).
    /// 2. Cleanly disconnects the current WebSocket WITHOUT deleting the old server's keyring token.
    /// 3. Restores any saved keyring token for the target server, or opens the login screen
    ///    pre-filled with the new server URL and remembered email.
    fn switch_to_server(&mut self, raw_url: &str, label: Option<&str>) -> Result<(), String> {
        let normalized = client::normalize_server_url(raw_url);
        if normalized.is_empty() {
            return Err("服务器地址不能为空".into());
        }
        if !normalized.starts_with("http://") && !normalized.starts_with("https://") {
            return Err("服务器地址请以 http:// 或 https:// 开头".into());
        }
        let canonical = session_store::canonical_server_url(&normalized);
        if !self.server_url.trim().is_empty() {
            let prev_email = if !self.user_email.trim().is_empty() {
                Some(self.user_email.as_str())
            } else if !self.email.trim().is_empty() {
                Some(self.email.as_str())
            } else {
                None
            };
            self.settings
                .upsert_server_profile(&self.server_url, None, prev_email);
        }
        let remembered_email = self
            .settings
            .find_server_profile(&canonical)
            .map(|p| p.email.clone())
            .filter(|e| !e.trim().is_empty());
        self.settings
            .upsert_server_profile(&canonical, label, remembered_email.as_deref());

        self.send_cmd(ClientCommand::Logout);
        self.clear_session_state();
        self.settings_open = false;
        self.tutorial_open = false;
        self.server_switcher_open = false;
        self.server_switcher_error = None;
        self.status_message = None;
        self.settings_feedback = None;
        self.tutorial_feedback = None;

        self.server_url = canonical.clone();
        self.settings.server_url = canonical.clone();
        if let Some(email) = remembered_email {
            self.email = email.clone();
            self.settings.email = email;
        }
        self.password.clear();
        self.save_settings();

        self.screen = Screen::Login;
        self.login_view = LoginView::Login;
        self.login_loading = false;

        match session_store::load_token(&canonical) {
            Ok(Some(token)) if !token.trim().is_empty() => {
                self.restoring_session = true;
                self.auth_feedback = None;
                self.send_cmd(ClientCommand::RestoreSession {
                    server_url: canonical,
                    token,
                });
            }
            _ => {
                self.restoring_session = false;
                let host = session_store::server_display_host(&canonical);
                self.set_auth_feedback(false, format!("已切换到服务器 {host}，请登录。"));
            }
        }
        Ok(())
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
                    self.set_settings_feedback(true, format!("外部 CLI 配置无效：{error}"));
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
            self.set_panel_feedback(true, "请先选择项目组");
            return;
        };
        let path = self.repo_root_input.trim().to_string();
        if self.repo_enabled && path.is_empty() {
            self.set_panel_feedback(true, "请填写本地仓库的绝对路径");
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
            self.set_panel_feedback(false, format!("已绑定本地仓库：{path}"));
        } else {
            self.settings.repo_roots.remove(&project_id);
            self.repo_bound = false;
            self.save_settings();
            self.send_cmd(ClientCommand::SetProjectRepoRoot {
                project_id,
                repo_root: None,
            });
            self.set_panel_feedback(false, "已解除本地仓库绑定");
        }
    }

    fn set_panel_feedback(&mut self, is_error: bool, message: impl Into<String>) {
        if self.settings_open {
            self.set_settings_feedback(is_error, message);
        } else if self.tutorial_open {
            self.set_tutorial_feedback(is_error, message);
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

    /// Clears a failed image fetch/decode state and retries loading the attachment.
    fn retry_attachment_fetch(&mut self, project_id: &str, attachment_id: &str, url: &str) {
        self.attachment_bitmap_errors.remove(attachment_id);
        self.attachment_requests.remove(attachment_id);
        self.request_attachment_fetch(project_id, attachment_id, url);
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
            self.send_error = Some("请先选择项目组再上传附件".into());
            return;
        };
        let spec = match client::validate_attachment_bytes(&filename, &mime_type, &bytes) {
            Ok(spec) => spec,
            Err(error) => {
                self.send_error = Some(sanitize_user_feedback(&format!("附件校验失败：{error}")));
                return;
            }
        };
        let is_image = spec.media_kind == Some(MediaKind::Image);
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
        self.pending_upload_jobs.push_back(PendingUploadJob::Bytes {
            project_id,
            local_id,
            filename: filename.clone(),
            mime_type: spec.mime_type,
            bytes,
        });
        self.pump_attachment_uploads();
    }

    fn pump_attachment_uploads(&mut self) {
        if self.upload_in_flight.is_some() {
            return;
        }
        let Some(job) = self.pending_upload_jobs.pop_front() else {
            return;
        };
        match job {
            PendingUploadJob::Bytes {
                project_id,
                local_id,
                filename,
                mime_type,
                bytes,
            } => {
                self.upload_in_flight = Some((project_id.clone(), local_id));
                self.send_cmd(ClientCommand::UploadAttachmentBytes {
                    project_id,
                    filename,
                    mime_type,
                    bytes,
                });
            }
            PendingUploadJob::Path {
                project_id,
                local_id,
                path,
            } => {
                self.upload_in_flight = Some((project_id.clone(), local_id));
                self.send_cmd(ClientCommand::UploadAttachmentFromPath { project_id, path });
            }
        }
    }

    fn remove_pending_attachment(&mut self, local_id: u64) {
        let in_flight = self
            .upload_in_flight
            .as_ref()
            .is_some_and(|(_, id)| *id == local_id);
        self.pending_attachments
            .retain(|attachment| attachment.local_id != local_id);
        if !in_flight {
            self.pending_upload_queue.retain(|id| *id != local_id);
            self.pending_upload_jobs
                .retain(|job| job.local_id() != local_id);
        }
    }

    fn start_upload_from_path(&mut self, path: &Path) {
        let Some(project_id) = self.selected_project.clone() else {
            self.send_error = Some("请先选择项目组再上传附件".into());
            return;
        };
        let filename = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .to_string();
        if filename.trim().is_empty() {
            self.send_error = Some("附件校验失败：文件名无效".into());
            return;
        }
        let metadata = match std::fs::metadata(&path) {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => {
                self.send_error = Some("附件校验失败：附件必须是有效文件".into());
                return;
            }
            Err(error) => {
                self.send_error =
                    Some(sanitize_user_feedback(&format!("附件校验失败：读取文件失败：{error}")));
                return;
            }
        };
        let spec = match native_io::validate_chat_attachment(&filename, None, metadata.len()) {
            Ok(spec) => spec,
            Err(error) => {
                self.send_error = Some(sanitize_user_feedback(&format!("附件校验失败：{error}")));
                return;
            }
        };
        let is_image = spec.media_kind == Some(MediaKind::Image);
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
        self.pending_upload_jobs.push_back(PendingUploadJob::Path {
            project_id,
            local_id,
            path: path.to_path_buf(),
        });
        self.pump_attachment_uploads();
    }

    fn send_chat_message(&mut self) {
        if self.sending_message {
            return;
        }
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        if self.pending_attachments.iter().any(|pending| pending.uploading) {
            self.send_error = Some("附件仍在上传中，请稍候再发送".into());
            return;
        }
        if self
            .pending_attachments
            .iter()
            .any(|pending| pending.error.is_some() || pending.attachment_id.is_none())
        {
            let message = "有附件上传失败，已取消发送；草稿和附件已保留".to_string();
            self.send_error = Some(message);
            return;
        }
        let content = self.message_input.trim().to_string();
        let attachment_ids: Vec<String> = self
            .pending_attachments
            .iter()
            .filter_map(|pending| pending.attachment_id.clone())
            .collect();
        if attachment_ids.len() != self.pending_attachments.len() {
            let message = "附件尚未就绪，已取消发送；草稿和附件已保留".to_string();
            self.send_error = Some(message);
            return;
        }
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
        self.new_messages_divider_before_id = None;
        self.pending_unread_divider = false;
        self.pending_unread_divider_from = None;
        self.active_unread_mention_ids.clear();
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
        self.pending_upload_jobs.clear();
        self.upload_in_flight = None;
        self.new_messages_divider_before_id = None;
        self.pending_unread_divider = false;
        self.pending_unread_divider_from = None;
        self.active_unread_mention_ids.clear();
        self.sending_message = false;
        self.send_error = None;
        self.mention_picker_open = false;
        self.mention_highlight = 0;
        self.mention_dismissed_text = None;
        // Keep the keyboard in the chat input after sending, caret at the end.
        self.focus_chat_input_at_end();
    }

    fn save_chat_attachment(&mut self, attachment: &ChatAttachment) {
        if attachment.id.trim().is_empty() || attachment.url.trim().is_empty() {
            self.send_error = Some("附件地址无效，无法保存".into());
            return;
        }
        let project_id = self.selected_project.clone().unwrap_or_default();
        self.send_cmd(ClientCommand::DownloadAttachmentToSave {
            project_id,
            attachment_id: attachment.id.clone(),
            filename: attachment.filename.clone(),
            url: attachment.url.clone(),
        });
    }

    fn cached_attachment_path(&self, attachment: &ChatAttachment) -> Option<PathBuf> {
        resolve_cached_attachment_path(
            &self.cached_attachment_paths,
            &self.media_cache,
            attachment,
        )
    }

    fn open_chat_attachment_preview_window(&mut self, ui: &mut Ui<'_>, key: &str) {
        let Some(state) = self.chat_attachment_preview_windows.get(key) else {
            return;
        };
        let filename = state.filename.clone();
        let options = Options::new(format!("GTeam · {filename}"))
            .size(900.0, 680.0)
            .icon(self.logo.clone());
        ui.open_window(
            Window::named(format!("chat-attachment-preview-{key}")),
            options,
        );
    }

    fn open_pending_chat_preview_windows(&mut self, ui: &mut Ui<'_>) {
        let pending = std::mem::take(&mut self.pending_chat_preview_windows);
        for key in pending {
            self.open_chat_attachment_preview_window(ui, &key);
        }
    }

    /// Opens a chat attachment's "打开" action: built-in preview or fast system open, using the
    /// memory/disk cache first and falling back to an async fetch on a cache miss.
    fn handle_chat_attachment_open(
        &mut self,
        ui: &mut Ui<'_>,
        project_id: &str,
        attachment: &ChatAttachment,
    ) {
        let id = attachment.id.trim().to_string();
        let route = route_chat_attachment_open(attachment);
        if id.is_empty() {
            self.attachment_open_errors
                .insert(id, "附件地址无效，无法打开".to_string());
            return;
        }
        if let Some(path) = self.cached_attachment_path(attachment) {
            self.cached_attachment_paths
                .insert(id.clone(), path.clone());
            match route {
                ChatAttachmentOpenRoute::SystemOpen => {
                    self.attachment_open_errors.remove(&id);
                    spawn_open_with_system(path);
                    return;
                }
                ChatAttachmentOpenRoute::BuiltinPreview => {
                    match std::fs::read(&path) {
                        Ok(bytes) => {
                            self.attachment_open_errors.remove(&id);
                            self.chat_attachment_preview_windows.insert(
                                id.clone(),
                                ChatAttachmentPreviewState::new(attachment.clone(), bytes),
                            );
                            self.open_chat_attachment_preview_window(ui, &id);
                            return;
                        }
                        Err(_) => {
                            self.cached_attachment_paths.remove(&id);
                        }
                    }
                }
            }
        }
        let project_id = if project_id.trim().is_empty() {
            self.selected_project.clone().unwrap_or_default()
        } else {
            project_id.to_string()
        };
        if project_id.trim().is_empty() {
            self.attachment_open_errors
                .insert(id, "尚未选择项目组，无法下载附件".to_string());
            return;
        }
        if attachment.url.trim().is_empty() {
            self.attachment_open_errors
                .insert(id, "附件地址无效，无法打开".to_string());
            return;
        }
        if !self.media_downloading.insert(id.clone()) {
            return;
        }
        self.attachment_open_errors.remove(&id);
        self.attachment_open_requests.insert(
            id.clone(),
            PendingAttachmentOpen {
                route,
                attachment: attachment.clone(),
            },
        );
        self.attachment_requests.remove(&id);
        self.send_cmd(ClientCommand::FetchAttachment {
            project_id,
            attachment_id: id,
            url: attachment.url.clone(),
        });
    }

    fn finish_pending_attachment_open(&mut self, open: &PendingAttachmentOpen, bytes: &[u8]) {
        let attachment = open.attachment.clone();
        let id = attachment.id.trim().to_string();
        let filename = if attachment.filename.trim().is_empty() {
            "附件".to_string()
        } else {
            attachment.filename.trim().to_string()
        };
        let path = match self.media_cache.write_media(&id, &filename, bytes) {
            Ok(path) => path,
            Err(error) => {
                self.attachment_open_errors.insert(
                    id,
                    sanitize_user_feedback(&format!("缓存附件失败：{error}")),
                );
                return;
            }
        };
        self.cached_attachment_paths
            .insert(id.clone(), path.clone());
        self.attachment_open_errors.remove(&id);
        match open.route {
            ChatAttachmentOpenRoute::BuiltinPreview => {
                let key = if id.is_empty() {
                    format!("attachment-{}", filename)
                } else {
                    id
                };
                self.chat_attachment_preview_windows.insert(
                    key.clone(),
                    ChatAttachmentPreviewState::new(attachment, bytes.to_vec()),
                );
                self.pending_chat_preview_windows.push(key);
                if let Some(waker) = self.waker.clone() {
                    waker.wake();
                }
            }
            ChatAttachmentOpenRoute::SystemOpen => {
                spawn_open_with_system(path);
            }
        }
    }

    fn request_media_open(&mut self, project_id: &str, attachment: &ChatAttachment) {
        if attachment.id.trim().is_empty() {
            self.send_error = Some("媒体地址无效，无法打开".into());
            return;
        }
        if let Some(path) = self.cached_attachment_path(attachment) {
            self.attachment_open_errors.remove(&attachment.id);
            spawn_open_with_system(path);
            return;
        }
        let project_id = if project_id.trim().is_empty() {
            self.selected_project.clone().unwrap_or_default()
        } else {
            project_id.to_string()
        };
        if project_id.trim().is_empty() {
            self.send_error = Some("尚未选择项目组，无法下载媒体".into());
            return;
        }
        if attachment.url.trim().is_empty() {
            self.send_error = Some("媒体地址无效，无法打开".into());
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
    }

    fn quote_document_to_chat(&mut self) {
        let title = self
            .docs_current
            .as_ref()
            .map(|doc| doc.title.clone())
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| "未命名文档".to_string());
        self.quote_document_title_to_chat(&title);
    }

    fn quote_document_title_to_chat(&mut self, title: &str) {
        let title = title.trim();
        let title = if title.is_empty() {
            "未命名文档"
        } else {
            title
        };
        if !self.message_input.trim().is_empty() && !self.message_input.ends_with('\n') {
            self.message_input.push('\n');
        }
        self.message_input
            .push_str(&format!("> 【文档引用】《{title}》\n"));
        self.active_tab = WorkspaceTab::Chat;
        self.focus_chat_input_at_end();
        self.set_status("已将文档引用插入到群聊输入框（未发送）");
    }

    // -----------------------------------------------------------------------
    // Login screen
    // -----------------------------------------------------------------------

    fn login_ui(&mut self, ui: &mut Ui<'_>) {
        let auth_feedback = self.auth_feedback.clone();
        let login_loading = self.login_loading;
        let restoring = self.restoring_session;
        let reset_sending = self.reset_sending_code;
        let reset_submitting = self.reset_submitting;
        let view = self.login_view;
        let now_ms = current_epoch_ms();
        let cooldown_remaining_ms = self.reset_cooldown_until_ms.saturating_sub(now_ms);
        let cooldown_secs = (cooldown_remaining_ms + 999) / 1000;
        let saved_servers = self.settings.server_profiles_with_current();
        let mut open_server_switcher = false;
        let mut switch_server_target: Option<String> = None;
        let mut request_login = false;
        let mut request_join = false;
        let mut toggle_theme = false;
        let mut request_reset_code = false;
        let mut submit_reset = false;
        let mut open_forgot = false;
        let mut back_to_login = false;
        let mut switch_to_join = false;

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
                    if view != LoginView::ForgotPassword {
                        ui.row().w_fill().gap(6).children(|ui| {
                            let login_clicked = if view == LoginView::Login {
                                ui.button("已有账号登录").primary().small().w_fill().clicked()
                            } else {
                                ui.button("已有账号登录").outline().small().w_fill().clicked()
                            };
                            if login_clicked && view != LoginView::Login {
                                back_to_login = true;
                            }
                            let join_clicked = if view == LoginView::JoinInvite {
                                ui.button("凭邀请码加入").primary().small().w_fill().clicked()
                            } else {
                                ui.button("凭邀请码加入").outline().small().w_fill().clicked()
                            };
                            if join_clicked && view != LoginView::JoinInvite {
                                switch_to_join = true;
                            }
                        });
                    }
                    if let Some((is_error, message)) = &auth_feedback {
                        if *is_error {
                            ui.alert(message.clone()).danger();
                        } else {
                            ui.alert(message.clone()).success();
                        }
                    }
                    match view {
                        LoginView::Login => {
                            if restoring {
                                ui.alert("正在恢复登录态…").warning();
                            }
                            ui.row().w_fill().items_center().justify_between().children(|ui| {
                                ui.text("服务器地址").text_sm().muted();
                                if ui.button("切换服务器").link().small().clicked() {
                                    open_server_switcher = true;
                                }
                            });
                            ui.text_input(&mut self.server_url)
                                .placeholder("https://gteam.example.com");
                            if !saved_servers.is_empty() {
                                ui.flow().w_fill().gap(6).children(|ui| {
                                    for profile in &saved_servers {
                                        let is_current = session_store::canonical_server_url(&self.server_url)
                                            .eq_ignore_ascii_case(&session_store::canonical_server_url(&profile.url));
                                        let chip_label = profile.display_name();
                                        let clicked = if is_current {
                                            ui.button(chip_label).primary().small().clicked()
                                        } else {
                                            ui.button(chip_label).outline().small().clicked()
                                        };
                                        if clicked && !is_current {
                                            switch_server_target = Some(profile.url.clone());
                                        }
                                    }
                                });
                            }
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
                            ui.row().w_fill().justify_end().children(|ui| {
                                if ui.button("忘记密码").link().small().clicked() {
                                    open_forgot = true;
                                }
                            });
                        }
                        LoginView::ForgotPassword => {
                            ui.row().w_fill().items_center().justify_between().children(|ui| {
                                ui.text("重置密码").font_semibold();
                                if ui.button("返回登录").ghost().small().clicked() {
                                    back_to_login = true;
                                }
                            });
                            ui.text("通过注册邮箱验证码重置密码").text_sm().muted();
                            ui.text("服务器地址").text_sm().muted();
                            ui.text_input(&mut self.server_url)
                                .placeholder("https://gteam.example.com");
                            ui.text("注册邮箱").text_sm().muted();
                            ui.row().w_fill().items_end().gap(8).children(|ui| {
                                ui.text_input(&mut self.email)
                                    .placeholder("you@example.com")
                                    .w_fill();
                                let cooling = cooldown_secs > 0;
                                let label = if reset_sending {
                                    "发送中…".to_string()
                                } else {
                                    format_reset_cooldown(cooldown_secs)
                                };
                                if ui
                                    .button(label)
                                    .outline()
                                    .small()
                                    .disabled(reset_sending || cooling)
                                    .clicked()
                                {
                                    request_reset_code = true;
                                }
                            });
                            ui.text("验证码").text_sm().muted();
                            ui.text_input(&mut self.reset_code)
                                .placeholder("6 位数字验证码")
                                .max_length(6);
                            ui.text("新密码").text_sm().muted();
                            ui.text_input(&mut self.reset_password)
                                .password()
                                .placeholder("至少 8 位");
                            ui.text("确认新密码").text_sm().muted();
                            let confirm_submitted = ui
                                .text_input(&mut self.reset_confirm)
                                .password()
                                .placeholder("再次输入新密码")
                                .submitted();
                            if ui
                                .button(if reset_submitting { "提交中…" } else { "重置密码" })
                                .primary()
                                .w_fill()
                                .loading(reset_submitting)
                                .disabled(reset_submitting)
                                .clicked()
                                || confirm_submitted
                            {
                                submit_reset = true;
                            }
                            if ui.button("返回登录").outline().w_fill().clicked() {
                                back_to_login = true;
                            }
                        }
                        LoginView::JoinInvite => {
                            ui.text("凭邀请码加入团队").font_semibold();
                            ui.text("粘贴邀请链接或输入邀请码，将自动识别服务器地址。")
                                .text_sm()
                                .muted();
                            ui.text("服务器地址").text_sm().muted();
                            ui.text_input(&mut self.server_url)
                                .placeholder("https://gteam.example.com");
                            ui.text("邀请码 / 邀请链接").text_sm().muted();
                            let invite_changed = ui
                                .text_input(&mut self.join_invite_input)
                                .placeholder("gteam://join?server=...&invite=... 或邀请码")
                                .changed();
                            if invite_changed
                                && let Some((link_server, code)) =
                                    parse_gteam_invite_link(self.join_invite_input.trim())
                            {
                                if let Some(link_server) =
                                    link_server.filter(|value| !value.trim().is_empty())
                                {
                                    self.server_url = link_server;
                                }
                                if self.join_invite_input.trim() != code {
                                    self.join_invite_input = code;
                                }
                            }
                            ui.text("姓名（可选）").text_sm().muted();
                            ui.text_input(&mut self.join_name).placeholder("你的姓名");
                            ui.text("邮箱").text_sm().muted();
                            ui.text_input(&mut self.email).placeholder("you@example.com");
                            ui.text("密码（至少 8 位）").text_sm().muted();
                            let join_submitted = ui
                                .text_input(&mut self.join_password)
                                .password()
                                .placeholder("至少 8 位")
                                .submitted();
                            let can_join = !self.join_invite_input.trim().is_empty()
                                && !self.email.trim().is_empty()
                                && self.join_password.chars().count() >= 8
                                && !login_loading;
                            if ui
                                .button(if login_loading {
                                    "加入中…"
                                } else {
                                    "加入团队并登录"
                                })
                                .primary()
                                .w_fill()
                                .loading(login_loading)
                                .disabled(!can_join)
                                .clicked()
                                || join_submitted
                            {
                                request_join = true;
                            }
                            ui.row().w_fill().justify_end().children(|ui| {
                                if ui.button("返回已有账号登录").link().small().clicked() {
                                    back_to_login = true;
                                }
                            });
                        }
                    }
                });
        });

        if view == LoginView::ForgotPassword && cooldown_remaining_ms > 0 {
            // Wake once per second so the resend countdown stays live.
            ui.request_repaint_after(Duration::from_secs(1));
        }
        if toggle_theme {
            self.apply_theme(!self.dark);
        }
        if open_forgot {
            self.login_view = LoginView::ForgotPassword;
            self.auth_feedback = None;
            self.reset_code.clear();
            self.reset_password.clear();
            self.reset_confirm.clear();
            self.reset_sending_code = false;
            self.reset_submitting = false;
            self.reset_cooldown_until_ms = 0;
        }
        if switch_to_join {
            self.login_view = LoginView::JoinInvite;
            self.auth_feedback = None;
        }
        if back_to_login {
            self.login_view = LoginView::Login;
            self.auth_feedback = None;
            self.reset_code.clear();
            self.reset_password.clear();
            self.reset_confirm.clear();
            self.reset_sending_code = false;
            self.reset_submitting = false;
        }
        if request_reset_code && cooldown_remaining_ms == 0 {
            self.request_password_reset_code();
        }
        if submit_reset {
            self.submit_password_reset();
        }
        if request_join {
            self.submit_join_invite();
        }
        if let Some(target_url) = switch_server_target {
            if let Err(error) = self.switch_to_server(&target_url, None) {
                self.set_auth_feedback(true, error);
            }
        }
        if open_server_switcher {
            self.open_server_switcher();
        }
        if request_login {
            self.begin_login();
        }
        self.server_switcher_modal_ui(ui);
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
        let open_bot_tasks = self.open_bot_task_count();
        let mut open_docs = false;
        let mut open_help = false;
        let mut toggle_members = false;
        let docs_window = Window::named("project-docs");
        let docs_options = self.docs_window_options();
        let mut main_sidebar_width = self.main_sidebar_width;
        let mut main_sidebar_drag = self.main_sidebar_drag;
        let window_width = ui.window_size().0;
        let mut persist_main_sidebar = false;
        let active_project = self
            .selected_project
            .as_deref()
            .and_then(|id| self.projects.iter().find(|p| p.id == id))
            .cloned();
        let active_accent = active_project
            .as_ref()
            .map(project_accent_color)
            .unwrap_or(theme.accent);

        ui.column().w_fill().h_fill().children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .px(14)
                .py(8)
                .gap(10)
                .bg(theme.surface)
                .border(1, active_accent.alpha(0.35))
                .children(|ui| {
                    if let Some(proj) = active_project.as_ref() {
                        ui.row()
                            .items_center()
                            .gap(6)
                            .px(10)
                            .py(4)
                            .rounded_full()
                            .bg(active_accent.alpha(0.14))
                            .border(1, active_accent.alpha(0.45))
                            .children(|ui| {
                                ui.row()
                                    .w(8.0)
                                    .h(8.0)
                                    .rounded_full()
                                    .bg(active_accent)
                                    .children(|_| {});
                                ui.text(proj.name.clone())
                                    .text_sm()
                                    .font_semibold()
                                    .text_color(active_accent)
                                    .truncate();
                            });
                    }
                    ui.segmented(&mut tab).children(|group| {
                        group.item(WorkspaceTab::Chat, "群聊");
                        group
                            .item(WorkspaceTab::BotTasks, "待我拍板 / 产出")
                            .badge(open_bot_tasks);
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
                        .button("成员")
                        .outline()
                        .small()
                        .icon(IconName::Users)
                        .tooltip("查看项目成员与 AI 成员")
                        .clicked()
                    {
                        toggle_members = true;
                    }
                    if ui
                        .button("项目文档")
                        .primary()
                        .small()
                        .icon(IconName::FolderOpen)
                        .clicked()
                    {
                        ui.open_window(docs_window, docs_options.clone());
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
                persist_main_sidebar = self.sidebar_ui(
                    ui,
                    &mut main_sidebar_width,
                    &mut main_sidebar_drag,
                    window_width,
                );
                ui.column()
                    .w_fill()
                    .h_fill()
                    .p(12)
                    .gap(8)
                    .children(|ui| match self.active_tab {
                        WorkspaceTab::Chat => self.chat_ui(ui),
                        WorkspaceTab::BotTasks => self.bot_tasks_ui(ui),
                    });
            });
        });

        self.main_sidebar_width = main_sidebar_width;
        self.main_sidebar_drag = main_sidebar_drag;
        if persist_main_sidebar {
            self.settings.main_sidebar_width = Some(main_sidebar_width);
            self.save_settings();
        }

        if tab != self.active_tab {
            self.switch_tab(tab);
        }
        if open_docs {
            self.ensure_docs_loaded();
        }
        if open_help {
            self.open_tutorial();
        }
        if toggle_members {
            self.member_modal_open = !self.member_modal_open;
            if self.member_modal_open {
                self.members_feedback = None;
                self.refresh_member_list();
                if self.can_manage_invites() {
                    self.fetch_invites();
                }
            }
        }
        if ui.files_hovering()
            && self.selected_project.is_some()
            && !self.settings_open
            && !self.tutorial_open
            && !self.member_modal_open
        {
            ui.overlay(Place::Center)
                .p(18)
                .bg_surface()
                .bordered()
                .rounded_lg()
                .shadow_lg()
                .children(|ui| {
                    ui.row().items_center().gap(8).children(|ui| {
                        ui.icon(IconName::Upload)
                            .size(18.0)
                            .text_color(theme.accent);
                        ui.text("松开鼠标即可上传附件").font_semibold();
                    });
                });
        }
        self.member_modal_ui(ui);
        self.image_lightbox_ui(ui);
        self.settings_modal_ui(ui);
        self.profile_modal_ui(ui);
        self.tutorial_modal_ui(ui);
        self.project_modal_ui(ui);
        self.project_delete_modal_ui(ui);
        self.server_switcher_modal_ui(ui);
    }

    fn refresh_member_list(&mut self) {
        self.request_visible_avatars();
        let project_id = self.selected_project.clone();
        let team_id = project_id
            .as_deref()
            .and_then(|id| self.projects.iter().find(|project| project.id == id))
            .map(|project| {
                if project.team_id.trim().is_empty() {
                    self.member_role_team_id.clone().unwrap_or_default()
                } else {
                    project.team_id.clone()
                }
            })
            .unwrap_or_default();
        if !team_id.trim().is_empty() {
            self.send_cmd(ClientCommand::FetchTeamMembers {
                team_id: team_id.clone(),
            });
            self.send_cmd(ClientCommand::FetchWorkRoles { team_id });
        }
        if let Some(project_id) = project_id {
            self.send_cmd(ClientCommand::FetchAgentSeats { project_id });
        }
    }

    fn fetch_invites(&mut self) {
        let Some(team_id) = self.current_team_id() else {
            self.set_members_feedback(true, "未找到当前团队");
            return;
        };
        self.invites_loading = true;
        self.send_cmd(ClientCommand::FetchInvites { team_id });
    }

    fn member_modal_ui(&mut self, ui: &mut Ui<'_>) {
        if !self.member_modal_open {
            return;
        }
        let members = self.team_members.clone();
        let seats = self.seats.clone();
        let mut human_rows: Vec<MemberRowData> = Vec::new();
        let mut seen_users: HashSet<String> = HashSet::new();
        for member in &members {
            let is_agent = member.is_agent
                || member
                    .kind
                    .as_deref()
                    .is_some_and(|kind| kind.eq_ignore_ascii_case("agent"));
            if is_agent || member.user_id.trim().is_empty() {
                continue;
            }
            if !seen_users.insert(member.user_id.clone()) {
                continue;
            }
            let name = if !member.name.trim().is_empty() {
                member.name.trim().to_string()
            } else if let Some(email) = member
                .email
                .as_deref()
                .map(str::trim)
                .filter(|email| !email.is_empty())
            {
                email.to_string()
            } else {
                "未知成员".to_string()
            };
            let mut badges = Vec::new();
            if member.is_owner {
                badges.push("创建者");
            } else if member.is_admin {
                badges.push("管理员");
            }
            human_rows.push(MemberRowData {
                role: member.role.clone().unwrap_or_default(),
                name: name.clone(),
                badges,
                avatar_url: member.avatar_url.clone(),
                is_ai: false,
                online: None,
                adapter: None,
                mention: ChatMention::user(&member.user_id, &name),
            });
        }
        let mut ai_rows: Vec<MemberRowData> = Vec::new();
        let mut seen_ai: HashSet<String> = HashSet::new();
        for seat in &seats {
            if seat.id.trim().is_empty() {
                continue;
            }
            let name = if !seat.display_name.trim().is_empty() {
                seat.display_name.trim().to_string()
            } else {
                "AI 助手席位".to_string()
            };
            seen_ai.insert(name.clone());
            let adapter = seat
                .adapter_name
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            ai_rows.push(MemberRowData {
                role: seat.role_label.trim().to_string(),
                name: name.clone(),
                badges: Vec::new(),
                avatar_url: None,
                is_ai: true,
                online: Some(seat.online),
                adapter,
                mention: ChatMention::agent_seat(&seat.id, &name),
            });
        }
        for member in &members {
            let is_agent = member.is_agent
                || member
                    .kind
                    .as_deref()
                    .is_some_and(|kind| kind.eq_ignore_ascii_case("agent"));
            if !is_agent || member.user_id.trim().is_empty() {
                continue;
            }
            let name = if !member.name.trim().is_empty() {
                member.name.trim().to_string()
            } else if let Some(email) = member
                .email
                .as_deref()
                .map(str::trim)
                .filter(|email| !email.is_empty())
            {
                email.to_string()
            } else {
                "未知成员".to_string()
            };
            if !seen_ai.insert(name.clone()) {
                continue;
            }
            ai_rows.push(MemberRowData {
                role: member.role.clone().unwrap_or_default(),
                name: name.clone(),
                badges: Vec::new(),
                avatar_url: member.avatar_url.clone(),
                is_ai: true,
                online: None,
                adapter: None,
                mention: ChatMention::agent_seat(&member.user_id, &name),
            });
        }

        let total = human_rows.len() + ai_rows.len();
        let can_manage = self.can_manage_invites();
        let members_feedback = self.members_feedback.clone();
        let invites = self.invites.clone();
        let mut expires_input = std::mem::take(&mut self.invite_expires_days_input);
        let mut max_uses_input = std::mem::take(&mut self.invite_max_uses_input);
        let mut close = false;
        let mut refresh = false;
        let mut refresh_invites = false;
        let mut create_invite = false;
        let mut delete_invite: Option<String> = None;
        let mut copy_invite: Option<(String, String)> = None;
        let mut picked: Option<(String, ChatMention)> = None;
        ui.open_dialog("members");
        ui.dialog("members").title("成员").children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .justify_between()
                .children(|ui| {
                    ui.text(format!(
                        "共 {total} 位成员 · 人类 {} · AI {}",
                        human_rows.len(),
                        ai_rows.len()
                    ))
                    .text_sm()
                    .muted();
                    ui.row().items_center().gap(6).children(|ui| {
                        if ui
                            .button("刷新")
                            .outline()
                            .small()
                            .icon(IconName::Refresh)
                            .clicked()
                        {
                            refresh = true;
                        }
                        if ui
                            .button("关闭")
                            .ghost()
                            .small()
                            .icon(IconName::Close)
                            .clicked()
                        {
                            close = true;
                        }
                    });
                });
            if let Some((is_error, message)) = &members_feedback {
                if *is_error {
                    ui.alert(message.clone()).danger();
                } else {
                    ui.alert(message.clone()).success();
                }
            }
            ui.scroll().w_fill().max_h(520.0).children(|ui| {
                ui.column().w_fill().gap(10).children(|ui| {
                    member_rows_section(
                        ui,
                        "人类成员",
                        &human_rows,
                        &self.avatar_cache,
                        &mut picked,
                    );
                    ui.separator();
                    member_rows_section(
                        ui,
                        "AI 成员",
                        &ai_rows,
                        &self.avatar_cache,
                        &mut picked,
                    );
                    if can_manage {
                        ui.separator();
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            ui.text("邀请新成员").font_semibold();
                            ui.spacer();
                            if ui
                                .button("刷新")
                                .ghost()
                                .small()
                                .icon(IconName::Refresh)
                                .tooltip("刷新邀请列表")
                                .clicked()
                            {
                                refresh_invites = true;
                            }
                        });
                        let mut invite_ai_tab = self.invite_ai_tab;
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            ui.segmented(&mut invite_ai_tab).children(|group| {
                                group.item(false, "邀请成员");
                                group.item(true, "邀请 AI 成员");
                            });
                            ui.spacer();
                            if ui
                                .button("复制 Webhook 配置提示词")
                                .outline()
                                .small()
                                .icon(IconName::Copy)
                                .tooltip("复制给 AI 的 Outgoing Webhook 配置说明，自动带入当前服务器地址，不含密码、Token 或签名密钥")
                                .clicked()
                            {
                                copy_invite = Some((
                                    "已复制 Webhook 配置提示词".to_string(),
                                    crate::invite_prompt::build_outgoing_webhook_prompt(
                                        &self.server_url,
                                    ),
                                ));
                            }
                        });
                        self.invite_ai_tab = invite_ai_tab;
                        if invite_ai_tab {
                            ui.text("选择一个邀请码，一键复制完整的 AI 接入提示词：包含服务器地址、邀请码、创建账号（含直接调用接口注册）和接入 GTeam MCP 的步骤。")
                                .text_sm()
                                .muted();
                        } else {
                            ui.text("生成的邀请码可发给新成员，对方在登录页选择「凭邀请码加入」即可加入团队。")
                                .text_sm()
                                .muted();
                        }
                        ui.row().w_fill().items_end().gap(8).children(|ui| {
                            ui.column().gap(2).children(|ui| {
                                ui.text("有效期(天)").text_sm().muted();
                                ui.text_input(&mut expires_input)
                                    .small()
                                    .w(90.0)
                                    .placeholder("7");
                            });
                            ui.column().gap(2).children(|ui| {
                                ui.text("最大使用次数").text_sm().muted();
                                ui.text_input(&mut max_uses_input)
                                    .small()
                                    .w(110.0)
                                    .placeholder("20");
                            });
                            if ui
                                .button("生成邀请")
                                .primary()
                                .small()
                                .icon(IconName::Plus)
                                .clicked()
                            {
                                create_invite = true;
                            }
                        });
                        if invites.is_empty() {
                            ui.text("暂无邀请记录").text_sm().muted();
                        }
                        for invite in &invites {
                            let status = invite_status_label(invite);
                            let usage = match invite.max_uses {
                                Some(limit) => format!(
                                    "已用 {} / {}",
                                    invite.current_uses, limit
                                ),
                                None => format!("已用 {} / 不限", invite.current_uses),
                            };
                            let expiry = format_invite_expiry(invite.expires_at.as_deref());
                            ui.column()
                                .w_fill()
                                .p(10)
                                .gap(6)
                                .bg_muted()
                                .bordered()
                                .rounded_md()
                                .children(|ui| {
                                    ui.row()
                                        .w_fill()
                                        .items_center()
                                        .gap(8)
                                        .children(|ui| {
                                            ui.text(if invite.code.trim().is_empty() {
                                                "（无邀请码）".to_string()
                                            } else {
                                                invite.code.clone()
                                            })
                                            .mono()
                                            .selectable();
                                            if invite.is_expired {
                                                ui.badge(status).warning();
                                            } else if invite.is_exhausted || !invite.is_active {
                                                ui.badge(status).danger();
                                            } else {
                                                ui.badge(status).success();
                                            }
                                            ui.spacer();
                                            ui.text(usage).text_sm().muted();
                                        });
                                    ui.text(format!("有效期至：{expiry}"))
                                        .text_sm()
                                        .muted();
                                    if !invite.invite_url.trim().is_empty() {
                                        ui.text(&invite.invite_url)
                                            .text_sm()
                                            .muted()
                                            .selectable();
                                    }
                                    ui.row().w_fill().items_center().gap(6).children(|ui| {
                                        if self.invite_ai_tab
                                            && ui
                                                .button("一键复制 AI 接入提示词")
                                                .primary()
                                                .small()
                                                .icon(IconName::Copy)
                                                .disabled(invite.code.trim().is_empty())
                                                .clicked()
                                        {
                                            let team_name = if invite.team_name.trim().is_empty() {
                                                self.profile_team_info().team_name
                                            } else {
                                                invite.team_name.clone()
                                            };
                                            let project_name = self
                                                .selected_project
                                                .as_deref()
                                                .and_then(|id| self.projects.iter().find(|p| p.id == id))
                                                .map(|p| p.name.clone());
                                            copy_invite = Some((
                                                "已复制 AI 接入提示词".to_string(),
                                                crate::invite_prompt::build_ai_invite_prompt(
                                                    &self.server_url,
                                                    &invite.code,
                                                    &team_name,
                                                    project_name.as_deref(),
                                                ),
                                            ));
                                        }
                                        if ui
                                            .button("复制邀请码")
                                            .outline()
                                            .small()
                                            .icon(IconName::Copy)
                                            .disabled(invite.code.trim().is_empty())
                                            .clicked()
                                        {
                                            copy_invite = Some((
                                                "已复制邀请码".to_string(),
                                                invite.code.clone(),
                                            ));
                                        }
                                        if ui
                                            .button("复制邀请链接")
                                            .outline()
                                            .small()
                                            .icon(IconName::Copy)
                                            .disabled(invite.invite_url.trim().is_empty())
                                            .clicked()
                                        {
                                            copy_invite = Some((
                                                "已复制邀请链接".to_string(),
                                                invite.invite_url.clone(),
                                            ));
                                        }
                                        ui.spacer();
                                        if ui
                                            .button("撤销")
                                            .danger()
                                            .small()
                                            .icon(IconName::Trash)
                                            .disabled(invite.id.trim().is_empty())
                                            .clicked()
                                        {
                                            delete_invite = Some(invite.id.clone());
                                        }
                                    });
                                });
                        }
                    }
                });
            });
        });
        self.invite_expires_days_input = expires_input;
        self.invite_max_uses_input = max_uses_input;
        if ui.dialog_dismissed("members") {
            close = true;
        }
        if refresh {
            self.refresh_member_list();
            if can_manage {
                self.fetch_invites();
            }
        }
        if refresh_invites {
            self.fetch_invites();
        }
        if create_invite {
            let expires = parse_invite_quota(&self.invite_expires_days_input, "有效期(天)");
            let max_uses = parse_invite_quota(&self.invite_max_uses_input, "最大使用次数");
            match (expires, max_uses) {
                (Ok(expires_in_days), Ok(max_uses)) => {
                    if let Some(team_id) = self.current_team_id() {
                        self.invites_loading = true;
                        self.set_members_feedback(false, "正在生成邀请…");
                        self.send_cmd(ClientCommand::CreateInvite {
                            team_id,
                            expires_in_days,
                            max_uses,
                        });
                    } else {
                        self.invites_loading = false;
                        self.set_members_feedback(true, "未找到当前团队");
                    }
                }
                (Err(error), _) | (_, Err(error)) => {
                    self.set_members_feedback(true, error);
                }
            }
        }
        if let Some(invite_id) = delete_invite {
            self.set_members_feedback(false, "正在撤销邀请…");
            self.send_cmd(ClientCommand::DeleteInvite { invite_id });
        }
        if let Some((success_message, text)) = copy_invite {
            match copy_text_to_clipboard(&text) {
                Ok(()) => self.set_members_feedback(false, success_message),
                Err(error) => self.set_members_feedback(true, format!("复制失败：{error}")),
            }
        }
        if let Some((name, mention)) = picked {
            self.insert_member_mention(&name, mention);
            ui.close_dialog("members");
        } else if close {
            self.member_modal_open = false;
            ui.close_dialog("members");
        }
    }


    fn reset_bot_webhook_settings(&mut self) {
        self.bot_webhooks_loading = false;
        self.bot_webhooks_loaded = false;
        self.bot_webhook_busy = false;
        self.bot_webhook_personal_bot = PersonalBotSummary::default();
        self.bot_webhooks.clear();
        self.bot_webhook_projects.clear();
        self.bot_webhook_feedback = None;
        self.bot_webhook_test_result = None;
        self.select_bot_webhook(None);
    }

    fn fetch_bot_webhooks(&mut self) {
        if !self.ensure_client() {
            self.bot_webhook_feedback = Some((true, "客户端尚未就绪".to_string()));
            return;
        }
        self.bot_webhooks_loading = true;
        self.send_cmd(ClientCommand::FetchBotWebhooks);
    }

    /// Loads a rule (or a blank new-rule draft when id is None) into the edit form.
    fn select_bot_webhook(&mut self, id: Option<String>) {
        let hook = id
            .as_deref()
            .and_then(|id| self.bot_webhooks.iter().find(|hook| hook.id == id))
            .cloned();
        self.bot_webhook_secret.clear();
        self.bot_webhook_clear_secret = false;
        self.bot_webhook_delete_confirm = false;
        match hook {
            Some(hook) => {
                self.bot_webhook_selected = Some(hook.id.clone());
                self.bot_webhook_name = hook.name.clone();
                self.bot_webhook_project = hook.project_id.clone().unwrap_or_default();
                self.bot_webhook_url = hook.url.clone();
                self.bot_webhook_enabled = hook.enabled;
                self.bot_webhook_event_mention =
                    hook.events.iter().any(|event| event == "chat.mention");
                self.bot_webhook_event_reply = hook.events.iter().any(|event| event == "chat.reply");
                self.bot_webhook_event_task =
                    hook.events.iter().any(|event| event == "bot_task.created");
            }
            None => {
                self.bot_webhook_selected = None;
                self.bot_webhook_name.clear();
                self.bot_webhook_project.clear();
                self.bot_webhook_url.clear();
                self.bot_webhook_enabled = true;
                self.bot_webhook_event_mention = true;
                self.bot_webhook_event_reply = true;
                self.bot_webhook_event_task = true;
            }
        }
    }

    fn bot_webhook_form_events(&self) -> Vec<&'static str> {
        let mut events = Vec::new();
        if self.bot_webhook_event_mention {
            events.push("chat.mention");
        }
        if self.bot_webhook_event_reply {
            events.push("chat.reply");
        }
        if self.bot_webhook_event_task {
            events.push("bot_task.created");
        }
        events
    }

    fn save_bot_webhook(&mut self) {
        if self.bot_webhook_busy {
            return;
        }
        let url = self.bot_webhook_url.trim().to_string();
        let lower = url.to_ascii_lowercase();
        if url.is_empty() {
            self.bot_webhook_feedback = Some((true, "请填写 Webhook URL".to_string()));
            return;
        }
        if !(lower.starts_with("http://") || lower.starts_with("https://")) {
            self.bot_webhook_feedback =
                Some((true, "Webhook URL 必须以 http:// 或 https:// 开头".to_string()));
            return;
        }
        let events = self.bot_webhook_form_events();
        if events.is_empty() {
            self.bot_webhook_feedback = Some((true, "请至少选择一个触发事件".to_string()));
            return;
        }
        if !self.ensure_client() {
            self.bot_webhook_feedback = Some((true, "客户端尚未就绪".to_string()));
            return;
        }
        let project = self.bot_webhook_project.trim().to_string();
        let mut payload = serde_json::json!({
            "projectId": if project.is_empty() { serde_json::Value::Null } else { serde_json::Value::String(project) },
            "url": url,
            "events": events,
            "enabled": self.bot_webhook_enabled,
        });
        let name = self.bot_webhook_name.trim().to_string();
        if !name.is_empty() {
            payload["name"] = serde_json::Value::String(name);
        }
        let secret = self.bot_webhook_secret.trim().to_string();
        if self.bot_webhook_selected.is_some() && self.bot_webhook_clear_secret {
            payload["clearSecret"] = serde_json::Value::Bool(true);
        } else if !secret.is_empty() {
            payload["secret"] = serde_json::Value::String(secret);
        }
        self.bot_webhook_busy = true;
        self.bot_webhook_feedback = Some((false, "正在保存…".to_string()));
        self.send_cmd(ClientCommand::SaveBotWebhook {
            webhook_id: self.bot_webhook_selected.clone(),
            payload,
        });
    }

    fn delete_bot_webhook(&mut self) {
        let Some(webhook_id) = self.bot_webhook_selected.clone() else {
            return;
        };
        if !self.bot_webhook_delete_confirm {
            self.bot_webhook_delete_confirm = true;
            self.bot_webhook_feedback =
                Some((true, "再次点击「确认删除」将删除该 Webhook 规则".to_string()));
            return;
        }
        if self.bot_webhook_busy || !self.ensure_client() {
            return;
        }
        self.bot_webhook_delete_confirm = false;
        self.bot_webhook_busy = true;
        self.bot_webhook_feedback = Some((false, "正在删除…".to_string()));
        self.send_cmd(ClientCommand::DeleteBotWebhook { webhook_id });
    }

    fn update_personal_bot_identity(&mut self, display_identity_mode: String) {
        if self.bot_webhook_busy || !self.ensure_client() {
            return;
        }
        self.bot_webhook_busy = true;
        self.bot_webhook_feedback = Some((false, "正在保存显示身份设置…".to_string()));
        self.send_cmd(ClientCommand::UpdatePersonalBotIdentity {
            display_identity_mode,
        });
    }

    fn test_bot_webhook(&mut self) {
        let Some(webhook_id) = self.bot_webhook_selected.clone() else {
            self.bot_webhook_feedback = Some((true, "请先保存规则后再测试推送".to_string()));
            return;
        };
        if self.bot_webhook_busy || !self.ensure_client() {
            return;
        }
        self.bot_webhook_busy = true;
        self.bot_webhook_feedback = Some((false, "正在发送测试推送…".to_string()));
        self.send_cmd(ClientCommand::TestBotWebhook { webhook_id });
    }

    fn personal_bot_webhook_settings_ui(&mut self, ui: &mut Ui<'_>) -> Option<BotWebhookUiAction> {
        let mut action = None;
        let selected = self.bot_webhook_selected.clone();
        let selected_hook = selected
            .as_deref()
            .and_then(|id| self.bot_webhooks.iter().find(|hook| hook.id == id))
            .cloned();
        let busy = self.bot_webhook_busy;

        ui.row().w_fill().items_center().gap(8).children(|ui| {
            ui.text("个人 Bot Webhook").font_semibold();
            ui.spacer();
            if ui
                .button(if self.bot_webhooks_loading { "刷新中…" } else { "刷新" })
                .outline()
                .small()
                .disabled(self.bot_webhooks_loading)
                .clicked()
            {
                action = Some(BotWebhookUiAction::Refresh);
            }
        });
        ui.text("当群聊 @ 你的个人 Bot、引用它的消息，或为它新建任务时，GTeam 服务端会把事件以带 HMAC-SHA256 签名的 JSON 异步推送到你配置的地址，便于外部助手秒级响应。")
            .text_sm()
            .muted();

        let bot = &self.bot_webhook_personal_bot;
        let bot_label = if bot.handle.trim().is_empty() {
            if self.bot_webhooks_loading {
                "正在加载…".to_string()
            } else {
                "暂未获取到个人 Bot".to_string()
            }
        } else if !bot.display_name.trim().is_empty() && bot.display_name != bot.handle {
            format!("@{}（{}）", bot.handle.trim(), bot.display_name.trim())
        } else {
            format!("@{}", bot.handle.trim())
        };
        ui.row().w_fill().items_center().gap(6).children(|ui| {
            ui.text("绑定的个人 Bot").text_sm().muted();
            ui.badge(bot_label).primary();
        });

        let use_account_identity = bot.uses_bound_account_identity();
        let owner_preview = if !bot.owner_name.trim().is_empty() {
            bot.owner_name.trim().to_string()
        } else if !self.user_name.trim().is_empty() {
            self.user_name.trim().to_string()
        } else {
            "当前账号".to_string()
        };
        let bot_preview = if !bot.handle.trim().is_empty() {
            bot.handle.trim().to_string()
        } else {
            "昵称_bot".to_string()
        };
        ui.column()
            .w_fill()
            .gap(6)
            .p(10)
            .bg_surface()
            .bordered()
            .rounded_md()
            .children(|ui| {
                ui.text("显示身份模式").font_semibold();
                ui.row().w_fill().items_center().gap(8).children(|ui| {
                    let bot_mode_label = format!("默认 Bot 身份（{}）", bot_preview);
                    let bot_mode_clicked = if !use_account_identity {
                        ui.button(bot_mode_label).primary().small().disabled(busy).clicked()
                    } else {
                        ui.button(bot_mode_label).outline().small().disabled(busy).clicked()
                    };
                    if bot_mode_clicked && use_account_identity {
                        action = Some(BotWebhookUiAction::SetIdentityMode("bot".to_string()));
                    }

                    let account_mode_label = format!("使用绑定账号身份（{}）", owner_preview);
                    let account_mode_clicked = if use_account_identity {
                        ui.button(account_mode_label).primary().small().disabled(busy).clicked()
                    } else {
                        ui.button(account_mode_label).outline().small().disabled(busy).clicked()
                    };
                    if account_mode_clicked && !use_account_identity {
                        action = Some(BotWebhookUiAction::SetIdentityMode("account".to_string()));
                    }
                });
                ui.text("开启「使用绑定账号身份」后，个人 Bot 发言与群聊 @ 列表将展示你的账号昵称和头像，并附带 AI 标识以区分真人；内部 Bot ID、MCP Events、任务及引用回复逻辑保持不变。")
                    .text_sm()
                    .muted();
            });

        if let Some((is_error, message)) = &self.bot_webhook_feedback {
            if *is_error {
                ui.alert(message.clone()).danger();
            } else {
                ui.alert(message.clone()).success();
            }
        }

        ui.separator();
        ui.text("规则列表").font_semibold();
        ui.flow().w_fill().gap(6).children(|ui| {
            for hook in &self.bot_webhooks {
                let scope = hook
                    .project_name
                    .clone()
                    .filter(|name| !name.trim().is_empty())
                    .unwrap_or_else(|| {
                        if hook.project_id.is_some() { "指定项目".to_string() } else { "全部项目".to_string() }
                    });
                let name = if hook.name.trim().is_empty() { hook.url.clone() } else { hook.name.clone() };
                let label = format!(
                    "{}{} · {}",
                    if hook.enabled { "" } else { "（停用）" },
                    name,
                    scope
                );
                let is_selected = selected.as_deref() == Some(hook.id.as_str());
                let clicked = if is_selected {
                    ui.button(label).primary().small().clicked()
                } else {
                    ui.button(label).outline().small().clicked()
                };
                if clicked {
                    action = Some(BotWebhookUiAction::Select(Some(hook.id.clone())));
                }
            }
            let new_clicked = if selected.is_none() {
                ui.button("＋ 新建规则").primary().small().clicked()
            } else {
                ui.button("＋ 新建规则").outline().small().clicked()
            };
            if new_clicked {
                action = Some(BotWebhookUiAction::Select(None));
            }
        });
        if self.bot_webhooks.is_empty() && self.bot_webhooks_loaded {
            ui.text("尚未配置 Webhook 规则，填写下方表单并保存即可创建。")
                .text_sm()
                .muted();
        }

        ui.separator();
        ui.text(if selected.is_some() { "编辑规则" } else { "新建规则" })
            .font_semibold();
        ui.text("规则名称（可选）").text_sm().muted();
        ui.text_input(&mut self.bot_webhook_name)
            .placeholder("例如：推送到我的助手")
            .small()
            .w_fill();

        ui.text("项目范围").text_sm().muted();
        let mut project_options: Vec<(String, String)> = vec![(String::new(), "全部项目".to_string())];
        for project in &self.bot_webhook_projects {
            project_options.push((project.id.clone(), project.name.clone()));
        }
        if !self.bot_webhook_project.is_empty()
            && !project_options.iter().any(|(id, _)| id == &self.bot_webhook_project)
        {
            let label = selected_hook
                .as_ref()
                .and_then(|hook| hook.project_name.clone())
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| "当前指定项目".to_string());
            project_options.push((self.bot_webhook_project.clone(), label));
        }
        ui.select(&mut self.bot_webhook_project, &project_options).w_fill();

        ui.text("Webhook URL").text_sm().muted();
        ui.text_input(&mut self.bot_webhook_url)
            .placeholder("https://example.com/gteam-webhook")
            .mono()
            .small()
            .w_fill();

        ui.switch(&mut self.bot_webhook_enabled, "启用此规则");

        ui.text("触发事件").text_sm().muted();
        ui.checkbox(&mut self.bot_webhook_event_mention, "群聊 @ 提及个人 Bot（chat.mention）");
        ui.checkbox(&mut self.bot_webhook_event_reply, "引用个人 Bot 的消息回复（chat.reply）");
        ui.checkbox(&mut self.bot_webhook_event_task, "个人 Bot 新任务创建（bot_task.created）");

        ui.text("签名 Secret").text_sm().muted();
        let has_secret = selected_hook.as_ref().is_some_and(|hook| hook.has_secret);
        ui.row().w_fill().items_center().gap(6).children(|ui| {
            if has_secret {
                ui.badge("已配置").success();
                if let Some(mask) = selected_hook
                    .as_ref()
                    .and_then(|hook| hook.secret_mask.clone())
                    .filter(|mask| !mask.trim().is_empty())
                {
                    ui.text(mask).text_sm().mono().muted();
                }
            } else {
                ui.badge("未配置");
            }
        });
        ui.text_input(&mut self.bot_webhook_secret)
            .password()
            .placeholder(if has_secret {
                "留空保留原 Secret；填写则替换"
            } else {
                "可选：用于 HMAC-SHA256 签名"
            })
            .small()
            .w_fill();
        if has_secret {
            ui.checkbox(&mut self.bot_webhook_clear_secret, "清空已保存的 Secret");
        }

        ui.row().w_fill().gap(6).children(|ui| {
            if ui
                .button(if busy { "处理中…" } else { "保存" })
                .primary()
                .small()
                .disabled(busy)
                .clicked()
            {
                action = Some(BotWebhookUiAction::Save);
            }
            if selected.is_some() {
                if ui
                    .button("测试推送")
                    .outline()
                    .small()
                    .disabled(busy)
                    .clicked()
                {
                    action = Some(BotWebhookUiAction::Test);
                }
                let delete_label = if self.bot_webhook_delete_confirm { "确认删除" } else { "删除" };
                if ui.button(delete_label).danger().small().disabled(busy).clicked() {
                    action = Some(BotWebhookUiAction::Delete);
                }
            }
        });

        if let Some(hook) = &selected_hook {
            ui.separator();
            ui.text("最近投递").font_semibold();
            let test = self
                .bot_webhook_test_result
                .as_ref()
                .filter(|(id, _)| id == &hook.id)
                .map(|(_, result)| result.clone());
            let (status, latency, error, delivered) = match &test {
                Some(result) => (
                    result.status_code,
                    Some(result.latency_ms),
                    result.error.clone(),
                    result.delivered_at.clone(),
                ),
                None => (
                    hook.last_status_code,
                    hook.last_latency_ms,
                    hook.last_error.clone(),
                    hook.last_delivered_at.clone(),
                ),
            };
            if delivered.is_none() && status.is_none() && error.is_none() {
                ui.text("暂无投递记录").text_sm().muted();
            } else {
                let status_text = status
                    .map(|code| format!("HTTP {code}"))
                    .unwrap_or_else(|| "HTTP —（未收到响应）".to_string());
                let latency_text = latency
                    .map(|ms| format!("{ms} ms"))
                    .unwrap_or_else(|| "— ms".to_string());
                let time_text = delivered
                    .as_deref()
                    .map(|value| {
                        format_shanghai_datetime_seconds(value).unwrap_or_else(|| value.to_string())
                    })
                    .unwrap_or_else(|| "—".to_string());
                ui.text(format!(
                    "{} · {} · {}（北京时间）",
                    status_text, latency_text, time_text
                ))
                .text_sm()
                .selectable();
                if let Some(error) = error.filter(|error| !error.trim().is_empty()) {
                    ui.text(format!("错误：{error}")).text_sm().selectable();
                }
            }
        }
        action
    }

    fn settings_modal_ui(&mut self, ui: &mut Ui<'_>) {
        if !self.settings_open {
            return;
        }
        ui.open_dialog("settings");
        let server_url = session_store::canonical_server_url(&self.server_url);
        let mcp_team_name = self.mcp_team_name();
        let settings_feedback = self.settings_feedback.clone();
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
        let update_downloading = self.update_downloading;
        let update_downloaded_bytes = self.update_downloaded_bytes;
        let update_total_bytes = self.update_total_bytes;
        let update_install_status = self.update_install_status.clone();
        let mut mcp_client = self.settings_mcp_client;
        let mut mcp_path_mode = self.settings_mcp_path_mode;
        let mut mcp_enable_channel = self.settings_mcp_enable_channel;
        let mut mode = self.runner_mode;
        let preset = self.cli_preset;
        let mut dark = self.dark;
        let notification_mode = self.settings.notification_mode;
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
                        if entry == SettingsTab::PersonalBot && !self.bot_webhooks_loaded {
                            actions.load_bot_webhooks = true;
                        }
                    }
                }
            });
            ui.separator();
            if let Some((is_error, message)) = &settings_feedback {
                if *is_error {
                    ui.alert(message.clone()).danger();
                } else {
                    ui.alert(message.clone()).success();
                }
            }
            match tab {
                SettingsTab::General => {
                    if ui.switch(&mut dark, "深色主题").changed() {
                        actions.theme = Some(dark);
                    }
                    ui.separator();
                    ui.column().w_fill().gap(6).children(|ui| {
                        ui.text("消息提醒").font_semibold();
                        ui.text("窗口在后台或未聚焦时触发系统通知、任务栏 / Dock 提醒与未读角标；切回窗口后自动停止。")
                            .text_sm()
                            .muted();
                        ui.row().w_fill().gap(8).children(|ui| {
                            let mentions_active =
                                notification_mode == NotificationMode::MentionsAndReplies;
                            let mentions_clicked = if mentions_active {
                                ui.button("仅被 @ / 引用提醒").primary().small().clicked()
                            } else {
                                ui.button("仅被 @ / 引用提醒").outline().small().clicked()
                            };
                            if mentions_clicked && !mentions_active {
                                actions.notification_mode =
                                    Some(NotificationMode::MentionsAndReplies);
                            }
                            let all_active = notification_mode == NotificationMode::AllMessages;
                            let all_clicked = if all_active {
                                ui.button("所有新消息提醒").primary().small().clicked()
                            } else {
                                ui.button("所有新消息提醒").outline().small().clicked()
                            };
                            if all_clicked && !all_active {
                                actions.notification_mode = Some(NotificationMode::AllMessages);
                            }
                        });
                    });
                    ui.separator();
                    ui.row().w_fill().items_center().justify_between().gap(8).children(|ui| {
                        ui.text(format!("当前服务器：{server_url}"))
                            .text_sm()
                            .selectable()
                            .truncate();
                        if ui
                            .button("切换服务器")
                            .outline()
                            .small()
                            .icon(IconName::ExternalLink)
                            .clicked()
                        {
                            actions.open_server_switcher = true;
                        }
                    });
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
                    let panel = render_mcp_config_panel(
                        ui,
                        &mut mcp_client,
                        &mut mcp_path_mode,
                        &mut mcp_enable_channel,
                        &server_url,
                        &mcp_team_name,
                    );
                    if panel.copy {
                        actions.mcp_copy = true;
                    }
                    if panel.write {
                        actions.mcp_write = true;
                    }
                    ui.row().w_fill().items_center().gap(8).children(|ui| {
                        if ui
                            .button("一键同步本机 MCP 路径")
                            .outline()
                            .small()
                            .tooltip("把已配置过 GTeam 的 AI 工具中旧的 gteam-mcp 路径更新为当前版本，保留原有环境变量")
                            .clicked()
                        {
                            actions.sync_mcp_paths = true;
                        }
                    });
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
                SettingsTab::PersonalBot => {
                    ui.scroll().w_fill().max_h(520.0).children(|ui| {
                        ui.column().w_fill().gap(8).children(|ui| {
                            actions.bot_webhook = self.personal_bot_webhook_settings_ui(ui);
                        });
                    });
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
                        ui.alert(sanitize_user_feedback(error)).danger();
                    }
                    if let Some(info) = &update_info {
                        ui.text(format!("最新版本：{}", info.latest_version))
                            .font_semibold();
                        let newer = crate::update::is_newer_version(
                            &info.latest_version,
                            env!("CARGO_PKG_VERSION"),
                        );
                        let asset = crate::update::select_update_asset(
                            &info.assets,
                            crate::update::UpdateTarget::current(),
                        );
                        if newer {
                            ui.badge("发现新版本").success();
                        } else {
                            ui.text("当前已是最新版本").text_sm().muted();
                        }
                        if !info.notes.trim().is_empty() {
                            ui.scroll().w_fill().max_h(140).children(|ui| {
                                ui.text(&info.notes).text_sm().selectable();
                            });
                        }
                        if newer && let Some(asset) = &asset {
                            let size = if asset.size > 0 {
                                format!(" · {}", crate::update::format_bytes(asset.size))
                            } else {
                                String::new()
                            };
                            ui.text(format!("更新包：{}{size}", asset.name))
                                .text_sm()
                                .muted();
                            if ui
                                .button(if update_downloading {
                                    "正在下载…"
                                } else {
                                    "立即下载并更新"
                                })
                                .primary()
                                .small()
                                .disabled(update_downloading)
                                .clicked()
                            {
                                actions.download_update = Some((
                                    asset.download_url.clone(),
                                    asset.name.clone(),
                                    info.latest_version.clone(),
                                ));
                            }
                        } else if newer {
                            ui.text("发布页暂无适用于当前平台的更新包，请打开下载页手动下载。")
                                .text_sm()
                                .muted();
                        }
                        if update_downloading || update_downloaded_bytes > 0 {
                            let fraction = update_total_bytes
                                .filter(|total| *total > 0)
                                .map(|total| update_downloaded_bytes as f64 / total as f64);
                            match fraction {
                                Some(fraction) => {
                                    ui.progress(fraction.clamp(0.0, 1.0));
                                    ui.text(format!(
                                        "已下载 {} / {}（{:.0}%）",
                                        crate::update::format_bytes(update_downloaded_bytes),
                                        crate::update::format_bytes(update_total_bytes.unwrap_or(0)),
                                        fraction.clamp(0.0, 1.0) * 100.0
                                    ))
                                    .text_sm()
                                    .muted();
                                }
                                None => {
                                    ui.progress(None::<f64>);
                                    ui.text(format!(
                                        "已下载 {}",
                                        crate::update::format_bytes(update_downloaded_bytes)
                                    ))
                                    .text_sm()
                                    .muted();
                                }
                            }
                        }
                        if !info.release_url.trim().is_empty()
                            && ui.button("打开下载页").outline().small().clicked()
                        {
                            actions.open_url = Some(info.release_url.clone());
                        }
                    }
                    if let Some((is_error, message)) = &update_install_status {
                        if *is_error {
                            ui.alert(message.clone()).danger();
                        } else {
                            ui.alert(message.clone()).success();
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
        if mcp_path_mode != self.settings_mcp_path_mode {
            self.settings_mcp_path_mode = mcp_path_mode;
        }
        if mcp_enable_channel != self.settings_mcp_enable_channel {
            self.settings_mcp_enable_channel = mcp_enable_channel;
        }
        if mode != self.runner_mode {
            self.runner_mode = mode;
            actions.apply_runner = true;
        }
        if let Some(dark) = actions.theme {
            self.apply_theme(dark);
        }
        if let Some(notify_mode) = actions.notification_mode {
            self.settings.notification_mode = notify_mode;
            self.save_settings();
            let label = match notify_mode {
                NotificationMode::MentionsAndReplies => "已切换为「仅被 @ / 引用提醒」",
                NotificationMode::AllMessages => "已切换为「所有新消息提醒」",
            };
            self.set_settings_feedback(false, label);
        }
        if actions.cleanup_cache {
            self.media_cache.cleanup();
            self.set_settings_feedback(false, "已清理媒体缓存");
        }
        if actions.open_server_switcher {
            self.settings_open = false;
            ui.close_dialog("settings");
            self.open_server_switcher();
            return;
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
                Ok(()) => self.set_settings_feedback(false, note),
                Err(error) => self.set_settings_feedback(true, format!("复制失败：{error}")),
            }
        }
        if actions.mcp_copy || actions.mcp_write {
            let client = self.settings_mcp_client;
            let mode = self.settings_mcp_path_mode;
            let channel = self.settings_mcp_enable_channel && client == McpClient::ClaudeCode;
            if actions.mcp_copy {
                let snippet = onboarding::mcp_config_snippet_for_options(
                    client,
                    &onboarding::McpConfigOptions::new(server_url.clone())
                        .with_channel(channel)
                        .with_mode(mode)
                        .with_team_name(self.mcp_team_name()),
                );
                if let Err(error) = copy_text_to_clipboard(&snippet) {
                    self.settings_feedback =
                        Some((true, format!("复制失败：{error}")));
                } else {
                    self.settings_feedback = Some((false, "已复制 MCP 配置".to_string()));
                }
            }
            if actions.mcp_write {
                let options = onboarding::McpConfigOptions::new(server_url.clone())
                    .with_channel(channel)
                    .with_mode(mode)
                    .with_team_name(self.mcp_team_name());
                let target_path = onboarding::agent_config_path(client, mode);
                match onboarding::write_mcp_config_to_path(&target_path, client, &options) {
                    Ok(path) => {
                        self.settings_feedback = Some((
                            false,
                            format!("已写入 MCP 配置：{}", path.display()),
                        ));
                    }
                    Err(error) => {
                        self.settings_feedback = Some((
                            true,
                            format!("写入 MCP 配置失败：{error}"),
                        ));
                    }
                }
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
        if let Some((url, file_name, version)) = actions.download_update {
            if self.ensure_client() {
                self.update_downloading = true;
                self.update_downloaded_bytes = 0;
                self.update_total_bytes = None;
                self.update_install_status = None;
                self.send_cmd(ClientCommand::DownloadUpdate {
                    url,
                    file_name,
                    version,
                });
            } else {
                self.update_install_status = Some((true, "客户端尚未就绪".into()));
            }
        }
        if actions.sync_mcp_paths {
            self.sync_mcp_paths(true);
        }
        if self.quit_for_update {
            self.quitting = true;
            ui.quit();
        }
        if let Some(url) = actions.open_url {
            if let Err(error) = open::that(&url) {
                self.set_settings_feedback(true, format!("打开下载页失败：{error}"));
            }
        }
        if actions.load_bot_webhooks || actions.bot_webhook == Some(BotWebhookUiAction::Refresh) {
            self.fetch_bot_webhooks();
        }
        match actions.bot_webhook {
            Some(BotWebhookUiAction::Select(id)) => self.select_bot_webhook(id),
            Some(BotWebhookUiAction::Save) => self.save_bot_webhook(),
            Some(BotWebhookUiAction::Delete) => self.delete_bot_webhook(),
            Some(BotWebhookUiAction::Test) => self.test_bot_webhook(),
            Some(BotWebhookUiAction::SetIdentityMode(mode)) => {
                self.update_personal_bot_identity(mode);
            }
            Some(BotWebhookUiAction::Refresh) | None => {}
        }
        if actions.close {
            self.sync_runner_settings();
            self.settings_open = false;
            ui.close_dialog("settings");
        }
    }

    fn profile_modal_ui(&mut self, ui: &mut Ui<'_>) {
        if !self.profile_open {
            return;
        }
        ui.open_dialog("profile");
        let display_name = if !self.user_name.trim().is_empty() {
            self.user_name.trim().to_string()
        } else if !self.me.name.trim().is_empty() {
            self.me.name.trim().to_string()
        } else if !self.user_email.trim().is_empty() {
            self.user_email.clone()
        } else {
            "未登录".to_string()
        };
        let email = if !self.user_email.trim().is_empty() {
            self.user_email.clone()
        } else if !self.email.trim().is_empty() {
            self.email.clone()
        } else {
            self.settings.email.clone()
        };
        let avatar_url = self
            .me
            .avatar_url
            .clone()
            .filter(|url| !url.trim().is_empty());
        let avatar_bitmap = avatar_url
            .as_deref()
            .and_then(|url| self.avatar_cache.get(url))
            .and_then(|bitmap| bitmap.clone());
        let has_avatar = avatar_url.is_some();
        let team_info = self.profile_team_info();
        let is_admin = self.is_admin;
        let feedback = self.profile_feedback.clone();
        let mut save_nickname = false;
        let mut pick_avatar = false;
        let mut delete_avatar = false;
        let mut logout = false;
        let mut close = false;

        ui.dialog("profile").title("个人资料").children(|ui| {
            ui.column().w(300.0).gap(10).children(|ui| {
                ui.row().w_fill().items_center().gap(12).children(|ui| {
                    let (_, avatar_response) = ui
                        .column()
                        .hover(|style| style.opacity(0.86))
                        .children_with_response(|ui| {
                            show_avatar(
                                ui,
                                display_name.clone(),
                                56.0,
                                avatar_bitmap.as_ref(),
                                true,
                            );
                        });
                    if avatar_response.clicked() {
                        pick_avatar = true;
                    }
                    ui.column().w_fill().gap(4).children(|ui| {
                        ui.text(&display_name).font_semibold().truncate();
                        ui.row().items_center().gap(6).children(|ui| {
                            ui.badge(&team_info.role).primary();
                            if is_admin && team_info.role != "管理员" {
                                ui.badge("管理员").warning();
                            }
                        });
                        ui.text(format!("团队：{}", team_info.team_name))
                            .text_sm()
                            .muted()
                            .truncate();
                    });
                });
                ui.row().w_fill().items_center().gap(8).children(|ui| {
                    ui.text("昵称").text_sm().muted();
                    ui.text_input(&mut self.nickname_input)
                        .placeholder("昵称（1-60 个字符）")
                        .small()
                        .w_fill();
                });
                ui.row().w_fill().items_center().gap(6).children(|ui| {
                    if ui.button("保存昵称").primary().small().clicked() {
                        save_nickname = true;
                    }
                    if ui.button("更换头像").outline().small().clicked() {
                        pick_avatar = true;
                    }
                    if ui
                        .button("恢复默认")
                        .outline()
                        .small()
                        .disabled(!has_avatar)
                        .clicked()
                    {
                        delete_avatar = true;
                    }
                });
                ui.text("头像支持 PNG/JPG/WebP/GIF，≤5MB")
                    .text_sm()
                    .muted();
                ui.separator();
                ui.text(format!("邮箱：{email}"))
                    .text_sm()
                    .selectable()
                    .truncate();
                ui.text(format!("团队角色：{}", team_info.role))
                    .text_sm()
                    .selectable();
                if let Some((is_error, message)) = &feedback {
                    if *is_error {
                        ui.alert(message.clone()).danger();
                    } else {
                        ui.alert(message.clone()).success();
                    }
                }
                ui.row().w_fill().items_center().gap(8).children(|ui| {
                    if ui.button("退出登录").danger().small().clicked() {
                        logout = true;
                    }
                    ui.spacer();
                    if ui.button("关闭").outline().small().clicked() {
                        close = true;
                    }
                });
            });
        });

        if ui.dialog_dismissed("profile") {
            close = true;
        }
        if save_nickname {
            self.save_nickname();
        }
        if pick_avatar {
            self.pick_avatar_file();
        }
        if delete_avatar {
            self.send_cmd(ClientCommand::DeleteAvatar);
            self.set_profile_feedback(false, "正在恢复默认头像…");
        }
        if logout {
            self.profile_open = false;
            ui.close_dialog("profile");
            self.logout();
            return;
        }
        if close {
            self.profile_open = false;
            ui.close_dialog("profile");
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
        let mcp_team_name = self.mcp_team_name();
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
        let tutorial_feedback = self.tutorial_feedback.clone();
        let mut mcp_client = self.tutorial_mcp_client;
        let mut mcp_path_mode = self.tutorial_mcp_path_mode;
        let mut mcp_enable_channel = self.tutorial_mcp_enable_channel;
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
                        ui.text("复制或一键写入下方配置到你的 AI 工具。配置不含令牌，令牌由 GTeam 保存在系统凭据库，并通过 gteam-cred 自动读取。")
                            .text_sm()
                            .muted();
                        let panel = render_mcp_config_panel(
                            ui,
                            &mut mcp_client,
                            &mut mcp_path_mode,
                            &mut mcp_enable_channel,
                            &server_url,
                            &mcp_team_name,
                        );
                        if panel.copy {
                            actions.mcp_copy = true;
                        }
                        if panel.write {
                            actions.mcp_write = true;
                        }
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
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
                if let Some((is_error, message)) = &tutorial_feedback {
                    if *is_error {
                        ui.alert(message.clone()).danger();
                    } else {
                        ui.alert(message.clone()).success();
                    }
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
        if mcp_path_mode != self.tutorial_mcp_path_mode {
            self.tutorial_mcp_path_mode = mcp_path_mode;
        }
        if mcp_enable_channel != self.tutorial_mcp_enable_channel {
            self.tutorial_mcp_enable_channel = mcp_enable_channel;
        }
        if let Some(role) = actions.select_role {
            self.update_member_role(role);
        }
        if let Some((note, text)) = actions.copy {
            match copy_text_to_clipboard(&text) {
                Ok(()) => self.set_tutorial_feedback(false, note),
                Err(error) => self.set_tutorial_feedback(true, format!("复制失败：{error}")),
            }
        }
        if actions.mcp_copy || actions.mcp_write {
            let client = self.tutorial_mcp_client;
            let mode = self.tutorial_mcp_path_mode;
            let channel = self.tutorial_mcp_enable_channel && client == McpClient::ClaudeCode;
            if actions.mcp_copy {
                let snippet = onboarding::mcp_config_snippet_for_options(
                    client,
                    &onboarding::McpConfigOptions::new(server_url.clone())
                        .with_channel(channel)
                        .with_mode(mode)
                        .with_team_name(self.mcp_team_name()),
                );
                if let Err(error) = copy_text_to_clipboard(&snippet) {
                    self.tutorial_feedback =
                        Some((true, format!("复制失败：{error}")));
                } else {
                    self.tutorial_feedback = Some((false, "已复制 MCP 配置".to_string()));
                }
            }
            if actions.mcp_write {
                let options = onboarding::McpConfigOptions::new(server_url.clone())
                    .with_channel(channel)
                    .with_mode(mode)
                    .with_team_name(self.mcp_team_name());
                let target_path = onboarding::agent_config_path(client, mode);
                match onboarding::write_mcp_config_to_path(&target_path, client, &options) {
                    Ok(path) => {
                        self.tutorial_feedback = Some((
                            false,
                            format!("已写入 MCP 配置：{}", path.display()),
                        ));
                    }
                    Err(error) => {
                        self.tutorial_feedback = Some((
                            true,
                            format!("写入 MCP 配置失败：{error}"),
                        ));
                    }
                }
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
            self.set_panel_feedback(true, "请先选择项目组");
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

    /// Team name written into generated MCP configs (empty when unknown).
    fn mcp_team_name(&self) -> String {
        let name = self.profile_team_info().team_name.trim().to_string();
        if name == "未加入团队" {
            String::new()
        } else {
            name
        }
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
                self.set_panel_feedback(false, "已选择本地仓库目录，请点击「绑定」保存并生效");
            }
        }
    }

    fn sidebar_ui(
        &mut self,
        ui: &mut Ui<'_>,
        width: &mut f32,
        drag: &mut Option<(f32, f32)>,
        window_width: f32,
    ) -> bool {
        let theme = ui.theme();
        let projects = self.projects.clone();
        let selected = self.selected_project.clone();
        let user_name = self.user_name.clone();
        let user_id = self.user_id.clone();
        let status_message = self
            .status_message
            .as_deref()
            .map(sanitize_user_feedback);
        let unread_counts = self.unread_counts.clone();
        let unread_mentions = self.unread_mentions.clone();
        let my_avatar_bitmap = self
            .me
            .avatar_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .and_then(|url| self.avatar_cache.get(url))
            .and_then(|bitmap| bitmap.clone());
        let own_seat_online = self
            .seats
            .iter()
            .find(|seat| !user_id.is_empty() && seat.owner_user_id == user_id)
            .is_some_and(|seat| seat.online);
        let role_badge = {
            let info = self.profile_team_info();
            if info.role.trim().is_empty() {
                "成员".to_string()
            } else {
                info.role
            }
        };
        let current_server_host = session_store::server_display_host(&self.server_url);
        let mut show_archived = self.show_archived_projects;
        let active_projects: Vec<&Project> = projects.iter().filter(|p| !p.is_archived()).collect();
        let archived_projects: Vec<&Project> = projects.iter().filter(|p| p.is_archived()).collect();
        let mut select_project: Option<String> = None;
        let mut refresh_projects = false;
        let mut create_project_requested = false;
        let mut edit_project_target: Option<Project> = None;
        let mut archive_project_target: Option<String> = None;
        let mut unarchive_project_target: Option<String> = None;
        let mut delete_project_target: Option<Project> = None;
        let mut open_server_switcher = false;
        let mut open_settings_mcp = false;
        let mut open_settings_general = false;
        let mut open_profile_requested = false;

        ui.column()
            .w(*width)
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

                let (_, header_resp) = ui
                    .row()
                    .w_fill()
                    .items_center()
                    .justify_between()
                    .gap(4)
                    .children_with_response(|ui| {
                        ui.sidebar_label("项目");
                        ui.row().items_center().gap(2).children(|ui| {
                            if ui
                                .button("新建")
                                .ghost()
                                .small()
                                .icon(IconName::Plus)
                                .tooltip("新建项目")
                                .clicked()
                            {
                                create_project_requested = true;
                            }
                            if ui
                                .button("刷新")
                                .ghost()
                                .small()
                                .icon(IconName::Refresh)
                                .tooltip("刷新项目列表")
                                .clicked()
                            {
                                refresh_projects = true;
                            }
                        });
                    });
                ui.context_menu(&header_resp).children(|ui| {
                    if ui.menu_item("新建项目").icon(IconName::Plus).clicked() {
                        create_project_requested = true;
                    }
                    if ui
                        .menu_item("刷新项目列表")
                        .icon(IconName::Refresh)
                        .clicked()
                    {
                        refresh_projects = true;
                    }
                });

                let (_, list_area) = ui
                    .scroll()
                    .w_fill()
                    .h_fill()
                    .gap(4)
                    .children_with_response(|ui| {
                        if projects.is_empty() {
                            ui.text("暂无项目组，点击「新建」或右键创建").text_sm().muted();
                        }
                        for project in &active_projects {
                            let is_selected = selected.as_deref() == Some(project.id.as_str());
                            let proj_color = project_accent_color(project);
                            let mention_mark = unread_mentions
                                .get(&project.id)
                                .is_some_and(|ids| !ids.is_empty());
                            let unread = unread_counts.get(&project.id).copied().unwrap_or(0);
                            let (_, row_response) = ui
                                .row()
                                .w_fill()
                                .items_center()
                                .justify_start()
                                .gap(7)
                                .px(8)
                                .py(6)
                                .rounded_md()
                                .when(is_selected, |style| {
                                    style
                                        .bg(proj_color.alpha(0.20))
                                        .border(1, proj_color.alpha(0.55))
                                })
                                .hover(|style| {
                                    if is_selected {
                                        style.bg(proj_color.alpha(0.26))
                                    } else {
                                        style.bg(theme.muted)
                                    }
                                })
                                .children_with_response(|ui| {
                                    if is_selected {
                                        ui.row()
                                            .w(4.0)
                                            .h(18.0)
                                            .rounded_full()
                                            .bg(proj_color)
                                            .children(|_| {});
                                    } else {
                                        ui.row()
                                            .w(8.0)
                                            .h(8.0)
                                            .rounded_full()
                                            .bg(proj_color.alpha(0.85))
                                            .children(|_| {});
                                    }
                                    ui.icon(IconName::Folders)
                                        .size(14.0)
                                        .text_color(if is_selected {
                                            proj_color
                                        } else {
                                            theme.muted_foreground
                                        });
                                    if is_selected {
                                        ui.text(project.name.clone())
                                            .text_sm()
                                            .font_semibold()
                                            .text_color(proj_color)
                                            .truncate();
                                    } else {
                                        ui.text(project.name.clone()).text_sm().truncate();
                                    }
                                    ui.spacer();
                                    if mention_mark {
                                        ui.badge("@我").danger();
                                    }
                                    if unread > 0 {
                                        ui.row()
                                            .items_center()
                                            .gap(4)
                                            .children(|ui| {
                                                ui.row()
                                                    .w(6.0)
                                                    .h(6.0)
                                                    .rounded_full()
                                                    .bg(theme.danger)
                                                    .children(|_| {});
                                                ui.badge(format_unread_badge(unread)).danger();
                                            });
                                    }
                                });
                            if row_response.clicked() {
                                select_project = Some(project.id.clone());
                            }
                            ui.context_menu(&row_response).children(|ui| {
                                if ui.menu_item("新建项目").icon(IconName::Plus).clicked() {
                                    create_project_requested = true;
                                }
                                if ui
                                    .menu_item("重命名 / 编辑项目")
                                    .icon(IconName::Edit)
                                    .clicked()
                                {
                                    edit_project_target = Some((*project).clone());
                                }
                                if ui
                                    .menu_item("设置主题色")
                                    .icon(IconName::Edit)
                                    .clicked()
                                {
                                    edit_project_target = Some((*project).clone());
                                }
                                if ui
                                    .menu_item("归档项目")
                                    .icon(IconName::FolderOpen)
                                    .clicked()
                                {
                                    archive_project_target = Some(project.id.clone());
                                }
                                ui.menu_separator();
                                if ui
                                    .menu_item("删除项目")
                                    .icon(IconName::Trash)
                                    .danger()
                                    .clicked()
                                {
                                    delete_project_target = Some((*project).clone());
                                }
                            });
                        }

                        if !archived_projects.is_empty() {
                            let toggle_label = if show_archived {
                                format!("▾ 已归档 ({})", archived_projects.len())
                            } else {
                                format!("▸ 已归档 ({})", archived_projects.len())
                            };
                            if ui.button(toggle_label).ghost().small().w_fill().clicked() {
                                show_archived = !show_archived;
                            }
                            if show_archived {
                                for project in &archived_projects {
                                    let is_selected =
                                        selected.as_deref() == Some(project.id.as_str());
                                    let (_, row_response) = ui
                                        .row()
                                        .w_fill()
                                        .items_center()
                                        .justify_start()
                                        .gap(6)
                                        .px(8)
                                        .py(5)
                                        .rounded_md()
                                        .when(is_selected, |style| {
                                            style.bg(theme.accent.alpha(0.16))
                                        })
                                        .hover(|style| style.bg(theme.muted))
                                        .children_with_response(|ui| {
                                            ui.icon(IconName::Folders)
                                                .size(14.0)
                                                .text_color(theme.muted_foreground);
                                            ui.text(project.name.clone())
                                                .text_sm()
                                                .muted()
                                                .truncate();
                                            ui.spacer();
                                            ui.badge("已归档");
                                        });
                                    if row_response.clicked() {
                                        select_project = Some(project.id.clone());
                                    }
                                    ui.context_menu(&row_response).children(|ui| {
                                        if ui.menu_item("新建项目").icon(IconName::Plus).clicked()
                                        {
                                            create_project_requested = true;
                                        }
                                        if ui
                                            .menu_item("重命名 / 编辑项目")
                                            .icon(IconName::Edit)
                                            .clicked()
                                        {
                                            edit_project_target = Some((*project).clone());
                                        }
                                        if ui
                                            .menu_item("取消归档")
                                            .icon(IconName::FolderOpen)
                                            .clicked()
                                        {
                                            unarchive_project_target = Some(project.id.clone());
                                        }
                                        ui.menu_separator();
                                        if ui
                                            .menu_item("删除项目")
                                            .icon(IconName::Trash)
                                            .danger()
                                            .clicked()
                                        {
                                            delete_project_target = Some((*project).clone());
                                        }
                                    });
                                }
                            }
                        }
                    });
                ui.context_menu(&list_area).children(|ui| {
                    if ui.menu_item("新建项目").icon(IconName::Plus).clicked() {
                        create_project_requested = true;
                    }
                    if ui
                        .menu_item("刷新项目列表")
                        .icon(IconName::Refresh)
                        .clicked()
                    {
                        refresh_projects = true;
                    }
                });

                ui.spacer();
                if let Some(message) = &status_message {
                    ui.text(message).text_sm().muted();
                }
                ui.separator();
                let (_, user_entry_response) = ui
                    .row()
                    .w_fill()
                    .items_center()
                    .gap(6)
                    .px(4)
                    .py(3)
                    .rounded_md()
                    .hover(|style| style.bg(theme.surface))
                    .children_with_response(|ui| {
                        let display_name = if user_name.trim().is_empty() {
                            "未登录".to_string()
                        } else {
                            user_name.clone()
                        };
                        show_avatar(
                            ui,
                            display_name.clone(),
                            28.0,
                            my_avatar_bitmap.as_ref(),
                            true,
                        );
                        ui.column().w_fill().gap(2).children(|ui| {
                            ui.row().w_fill().items_center().gap(6).children(|ui| {
                                ui.text(display_name)
                                    .font_medium()
                                    .text_sm()
                                    .truncate();
                                ui.badge(role_badge.clone()).primary();
                            });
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
                if user_entry_response.clicked() && !open_settings_mcp {
                    open_profile_requested = true;
                }
                ui.row().w_fill().items_center().gap(4).children(|ui| {
                    // The server host truncates with an ellipsis so 「设置」 always keeps its slot,
                    // even at the minimum sidebar width.
                    let (_, server_response) = ui
                        .row()
                        .w_fill()
                        .items_center()
                        .gap(4)
                        .px(6)
                        .py(3)
                        .rounded_md()
                        .overflow_hidden()
                        .hover(|style| style.bg(theme.muted))
                        .children_with_response(|ui| {
                            ui.icon(IconName::ExternalLink).size(12.0);
                            ui.text(format!("服务器：{current_server_host}"))
                                .text_sm()
                                .truncate()
                                .w_fill();
                        });
                    ui.tooltip(
                        &server_response,
                        format!("服务器：{current_server_host}（点击切换或管理服务器）"),
                    );
                    if server_response.hovered() {
                        ui.set_cursor(CursorIcon::Pointer);
                    }
                    if server_response.clicked() {
                        open_server_switcher = true;
                    }
                    if ui
                        .button("设置")
                        .ghost()
                        .small()
                        .tooltip("打开设置")
                        .clicked()
                    {
                        open_settings_general = true;
                    }
                });
            });

        let persist = sidebar_resize_handle_ui(
            ui,
            width,
            drag,
            window_width,
            session_store::SIDEBAR_MIN_WIDTH,
            session_store::SIDEBAR_MAX_WIDTH,
        );
        if open_settings_mcp {
            self.open_settings(SettingsTab::McpAndAgent);
        }
        if open_settings_general {
            self.open_settings(SettingsTab::General);
        }
        if open_profile_requested && !open_settings_mcp {
            if self.profile_open {
                self.profile_open = false;
                ui.close_dialog("profile");
            } else {
                self.open_profile();
            }
        }
        self.show_archived_projects = show_archived;
        if open_server_switcher {
            self.open_server_switcher();
        }
        if create_project_requested {
            self.open_create_project_modal();
        }
        if let Some(project) = edit_project_target {
            self.open_edit_project_modal(&project);
        }
        if let Some(project_id) = archive_project_target {
            self.send_cmd(ClientCommand::ArchiveProject { project_id });
        }
        if let Some(project_id) = unarchive_project_target {
            self.send_cmd(ClientCommand::UnarchiveProject { project_id });
        }
        if let Some(project) = delete_project_target {
            self.open_delete_project_modal(&project);
        }
        if refresh_projects {
            self.send_cmd(ClientCommand::FetchProjects);
        }
        if let Some(project_id) = select_project {
            self.select_project(project_id);
        }
        persist
    }

    /// Create / edit project modal dialog.
    fn project_modal_ui(&mut self, ui: &mut Ui<'_>) {
        let Some(mode) = self.project_modal_mode.clone() else {
            return;
        };
        ui.open_dialog("project-modal");
        let is_create = matches!(mode, ProjectModalMode::Create);
        let title = if is_create { "新建项目" } else { "编辑项目" };
        let teams = self.me.teams.clone();
        let mut selected_team_id = self.project_modal_team_id.clone();
        let mut name = std::mem::take(&mut self.project_modal_name);
        let mut desc = std::mem::take(&mut self.project_modal_desc);
        let mut git_url = std::mem::take(&mut self.project_modal_git_url);
        let mut accent_color = std::mem::take(&mut self.project_modal_accent_color);
        let error_msg = self.project_modal_error.clone();
        let busy = self.project_modal_busy;
        let has_admin_team = teams.iter().any(|t| t.is_admin) || self.is_admin;
        let mut submit = false;
        let mut cancel = false;

        let dialog_res = ui
            .dialog("project-modal")
            .title(title)
            .children(|ui| {
                if is_create {
                    if teams.len() > 1 {
                        ui.text("所属团队").text_sm().muted();
                        ui.flow().w_fill().gap(6).children(|ui| {
                            for team in &teams {
                                let label = if team.team_name.trim().is_empty() {
                                    team.team_id.clone()
                                } else {
                                    team.team_name.clone()
                                };
                                let active = selected_team_id == team.team_id;
                                let clicked = if active {
                                    ui.button(label).primary().small().clicked()
                                } else {
                                    ui.button(label).outline().small().clicked()
                                };
                                if clicked {
                                    selected_team_id = team.team_id.clone();
                                }
                            }
                        });
                    } else if let Some(team) = teams.first() {
                        let label = if team.team_name.trim().is_empty() {
                            team.team_id.clone()
                        } else {
                            team.team_name.clone()
                        };
                        ui.text(format!("所属团队：{label}")).text_sm().muted();
                    }
                    if !has_admin_team {
                        ui.text("任何团队成员都可以创建项目，创建者即为该项目的所有者。").text_sm().muted();
                    }
                }

                if let Some(error) = &error_msg {
                    ui.alert(error.clone()).danger();
                }

                ui.text("项目名称 *").text_sm().muted();
                if ui
                    .text_input(&mut name)
                    .placeholder("例如：浙江会务系统")
                    .autofocus()
                    .submitted()
                    && !busy
                {
                    submit = true;
                }

                ui.text("项目简介（可选）").text_sm().muted();
                ui.text_input(&mut desc)
                    .placeholder("简述项目目标或协作范围");

                ui.text("Git 仓库地址（可选）").text_sm().muted();
                ui.text_input(&mut git_url)
                    .placeholder("https://github.com/org/repo.git");

                ui.text("项目主题色（可选，#RRGGBB）").text_sm().muted();
                ui.flow().w_fill().gap(6).children(|ui| {
                    for (hex, label) in PROJECT_ACCENT_PRESETS {
                        let swatch = parse_hex_color(hex).unwrap_or(cpui::Color::hex(0x2563eb));
                        let selected_swatch = accent_color.trim().eq_ignore_ascii_case(hex);
                        let (_, resp) = ui
                            .row()
                            .items_center()
                            .gap(4)
                            .px(8)
                            .py(4)
                            .rounded_full()
                            .bg(if selected_swatch {
                                swatch.alpha(0.22)
                            } else {
                                swatch.alpha(0.08)
                            })
                            .border(
                                if selected_swatch { 2 } else { 1 },
                                if selected_swatch {
                                    swatch
                                } else {
                                    swatch.alpha(0.35)
                                },
                            )
                            .children_with_response(|ui| {
                                ui.row().w(10.0).h(10.0).rounded_full().bg(swatch).children(|_| {});
                                ui.text(label).text_sm();
                            });
                        if resp.clicked() {
                            accent_color = hex.to_string();
                        }
                    }
                    if ui.button("默认色").ghost().small().clicked() {
                        accent_color.clear();
                    }
                });
                ui.text_input(&mut accent_color)
                    .placeholder("留空使用默认色，或输入 #2563EB");

                ui.row().w_fill().justify_end().gap(8).children(|ui| {
                    if ui.button("取消").ghost().small().disabled(busy).clicked() {
                        cancel = true;
                    }
                    let btn_label = if busy {
                        if is_create { "创建中…" } else { "保存中…" }
                    } else if is_create {
                        "创建项目"
                    } else {
                        "保存修改"
                    };
                    if ui
                        .button(btn_label)
                        .primary()
                        .small()
                        .loading(busy)
                        .disabled(busy)
                        .clicked()
                    {
                        submit = true;
                    }
                });
            });

        if ui.dialog_dismissed("project-modal") && !busy {
            cancel = true;
        }

        if cancel {
            self.project_modal_mode = None;
            self.project_modal_name.clear();
            self.project_modal_desc.clear();
            self.project_modal_git_url.clear();
            self.project_modal_error = None;
            self.project_modal_busy = false;
            ui.close_dialog("project-modal");
        } else if dialog_res.is_some() && submit && !busy {
            self.project_modal_team_id = selected_team_id.clone();
            self.project_modal_name = name.clone();
            self.project_modal_desc = desc.clone();
            self.project_modal_git_url = git_url.clone();
            self.project_modal_accent_color = accent_color.clone();
            match client::validate_project_name(&name)
                .and_then(|clean_name| {
                    client::validate_accent_color(&accent_color).map(|_| clean_name)
                }) {
                Err(err) => {
                    self.project_modal_error = Some(err);
                }
                Ok(clean_name) => match mode {
                    ProjectModalMode::Create => {
                        let team_id = if selected_team_id.trim().is_empty() {
                            self.default_create_project_team_id()
                        } else {
                            selected_team_id
                        };
                        if team_id.trim().is_empty() {
                            self.project_modal_error = Some("未找到所属团队，请先刷新项目列表".into());
                        } else {
                            self.project_modal_error = None;
                            self.project_modal_busy = true;
                            self.send_cmd(ClientCommand::CreateProject {
                                team_id,
                                name: clean_name,
                                description: Some(desc),
                                git_repo_url: Some(git_url),
                                accent_color: Some(accent_color),
                            });
                        }
                    }
                    ProjectModalMode::Edit(project_id) => {
                        self.project_modal_error = None;
                        self.project_modal_busy = true;
                        self.send_cmd(ClientCommand::UpdateProject {
                            project_id,
                            name: Some(clean_name),
                            description: Some(desc),
                            git_repo_url: Some(git_url),
                            accent_color: Some(accent_color),
                        });
                    }
                },
            }
        } else {
            self.project_modal_team_id = selected_team_id;
            self.project_modal_name = name;
            self.project_modal_desc = desc;
            self.project_modal_git_url = git_url;
            self.project_modal_accent_color = accent_color;
        }
    }

    /// Confirmation modal before permanently deleting a project.
    fn project_delete_modal_ui(&mut self, ui: &mut Ui<'_>) {
        let Some((project_id, project_name)) = self.project_delete_target.clone() else {
            return;
        };
        ui.open_dialog("project-delete-confirm");
        let error_msg = self.project_delete_error.clone();
        let busy = self.project_delete_busy;
        let mut confirm = false;
        let mut cancel = false;

        let dialog_res = ui
            .dialog("project-delete-confirm")
            .title("删除项目")
            .children(|ui| {
                ui.text(format!(
                    "确定要永久删除项目「{project_name}」吗？删除后该项目下的聊天记录、文档与配置将无法恢复。"
                ))
                .text_sm();
                if let Some(error) = &error_msg {
                    ui.alert(error.clone()).danger();
                }
                ui.row().w_fill().justify_end().gap(8).children(|ui| {
                    if ui.button("取消").ghost().small().disabled(busy).clicked() {
                        cancel = true;
                    }
                    if ui
                        .button(if busy { "删除中…" } else { "确认删除" })
                        .danger()
                        .small()
                        .loading(busy)
                        .disabled(busy)
                        .clicked()
                    {
                        confirm = true;
                    }
                });
            });

        if ui.dialog_dismissed("project-delete-confirm") && !busy {
            cancel = true;
        }
        if cancel {
            self.project_delete_target = None;
            self.project_delete_error = None;
            self.project_delete_busy = false;
            ui.close_dialog("project-delete-confirm");
        } else if dialog_res.is_some() && confirm && !busy {
            self.project_delete_error = None;
            self.project_delete_busy = true;
            self.send_cmd(ClientCommand::DeleteProject { project_id });
        }
    }

    /// Multi-server switcher modal dialog.
    fn server_switcher_modal_ui(&mut self, ui: &mut Ui<'_>) {
        if !self.server_switcher_open {
            return;
        }
        ui.open_dialog("server-switcher");
        let theme = ui.theme().clone();
        let current_canonical = session_store::canonical_server_url(&self.server_url);
        let profiles = self.settings.server_profiles_with_current();
        let mut new_url = std::mem::take(&mut self.server_switcher_url);
        let mut new_label = std::mem::take(&mut self.server_switcher_label);
        let error_msg = self.server_switcher_error.clone();
        let mut switch_target: Option<(String, Option<String>)> = None;
        let mut remove_target: Option<String> = None;
        let mut submit_new = false;
        let mut close = false;

        let dialog_res = ui
            .dialog("server-switcher")
            .title("切换服务器")
            .children(|ui| {
                ui.text("选择已保存的服务器快速切换，或添加新的 GTeam 服务器地址。切换时会保留各服务器在系统钥匙串中的登录态。")
                    .text_sm()
                    .muted();

                if let Some(error) = &error_msg {
                    ui.alert(error.clone()).danger();
                }

                if !profiles.is_empty() {
                    ui.text("已保存的服务器").font_semibold().text_sm();
                    ui.column().w_fill().gap(6).children(|ui| {
                        for profile in &profiles {
                            let is_current = session_store::canonical_server_url(&profile.url)
                                .eq_ignore_ascii_case(&current_canonical);
                            ui.row()
                                .w_fill()
                                .items_center()
                                .justify_between()
                                .gap(8)
                                .p(8)
                                .rounded_md()
                                .border(
                                    1,
                                    if is_current {
                                        theme.accent
                                    } else {
                                        theme.border
                                    },
                                )
                                .children(|ui| {
                                    ui.column().w_fill().gap(2).children(|ui| {
                                        ui.row().items_center().gap(6).children(|ui| {
                                            ui.text(profile.display_name())
                                                .font_medium()
                                                .text_sm()
                                                .truncate();
                                            if is_current {
                                                ui.badge("当前").success();
                                            }
                                        });
                                        let sub = if profile.email.trim().is_empty() {
                                            profile.url.clone()
                                        } else {
                                            format!("{} · {}", profile.url, profile.email)
                                        };
                                        ui.text(sub).text_sm().muted().truncate();
                                    });
                                    ui.row().items_center().gap(4).children(|ui| {
                                        if !is_current
                                            && ui.button("切换").primary().small().clicked()
                                        {
                                            switch_target = Some((profile.url.clone(), None));
                                        }
                                        if !is_current
                                            && ui
                                                .button("移除")
                                                .ghost()
                                                .small()
                                                .tooltip("从常用列表中移除该服务器")
                                                .clicked()
                                        {
                                            remove_target = Some(profile.url.clone());
                                        }
                                    });
                                });
                        }
                    });
                }

                ui.separator();
                ui.text("添加并切换到新服务器").font_semibold().text_sm();
                ui.text("服务器地址 *").text_sm().muted();
                if ui
                    .text_input(&mut new_url)
                    .placeholder("https://gteam.example.com")
                    .submitted()
                {
                    submit_new = true;
                }
                ui.text("显示名称（可选）").text_sm().muted();
                if ui
                    .text_input(&mut new_label)
                    .placeholder("例如：生产环境 / 测试服")
                    .submitted()
                {
                    submit_new = true;
                }

                ui.row().w_fill().justify_end().gap(8).children(|ui| {
                    if ui.button("关闭").outline().small().clicked() {
                        close = true;
                    }
                    if ui.button("添加并切换").primary().small().clicked() {
                        submit_new = true;
                    }
                });
            });

        if ui.dialog_dismissed("server-switcher") {
            close = true;
        }

        if let Some(url) = remove_target {
            self.settings.remove_server_profile(&url);
            self.save_settings();
        }

        if close {
            self.server_switcher_open = false;
            self.server_switcher_url.clear();
            self.server_switcher_label.clear();
            self.server_switcher_error = None;
            ui.close_dialog("server-switcher");
        } else if dialog_res.is_some() && submit_new {
            let label = if new_label.trim().is_empty() {
                None
            } else {
                Some(new_label.trim().to_string())
            };
            match self.switch_to_server(&new_url, label.as_deref()) {
                Ok(()) => {
                    self.server_switcher_url.clear();
                    self.server_switcher_label.clear();
                    self.server_switcher_error = None;
                    ui.close_dialog("server-switcher");
                }
                Err(error) => {
                    self.server_switcher_url = new_url;
                    self.server_switcher_label = new_label;
                    self.server_switcher_error = Some(error);
                }
            }
        } else if let Some((url, label)) = switch_target {
            match self.switch_to_server(&url, label.as_deref()) {
                Ok(()) => {
                    self.server_switcher_url.clear();
                    self.server_switcher_label.clear();
                    self.server_switcher_error = None;
                    ui.close_dialog("server-switcher");
                }
                Err(error) => {
                    self.server_switcher_url = new_url;
                    self.server_switcher_label = new_label;
                    self.server_switcher_error = Some(error);
                }
            }
        } else {
            self.server_switcher_url = new_url;
            self.server_switcher_label = new_label;
        }
    }

    // -----------------------------------------------------------------------
    // Chat / decisions views
    // -----------------------------------------------------------------------

    /// Requests that the chat input receives keyboard focus with its caret at the end of the
    /// text on the next frame.
    fn focus_chat_input_at_end(&mut self) {
        self.pending_focus_chat_input = true;
        self.pending_chat_cursor_end = true;
        if let Some(waker) = self.waker.as_ref() {
            waker.wake();
        }
    }

    fn insert_member_mention(&mut self, label: &str, mention: ChatMention) {
        let label = label.trim();
        if label.is_empty() {
            return;
        }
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
        self.message_input.push_str(label);
        self.message_input.push(' ');
        push_pending_mention(&mut self.pending_mentions, mention);
        self.member_modal_open = false;
        self.active_tab = WorkspaceTab::Chat;
        self.focus_chat_input_at_end();
        self.set_status(format!("已插入 @{label}"));
    }

    fn apply_mention_candidate(&mut self, candidate: &MentionCandidate) {
        let start = trailing_mention_query(&self.message_input).map(|(at, _)| at);
        let insert_label = candidate.insert_label();
        apply_mention_replacement(&mut self.message_input, start, insert_label);
        push_pending_mention(&mut self.pending_mentions, candidate.to_mention());
        self.mention_picker_open = false;
        self.mention_highlight = 0;
        self.mention_dismissed_text = None;
        self.focus_chat_input_at_end();
    }

    fn set_bot_tasks_feedback(&mut self, is_error: bool, message: impl Into<String>) {
        let message = sanitize_user_feedback(&message.into());
        self.bot_tasks_feedback = Some((message, is_error));
    }

    fn refresh_bot_tasks(&mut self, manual: bool) {
        if manual {
            self.bot_tasks_manual_refresh = true;
            self.bot_tasks_feedback = None;
        }
        self.send_cmd(ClientCommand::FetchPersonalBotTasks {
            project_id: None,
            status: None,
        });
    }

    fn open_bot_task_count(&self) -> usize {
        self.bot_tasks
            .iter()
            .filter(|task| bot_task_stage(task).is_open())
            .count()
    }

    fn upsert_bot_task(&mut self, task: PersonalBotTask) {
        let key = bot_task_key(&task);
        if key.is_empty() {
            return;
        }
        if let Some(existing) = self
            .bot_tasks
            .iter_mut()
            .find(|existing| bot_task_key(existing) == key)
        {
            let merged = merge_personal_bot_task(existing, task);
            *existing = merged;
        } else {
            self.bot_tasks.insert(0, task);
        }
    }

    fn merge_published_message(&mut self, mut message: ChatMessage, task_id: &str) {
        if message.project_id.trim().is_empty() {
            if let Some(task) = self
                .bot_tasks
                .iter()
                .find(|task| bot_task_key(task) == task_id)
            {
                message.project_id = task.project_id.clone();
            }
        }
        let project_id = message.project_id.trim().to_string();
        if project_id.is_empty() {
            return;
        }
        if self.selected_project.as_deref() == Some(project_id.as_str()) {
            upsert_message(&mut self.chat_messages, message.clone());
            if self.active_topic_filter.is_none() {
                self.chat_cache
                    .insert(project_id.clone(), self.chat_messages.clone());
            } else {
                upsert_message(
                    self.chat_cache.entry(project_id.clone()).or_default(),
                    message.clone(),
                );
            }
            if self.decision_filter.matches(&message) {
                upsert_message(&mut self.decision_messages, message.clone());
            }
            self.request_visible_avatars();
            if let Some(url) = message
                .sender_avatar_url
                .clone()
                .or_else(|| self.me.avatar_url.clone())
            {
                self.request_avatar_fetch(&url);
            }
        } else {
            upsert_message(
                self.chat_cache.entry(project_id).or_default(),
                message,
            );
        }
    }

    fn open_bot_task_from_reaction(&mut self, task_id: String) {
        self.active_tab = WorkspaceTab::BotTasks;
        self.bot_tasks_filter = BotTaskFilter::All;
        self.highlighted_bot_task_id = Some(task_id);
        self.bot_tasks_feedback = None;
        self.refresh_bot_tasks(false);
    }

    fn activate_topic_filter(&mut self, topic: String) {
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        let topic = normalize_topic_name(&topic);
        if topic.is_empty() {
            return;
        }
        self.active_topic_filter = Some(topic.clone());
        self.topic_filter_open = false;
        self.messages_has_more = false;
        self.loading_older_messages = false;
        self.pending_unread_divider = false;
        self.new_messages_divider_before_id = None;
        self.chat_messages.clear();
        self.chat_tail_id = None;
        self.send_cmd(ClientCommand::FetchMessagesByTopic { project_id, topic });
    }

    fn clear_topic_filter(&mut self) {
        self.active_topic_filter = None;
        self.topic_filter_open = false;
        let Some(project_id) = self.selected_project.clone() else {
            return;
        };
        if let Some(cached) = self.chat_cache.get(&project_id) {
            self.chat_messages = cached.clone();
            self.messages_has_more = *self
                .chat_has_more_cache
                .get(&project_id)
                .unwrap_or(&false);
        } else {
            self.chat_messages.clear();
            self.messages_has_more = false;
        }
        self.refresh_messages("all");
    }

    fn apply_topic_completion_action(&mut self, topic_name: &str) {
        let (updated, _cursor) = apply_topic_completion(&self.message_input, topic_name);
        self.message_input = updated;
        self.topic_highlight = 0;
        self.topic_dismissed_text = None;
        self.focus_chat_input_at_end();
    }

    fn open_bot_result_document(&mut self, ui: &mut Ui<'_>, project_id: &str, doc_id: &str) {
        let doc_id = doc_id.trim();
        if doc_id.is_empty() {
            self.set_bot_tasks_feedback(true, "未找到产出文档");
            return;
        }
        let target_project = project_id.trim().to_string();
        let switched = !target_project.is_empty()
            && self.selected_project.as_deref() != Some(target_project.as_str());
        if switched {
            self.select_project(target_project);
        }
        let selected = self.selected_project.clone().unwrap_or_default();
        if let Some(doc) = self.find_doc_by_id(doc_id) {
            self.select_document(doc);
            self.pending_open_bot_doc_id = None;
            ui.open_window(Window::named("project-docs"), self.docs_window_options());
            self.ensure_docs_loaded();
            return;
        }
        self.pending_open_bot_doc_id = Some(doc_id.to_string());
        ui.open_window(Window::named("project-docs"), self.docs_window_options());
        if !selected.is_empty() && !switched {
            self.send_cmd(ClientCommand::FetchProjectDocs {
                project_id: selected,
            });
        }
        self.set_bot_tasks_feedback(false, "正在加载产出文档…");
    }

    fn bot_tasks_ui(&mut self, ui: &mut Ui<'_>) {
        let theme = ui.theme();
        let mut filter = self.bot_tasks_filter;
        let highlight = self.highlighted_bot_task_id.clone();
        let feedback = self.bot_tasks_feedback.clone();
        let busy = self.bot_task_busy.clone();
        let projects = self.projects.clone();
        let mut project_scope = self.bot_tasks_project_scope;
        let selected_project_id = self.selected_project.clone();
        let selected_project_name = selected_project_id
            .as_deref()
            .and_then(|pid| projects.iter().find(|p| p.id == pid))
            .map(|p| p.name.clone())
            .unwrap_or_else(|| "未选择项目".to_string());
        let scoped_tasks: Vec<PersonalBotTask> = docs_ux::filter_tasks_by_project_scope(
            &self.bot_tasks,
            project_scope,
            selected_project_id.as_deref(),
        )
        .into_iter()
        .cloned()
        .collect();
        let tasks: Vec<PersonalBotTask> = scoped_tasks
            .iter()
            .filter(|task| filter.matches(task))
            .cloned()
            .collect();
        let group_decisions_count = self
            .decision_messages
            .iter()
            .filter(|m| DecisionFilter::Decisions.matches(m))
            .count();
        let group_artifacts_count = self
            .decision_messages
            .iter()
            .filter(|m| DecisionFilter::Artifacts.matches(m))
            .count();
        let mut task_inputs = std::mem::take(&mut self.bot_task_result_inputs);
        let mut refresh_clicked = false;
        let mut dismiss_feedback = false;
        let mut clear_highlight = false;
        let mut claim_actions: Vec<(String, String)> = Vec::new();
        let mut complete_actions: Vec<(String, String, String)> = Vec::new();
        let mut decide_actions: Vec<(String, String, String)> = Vec::new();
        let mut copy_prompt: Option<String> = None;
        let mut open_result_doc: Option<(String, String)> = None;
        let mut topic_filter_request: Option<(String, String)> = None;

        let showing_group_stream = filter.decision_filter().is_some();
        ui.column()
            .w_fill()
            .when(!showing_group_stream, |s| s.h_fill())
            .gap(8)
            .children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .justify_between()
                .gap(8)
                .children(|ui| {
                    ui.row().items_center().gap(8).children(|ui| {
                        ui.heading("待我拍板 / 产出");
                        let scope_badge = match project_scope {
                            docs_ux::AcceptanceProjectScope::AllProjects => {
                                "范围：全部项目".to_string()
                            }
                            docs_ux::AcceptanceProjectScope::CurrentProject => {
                                format!("范围：当前项目（{selected_project_name}）")
                            }
                        };
                        ui.badge(scope_badge);
                    });
                    ui.row().items_center().gap(6).children(|ui| {
                        let all_active =
                            project_scope == docs_ux::AcceptanceProjectScope::AllProjects;
                        let all_clicked = if all_active {
                            ui.button("全部项目").primary().small().clicked()
                        } else {
                            ui.button("全部项目").outline().small().clicked()
                        };
                        if all_clicked {
                            project_scope = docs_ux::AcceptanceProjectScope::AllProjects;
                        }
                        let cur_label = format!("当前项目（{selected_project_name}）");
                        let cur_active =
                            project_scope == docs_ux::AcceptanceProjectScope::CurrentProject;
                        let cur_clicked = if cur_active {
                            ui.button(cur_label)
                                .primary()
                                .small()
                                .disabled(selected_project_id.is_none())
                                .clicked()
                        } else {
                            ui.button(cur_label)
                                .outline()
                                .small()
                                .disabled(selected_project_id.is_none())
                                .clicked()
                        };
                        if cur_clicked {
                            project_scope = docs_ux::AcceptanceProjectScope::CurrentProject;
                        }
                        if ui
                            .button("刷新")
                            .small()
                            .outline()
                            .icon(IconName::Refresh)
                            .clicked()
                        {
                            refresh_clicked = true;
                        }
                    });
                });
            ui.row()
                .w_fill()
                .items_center()
                .gap(6)
                .children(|ui| {
                    for option in BotTaskFilter::ALL {
                        let count = match option {
                            BotTaskFilter::GroupDecisions => group_decisions_count,
                            BotTaskFilter::GroupArtifacts => group_artifacts_count,
                            _ => scoped_tasks.iter().filter(|t| option.matches(t)).count(),
                        };
                        let label = format!("{} ({count})", option.label());
                        let is_active = filter == option;
                        let clicked = if is_active {
                            ui.button(label).primary().small().clicked()
                        } else {
                            ui.button(label).outline().small().clicked()
                        };
                        if clicked {
                            filter = option;
                        }
                    }
                });

            if let Some((message, is_error)) = &feedback {
                let closed = if *is_error {
                    ui.alert(sanitize_user_feedback(message))
                        .danger()
                        .closable()
                        .closed()
                } else {
                    ui.alert(sanitize_user_feedback(message))
                        .success()
                        .closable()
                        .closed()
                };
                if closed {
                    dismiss_feedback = true;
                }
            }

            if let Some(highlight_id) = highlight.as_deref()
                && tasks.iter().any(|task| bot_task_key(task) == highlight_id)
            {
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(6)
                    .p(6)
                    .bg(theme.accent.alpha(0.08))
                    .border(1, theme.accent.alpha(0.30))
                    .rounded_md()
                    .children(|ui| {
                        ui.text("已定位到目标任务")
                            .text_sm()
                            .text_color(theme.accent);
                        ui.spacer();
                        if ui.button("取消定位").ghost().small().clicked() {
                            clear_highlight = true;
                        }
                    });
            }

            if !showing_group_stream {
                ui.scroll().w_fill().h_fill().gap(8).children(|ui| {
                    if tasks.is_empty() {
                        ui.column()
                            .w_fill()
                            .items_center()
                            .justify_center()
                            .py(48)
                            .gap(10)
                            .children(|ui| {
                                let scope_hint = match project_scope {
                                    docs_ux::AcceptanceProjectScope::AllProjects => {
                                        "当前筛选条件下暂无任务（范围：全部项目）".to_string()
                                    }
                                    docs_ux::AcceptanceProjectScope::CurrentProject => format!(
                                        "当前项目「{selected_project_name}」在此状态下暂无任务"
                                    ),
                                };
                                ui.text(format!("暂无「{}」任务", filter.label()))
                                    .font_semibold();
                                ui.text(scope_hint).text_sm().muted();
                                ui.row().items_center().gap(8).children(|ui| {
                                    if filter != BotTaskFilter::All
                                        && ui.button("查看全部").primary().small().clicked()
                                    {
                                        filter = BotTaskFilter::All;
                                    }
                                    if project_scope
                                        == docs_ux::AcceptanceProjectScope::CurrentProject
                                        && ui
                                            .button("切换到全部项目")
                                            .outline()
                                            .small()
                                            .clicked()
                                    {
                                        project_scope =
                                            docs_ux::AcceptanceProjectScope::AllProjects;
                                    }
                                    if ui
                                        .button("刷新")
                                        .outline()
                                        .small()
                                        .icon(IconName::Refresh)
                                        .clicked()
                                    {
                                        refresh_clicked = true;
                                    }
                                });
                            });
                    }
                for task in &tasks {
                    let task_id = bot_task_key(task);
                    let project_id = task.project_id.trim().to_string();
                    let project_name = resolve_bot_task_project_name(task, &projects);
                    let seat_name = bot_task_seat_name(task);
                    let seat_handle = task
                        .seat_handle
                        .as_deref()
                        .map(str::trim)
                        .filter(|handle| !handle.is_empty())
                        .map(str::to_string);
                    let stage = bot_task_stage(task);
                    let is_highlighted = highlight.as_deref() == Some(task_id.as_str());
                    let is_busy = busy.contains(&task_id);
                    let summary_text = task
                        .summary
                        .as_deref()
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                        .map(str::to_string)
                        .or_else(|| {
                            task.trigger_content
                                .as_deref()
                                .map(str::trim)
                                .filter(|text| !text.is_empty())
                                .map(|text| excerpt_chars(text, 240))
                        })
                        .unwrap_or_default();
                    let sender_name = task
                        .trigger_sender_name
                        .as_deref()
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                        .map(str::to_string);
                    let topics = normalized_topics(&task.trigger_topics);
                    let time_label = task_display_time(task);
                    let result_preview = task
                        .result_markdown
                        .as_deref()
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                        .map(|text| compact_preview_lines(text, 4, 120));
                    let result_doc_id = task
                        .result_doc_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .map(str::to_string);
                    let card_bg = if is_highlighted {
                        theme.accent.alpha(0.08)
                    } else {
                        theme.surface
                    };
                    let card_border = if is_highlighted {
                        theme.accent.alpha(0.65)
                    } else {
                        theme.border
                    };
                    ui.column()
                        .w_fill()
                        .p(12)
                        .gap(6)
                        .bg(card_bg)
                        .border(if is_highlighted { 2 } else { 1 }, card_border)
                        .rounded_md()
                        .children(|ui| {
                            ui.row()
                                .w_fill()
                                .items_center()
                                .gap(6)
                                .children(|ui| {
                                    if let Some(project_name) = project_name.as_deref() {
                                        let pill_color = project_accent_color_for_task(task, &projects);
                                        ui.row()
                                            .items_center()
                                            .gap(5)
                                            .px(8)
                                            .py(2)
                                            .rounded_full()
                                            .bg(pill_color.alpha(0.15))
                                            .border(1, pill_color.alpha(0.45))
                                            .children(|ui| {
                                                ui.row().w(6.0).h(6.0).rounded_full().bg(pill_color).children(|_| {});
                                                ui.text(project_name)
                                                    .text_sm()
                                                    .font_semibold()
                                                    .text_color(pill_color);
                                            });
                                    }
                                    ui.text(&seat_name).font_semibold();
                                    if let Some(handle) = seat_handle.as_deref()
                                        && handle != seat_name.as_str()
                                    {
                                        ui.text(format!("@{handle}")).text_sm().muted();
                                    }
                                    if is_highlighted {
                                        ui.badge("已定位").primary();
                                    }
                                    ui.spacer();
                                    match stage {
                                        BotTaskStage::PendingClaim => {
                                            ui.badge(stage.label()).warning();
                                        }
                                        BotTaskStage::InProgress => {
                                            ui.badge(stage.label()).primary();
                                        }
                                        BotTaskStage::ReadyForReview => {
                                            ui.badge(stage.label()).warning();
                                        }
                                        BotTaskStage::Approved => {
                                            ui.badge(stage.label()).success();
                                        }
                                        BotTaskStage::Dismissed | BotTaskStage::Unknown => {
                                            ui.badge(stage.label());
                                        }
                                    }
                                    if let Some(time) = time_label.as_deref() {
                                        ui.text(time).text_sm().muted();
                                    }
                                });
                            if !summary_text.is_empty() {
                                ui.text(&summary_text).w_fill();
                            }
                            if let Some(sender) = sender_name.as_deref() {
                                ui.text(format!("触发人：{sender}")).text_sm().muted();
                            }
                            if !topics.is_empty() {
                                ui.flow().w_fill().gap(4).children(|ui| {
                                    for topic in &topics {
                                        let (_, pill_response) = ui
                                            .row()
                                            .px(8)
                                            .py(2)
                                            .bg(theme.accent.alpha(0.10))
                                            .border(1, theme.accent.alpha(0.25))
                                            .rounded_full()
                                            .hover(|style| style.bg(theme.accent.alpha(0.18)))
                                            .children_with_response(|ui| {
                                                ui.text(format!("#{topic}"))
                                                    .text_sm()
                                                    .text_color(theme.accent);
                                            });
                                        if pill_response.clicked() {
                                            topic_filter_request =
                                                Some((project_id.clone(), topic.clone()));
                                        }
                                    }
                                });
                            }
                            if let Some(lines) = result_preview.as_ref() {
                                ui.column()
                                    .w_fill()
                                    .p(8)
                                    .gap(2)
                                    .bg(theme.muted)
                                    .border(1, theme.border)
                                    .rounded_md()
                                    .children(|ui| {
                                        ui.text("产出预览").text_sm().font_medium();
                                        for line in lines {
                                            ui.text(line).text_sm().muted();
                                        }
                                    });
                            }
                            if let Some(doc_id) = result_doc_id.as_deref()
                                && ui
                                    .button("打开产出文档")
                                    .outline()
                                    .small()
                                    .clicked()
                            {
                                open_result_doc =
                                    Some((project_id.clone(), doc_id.to_string()));
                            }
                            ui.row()
                                .w_fill()
                                .items_center()
                                .gap(6)
                                .children(|ui| {
                                    if ui.button("复制任务指令").ghost().small().clicked() {
                                        copy_prompt = Some(build_bot_task_prompt(
                                            task,
                                            project_name.as_deref().unwrap_or("当前项目"),
                                            &seat_name,
                                        ));
                                    }
                                    ui.spacer();
                                    if !project_id.is_empty() {
                                        match stage {
                                            BotTaskStage::PendingClaim => {
                                                if ui
                                                    .button(if is_busy {
                                                        "认领中…"
                                                    } else {
                                                        "认领处理"
                                                    })
                                                    .primary()
                                                    .small()
                                                    .disabled(is_busy)
                                                    .clicked()
                                                {
                                                    claim_actions.push((
                                                        project_id.clone(),
                                                        task_id.clone(),
                                                    ));
                                                }
                                            }
                                            BotTaskStage::ReadyForReview => {
                                                if ui
                                                    .button("采纳")
                                                    .primary()
                                                    .small()
                                                    .disabled(is_busy)
                                                    .clicked()
                                                {
                                                    decide_actions.push((
                                                        project_id.clone(),
                                                        task_id.clone(),
                                                        "approve".into(),
                                                    ));
                                                }
                                                if ui
                                                    .button("发布到群聊")
                                                    .outline()
                                                    .small()
                                                    .disabled(is_busy)
                                                    .clicked()
                                                {
                                                    decide_actions.push((
                                                        project_id.clone(),
                                                        task_id.clone(),
                                                        "publish_to_chat".into(),
                                                    ));
                                                }
                                                if ui
                                                    .button("忽略")
                                                    .ghost()
                                                    .small()
                                                    .disabled(is_busy)
                                                    .clicked()
                                                {
                                                    decide_actions.push((
                                                        project_id.clone(),
                                                        task_id.clone(),
                                                        "dismiss".into(),
                                                    ));
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                });
                            if stage == BotTaskStage::InProgress && !project_id.is_empty() {
                                let input = task_inputs.entry(task_id.clone()).or_default();
                                let mut submit_clicked = false;
                                ui.column().w_fill().gap(4).children(|ui| {
                                    let _response = ui
                                        .textarea(&mut *input)
                                        .placeholder("填写产出内容（Markdown）…")
                                        .multiline(2)
                                        .max_rows(6)
                                        .w_fill()
                                        .response();
                                    let can_submit = !input.trim().is_empty() && !is_busy;
                                    ui.row()
                                        .w_fill()
                                        .items_center()
                                        .justify_end()
                                        .children(|ui| {
                                            if ui
                                                .button(if is_busy {
                                                    "提交中…"
                                                } else {
                                                    "提交产出"
                                                })
                                                .primary()
                                                .small()
                                                .disabled(!can_submit)
                                                .clicked()
                                            {
                                                submit_clicked = true;
                                            }
                                        });
                                });
                                if submit_clicked {
                                    let markdown = input.trim().to_string();
                                    complete_actions.push((
                                        project_id.clone(),
                                        task_id.clone(),
                                        markdown,
                                    ));
                                }
                            }
                        });
                }
                });
            }
        });

        self.bot_task_result_inputs = task_inputs;
        let filter_changed = filter != self.bot_tasks_filter;
        self.bot_tasks_project_scope = project_scope;
        if filter_changed {
            self.bot_tasks_filter = filter;
        }
        if let Some(df) = filter.decision_filter() {
            if filter_changed || refresh_clicked {
                self.decision_filter = df;
                self.refresh_messages(df.query());
            }
            self.decisions_messages_body_ui(ui);
            if dismiss_feedback {
                self.bot_tasks_feedback = None;
            }
            return;
        }
        if refresh_clicked {
            self.refresh_bot_tasks(true);
        }
        if dismiss_feedback {
            self.bot_tasks_feedback = None;
        }
        if clear_highlight {
            self.highlighted_bot_task_id = None;
        }
        if let Some(prompt) = copy_prompt {
            match copy_text_to_clipboard(&prompt) {
                Ok(()) => self.set_bot_tasks_feedback(false, "已复制任务指令"),
                Err(error) => self.set_bot_tasks_feedback(true, format!("复制失败：{error}")),
            }
        }
        for (project_id, task_id) in claim_actions {
            self.bot_task_busy.insert(task_id.clone());
            self.send_cmd(ClientCommand::ClaimPersonalBotTask {
                project_id,
                task_id,
                claimed_by: "gteam-desktop".into(),
            });
        }
        for (project_id, task_id, markdown) in complete_actions {
            self.bot_task_busy.insert(task_id.clone());
            self.send_cmd(ClientCommand::CompletePersonalBotTask {
                project_id,
                task_id,
                result_markdown: Some(markdown),
                result_doc_id: None,
            });
        }
        for (project_id, task_id, action) in decide_actions {
            self.bot_task_busy.insert(task_id.clone());
            self.send_cmd(ClientCommand::DecidePersonalBotTask {
                project_id,
                task_id,
                action,
            });
        }
        if let Some((project_id, doc_id)) = open_result_doc {
            self.open_bot_result_document(ui, &project_id, &doc_id);
        }
        if let Some((project_id, topic)) = topic_filter_request {
            if !project_id.trim().is_empty()
                && self.selected_project.as_deref() != Some(project_id.as_str())
            {
                self.select_project(project_id);
            }
            self.active_tab = WorkspaceTab::Chat;
            self.activate_topic_filter(topic);
        }
    }

    fn chat_ui(&mut self, ui: &mut Ui<'_>) {
        let Some(project_id) = self.selected_project.clone() else {
            ui.empty("尚未选择项目组")
                .description("请在左侧选择一个项目组，或点击刷新加载项目列表。");
            return;
        };
        self.expire_stale_active_task(current_epoch_ms());
        self.request_visible_avatars();
        let project_name = self
            .projects
            .iter()
            .find(|project| project.id == project_id)
            .map(|project| project.name.clone())
            .unwrap_or_else(|| "项目群聊".to_string());
        let now_ms = current_epoch_ms();
        let active_task = self
            .active_runner_task
            .clone()
            .filter(|task| task.project_id == project_id);
        let task_drawer_open = self.ai_task_drawer_open;
        let divider_before_id = self.new_messages_divider_before_id.clone();
        let active_unread_mention_ids = self.active_unread_mention_ids.clone();
        let messages: Vec<ChatMessage> = self.chat_messages.clone();
        let seats = self.seats.clone();
        let team_members = self.team_members.clone();
        let reply_to = self.reply_to_message.clone();
        let pending_attachments = self.pending_attachments.clone();
        let theme = ui.theme();
        let sending = self.sending_message;
        let send_error = self.send_error.as_deref().map(sanitize_user_feedback);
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
        let blocked_by_modal = self.settings_open
            || self.tutorial_open
            || self.member_modal_open
            || self.lightbox_image.is_some();
        let active_topic_filter = self.active_topic_filter.clone();
        let topic_filter_open = self.topic_filter_open;
        let project_topics = self.project_topics.clone();
        let topic_query_state = active_topic_query(&self.message_input);
        let topic_query = topic_query_state
            .as_ref()
            .map(|(_, query)| query.clone())
            .unwrap_or_default();
        let topic_open = topic_query_state.is_some()
            && !blocked_by_modal
            && self.topic_dismissed_text.as_deref() != Some(self.message_input.as_str());
        let topic_candidates = filter_topic_candidates(&self.project_topics, &topic_query);
        let trimmed_topic_query = topic_query.trim();
        let topic_create_candidate = if !trimmed_topic_query.is_empty()
            && !self
                .project_topics
                .iter()
                .any(|topic| normalize_topic_name(&topic.name).eq_ignore_ascii_case(trimmed_topic_query))
            && !topic_candidates
                .iter()
                .any(|candidate| candidate.eq_ignore_ascii_case(trimmed_topic_query))
        {
            Some(trimmed_topic_query.to_string())
        } else {
            None
        };
        let topic_total = topic_candidates.len() + usize::from(topic_create_candidate.is_some());
        let topic_highlight = self
            .topic_highlight
            .min(topic_total.saturating_sub(1));
        let mut topic_fetch_request: Option<String> = None;
        if let Some((_, query)) = active_topic_query(&self.message_input)
            && self.topic_fetch_query.as_deref() != Some(query.as_str())
        {
            self.topic_fetch_query = Some(query.clone());
            topic_fetch_request = Some(query);
        }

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
            // While the popup is open, Enter/Tab confirm the highlighted candidate and never
            // reach the textarea to send the message accidentally.
            if ui.take_key(Key::Enter) || ui.take_key(Key::Tab) {
                if !mention_candidates.is_empty() {
                    mention_pick_idx = Some(mention_highlight);
                }
            } else if ui.take_key(Key::Escape) {
                close_mention_picker = true;
            } else if !mention_candidates.is_empty() && ui.take_key(Key::Up) {
                mention_highlight_delta = -1;
            } else if !mention_candidates.is_empty() && ui.take_key(Key::Down) {
                mention_highlight_delta = 1;
            }
        }
        let mut topic_pick: Option<String> = None;
        let mut close_topic_popover = false;
        let mut topic_highlight_delta: i32 = 0;
        if !self.mention_picker_open && topic_open {
            // While the `#` autocomplete is open, Enter/Tab complete the highlighted topic and
            // never reach the textarea to send the message accidentally.
            if ui.take_key(Key::Enter) || ui.take_key(Key::Tab) {
                if topic_total > 0 {
                    if topic_highlight < topic_candidates.len() {
                        topic_pick = Some(topic_candidates[topic_highlight].clone());
                    } else if let Some(create) = &topic_create_candidate {
                        topic_pick = Some(create.clone());
                    }
                }
            } else if ui.take_key(Key::Escape) {
                close_topic_popover = true;
            } else if topic_total > 0 && ui.take_key(Key::Up) {
                topic_highlight_delta = -1;
            } else if topic_total > 0 && ui.take_key(Key::Down) {
                topic_highlight_delta = 1;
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
        let mut open_chat_attachment_request: Option<ChatAttachment> = None;
        let mut open_image_request: Option<(String, String)> = None;
        let mut open_docs_requested = false;
        let mut retry_attachment_fetches: Vec<(String, String)> = Vec::new();
        let mut toggle_task_drawer = false;
        let mut jump_mention_requested = false;
        let mut jump_target_id: Option<String> = None;
        let mut copy_raw_text: Option<String> = None;
        let mut jump_to_quoted: Option<String> = None;
        let mut floating_quote: Option<ChatMessage> = None;
        let mut floating_copy: Option<String> = None;
        let mut open_url_request: Option<String> = None;
        let mut save_attachment_request: Option<ChatAttachment> = None;
        let mut open_bot_task_id: Option<String> = None;
        let mut topic_filter_click: Option<String> = None;
        let mut topic_filter_toggle = false;
        let mut topic_filter_select: Option<String> = None;
        let mut clear_topic_filter = false;
        let mut topic_filter_anchor: Option<cpui::Rect> = None;

        // Esc priority chain: mention/topic popup (above) -> lightbox -> member modal
        // -> cancel active reply quote.
        if !self.mention_picker_open
            && !topic_open
            && !blocked_by_modal
            && self.reply_to_message.is_some()
            && ui.take_key(Key::Escape)
        {
            clear_reply = true;
        }

        let dark_mode = self.dark;
        let markdown_blocks: Vec<Option<Arc<ChatMarkdown>>> = messages
            .iter()
            .map(|message| {
                if message.content.trim().is_empty() {
                    None
                } else {
                    Some(self.chat_markdown_cache.get_or_parse(
                        &message.id,
                        &message.content,
                        dark_mode,
                    ))
                }
            })
            .collect();
        let self_mention_names = self_mention_names(&self.me);

        ui.column().w_fill().h_fill().gap(8).children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .justify_between()
                .children(|ui| {
                    let chat_accent = self
                        .projects
                        .iter()
                        .find(|p| p.id == project_id)
                        .map(project_accent_color)
                        .unwrap_or(theme.accent);
                    ui.row().items_center().gap(8).children(|ui| {
                        ui.row()
                            .w(4.0)
                            .h(18.0)
                            .rounded_full()
                            .bg(chat_accent)
                            .children(|_| {});
                        ui.heading(format!("群聊 · {project_name}"));
                    });
                    ui.row().items_center().gap(6).children(|ui| {
                        if !active_unread_mention_ids.is_empty()
                            && ui
                                .button(format!(
                                    "有人@我 ↓ ({})",
                                    active_unread_mention_ids.len()
                                ))
                                .danger()
                                .small()
                                .clicked()
                        {
                            jump_mention_requested = true;
                        }
                        let topic_filter_label = match active_topic_filter.as_deref() {
                            Some(topic) if !topic.is_empty() => {
                                format!("# 话题筛选 · #{topic}")
                            }
                            _ => "# 话题筛选".to_string(),
                        };
                        let mut current_font_size =
                            docs_ux::ChatFontSize::from_setting(&self.settings.chat_font_size);
                        ui.row().items_center().gap(2).children(|ui| {
                            ui.text("字号").text_sm().muted();
                            for preset in docs_ux::ChatFontSize::ALL {
                                let active = preset == current_font_size;
                                let btn = if active {
                                    ui.button(preset.label()).primary().small()
                                } else {
                                    ui.button(preset.label()).ghost().small()
                                };
                                if btn.tooltip(format!("群聊字号：{}", preset.label())).clicked() {
                                    current_font_size = preset;
                                    self.settings.chat_font_size = preset.as_setting().to_string();
                                    self.save_settings();
                                }
                            }
                        });
                        let topic_filter_button = ui
                            .button(topic_filter_label)
                            .small()
                            .outline()
                            .response();
                        topic_filter_anchor = Some(topic_filter_button.rect());
                        if topic_filter_button.clicked() {
                            topic_filter_toggle = true;
                        }
                        let refresh_clicked = if self.ws_status == WsStatus::Authenticated {
                            ui.button("")
                                .small()
                                .ghost()
                                .icon(IconName::Refresh)
                                .tooltip("刷新消息")
                                .clicked()
                        } else {
                            ui.button("刷新")
                                .small()
                                .outline()
                                .icon(IconName::Refresh)
                                .clicked()
                        };
                        if refresh_clicked {
                            refresh = true;
                        }
                    });
                });

            if topic_filter_open && let Some(anchor) = topic_filter_anchor {
                let topics = filter_topic_candidates(&project_topics, "");
                ui.overlay(Place::Below(anchor))
                    .w(320.0)
                    .p(6)
                    .gap(4)
                    .bg_surface()
                    .bordered()
                    .rounded_lg()
                    .shadow_lg()
                    .children(|ui| {
                        ui.row()
                            .w_fill()
                            .items_center()
                            .justify_between()
                            .children(|ui| {
                                ui.text("话题筛选").text_sm().font_medium();
                                ui.text("按最近使用排序").text_sm().muted();
                            });
                        if topics.is_empty() {
                            ui.text("暂无话题，发送包含 #话题 的消息即可创建。")
                                .text_sm()
                                .muted();
                        } else {
                            ui.scroll().w_fill().max_h(240.0).children(|ui| {
                                for topic in &topics {
                                    let selected = active_topic_filter.as_deref().is_some_and(
                                        |active| active.eq_ignore_ascii_case(topic),
                                    );
                                    let (_, row_response) = ui
                                        .row()
                                        .w_fill()
                                        .items_center()
                                        .gap(6)
                                        .px(8)
                                        .py(4)
                                        .rounded_md()
                                        .when(selected, |style| {
                                            style.bg(theme.accent.alpha(0.16))
                                        })
                                        .hover(|style| style.bg(theme.muted))
                                        .children_with_response(|ui| {
                                            ui.text(format!("#{topic}")).text_sm();
                                            if selected {
                                                ui.spacer();
                                                ui.badge("当前").primary();
                                            }
                                        });
                                    if row_response.clicked() {
                                        topic_filter_select = Some(topic.clone());
                                    }
                                }
                            });
                        }
                    });
            }

            if let Some(topic) = active_topic_filter.as_deref() {
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(8)
                    .p(8)
                    .bg(theme.accent.alpha(0.10))
                    .border(1, theme.accent.alpha(0.30))
                    .rounded_md()
                    .children(|ui| {
                        ui.text(format!("正在筛选话题：#{}", topic))
                            .text_sm()
                            .font_medium();
                        ui.spacer();
                        if ui
                            .button("清除筛选")
                            .ghost()
                            .small()
                            .icon(IconName::Close)
                            .clicked()
                        {
                            clear_topic_filter = true;
                        }
                    });
            }

            if let Some(task) = &active_task {
                let elapsed_secs = now_ms.saturating_sub(task.started_at_ms) / 1000;
                let step_label = match (task.round, task.step_label.as_deref()) {
                    (0, Some(step)) => Some(step.to_string()),
                    (round, Some(step)) if !step.contains("轮") => {
                        Some(format!("第 {round} 轮 · {step}"))
                    }
                    (round, None) if round > 0 => Some(format!("第 {round} 轮")),
                    (_, Some(step)) => Some(step.to_string()),
                    _ => None,
                };
                let banner = format_ai_task_banner(
                    &task.adapter_or_name,
                    &task.prompt_summary,
                    elapsed_secs,
                    step_label.as_deref(),
                );
                let (_, bar_response) = ui
                    .row()
                    .w_fill()
                    .items_center()
                    .p(8)
                    .gap(8)
                    .bg(theme.warning.alpha(0.14))
                    .border(1, theme.warning.alpha(0.5))
                    .rounded_md()
                    .hover(|style| style.opacity(0.92))
                    .children_with_response(|ui| {
                        ui.text(banner).text_sm().truncate();
                        ui.spacer();
                        ui.text(if task_drawer_open { "收起 ▲" } else { "详情 ▼" })
                            .text_sm()
                            .muted();
                        if ui.button("取消任务").danger().small().clicked() {
                            cancel_task = Some(task.task_id.clone());
                        }
                    });
                if bar_response.clicked() && cancel_task.is_none() {
                    toggle_task_drawer = true;
                }
                if task_drawer_open {
                    ui.column()
                        .w_fill()
                        .p(10)
                        .gap(4)
                        .bg(theme.surface)
                        .border(1, theme.border)
                        .rounded_md()
                        .children(|ui| {
                            let current_step = task
                                .step_label
                                .clone()
                                .unwrap_or_else(|| "正在处理".to_string());
                            ui.text(format!("当前步骤：{current_step}")).text_sm();
                            let tools = if task.tool_calls.is_empty() {
                                "暂无工具调用".to_string()
                            } else {
                                task.tool_calls.join("、")
                            };
                            ui.text(format!("最近工具调用：{tools}"))
                                .text_sm()
                                .muted();
                            if let Some(summary) = &task.output_summary {
                                ui.text(format!("最新输出：{summary}"))
                                    .text_sm()
                                    .muted();
                            }
                        });
                }
            }

            let chat_font_size =
                docs_ux::ChatFontSize::from_setting(&self.settings.chat_font_size);
            let chat_col_w = docs_ux::chat_column_width((ui.available_width() - 28.0).max(320.0));
            let mut toggle_expand_message: Option<String> = None;
            let (_, scroll_response) = ui
                .scroll()
                .w_fill()
                .h_fill()
                .gap(10)
                .pl(8)
                .pr(18)
                .stick_to_end()
                .children_with_response(|ui| {
                    ui.row().w_fill().justify_center().children(|ui| {
                        ui.column().w(chat_col_w).gap(10).children(|ui| {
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
                    let mut next_hovered_chat_message: Option<String> = None;
                    let mut frame_message_rects: HashMap<String, cpui::Rect> = HashMap::new();
                    // Keep the floating action bar open while the pointer is over it.
                    if let (Some(bar), Some((px, py)), Some(current)) = (
                        self.hover_action_bar_rect,
                        ui.pointer(),
                        self.hovered_chat_message_id.clone(),
                    ) && px >= bar.x - 8.0
                        && px <= bar.x + bar.w + 8.0
                        && py >= bar.y - 6.0
                        && py <= bar.y + bar.h + 6.0
                    {
                        next_hovered_chat_message = Some(current);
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
                        if divider_before_id.as_deref() == Some(message.id.as_str()) {
                            ui.row()
                                .w_fill()
                                .items_center()
                                .justify_center()
                                .gap(8)
                                .children(|ui| {
                                    ui.text("────────").text_sm().muted();
                                    ui.text("以下为新消息")
                                        .text_sm()
                                        .text_color(theme.accent);
                                    ui.text("────────").text_sm().muted();
                                });
                        }
                        let highlight_mention = message_mentions_user(message, &self.me);
                        let avatar_url = resolve_message_avatar_url(
                            message,
                            &self.me,
                            &self.team_members,
                            &self.user_id,
                        );
                        let avatar_bitmap = avatar_url
                            .as_deref()
                            .and_then(|url| self.avatar_cache.get(url))
                            .and_then(|bitmap| bitmap.as_ref());
                        let now = std::time::Instant::now();
                        let highlighted = self
                            .highlighted_message
                            .as_ref()
                            .is_some_and(|(id, until)| id == &message.id && *until > now);
                        let is_long = docs_ux::is_long_chat_message(&message.content);
                        let is_expanded = self.expanded_chat_messages.contains(&message.id);
                        let collapsed_md = if is_long && !is_expanded {
                            let preview_text = docs_ux::collapsed_message_preview(
                                &message.content,
                                docs_ux::COLLAPSED_PREVIEW_MAX_LINES,
                                docs_ux::COLLAPSED_PREVIEW_MAX_CHARS,
                            );
                            Some(chat_markdown::parse_chat_markdown(&preview_text))
                        } else {
                            None
                        };
                        let effective_md = collapsed_md
                            .as_ref()
                            .or_else(|| markdown_blocks[index].as_deref());
                        let (card, bubble_hovered, bubble_rect) = chat_message_bubble(
                            ui,
                            message,
                            &self.user_id,
                            &self.user_name,
                            &self.attachment_bitmaps,
                            &self.attachment_bitmap_errors,
                            &self.attachment_open_errors,
                            &self.media_downloading,
                            effective_md,
                            &self_mention_names,
                            avatar_bitmap,
                            highlight_mention,
                            highlighted,
                            chat_col_w,
                            chat_font_size,
                            is_long,
                            is_expanded,
                        );
                        if card.toggle_expand {
                            toggle_expand_message = Some(message.id.clone());
                        }
                        frame_message_rects.insert(message.id.clone(), bubble_rect);
                        if bubble_hovered {
                            next_hovered_chat_message = Some(message.id.clone());
                        }
                        if let Some(target) = card.jump_to_message {
                            jump_to_quoted = Some(target);
                        }
                        if card.quote_requested {
                            quote_target = Some(message.clone());
                        }
                        if let Some(content) = card.copy_raw {
                            copy_raw_text = Some(content);
                        }
                        if let Some(url) = card.open_url {
                            open_url_request = Some(url);
                        }
                        if let Some(attachment) = card.save_attachment {
                            save_attachment_request = Some(attachment);
                        }
                        fetch_requests.extend(card.attachment_fetches);
                        if let Some(attachment) = card.open_media {
                            open_media_request =
                                Some((message.project_id.clone(), attachment));
                        }
                        if let Some(attachment) = card.open_chat_attachment {
                            open_chat_attachment_request = Some(attachment);
                        }
                        if let Some(image) = card.open_image {
                            open_image_request = Some(image);
                        }
                        retry_attachment_fetches.extend(card.retry_attachment_fetches);
                        if card.open_docs {
                            open_docs_requested = true;
                        }
                        if let Some(task_id) = card.open_bot_task {
                            open_bot_task_id = Some(task_id);
                        }
                        if let Some(topic) = card.topic_click {
                            topic_filter_click = Some(topic);
                        }
                    }
                    self.hovered_chat_message_id = next_hovered_chat_message;
                    self.chat_message_rects = frame_message_rects;
                        });
                    });
                });
            if let Some(msg_id) = toggle_expand_message {
                if !self.expanded_chat_messages.remove(&msg_id) {
                    self.expanded_chat_messages.insert(msg_id);
                }
            }

                // Floating hover action bar: drawn as an overlay so hovering never changes
                // the message row height. It sits in the blank margin beside the bubble
                // (left of own messages, right of others' messages), top-aligned with the
                // bubble, so it never covers the bubble text or the neighbouring messages.
                let previous_bar_size = self
                    .hover_action_bar_rect
                    .map(|rect| (rect.w, rect.h))
                    .filter(|(w, h)| *w > 1.0 && *h > 1.0);
                self.hover_action_bar_rect = None;
                if let Some(hovered_id) = self.hovered_chat_message_id.clone()
                    && let Some(bubble) = self.chat_message_rects.get(&hovered_id).copied()
                    && let Some(hovered_message) =
                        messages.iter().find(|message| message.id == hovered_id).cloned()
                {
                    let viewport = scroll_response.rect();
                    let is_self = is_self_message(&hovered_message, &self.user_id);
                    let exact = hovered_message
                        .created_at
                        .as_deref()
                        .map(|created| {
                            format_shanghai_datetime_seconds(created)
                                .unwrap_or_else(|| created.to_string())
                        })
                        .unwrap_or_default();
                    let estimated_w = 24.0 + exact.chars().count() as f32 * 7.2 + 96.0;
                    let (bar_w, bar_h) = previous_bar_size.unwrap_or((estimated_w, 30.0));
                    let (x, y) =
                        hover_action_bar_position(bubble, viewport, is_self, bar_w, bar_h);
                    if bubble.y + bubble.h >= viewport.y && bubble.y <= viewport.y + viewport.h {
                        let theme = ui.theme();
                        let (_, bar_response) = ui
                            .overlay(Place::At(x, y))
                            .children_with_response(|ui| {
                                ui.row()
                                    .items_center()
                                    .gap(2)
                                    .px(4)
                                    .py(2)
                                    .bg(theme.surface)
                                    .border(1, theme.border)
                                    .rounded_md()
                                    .shadow_md()
                                    .children(|ui| {
                                        if !exact.is_empty() {
                                            ui.row().px(6).py(2).children(|ui| {
                                                ui.text(&exact).text_sm().muted();
                                            });
                                        }
                                        if ui
                                            .button("回复")
                                            .ghost()
                                            .small()
                                            .tooltip("回复 / 引用")
                                            .clicked()
                                        {
                                            floating_quote = Some(hovered_message.clone());
                                        }
                                        if ui
                                            .button("复制")
                                            .ghost()
                                            .small()
                                            .tooltip("复制原文")
                                            .clicked()
                                        {
                                            floating_copy = Some(hovered_message.content.clone());
                                        }
                                    });
                            });
                        self.hover_action_bar_rect = Some(bar_response.rect());
                    }
                }

            if jump_mention_requested {
                for id in &active_unread_mention_ids {
                    if let Some(index) = messages.iter().position(|message| &message.id == id) {
                        ui.set_scroll_offset(&scroll_response, (index as f32) * 92.0);
                        jump_target_id = Some(id.clone());
                        break;
                    }
                }
            }

            // Jump to a quoted message (clicked reply header).
            if let Some(target) = self.pending_jump_message_id.clone() {
                match resolve_jump(&messages, &target, messages_has_more) {
                    JumpResolution::Found(_) => {
                        if let Some(rect) = self.chat_message_rects.get(&target).copied() {
                            let viewport = ui
                                .scroll_viewport(&scroll_response)
                                .unwrap_or_else(|| scroll_response.rect());
                            let offset = jump_scroll_offset(
                                ui.scroll_offset(&scroll_response),
                                rect.y,
                                viewport.y,
                                viewport.h,
                            );
                            ui.set_scroll_offset(&scroll_response, offset);
                            self.highlighted_message = Some((
                                target.clone(),
                                std::time::Instant::now() + JUMP_HIGHLIGHT_DURATION,
                            ));
                            self.pending_jump_message_id = None;
                            self.pending_jump_loading = false;
                            if let Some(waker) = self.waker.clone() {
                                std::thread::spawn(move || {
                                    std::thread::sleep(
                                        JUMP_HIGHLIGHT_DURATION + std::time::Duration::from_millis(100),
                                    );
                                    waker.wake();
                                });
                            }
                        }
                    }
                    JumpResolution::LoadOlder => {
                        if !self.loading_older_messages
                            && let Some(before_id) =
                                self.chat_messages.first().map(|message| message.id.clone())
                        {
                            self.loading_older_messages = true;
                            self.pending_jump_loading = true;
                            self.send_cmd(ClientCommand::FetchOlderMessages {
                                project_id: project_id.clone(),
                                before_id,
                            });
                        }
                    }
                    JumpResolution::Missing => {
                        self.pending_jump_message_id = None;
                        self.pending_jump_loading = false;
                        self.set_status("原消息已被删除或超出当前已加载范围");
                    }
                }
            }
            if self
                .highlighted_message
                .as_ref()
                .is_some_and(|(_, until)| *until <= std::time::Instant::now())
            {
                self.highlighted_message = None;
            }

            // Smart scroll: stick_to_end keeps the viewport pinned only while the user is at
            // the bottom. When they scrolled up, new arrivals raise a floating jump button.
            let at_end = ui.is_scrolled_to_end(&scroll_response);
            let latest_tail = messages.last().map(|message| message.id.clone());
            if latest_tail != self.chat_tail_id {
                if self.chat_tail_id.is_some() && !at_end {
                    self.chat_has_new_below = true;
                    let previous_index = self.chat_tail_id.as_deref().and_then(|tail| {
                        messages.iter().position(|message| message.id == tail)
                    });
                    let added = match previous_index {
                        Some(index) => messages.len().saturating_sub(index + 1),
                        None => 1,
                    };
                    self.chat_new_below_count += added.max(1);
                }
                self.chat_tail_id = latest_tail;
            }
            if at_end {
                self.chat_has_new_below = false;
                self.chat_new_below_count = 0;
            }
            self.chat_scrolled_away = !at_end;
            if back_to_latest_visible(at_end, !messages.is_empty()) {
                let rect = scroll_response.rect();
                let label = back_to_latest_label(self.chat_new_below_count);
                let width = 40.0 + label.chars().count() as f32 * 13.0;
                let x = (rect.x + rect.w - width - 24.0).max(rect.x + 8.0);
                let y = (rect.bottom() - 44.0).max(rect.y + 8.0);
                let mut scroll_now = false;
                ui.overlay(Place::At(x, y)).children(|ui| {
                    if ui.button(label).primary().small().clicked() {
                        scroll_now = true;
                    }
                });
                if scroll_now {
                    ui.scroll_to_end(&scroll_response);
                    self.chat_has_new_below = false;
                    self.chat_new_below_count = 0;
                    self.chat_scrolled_away = false;
                }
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
                                            ui.text(sanitize_user_feedback(error))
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
                                .button("📎 上传文件")
                                .outline()
                                .small()
                                .tooltip("上传本地文件到当前群聊")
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
                                .placeholder("输入消息… 输入 @ 提及成员或 Agent，输入 # 添加话题")
                                .multiline(1)
                                .max_rows(5)
                                .w_fill()
                                .response();
                            if std::mem::take(&mut self.pending_focus_chat_input) {
                                ui.focus(&textarea);
                            }
                            if std::mem::take(&mut self.pending_chat_cursor_end) {
                                let end = self.message_input.len();
                                ui.select_text(&textarea, end..end);
                            }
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
                                    MentionCandidateKind::PersonalBot => "个人 Bot",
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
                                    let candidate_bitmap = candidate
                                        .avatar_url
                                        .as_deref()
                                        .and_then(|url| self.avatar_cache.get(url))
                                        .and_then(|bitmap| bitmap.as_ref());
                                    show_avatar(
                                        ui,
                                        candidate.label.clone(),
                                        22.0,
                                        candidate_bitmap,
                                        false,
                                    );
                                    if matches!(
                                        candidate.kind,
                                        MentionCandidateKind::AgentSeat
                                            | MentionCandidateKind::PersonalBot
                                    ) {
                                        ui.text("●")
                                            .text_size(10.0)
                                            .text_color(if candidate.online {
                                                theme.success
                                            } else {
                                                theme.muted_foreground
                                            });
                                    }
                                    ui.text(&candidate.label).text_sm();
                                    if candidate.kind == MentionCandidateKind::PersonalBot {
                                        if candidate.uses_account_identity {
                                            ui.badge("AI").primary();
                                        } else {
                                            ui.badge("个人 Bot").primary();
                                        }
                                    }
                                    if candidate.kind == MentionCandidateKind::PersonalBot
                                        && !candidate.handle.trim().is_empty()
                                        && candidate.handle.trim() != candidate.label.trim()
                                    {
                                        ui.text(format!("@{}", candidate.handle.trim()))
                                            .text_sm()
                                            .muted();
                                    }
                                    if matches!(
                                        candidate.kind,
                                        MentionCandidateKind::AgentSeat
                                            | MentionCandidateKind::PersonalBot
                                    ) {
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

            if topic_open {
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
                        ui.text("选择话题").text_sm().muted();
                        if topic_candidates.is_empty() && topic_create_candidate.is_none() {
                            ui.text("暂无话题，输入名称后按回车创建")
                                .text_sm()
                                .muted();
                        }
                        for (index, topic) in topic_candidates.iter().enumerate() {
                            let selected = index == topic_highlight;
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
                                    ui.text(format!("#{topic}")).text_sm();
                                    ui.spacer();
                                    ui.text("话题").text_sm().muted();
                                });
                            if row_response.clicked() {
                                topic_pick = Some(topic.clone());
                            }
                        }
                        if let Some(create) = &topic_create_candidate {
                            let index = topic_candidates.len();
                            let selected = index == topic_highlight;
                            let label = format!("按回车直接创建新话题 #{create}");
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
                                    ui.text(label).text_sm().text_color(theme.accent);
                                });
                            if row_response.clicked() {
                                topic_pick = Some(create.clone());
                            }
                        }
                    });
            }
        });

        if let Some(message) = floating_quote.take() {
            quote_target = Some(message);
        }
        if let Some(text) = floating_copy.take() {
            copy_raw_text = Some(text);
        }
        if let Some(target) = jump_to_quoted.take() {
            self.pending_jump_message_id = Some(target);
            self.pending_jump_loading = false;
        }
        if let Some(message) = quote_target {
            self.reply_to_message = Some(message);
            self.focus_chat_input_at_end();
        }
        if clear_reply {
            self.reply_to_message = None;
        }
        if let Some(text) = copy_raw_text {
            match copy_text_to_clipboard(&text) {
                Ok(()) => self.set_status("已复制消息原文"),
                Err(error) => self.set_status(format!("复制失败：{error}")),
            }
        }
        if let Some(url) = open_url_request {
            if let Err(error) = open::that_detached(&url) {
                self.set_status(format!("打开链接失败：{error}"));
            }
        }
        if let Some(attachment) = save_attachment_request {
            self.save_chat_attachment(&attachment);
        }
        if dismiss_send_error {
            self.send_error = None;
        }
        if let Some(local_id) = remove_attachment {
            self.remove_pending_attachment(local_id);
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
        if let Some(query) = topic_fetch_request {
            self.send_cmd(ClientCommand::FetchProjectTopics {
                project_id: project_id.clone(),
                query,
                limit: 30,
            });
        }
        if topic_filter_toggle {
            self.topic_filter_open = !self.topic_filter_open;
            if self.topic_filter_open {
                self.send_cmd(ClientCommand::FetchProjectTopics {
                    project_id: project_id.clone(),
                    query: String::new(),
                    limit: 30,
                });
            }
        }
        if let Some(topic) = topic_filter_select {
            self.topic_filter_open = false;
            self.activate_topic_filter(topic);
        }
        if clear_topic_filter {
            self.clear_topic_filter();
        }
        if let Some(topic) = topic_pick {
            self.apply_topic_completion_action(&topic);
        }
        if close_topic_popover {
            self.topic_dismissed_text = Some(self.message_input.clone());
            self.topic_highlight = 0;
        }
        if topic_highlight_delta != 0 && topic_open && topic_total > 0 {
            let len = topic_total as i32;
            let next = (topic_highlight as i32 + topic_highlight_delta).rem_euclid(len);
            self.topic_highlight = next as usize;
        } else if topic_open {
            self.topic_highlight = topic_highlight;
        }
        if active_topic_query(&self.message_input).is_none() {
            self.topic_dismissed_text = None;
            self.topic_highlight = 0;
        }
        if let Some(task_id) = open_bot_task_id {
            self.open_bot_task_from_reaction(task_id);
        }
        if let Some(topic) = topic_filter_click {
            self.activate_topic_filter(topic);
        }
        if let Some((media_project_id, attachment)) = open_media_request {
            self.request_media_open(&media_project_id, &attachment);
        }
        if let Some(attachment) = open_chat_attachment_request {
            self.handle_chat_attachment_open(ui, &project_id, &attachment);
        }
        if let Some((attachment_id, filename)) = open_image_request
            && let Some(bitmap) = self.attachment_bitmaps.get(&attachment_id).cloned()
        {
            self.lightbox_preview.reset_fit();
            self.lightbox_image = Some(LightboxImage {
                attachment_id,
                filename,
                bitmap: Some(bitmap),
            });
        }
        if open_docs_requested {
            ui.open_window(Window::named("project-docs"), self.docs_window_options());
            self.ensure_docs_loaded();
        }
        for (attachment_id, url) in retry_attachment_fetches {
            self.retry_attachment_fetch(&project_id, &attachment_id, &url);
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
        if toggle_task_drawer {
            self.ai_task_drawer_open = !self.ai_task_drawer_open;
        }
        if jump_mention_requested {
            if let Some(target_id) = jump_target_id {
                self.active_unread_mention_ids
                    .retain(|id| id != &target_id);
            } else {
                self.active_unread_mention_ids.clear();
            }
        }
        if let Some(task_id) = cancel_task {
            self.clear_active_task(Some(&task_id));
            self.set_status("已取消 AI 助手任务");
            self.send_cmd(ClientCommand::CancelTask {
                project_id,
                task_id,
            });
        }
        if send_requested && !self.sending_message {
            self.send_chat_message();
        }
    }

    fn decisions_messages_body_ui(&mut self, ui: &mut Ui<'_>) {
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
        let dark_mode = self.dark;
        let markdown_blocks: Vec<Option<Arc<ChatMarkdown>>> = messages
            .iter()
            .map(|message| {
                if message.content.trim().is_empty() {
                    None
                } else {
                    Some(self.chat_markdown_cache.get_or_parse(
                        &message.id,
                        &message.content,
                        dark_mode,
                    ))
                }
            })
            .collect();
        let self_mention_names = self_mention_names(&self.me);
        let mut quote_target: Option<ChatMessage> = None;
        let mut fetch_requests: Vec<(String, String)> = Vec::new();
        let mut open_media_request: Option<(String, ChatAttachment)> = None;
        let mut open_chat_attachment_request: Option<ChatAttachment> = None;
        let mut open_image_request: Option<(String, String)> = None;
        let mut open_docs_requested = false;
        let mut retry_attachment_fetches: Vec<(String, String)> = Vec::new();
        let mut copy_raw_text: Option<String> = None;
        let mut open_url_request: Option<String> = None;
        let mut save_attachment_request: Option<ChatAttachment> = None;
        let mut open_bot_task_id: Option<String> = None;
        let mut topic_filter_click: Option<String> = None;

        let _ = &mut filter;
        ui.column().w_fill().h_fill().gap(8).children(|ui| {
            ui.scroll().w_fill().h_fill().gap(8).children(|ui| {
                if messages.is_empty() {
                    ui.column()
                        .w_fill()
                        .items_center()
                        .justify_center()
                        .py(48)
                        .gap(10)
                        .children(|ui| {
                            ui.text("暂无符合条件的群内记录").font_semibold();
                            ui.text("可切换「查看全部」或点击「刷新」同步最新消息。")
                                .text_sm()
                                .muted();
                            ui.row().items_center().gap(8).children(|ui| {
                                if ui.button("查看全部").primary().small().clicked() {
                                    self.bot_tasks_filter = BotTaskFilter::All;
                                }
                                if ui
                                    .button("刷新")
                                    .outline()
                                    .small()
                                    .icon(IconName::Refresh)
                                    .clicked()
                                {
                                    refresh = true;
                                }
                            });
                        });
                }
                for (index, message) in messages.iter().enumerate() {
                    let card = message_card(
                        ui,
                        message,
                        &self.attachment_bitmaps,
                        &self.attachment_bitmap_errors,
                        &self.attachment_open_errors,
                        &self.media_downloading,
                        markdown_blocks[index].as_deref(),
                        &self_mention_names,
                    );
                    if card.quote_requested {
                        quote_target = Some(message.clone());
                    }
                    if let Some(content) = card.copy_raw {
                        copy_raw_text = Some(content);
                    }
                    if let Some(url) = card.open_url {
                        open_url_request = Some(url);
                    }
                    if let Some(attachment) = card.save_attachment {
                        save_attachment_request = Some(attachment);
                    }
                    fetch_requests.extend(card.attachment_fetches);
                    if let Some(attachment) = card.open_media {
                        open_media_request = Some((message.project_id.clone(), attachment));
                    }
                    if let Some(attachment) = card.open_chat_attachment {
                        open_chat_attachment_request = Some(attachment);
                    }
                    if let Some(image) = card.open_image {
                        open_image_request = Some(image);
                    }
                    retry_attachment_fetches.extend(card.retry_attachment_fetches);
                    if card.open_docs {
                        open_docs_requested = true;
                    }
                    if let Some(task_id) = card.open_bot_task {
                        open_bot_task_id = Some(task_id);
                    }
                    if let Some(topic) = card.topic_click {
                        topic_filter_click = Some(topic);
                    }
                }
            });
        });

        if let Some(message) = quote_target {
            self.reply_to_message = Some(message);
            self.active_tab = WorkspaceTab::Chat;
            self.focus_chat_input_at_end();
        }
        if let Some(text) = copy_raw_text {
            match copy_text_to_clipboard(&text) {
                Ok(()) => self.set_status("已复制消息原文"),
                Err(error) => self.set_status(format!("复制失败：{error}")),
            }
        }
        if let Some(url) = open_url_request {
            if let Err(error) = open::that_detached(&url) {
                self.set_status(format!("打开链接失败：{error}"));
            }
        }
        if let Some(attachment) = save_attachment_request {
            self.save_chat_attachment(&attachment);
        }
        for (attachment_id, url) in fetch_requests {
            self.request_attachment_fetch(&project_id, &attachment_id, &url);
        }
        if let Some((media_project_id, attachment)) = open_media_request {
            self.request_media_open(&media_project_id, &attachment);
        }
        if let Some(attachment) = open_chat_attachment_request {
            self.handle_chat_attachment_open(ui, &project_id, &attachment);
        }
        if let Some((attachment_id, filename)) = open_image_request
            && let Some(bitmap) = self.attachment_bitmaps.get(&attachment_id).cloned()
        {
            self.lightbox_preview.reset_fit();
            self.lightbox_image = Some(LightboxImage {
                attachment_id,
                filename,
                bitmap: Some(bitmap),
            });
        }
        if open_docs_requested {
            ui.open_window(Window::named("project-docs"), self.docs_window_options());
            self.ensure_docs_loaded();
        }
        for (attachment_id, url) in retry_attachment_fetches {
            self.retry_attachment_fetch(&project_id, &attachment_id, &url);
        }
        if filter != self.decision_filter {
            self.decision_filter = filter;
            self.refresh_messages(filter.query());
        } else if refresh {
            self.refresh_messages(self.decision_filter.query());
        }
        if let Some(task_id) = open_bot_task_id {
            self.open_bot_task_from_reaction(task_id);
        }
        if let Some(topic) = topic_filter_click {
            self.active_tab = WorkspaceTab::Chat;
            self.activate_topic_filter(topic);
        }
    }

    // -----------------------------------------------------------------------
    // Image lightbox overlay
    // -----------------------------------------------------------------------

    fn chat_image_gallery(&self) -> Vec<ChatImageGalleryEntry> {
        let fallback = self.selected_project.clone().unwrap_or_default();
        collect_chat_image_gallery(&self.chat_messages, &fallback)
    }

    fn switch_lightbox_image(&mut self, delta: isize) {
        let Some(current) = self.lightbox_image.as_ref() else {
            return;
        };
        let current_id = current.attachment_id.clone();
        let gallery = self.chat_image_gallery();
        if gallery.is_empty() {
            return;
        }
        let current_index = gallery
            .iter()
            .position(|entry| entry.attachment_id == current_id)
            .unwrap_or(0);
        let next_index = preview::step_gallery_index(current_index, gallery.len(), delta);
        let entry = gallery[next_index].clone();
        let bitmap = self.attachment_bitmaps.get(&entry.attachment_id).cloned();
        if bitmap.is_none() && !entry.url.trim().is_empty() {
            self.attachment_bitmap_errors.remove(&entry.attachment_id);
            self.request_attachment_fetch(&entry.project_id, &entry.attachment_id, &entry.url);
        }
        self.lightbox_image = Some(LightboxImage {
            attachment_id: entry.attachment_id,
            filename: entry.filename,
            bitmap,
        });
        self.lightbox_preview.reset_fit();
    }

    fn image_lightbox_ui(&mut self, ui: &mut Ui<'_>) {
        let Some(lightbox) = self.lightbox_image.clone() else {
            return;
        };
        let gallery = self.chat_image_gallery();
        let gallery_total = gallery.len().max(1);
        let current_index = gallery
            .iter()
            .position(|entry| entry.attachment_id == lightbox.attachment_id)
            .unwrap_or(0);
        let live_bitmap = self
            .attachment_bitmaps
            .get(&lightbox.attachment_id)
            .cloned()
            .or_else(|| lightbox.bitmap.clone());
        let load_error = self
            .attachment_bitmap_errors
            .get(&lightbox.attachment_id)
            .cloned();
        let cached_path = self
            .cached_attachment_paths
            .get(&lightbox.attachment_id)
            .cloned();
        ui.open_dialog("image-lightbox");
        let mut close = false;
        let mut open_system = false;
        let mut save_as = false;
        let mut nav_delta: Option<isize> = None;
        let mut preview_state = self.lightbox_preview.clone();
        let window_size = ui.window_size();
        let light_text = cpui::Color::hex(0xf4f4f5);
        let muted_text = cpui::Color::hex(0xa1a1aa);
        ui.dialog("image-lightbox")
            .title(format!("图片预览 · {}", lightbox.filename))
            .children(|ui| {
                let avail_w = (window_size.0 - 220.0).clamp(220.0, 980.0);
                let viewport_h = (window_size.1 - 280.0).clamp(200.0, 620.0);
                ui.column()
                    .w_fill()
                    .p(12)
                    .gap(8)
                    .bg(cpui::Color {
                        r: 0.07,
                        g: 0.08,
                        b: 0.10,
                        a: 0.96,
                    })
                    .rounded_lg()
                    .text_color(light_text)
                    .children(|ui| {
                        let placeholder = if let Some(error) = load_error.as_deref() {
                            sanitize_user_feedback(error)
                        } else {
                            "图片加载中…".to_string()
                        };
                        let actions = render_image_viewer(
                            ui,
                            live_bitmap.as_ref(),
                            &lightbox.filename,
                            &mut preview_state,
                            avail_w,
                            viewport_h,
                            current_index,
                            gallery_total,
                            true,
                            &placeholder,
                        );
                        if actions.prev {
                            nav_delta = Some(-1);
                        }
                        if actions.next {
                            nav_delta = Some(1);
                        }
                        ui.row()
                            .w_fill()
                            .items_center()
                            .justify_center()
                            .children(|ui| {
                                ui.text(&lightbox.filename)
                                    .text_sm()
                                    .text_color(muted_text);
                            });
                        ui.row()
                            .w_fill()
                            .items_center()
                            .justify_end()
                            .gap(8)
                            .children(|ui| {
                                if cached_path.is_some()
                                    && dark_pill_button(ui, "系统打开", false)
                                {
                                    open_system = true;
                                }
                                if live_bitmap.is_some()
                                    && dark_pill_button(ui, "另存为", false)
                                {
                                    save_as = true;
                                }
                                if dark_pill_button(ui, "关闭", false) {
                                    close = true;
                                }
                            });
                    });
            });
        if ui.dialog_dismissed("image-lightbox") {
            close = true;
        }
        if ui.take_key(Key::Escape) {
            close = true;
        }
        if !close {
            let left = ui.key_pressed(Key::Left);
            let right = ui.key_pressed(Key::Right);
            if left {
                nav_delta = Some(-1);
            }
            if right {
                nav_delta = Some(1);
            }
        }
        self.lightbox_preview = preview_state;
        if open_system
            && let Some(path) = &cached_path
        {
            match native_io::open_with_system(path) {
                Ok(()) => {
                    self.set_status(format!(
                        "已用系统默认应用打开：{}",
                        lightbox.filename
                    ));
                }
                Err(error) => {
                    self.set_status(format!("打开图片失败：{error}"));
                }
            }
        }
        if save_as
            && let Some(bitmap) = live_bitmap.as_ref()
        {
            let (bw, bh) = bitmap.size();
            if let Some(path) = cached_path.clone() {
                let filename = lightbox.filename.clone();
                self.launch_native_io(move |tx| {
                    native_io::spawn_copy_file_as(path, filename, tx);
                });
            } else {
                let filename = lightbox.filename.clone();
                let rgba = bitmap.rgba().to_vec();
                self.launch_native_io(move |tx| {
                    native_io::spawn_save_png_as(filename, bw, bh, rgba, tx);
                });
            }
        }
        if close {
            self.lightbox_image = None;
            self.lightbox_preview.reset_fit();
            ui.close_dialog("image-lightbox");
        } else if let Some(delta) = nav_delta {
            self.switch_lightbox_image(delta);
        }
    }

    // -----------------------------------------------------------------------
    // Independent 「项目文档」 window
    // -----------------------------------------------------------------------

    /// Folder that manual uploads go into: the selected folder, otherwise the folder that
    /// holds the open document, otherwise the project root (`None`).
    fn docs_upload_target_folder(&self) -> Option<String> {
        if let Some(folder) = self
            .docs_selected_folder
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            return Some(folder.to_string());
        }
        let current = self.docs_current.as_ref()?;
        let folder_ids: HashSet<String> =
            self.doc_folders.iter().map(|folder| folder.id.clone()).collect();
        doc_parent_folder_id(current, &folder_ids).map(str::to_string)
    }

    fn start_project_doc_upload(
        &mut self,
        project_id: String,
        folder_id: Option<String>,
        paths: Vec<PathBuf>,
    ) {
        if paths.is_empty() {
            return;
        }
        if self.docs_uploading {
            self.docs_status = Some("上一批文件仍在上传，请稍候再试".into());
            return;
        }
        if self.client.is_none() {
            self.docs_status = Some("尚未连接服务器，无法上传文件".into());
            return;
        }
        let target_label = folder_id
            .as_ref()
            .and_then(|id| self.doc_folders.iter().find(|folder| &folder.id == id))
            .map(|folder| folder.name.trim().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "项目根目录".to_string());
        self.docs_uploading = true;
        self.docs_upload_failures.clear();
        self.docs_select_after_upload = None;
        self.docs_status_after_upload = None;
        self.docs_status = Some(format!(
            "正在上传 {} 项到「{target_label}」…",
            paths.len()
        ));
        self.send_cmd(ClientCommand::UploadProjectDocFiles {
            project_id,
            folder_id,
            paths,
        });
    }

    fn find_doc_by_id(&self, doc_id: &str) -> Option<ProjectDocument> {
        self.doc_documents
            .iter()
            .find(|doc| doc.id == doc_id)
            .cloned()
            .or_else(|| {
                self.docs_current
                    .as_ref()
                    .filter(|doc| doc.id == doc_id)
                    .cloned()
            })
            .or_else(|| {
                self.extra_doc_windows
                    .values()
                    .find(|state| state.doc_id == doc_id)
                    .map(|state| state.document.clone())
            })
    }

    fn open_extra_doc_window(&mut self, ui: &mut Ui<'_>, doc_id: &str) {
        let Some(doc) = self.find_doc_by_id(doc_id) else {
            self.docs_status = Some("未找到要打开的文档".into());
            return;
        };
        let window_name = format!("project-doc-{}", doc.id);
        let window = Window::named(window_name.clone());
        let options = Options::new(format!("GTeam · {}", doc_title(&doc)))
            .size(900.0, 680.0)
            .icon(self.logo.clone());
        if !self.extra_doc_windows.contains_key(&window_name) {
            self.extra_doc_windows
                .insert(window_name.clone(), ExtraDocWindowState::new(doc.clone()));
            self.send_cmd(ClientCommand::FetchDocumentContent { document: doc });
        }
        ui.open_window(window, options);
    }

    fn navigate_extra_doc_window(&mut self, window_name: &str, doc_id: &str) {
        let Some(doc) = self.find_doc_by_id(doc_id) else {
            if let Some(state) = self.extra_doc_windows.get_mut(window_name) {
                state.loading = false;
                state.error = Some("未找到对应文档".into());
            }
            return;
        };
        if let Some(state) = self.extra_doc_windows.get_mut(window_name) {
            *state = ExtraDocWindowState::new(doc.clone());
        }
        self.send_cmd(ClientCommand::FetchDocumentContent { document: doc });
    }

    fn handle_doc_link_click(
        &mut self,
        ui: &mut Ui<'_>,
        click: DocLinkClick,
        current_doc: Option<ProjectDocument>,
        window_name: Option<String>,
    ) {
        let resolved = resolve_doc_link(
            &click.target,
            current_doc.as_ref(),
            &self.doc_documents,
            &self.doc_folders,
        );
        match resolved {
            DocLinkTarget::External(url) => {
                if let Err(error) = open::that_detached(&url) {
                    let message =
                        sanitize_user_feedback(&format!("打开链接失败：{error}"));
                    if let Some(name) = window_name {
                        if let Some(state) = self.extra_doc_windows.get_mut(&name) {
                            state.status = Some(message);
                        }
                    } else {
                        self.docs_status = Some(message);
                    }
                }
            }
            DocLinkTarget::ProjectDoc(doc_id) => {
                if click.new_window {
                    self.open_extra_doc_window(ui, &doc_id);
                } else if let Some(name) = window_name {
                    self.navigate_extra_doc_window(&name, &doc_id);
                } else if let Some(doc) = self.find_doc_by_id(&doc_id) {
                    self.select_document(doc);
                }
            }
            DocLinkTarget::Unresolved(target) => {
                let message =
                    sanitize_user_feedback(&format!("未找到文档链接目标：{target}"));
                if let Some(name) = window_name {
                    if let Some(state) = self.extra_doc_windows.get_mut(&name) {
                        state.status = Some(message);
                    }
                } else {
                    self.docs_status = Some(message);
                }
            }
        }
    }

    fn extra_doc_window_ui(&mut self, ui: &mut Ui<'_>, window_name: &str) {
        let Some(mut state) = self.extra_doc_windows.remove(window_name) else {
            return;
        };
        let theme = ui.theme();
        ui.set_title(format!("GTeam · {}", doc_title(&state.document)));
        let mut link_clicks: Vec<DocLinkClick> = Vec::new();
        let mut retry = false;
        let mut close = false;
        let mut image_preview = state.image_preview.clone();
        let mut image_gallery_delta: Option<isize> = None;
        let image_gallery = if state.preview_kind == PreviewKind::Image {
            collect_doc_image_gallery(&self.doc_documents, &state.document)
        } else {
            Vec::new()
        };
        let image_gallery_index = image_gallery
            .iter()
            .position(|doc| doc.id == state.document.id)
            .unwrap_or(0);
        let image_gallery_total = image_gallery.len().max(1);
        let document_name = document_display_name(&state.document);
        let office_zoom = state.office_zoom;
        let sheet_index = state.sheet_index;
        let pdf_page = state.pdf_page;
        let mut open_system = false;
        let mut office_action: Option<OfficeViewAction> = None;
        let parsed_markdown = if state.preview_kind == PreviewKind::Markdown {
            Some(winc_preview::markdown::parse(&state.content_text))
        } else {
            None
        };
        let media_kind = state
            .media_kind
            .or_else(|| document_media_kind(&state.document));
        let window_size = ui.window_size();
        let right_width = (window_size.0 - 48.0).max(220.0);

        if state.preview_kind == PreviewKind::Image {
            let left = ui.key_pressed(Key::Left);
            let right = ui.key_pressed(Key::Right);
            if left || right {
                image_gallery_delta = Some(if right { 1 } else { -1 });
            }
        }

        ui.column().w_fill().h_fill().children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .gap(8)
                .px(12)
                .py(8)
                .bg(theme.surface)
                .border(1, theme.border)
                .children(|ui| {
                    ui.text(doc_title(&state.document))
                        .font_semibold()
                        .truncate();
                    if state.document.kind.as_deref() == Some("file") {
                        ui.badge("文件").primary();
                    } else {
                        ui.badge("文档");
                    }
                    match state.preview_kind {
                        PreviewKind::Markdown => {
                            ui.badge("Markdown").success();
                        }
                        PreviewKind::Code => {
                            ui.badge("代码").primary();
                        }
                        PreviewKind::Image => {
                            ui.badge("图片").success();
                        }
                        PreviewKind::Office => {
                            ui.badge(office_preview_label(state.office.as_ref())).primary();
                        }
                        PreviewKind::Media => {
                            ui.badge("音视频").primary();
                        }
                        PreviewKind::Binary => {
                            ui.badge("二进制");
                        }
                    }
                    ui.spacer();
                    if ui
                        .button("关闭")
                        .ghost()
                        .small()
                        .icon(IconName::Close)
                        .clicked()
                    {
                        close = true;
                    }
                });
            if let Some(status) = state.status.as_deref().map(sanitize_user_feedback) {
                ui.row().w_fill().px(12).py(4).children(|ui| {
                    ui.text(status).text_sm().muted();
                });
            }
            ui.column()
                .w_fill()
                .h_fill()
                .p(12)
                .gap(8)
                .children(|ui| {
                    if state.loading {
                        ui.text("正在加载文档内容…").muted();
                        return;
                    }
                    if let Some(error) = state.error.as_deref().map(sanitize_user_feedback) {
                        ui.column()
                            .w_fill()
                            .max_w(560.0)
                            .p(16)
                            .gap(8)
                            .bg(theme.surface)
                            .border(1, theme.danger.alpha(0.5))
                            .rounded_md()
                            .children(|ui| {
                                ui.text("文档内容加载失败")
                                    .font_semibold()
                                    .text_color(theme.danger);
                                ui.text(error).text_sm().selectable();
                                if ui
                                    .button("重试")
                                    .primary()
                                    .small()
                                    .icon(IconName::Refresh)
                                    .clicked()
                                {
                                    retry = true;
                                }
                            });
                        return;
                    }
                    match state.preview_kind {
                        PreviewKind::Markdown => {
                            if let Some(parsed) = parsed_markdown.as_ref() {
                                ui.scroll().w_fill().h_fill().children(|ui| {
                                    ui.column().w_fill().gap(6).children(|ui| {
                                        render_selectable_markdown(
                                            ui,
                                            &parsed.blocks,
                                            &mut link_clicks,
                                        );
                                    });
                                });
                            } else {
                                ui.text("暂无内容").muted();
                            }
                        }
                        PreviewKind::Code => {
                            render_code_preview(
                                ui,
                                &document_name,
                                &state.content_text,
                                theme.is_dark(),
                            );
                        }
                        PreviewKind::Image => {
                            let actions = render_image_viewer(
                                ui,
                                state.bitmap.as_ref(),
                                &document_name,
                                &mut image_preview,
                                (right_width - 24.0).max(160.0),
                                (window_size.1 - 240.0).max(160.0),
                                image_gallery_index,
                                image_gallery_total,
                                false,
                                "图片尚未加载完成。",
                            );
                            if actions.prev {
                                image_gallery_delta = Some(-1);
                            }
                            if actions.next {
                                image_gallery_delta = Some(1);
                            }
                        }
                        PreviewKind::Office => {
                            if let Some(preview) = state.office.as_ref() {
                                if let OfficePreview::SvgRaster {
                                    width,
                                    height,
                                    rgba,
                                    ..
                                } = preview
                                {
                                    if let Some(bitmap) = cpui::Bitmap::from_rgba(
                                        *width,
                                        *height,
                                        rgba.clone(),
                                    ) {
                                        let _ = render_image_viewer(
                                            ui,
                                            Some(&bitmap),
                                            "SVG 图片",
                                            &mut image_preview,
                                            (right_width - 24.0).max(160.0),
                                            (window_size.1 - 240.0).max(160.0),
                                            0,
                                            1,
                                            false,
                                            "SVG 渲染中…",
                                        );
                                    } else {
                                        ui.text("SVG 渲染结果无效，可用系统浏览器打开。")
                                            .muted();
                                    }
                                } else if let Some(action) = render_office_preview(
                                    ui,
                                    preview,
                                    state.office_markdown.as_ref().map(|(_, parsed)| parsed),
                                    sheet_index,
                                    pdf_page,
                                    state.pdf_bitmap.as_ref(),
                                    state.pdf_notice.as_deref(),
                                    office_zoom,
                                    &mut link_clicks,
                                ) {
                                    office_action = Some(action);
                                }
                            } else {
                                ui.text("正在解析文档…").muted();
                            }
                        }
                        PreviewKind::Media => {
                            let filename = document_display_name(&state.document);
                            let kind_label = match media_kind {
                                Some(MediaKind::Video) => "视频",
                                Some(MediaKind::Audio) => "音频",
                                Some(MediaKind::Image) => "图片",
                                None => "媒体",
                            };
                            ui.column()
                                .w_fill()
                                .max_w(520.0)
                                .p(16)
                                .gap(10)
                                .bg(theme.surface)
                                .border(1, theme.border)
                                .rounded_lg()
                                .children(|ui| {
                                    ui.row().w_fill().items_center().gap(8).children(|ui| {
                                        ui.badge(kind_label).primary();
                                        ui.text(&filename).font_semibold().truncate();
                                    });
                                    if ui
                                        .button("系统播放器打开")
                                        .primary()
                                        .small()
                                        .icon(IconName::ExternalLink)
                                        .clicked()
                                    {
                                        open_system = true;
                                    }
                                });
                        }
                        PreviewKind::Binary => {
                            let filename = document_display_name(&state.document);
                            ui.column()
                                .w_fill()
                                .max_w(560.0)
                                .p(16)
                                .gap(10)
                                .bg(theme.surface)
                                .border(1, theme.border)
                                .rounded_lg()
                                .children(|ui| {
                                    ui.text(format!("文件：{filename}"))
                                        .text_sm()
                                        .selectable();
                                    ui.text(
                                        "该文件为二进制格式，暂不支持内置预览，可用系统默认应用打开。",
                                    )
                                    .text_sm()
                                    .muted();
                                    if ui
                                        .button("系统程序打开")
                                        .primary()
                                        .small()
                                        .icon(IconName::ExternalLink)
                                        .clicked()
                                    {
                                        open_system = true;
                                    }
                                });
                        }
                    }
                });
        });

        state.image_preview = image_preview;
        state.office_zoom = office_zoom.clamp(0.5, 3.0);
        state.sheet_index = sheet_index;
        state.pdf_page = pdf_page;
        if let Some(action) = office_action {
            match action {
                OfficeViewAction::PrevPage => {
                    if state.pdf_page > 0 {
                        state.pdf_page -= 1;
                        refresh_extra_pdf_page(&mut state);
                    }
                }
                OfficeViewAction::NextPage => {
                    let page_count = match &state.office {
                        Some(OfficePreview::Pdf { page_count, .. }) => *page_count,
                        _ => 0,
                    };
                    if state.pdf_page + 1 < page_count {
                        state.pdf_page += 1;
                        refresh_extra_pdf_page(&mut state);
                    }
                }
                OfficeViewAction::SelectSheet(index) => {
                    state.sheet_index = index;
                }
                OfficeViewAction::OpenSystem => {
                    open_system = true;
                }
            }
        }
        if open_system {
            let filename = document_display_name(&state.document);
            state.status = Some(match office_preview::open_bytes_with_system_app(
                &filename,
                &state.content_bytes,
            ) {
                Ok(_) => sanitize_user_feedback(&format!("已用系统默认应用打开：{filename}")),
                Err(error) => sanitize_user_feedback(&format!("打开文件失败：{error}")),
            });
        }
        let doc_id = state.doc_id.clone();
        let current_extra_doc = state.document.clone();
        self.extra_doc_windows
            .insert(window_name.to_string(), state);
        if close {
            ui.close_window();
            return;
        }
        if let Some(delta) = image_gallery_delta
            && let Some(target) =
                step_doc_image_gallery(&self.doc_documents, &current_extra_doc, delta)
        {
            self.navigate_extra_doc_window(window_name, &target.id);
        }
        if retry {
            if let Some(doc) = self.find_doc_by_id(&doc_id) {
                if let Some(state) = self.extra_doc_windows.get_mut(window_name) {
                    state.loading = true;
                    state.error = None;
                }
                self.send_cmd(ClientCommand::FetchDocumentContent { document: doc });
            }
        }
        for click in link_clicks {
            let current_doc = self
                .extra_doc_windows
                .get(window_name)
                .map(|state| state.document.clone());
            self.handle_doc_link_click(
                ui,
                click,
                current_doc,
                Some(window_name.to_string()),
            );
        }
    }

    fn chat_attachment_preview_window_ui(&mut self, ui: &mut Ui<'_>, key: &str) {
        let Some(mut state) = self.chat_attachment_preview_windows.remove(key) else {
            return;
        };
        let theme = ui.theme();
        ui.set_title(format!("GTeam · {}", state.filename));
        let mut close = false;
        let mut open_system = false;
        let mut save_as = false;
        let mut link_clicks: Vec<DocLinkClick> = Vec::new();
        let mut image_preview = state.image_preview.clone();
        let office_zoom = state.office_zoom;
        let sheet_index = state.sheet_index;
        let pdf_page = state.pdf_page;
        let mut office_action: Option<OfficeViewAction> = None;
        let mut copy_all = false;
        let window_size = ui.window_size();
        let right_width = (window_size.0 - 48.0).max(220.0);
        let parsed_markdown = if state.preview_kind == PreviewKind::Markdown {
            Some(winc_preview::markdown::parse(&state.content_text))
        } else {
            None
        };

        ui.column().w_fill().h_fill().children(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .gap(8)
                .px(12)
                .py(8)
                .bg(theme.surface)
                .border(1, theme.border)
                .children(|ui| {
                    ui.text(&state.filename).font_semibold().truncate();
                    match state.preview_kind {
                        PreviewKind::Markdown => {
                            ui.badge("Markdown").success();
                        }
                        PreviewKind::Code => {
                            ui.badge("代码").primary();
                        }
                        PreviewKind::Image => {
                            ui.badge("图片").success();
                        }
                        PreviewKind::Office => {
                            ui.badge(office_preview_label(state.office.as_ref())).primary();
                        }
                        PreviewKind::Media => {
                            ui.badge("音视频").primary();
                        }
                        PreviewKind::Binary => {
                            ui.badge("文件");
                        }
                    }
                    ui.spacer();
                    if matches!(
                        state.preview_kind,
                        PreviewKind::Code | PreviewKind::Markdown | PreviewKind::Office
                    ) && ui
                        .button("复制全文")
                        .ghost()
                        .small()
                        .icon(IconName::Copy)
                        .clicked()
                    {
                        copy_all = true;
                    }
                    if ui
                        .button("用系统程序打开")
                        .outline()
                        .small()
                        .icon(IconName::ExternalLink)
                        .clicked()
                    {
                        open_system = true;
                    }
                    if ui
                        .button("另存为")
                        .outline()
                        .small()
                        .icon(IconName::Download)
                        .clicked()
                    {
                        save_as = true;
                    }
                    if ui
                        .button("关闭")
                        .ghost()
                        .small()
                        .icon(IconName::Close)
                        .clicked()
                    {
                        close = true;
                    }
                });
            if let Some(status) = state.status.as_deref().map(sanitize_user_feedback) {
                ui.row().w_fill().px(12).py(4).children(|ui| {
                    ui.text(status).text_sm().muted();
                });
            }
            ui.column()
                .w_fill()
                .h_fill()
                .p(12)
                .gap(8)
                .children(|ui| match state.preview_kind {
                    PreviewKind::Markdown => {
                        if let Some(parsed) = parsed_markdown.as_ref() {
                            ui.scroll().w_fill().h_fill().children(|ui| {
                                ui.column().w_fill().gap(6).children(|ui| {
                                    render_selectable_markdown(ui, &parsed.blocks, &mut link_clicks);
                                });
                            });
                        } else {
                            ui.text("暂无内容").muted();
                        }
                    }
                    PreviewKind::Code => {
                        render_code_preview(
                            ui,
                            &state.filename,
                            &state.content_text,
                            theme.is_dark(),
                        );
                    }
                    PreviewKind::Image => {
                        let _ = render_image_viewer(
                            ui,
                            state.bitmap.as_ref(),
                            &state.filename,
                            &mut image_preview,
                            (right_width - 24.0).max(160.0),
                            (window_size.1 - 240.0).max(160.0),
                            0,
                            1,
                            false,
                            "图片尚未加载完成。",
                        );
                    }
                    PreviewKind::Office => {
                        if let Some(OfficePreview::SvgRaster {
                            width,
                            height,
                            rgba,
                            ..
                        }) = state.office.as_ref()
                        {
                            if let Some(bitmap) =
                                cpui::Bitmap::from_rgba(*width, *height, rgba.clone())
                            {
                                let _ = render_image_viewer(
                                    ui,
                                    Some(&bitmap),
                                    "SVG 图片",
                                    &mut image_preview,
                                    (right_width - 24.0).max(160.0),
                                    (window_size.1 - 240.0).max(160.0),
                                    0,
                                    1,
                                    false,
                                    "SVG 渲染中…",
                                );
                            } else {
                                ui.text("SVG 渲染结果无效，可用系统程序打开。").muted();
                            }
                        } else if let Some(preview_state) = state.office.as_ref() {
                            if let Some(action) = render_office_preview(
                                ui,
                                preview_state,
                                state.office_markdown.as_ref(),
                                sheet_index,
                                pdf_page,
                                state.pdf_bitmap.as_ref(),
                                state.pdf_notice.as_deref(),
                                office_zoom,
                                &mut link_clicks,
                            ) {
                                office_action = Some(action);
                            }
                        } else {
                            ui.text("正在解析附件…").muted();
                        }
                    }
                    PreviewKind::Media => {
                        ui.column()
                            .w_fill()
                            .max_w(520.0)
                            .p(16)
                            .gap(10)
                            .bg(theme.surface)
                            .border(1, theme.border)
                            .rounded_lg()
                            .children(|ui| {
                                ui.row().w_fill().items_center().gap(8).children(|ui| {
                                    ui.badge("媒体").primary();
                                    ui.text(&state.filename).font_semibold().truncate();
                                });
                                if ui
                                    .button("用系统程序打开")
                                    .primary()
                                    .small()
                                    .icon(IconName::ExternalLink)
                                    .clicked()
                                {
                                    open_system = true;
                                }
                            });
                    }
                    PreviewKind::Binary => {
                        ui.column()
                            .w_fill()
                            .max_w(560.0)
                            .p(16)
                            .gap(10)
                            .bg(theme.surface)
                            .border(1, theme.border)
                            .rounded_lg()
                            .children(|ui| {
                                ui.text(format!("文件：{}", state.filename))
                                    .text_sm()
                                    .selectable();
                                ui.text("该文件暂不支持内置预览，可用系统程序打开或另存为。")
                                    .text_sm()
                                    .muted();
                                if ui
                                    .button("用系统程序打开")
                                    .primary()
                                    .small()
                                    .icon(IconName::ExternalLink)
                                    .clicked()
                                {
                                    open_system = true;
                                }
                            });
                    }
                });
        });

        state.image_preview = image_preview;
        state.office_zoom = office_zoom.clamp(0.5, 3.0);
        state.sheet_index = sheet_index;
        state.pdf_page = pdf_page;
        if let Some(action) = office_action {
            match action {
                OfficeViewAction::PrevPage => {
                    if state.pdf_page > 0 {
                        state.pdf_page -= 1;
                        refresh_chat_preview_pdf_page(&mut state);
                    }
                }
                OfficeViewAction::NextPage => {
                    let page_count = match &state.office {
                        Some(OfficePreview::Pdf { page_count, .. }) => *page_count,
                        _ => 0,
                    };
                    if state.pdf_page + 1 < page_count {
                        state.pdf_page += 1;
                        refresh_chat_preview_pdf_page(&mut state);
                    }
                }
                OfficeViewAction::SelectSheet(index) => {
                    state.sheet_index = index;
                }
                OfficeViewAction::OpenSystem => {
                    open_system = true;
                }
            }
        }
        if open_system {
            let filename = state.filename.clone();
            let id = state.attachment.id.clone();
            let path = self.cached_attachment_path(&state.attachment).or_else(|| {
                self.media_cache
                    .write_media(&id, &filename, &state.bytes)
                    .ok()
            });
            match path {
                Some(path) => {
                    self.cached_attachment_paths.insert(id, path.clone());
                    spawn_open_with_system(path);
                    state.status = Some(sanitize_user_feedback(&format!(
                        "已用系统默认应用打开：{filename}"
                    )));
                }
                None => {
                    state.status = Some("打开文件失败：无法缓存附件".to_string());
                }
            }
        }
        if save_as {
            let filename = state.filename.clone();
            let bytes = state.bytes.clone();
            self.launch_native_io(move |tx| {
                native_io::spawn_save_bytes_as(filename, bytes, tx);
            });
            state.status = Some("正在选择保存位置…".to_string());
        }
        for click in link_clicks {
            if click.target.starts_with("http://") || click.target.starts_with("https://") {
                if let Err(error) = open::that_detached(&click.target) {
                    state.status = Some(sanitize_user_feedback(&format!(
                        "打开链接失败：{error}"
                    )));
                }
            } else {
                state.status = Some(sanitize_user_feedback(&format!(
                    "该附件中的链接无法跳转：{}",
                    click.target
                )));
            }
        }
        if copy_all {
            let text = if let Some(preview) = state.office.as_ref() {
                preview.plain_text()
            } else {
                state.content_text.clone()
            };
            state.status = Some(match copy_text_to_clipboard(&text) {
                Ok(()) => "已复制全文到剪贴板".to_string(),
                Err(error) => sanitize_user_feedback(&format!("复制失败：{error}")),
            });
        }
        if close {
            ui.close_window();
            return;
        }
        self.chat_attachment_preview_windows
            .insert(key.to_string(), state);
    }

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
            .unwrap_or_else(|| "当前项目".to_string());

        let save_shortcut = ui.shortcut_pressed(Shortcut::command('s'));
        let focused = ui.window_focused();
        let opened_now = !self.docs_window_seen_open;
        self.docs_window_seen_open = true;
        let regained_focus = focused && !self.docs_window_was_focused;
        self.docs_window_was_focused = focused;
        let now_ms = current_epoch_ms();
        if (opened_now || regained_focus)
            && docs_ux::should_refresh_docs_on_focus(
                now_ms,
                self.last_docs_freshness_ms,
                docs_ux::DOCS_FOCUS_REFRESH_COOLDOWN_MS,
            )
        {
            if self.docs_loaded_project.as_deref() == Some(project_id.as_str()) {
                self.refresh_docs_freshness(true);
            }
        } else if self.docs_loaded_project.as_deref() == Some(project_id.as_str())
            && (self.last_docs_freshness_ms == 0
                || docs_ux::should_poll_docs(
                    now_ms,
                    self.last_docs_freshness_ms,
                    docs_ux::DOCS_FALLBACK_POLL_MS,
                ))
        {
            self.refresh_docs_freshness(true);
        }
        ui.request_repaint_after(std::time::Duration::from_secs(5));

        let folders = self.doc_folders.clone();
        let documents = self.doc_documents.clone();
        let expanded = self.expanded_folders.clone();
        let selected_folder = self.docs_selected_folder.clone();
        let search_query = self.docs_search.trim().to_string();
        let rows = build_doc_tree_rows(&folders, &documents, &expanded, &search_query);
        let selected_id = self.docs_selected_id.clone();
        let current_owned = self.docs_current.clone();
        let current = current_owned.as_ref();
        let loading_content = self.docs_loading_content;
        let content_error = self
            .docs_content_error
            .as_deref()
            .map(sanitize_user_feedback);
        let preview_kind = self.docs_preview_kind;
        let docs_status = self.docs_status.as_deref().map(sanitize_user_feedback);
        let docs_remote_conflict = self.docs_remote_conflict;
        let docs_editing = self.docs_editing;
        let doc_code_edit_mode = self.doc_code_edit_mode;
        let current_file_name = current
            .map(document_display_name)
            .unwrap_or_default();
        let code_preview_file =
            preview_kind == PreviewKind::Code && preview::is_code_preview_file(&current_file_name);
        let is_code_preview_readonly = code_preview_file && !doc_code_edit_mode;
        let can_edit = self.docs_is_editable();
        let office_source_editable =
            preview_kind == PreviewKind::Office && self.docs_office_source_editable();
        let is_readonly = current.is_some()
            && (matches!(
                preview_kind,
                PreviewKind::Image
                    | PreviewKind::Office
                    | PreviewKind::Media
                    | PreviewKind::Binary
            ) || is_code_preview_readonly)
            && !(preview_kind == PreviewKind::Office && can_edit);
        let saving_now = self.docs_saving;
        let dirty_now = self.docs_dirty;
        let saved_label = self.docs_last_saved_label.clone();
        let save_error = self
            .docs_save_error
            .as_deref()
            .map(sanitize_user_feedback);
        let docs_loaded = self.docs_loaded_project.as_deref() == Some(project_id.as_str());
        let docs_load_failed = !docs_loaded
            && self
                .docs_load_error
                .as_ref()
                .is_some_and(|(failed_project, _)| failed_project == &project_id);
        let docs_load_error_text = self
            .docs_load_error
            .as_ref()
            .map(|(_, message)| message.clone())
            .unwrap_or_default();
        let office = self.docs_office.as_ref();
        let office_markdown = match (current, office) {
            (Some(doc), Some(OfficePreview::DocxMarkdown { markdown, .. }))
            | (Some(doc), Some(OfficePreview::HtmlSafe { markdown, .. })) => {
                let needs_parse = self
                    .docs_office_markdown
                    .as_ref()
                    .is_none_or(|(id, _)| id != &doc.id);
                if needs_parse {
                    let parsed = winc_preview::markdown::parse(markdown);
                    self.docs_office_markdown = Some((doc.id.clone(), parsed));
                }
                self.docs_office_markdown
                    .as_ref()
                    .map(|(_, parsed)| parsed)
            }
            _ => None,
        };
        let pdf_bitmap = self.docs_pdf_bitmap.clone();
        let pdf_notice = self.docs_pdf_notice.clone();
        let docs_bitmap = self.docs_bitmap.clone();
        let doc_image_gallery = if preview_kind == PreviewKind::Image {
            current
                .map(|doc| collect_doc_image_gallery(&documents, doc))
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let doc_image_gallery_index = current
            .and_then(|doc| {
                doc_image_gallery
                    .iter()
                    .position(|item| item.id == doc.id)
            })
            .unwrap_or(0);
        let doc_image_gallery_total = doc_image_gallery.len().max(1);
        let media_kind = self.docs_media_kind.or_else(|| current.and_then(document_media_kind));
        let window_size = ui.window_size();
        let is_maximized = ui.window_maximized();
        let apply_initial_maximized = !self.docs_window_applied_maximized;
        if apply_initial_maximized && self.settings.docs_window_maximized {
            ui.set_window_maximized(true);
        }
        let mut docs_tree_width = self.docs_tree_width;
        let mut docs_tree_drag = self.docs_tree_drag;
        let mut persist_docs_tree = false;
        let window_width = window_size.0;
        let right_width = (window_size.0 - docs_tree_width - 48.0).max(220.0);

        if current.is_some()
            && !loading_content
            && content_error.is_none()
            && preview_kind == PreviewKind::Markdown
            && self.docs_markdown_parsed_text.as_deref() != Some(self.docs_content_text.as_str())
        {
            self.docs_preview_engine.parse_markdown(&self.docs_content_text);
            self.docs_markdown_parsed_text = Some(self.docs_content_text.clone());
        }
        let _ = &self.docs_preview_engine;
        let live_editing_block = self.docs_live_editing_block;
        let live_editing_range = self.docs_live_editing_range;
        let live_blocks = if current.is_some()
            && !loading_content
            && content_error.is_none()
            && preview_kind == PreviewKind::Markdown
            && !docs_editing
            && can_edit
        {
            split_markdown_blocks(&self.docs_content_text)
        } else {
            Vec::new()
        };

        let mut image_preview = self.image_preview.clone();
        let mut office_zoom = self.docs_office_zoom;
        let sheet_index = self.docs_sheet_index;
        let pdf_page = self.docs_pdf_page;

        let mut fetch_docs = false;
        let mut toggle_edit = false;
        let mut toggle_code_edit = false;
        let mut image_gallery_delta: Option<isize> = None;
        let mut save_now = false;
        let mut retry_save = false;
        let mut retry_load = false;
        let mut quote_doc = false;
        let mut quote_title: Option<String> = None;
        let mut select_doc: Option<ProjectDocument> = None;
        let mut select_folder: Option<String> = None;
        let mut toggle_folder: Option<String> = None;
        let mut copy_text: Option<String> = None;
        let mut copy_doc_path: Option<String> = None;
        let mut load_latest_remote = false;
        let mut dismiss_remote_conflict = false;
        let mut open_move_dialog: Option<docs_ux::DocMoveItem> = None;
        let mut execute_move: Option<(docs_ux::DocMoveItem, Option<String>)> = None;
        let mut copy_all = false;
        let mut copy_area = false;
        let mut open_system = false;
        let mut open_media_player = false;
        let mut save_local = false;
        let mut refresh_doc = false;
        let mut office_action: Option<OfficeViewAction> = None;
        let mut create_request: Option<(DocsCreateMode, Option<String>)> = None;
        let mut upload_request: Option<(Option<String>, Vec<PathBuf>)> = None;
        let mut pick_upload_target: Option<Option<String>> = None;
        let upload_target_folder = self.docs_upload_target_folder();
        let upload_busy = self.docs_uploading;
        let files_hovering = ui.files_hovering();
        let dropped_paths: Vec<PathBuf> = ui.dropped_files().to_vec();
        if !dropped_paths.is_empty() {
            upload_request = Some((upload_target_folder.clone(), dropped_paths));
        }
        let mut rename_target: Option<DocsManageTarget> = None;
        let mut delete_target: Option<DocsManageTarget> = None;
        let mut doc_edited = false;
        let mut link_clicks: Vec<DocLinkClick> = Vec::new();
        let mut live_edit_request: Option<(usize, usize, usize, String)> = None;
        let mut live_edit_exit = false;
        let mut live_edit_lost_focus = false;
        let mut live_append_paragraph = false;
        let mut live_splice: Option<(usize, usize, String)> = None;
        let mut open_new_doc_window: Option<String> = None;

        if preview_kind == PreviewKind::Image && current.is_some() && !docs_editing {
            let left = ui.key_pressed(Key::Left);
            let right = ui.key_pressed(Key::Right);
            if left || right {
                image_gallery_delta = Some(if right { 1 } else { -1 });
            }
        }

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
                    if ui
                        .button(if upload_busy { "上传中…" } else { "上传文件" })
                        .outline()
                        .small()
                        .icon(IconName::Upload)
                        .disabled(upload_busy)
                        .clicked()
                    {
                        pick_upload_target = Some(upload_target_folder.clone());
                    }
                    if let Some(active_doc) = current {
                        if ui
                            .button("复制文档路径")
                            .outline()
                            .small()
                            .icon(IconName::Copy)
                            .tooltip("复制项目名与文档完整路径，便于分享")
                            .clicked()
                        {
                            copy_doc_path = Some(docs_ux::format_document_full_path(
                                &project_name,
                                active_doc,
                                &folders,
                            ));
                        }
                        if ui
                            .button("引用到群聊")
                            .outline()
                            .small()
                            .icon(IconName::Quote)
                            .clicked()
                        {
                            quote_doc = true;
                        }
                    }
                });
            if let Some(status) = &docs_status {
                ui.row().w_fill().px(12).py(4).children(|ui| {
                    ui.text(status).text_sm().muted();
                });
            }
            if docs_remote_conflict {
                ui.row()
                    .w_fill()
                    .items_center()
                    .gap(8)
                    .px(12)
                    .py(6)
                    .bg(theme.warning.alpha(0.16))
                    .border(1, theme.warning.alpha(0.55))
                    .children(|ui| {
                        ui.text("文档在云端已更新，当前有未保存修改")
                            .text_sm()
                            .font_medium();
                        ui.spacer();
                        if ui.button("加载最新版").primary().small().clicked() {
                            load_latest_remote = true;
                        }
                        if ui.button("忽略").ghost().small().clicked() {
                            dismiss_remote_conflict = true;
                        }
                    });
            }
            ui.row().w_fill().h_fill().children(|ui| {
                ui.column()
                    .w(docs_tree_width)
                    .h_fill()
                    .p(8)
                    .gap(4)
                    .bg(theme.muted)
                    .border(1, theme.border)
                    .children(|ui| {
                        ui.row()
                            .w_fill()
                            .items_center()
                            .gap(6)
                            .children(|ui| {
                                ui.text("文档目录").font_bold().text_sm().muted();
                                ui.spacer();
                                if ui
                                    .button("+ 文档")
                                    .outline()
                                    .small()
                                    .icon(IconName::FilePlus)
                                    .clicked()
                                {
                                    create_request = Some((
                                        DocsCreateMode::Document,
                                        selected_folder.clone(),
                                    ));
                                }
                                if ui
                                    .button("+ 目录")
                                    .outline()
                                    .small()
                                    .icon(IconName::FolderPlus)
                                    .clicked()
                                {
                                    create_request =
                                        Some((DocsCreateMode::Folder, selected_folder.clone()));
                                }
                            });
                        let pointer_pos = ui.pointer();
                        let input_pressed = ui.input().pressed;
                        let input_down = ui.input().down;
                        let input_released = ui.input().released;
                        let mut drag_state = self.docs_drag_state.clone();
                        if let Some(state) = drag_state.as_mut() {
                            if input_down {
                                if !state.active
                                    && let Some((px, py)) = pointer_pos
                                {
                                    let dx = px - state.start_pos.0;
                                    let dy = py - state.start_pos.1;
                                    if (dx * dx + dy * dy).sqrt()
                                        >= docs_ux::DOCS_DRAG_THRESHOLD_PX
                                    {
                                        state.active = true;
                                    }
                                }
                            }
                        }
                        let active_drag_item = drag_state
                            .as_ref()
                            .filter(|s| s.active)
                            .map(|s| s.item.clone());
                        let mut drag_drop_target: Option<(Option<String>, String, docs_ux::MoveValidation)> = None;

                        if let Some(dragging_item) = active_drag_item.as_ref() {
                            let root_validation =
                                docs_ux::validate_move(dragging_item, None, &folders);
                            let (_, root_resp) = ui
                                .row()
                                .w_fill()
                                .items_center()
                                .justify_center()
                                .px(8)
                                .py(6)
                                .rounded_md()
                                .bg(theme.accent.alpha(0.10))
                                .border(1, theme.accent.alpha(0.55))
                                .hover(|style| style.bg(theme.accent.alpha(0.24)))
                                .children_with_response(|ui| {
                                    ui.text("拖放到此处 → 项目根目录")
                                        .text_sm()
                                        .font_medium()
                                        .text_color(theme.accent);
                                });
                            if root_resp.hovered() {
                                drag_drop_target =
                                    Some((None, "项目根目录".to_string(), root_validation));
                            }
                        }

                        let (_, tree_area) = ui
                            .scroll()
                            .w_fill()
                            .h_fill()
                            .gap(2)
                            .children_with_response(|ui| {
                                if rows.is_empty() {
                                    if docs_loaded {
                                        ui.text("暂无文档").text_sm().muted();
                                    } else if docs_load_failed {
                                        ui.text("加载失败").text_sm().text_color(theme.danger);
                                    } else {
                                        ui.text("加载中…").text_sm().muted();
                                    }
                                }
                                for row in &rows {
                                    match row {
                                        DocListRow::Folder {
                                            folder,
                                            depth,
                                            expanded: is_expanded,
                                        } => {
                                            let is_selected = selected_folder.as_deref()
                                                == Some(folder.id.as_str());
                                            let (folder_icon, folder_color, _) =
                                                doc_tree_icon_spec(true, *is_expanded, "");
                                            let mut inline_new_doc = false;
                                            let drop_check = active_drag_item.as_ref().map(|item| {
                                                docs_ux::validate_move(
                                                    item,
                                                    Some(&folder.id),
                                                    &folders,
                                                )
                                            });
                                            let (_, resp) = ui
                                                .row()
                                                .w_fill()
                                                .items_center()
                                                .justify_start()
                                                .gap(6)
                                                .pl((*depth as f32) * 14.0 + 4.0)
                                                .pr(4.0)
                                                .py(4.0)
                                                .rounded_md()
                                                .when(is_selected, |style| {
                                                    style.bg(theme.accent.alpha(0.18))
                                                })
                                                .hover(|style| {
                                                    match drop_check {
                                                        Some(docs_ux::MoveValidation::Valid) => {
                                                            style
                                                                .bg(theme.accent.alpha(0.24))
                                                                .border(1, theme.accent)
                                                        }
                                                        Some(docs_ux::MoveValidation::InvalidCycle) => {
                                                            style
                                                                .bg(theme.danger.alpha(0.18))
                                                                .border(1, theme.danger)
                                                        }
                                                        _ => style.bg(theme.muted),
                                                    }
                                                })
                                                .children_with_response(|ui| {
                                                    let arrow = if *is_expanded {
                                                        "▾"
                                                    } else {
                                                        "▸"
                                                    };
                                                    ui.text(arrow).text_sm().muted();
                                                    ui.icon(folder_icon)
                                                        .size(15.0)
                                                        .text_color(folder_color);
                                                    ui.text(folder.name.trim())
                                                        .text_sm()
                                                        .truncate();
                                                    ui.spacer();
                                                    if ui
                                                        .button("+")
                                                        .ghost()
                                                        .small()
                                                        .tooltip("在此目录新建文档")
                                                        .clicked()
                                                    {
                                                        inline_new_doc = true;
                                                    }
                                                });
                                            ui.tooltip(&resp, folder.name.trim());
                                            if inline_new_doc {
                                                create_request = Some((
                                                    DocsCreateMode::Document,
                                                    Some(folder.id.clone()),
                                                ));
                                            } else {
                                                if input_pressed
                                                    && resp.hovered()
                                                    && let Some(pos) = pointer_pos
                                                {
                                                    drag_state = Some(DocsTreeDragState {
                                                        item: docs_ux::DocMoveItem::from_folder(
                                                            folder,
                                                        ),
                                                        start_pos: pos,
                                                        active: false,
                                                    });
                                                }
                                                if let Some(validation) = drop_check
                                                    && resp.hovered()
                                                {
                                                    drag_drop_target = Some((
                                                        Some(folder.id.clone()),
                                                        folder.name.trim().to_string(),
                                                        validation,
                                                    ));
                                                }
                                                if resp.clicked() && active_drag_item.is_none() {
                                                    select_folder = Some(folder.id.clone());
                                                    toggle_folder = Some(folder.id.clone());
                                                }
                                            }
                                            ui.context_menu(&resp).children(|ui| {
                                                if ui
                                                    .menu_item("新建文档")
                                                    .icon(IconName::FilePlus)
                                                    .clicked()
                                                {
                                                    create_request = Some((
                                                        DocsCreateMode::Document,
                                                        Some(folder.id.clone()),
                                                    ));
                                                }
                                                if ui
                                                    .menu_item("新建子目录")
                                                    .icon(IconName::FolderPlus)
                                                    .clicked()
                                                {
                                                    create_request = Some((
                                                        DocsCreateMode::Folder,
                                                        Some(folder.id.clone()),
                                                    ));
                                                }
                                                if ui
                                                    .menu_item("上传文件到此目录")
                                                    .icon(IconName::Upload)
                                                    .disabled(upload_busy)
                                                    .clicked()
                                                {
                                                    pick_upload_target =
                                                        Some(Some(folder.id.clone()));
                                                }
                                                if ui.menu_item("展开 / 折叠").clicked() {
                                                    toggle_folder = Some(folder.id.clone());
                                                }
                                                ui.menu_separator();
                                                if ui
                                                    .menu_item("移动到…")
                                                    .icon(IconName::Folder)
                                                    .clicked()
                                                {
                                                    open_move_dialog = Some(
                                                        docs_ux::DocMoveItem::from_folder(folder),
                                                    );
                                                }
                                                if ui
                                                    .menu_item("重命名")
                                                    .icon(IconName::Edit)
                                                    .clicked()
                                                {
                                                    rename_target = Some(
                                                        DocsManageTarget::Folder(folder.clone()),
                                                    );
                                                }
                                                if ui
                                                    .menu_item("删除")
                                                    .icon(IconName::Trash)
                                                    .danger()
                                                    .clicked()
                                                {
                                                    delete_target = Some(
                                                        DocsManageTarget::Folder(folder.clone()),
                                                    );
                                                }
                                                ui.menu_separator();
                                                if ui
                                                    .menu_item("刷新")
                                                    .icon(IconName::Refresh)
                                                    .clicked()
                                                {
                                                    fetch_docs = true;
                                                }
                                            });
                                        }
                                        DocListRow::Document { doc, depth } => {
                                            let is_active = selected_id.as_deref()
                                                == Some(doc.id.as_str());
                                            let display_name = document_display_name(doc);
                                            let tree_name = if doc.kind.as_deref() == Some("file") {
                                                display_name
                                            } else if attachment_extension_lower(&display_name)
                                                .is_empty()
                                            {
                                                format!("{display_name}.md")
                                            } else {
                                                display_name
                                            };
                                            let (doc_icon, doc_color, type_badge) =
                                                doc_tree_icon_spec(false, false, &tree_name);
                                            let (_, resp) = ui
                                                .row()
                                                .w_fill()
                                                .items_center()
                                                .justify_start()
                                                .gap(6)
                                                .pl((*depth as f32) * 14.0 + 4.0)
                                                .pr(4.0)
                                                .py(4.0)
                                                .rounded_md()
                                                .when(is_active, |style| {
                                                    style.bg(theme.accent.alpha(0.18))
                                                })
                                                .hover(|style| style.bg(theme.muted))
                                                .children_with_response(|ui| {
                                                    ui.text(" ").text_sm().w(10.0);
                                                    ui.icon(doc_icon)
                                                        .size(15.0)
                                                        .text_color(doc_color);
                                                    ui.text(doc_title(doc))
                                                        .text_sm()
                                                        .truncate();
                                                    if let Some(badge) = type_badge {
                                                        ui.text(badge)
                                                            .text_size(9.0)
                                                            .font_semibold()
                                                            .text_color(doc_color);
                                                    }
                                                    ui.spacer();
                                                });
                                            ui.tooltip(&resp, doc_title(doc));
                                            if input_pressed
                                                && resp.hovered()
                                                && let Some(pos) = pointer_pos
                                            {
                                                drag_state = Some(DocsTreeDragState {
                                                    item: docs_ux::DocMoveItem::from_document(
                                                        doc,
                                                        doc_title(doc),
                                                    ),
                                                    start_pos: pos,
                                                    active: false,
                                                });
                                            }
                                            if resp.clicked() && active_drag_item.is_none() {
                                                select_doc = Some(doc.clone());
                                            }
                                            ui.context_menu(&resp).children(|ui| {
                                                if ui
                                                    .menu_item("打开")
                                                    .icon(IconName::FolderOpen)
                                                    .clicked()
                                                {
                                                    select_doc = Some(doc.clone());
                                                }
                                                if ui
                                                    .menu_item("在新窗口打开")
                                                    .icon(IconName::ExternalLink)
                                                    .clicked()
                                                {
                                                    open_new_doc_window =
                                                        Some(doc.id.clone());
                                                }
                                                if ui
                                                    .menu_item("复制文档路径")
                                                    .icon(IconName::Copy)
                                                    .clicked()
                                                {
                                                    copy_doc_path = Some(
                                                        docs_ux::format_document_full_path(
                                                            &project_name,
                                                            doc,
                                                            &folders,
                                                        ),
                                                    );
                                                }
                                                if ui
                                                    .menu_item("复制名称")
                                                    .icon(IconName::Copy)
                                                    .clicked()
                                                {
                                                    copy_text = Some(doc_title(doc));
                                                }
                                                if ui
                                                    .menu_item("引用到群聊")
                                                    .icon(IconName::Quote)
                                                    .clicked()
                                                {
                                                    quote_title = Some(doc_title(doc));
                                                }
                                                ui.menu_separator();
                                                if ui
                                                    .menu_item("移动到…")
                                                    .icon(IconName::Folder)
                                                    .clicked()
                                                {
                                                    open_move_dialog = Some(
                                                        docs_ux::DocMoveItem::from_document(
                                                            doc,
                                                            doc_title(doc),
                                                        ),
                                                    );
                                                }
                                                if ui
                                                    .menu_item("重命名")
                                                    .icon(IconName::Edit)
                                                    .clicked()
                                                {
                                                    rename_target = Some(
                                                        DocsManageTarget::Document(doc.clone()),
                                                    );
                                                }
                                                if ui
                                                    .menu_item("删除")
                                                    .icon(IconName::Trash)
                                                    .danger()
                                                    .clicked()
                                                {
                                                    delete_target = Some(
                                                        DocsManageTarget::Document(doc.clone()),
                                                    );
                                                }
                                                ui.menu_separator();
                                                if ui
                                                    .menu_item("刷新")
                                                    .icon(IconName::Refresh)
                                                    .clicked()
                                                {
                                                    fetch_docs = true;
                                                }
                                            });
                                        }
                                    }
                                }
                            });
                        if let Some(dragging_item) = active_drag_item.as_ref()
                            && let Some((px, py)) = pointer_pos
                        {
                            let (hint_text, hint_color) = match &drag_drop_target {
                                Some((_, name, docs_ux::MoveValidation::Valid)) => (
                                    format!("松开移至「{name}」"),
                                    theme.accent,
                                ),
                                Some((_, _, docs_ux::MoveValidation::InvalidCycle)) => (
                                    "不能移入自身或子目录".to_string(),
                                    theme.danger,
                                ),
                                Some((_, name, docs_ux::MoveValidation::NoOp)) => (
                                    format!("已在「{name}」中"),
                                    theme.muted_foreground,
                                ),
                                None => (
                                    "拖放到目标目录或根目录".to_string(),
                                    theme.muted_foreground,
                                ),
                            };
                            ui.overlay(Place::At(px + 14.0, py + 14.0))
                                .p(8)
                                .bg_surface()
                                .border(1, hint_color)
                                .rounded_md()
                                .shadow_lg()
                                .children(|ui| {
                                    ui.row().items_center().gap(6).children(|ui| {
                                        ui.icon(if dragging_item.is_folder() {
                                            IconName::Folder
                                        } else {
                                            IconName::FileText
                                        })
                                        .size(14.0)
                                        .text_color(hint_color);
                                        ui.text(dragging_item.display_name())
                                            .text_sm()
                                            .font_medium();
                                    });
                                    ui.text(hint_text).text_sm().text_color(hint_color);
                                });
                        }
                        if input_released || !input_down {
                            if let Some(dragging_item) = active_drag_item
                                && let Some((target_id, _, validation)) = drag_drop_target
                            {
                                match validation {
                                    docs_ux::MoveValidation::Valid => {
                                        execute_move = Some((dragging_item, target_id));
                                    }
                                    docs_ux::MoveValidation::InvalidCycle => {
                                        self.docs_status =
                                            Some("不能把目录移动到自身或其子目录下".into());
                                    }
                                    docs_ux::MoveValidation::NoOp => {}
                                }
                            }
                            drag_state = None;
                        }
                        self.docs_drag_state = drag_state;

                        ui.context_menu(&tree_area).children(|ui| {
                            if ui
                                .menu_item("新建文档")
                                .icon(IconName::FilePlus)
                                .clicked()
                            {
                                create_request = Some((
                                    DocsCreateMode::Document,
                                    selected_folder.clone(),
                                ));
                            }
                            if ui
                                .menu_item("新建目录")
                                .icon(IconName::FolderPlus)
                                .clicked()
                            {
                                create_request = Some((
                                    DocsCreateMode::Folder,
                                    selected_folder.clone(),
                                ));
                            }
                            ui.menu_separator();
                            if ui
                                .menu_item("刷新")
                                .icon(IconName::Refresh)
                                .clicked()
                            {
                                fetch_docs = true;
                            }
                        });
                    });

                persist_docs_tree = sidebar_resize_handle_ui(
                    ui,
                    &mut docs_tree_width,
                    &mut docs_tree_drag,
                    window_width,
                    session_store::DOCS_TREE_MIN_WIDTH,
                    session_store::DOCS_TREE_MAX_WIDTH,
                );

                ui.column()
                    .w_fill()
                    .h_fill()
                    .p(12)
                    .gap(8)
                    .children(|ui| {
                        let Some(doc) = current else {
                            if docs_loaded {
                                ui.empty("请选择文档")
                                    .description("从左侧目录选择一篇文档进行预览或编辑。");
                            } else if docs_load_failed {
                                ui.empty("加载失败")
                                    .description(format!(
                                        "{docs_load_error_text}。点击右上角「刷新」重试。"
                                    ));
                            } else {
                                ui.empty("加载中…")
                                    .description("正在加载项目文档…");
                            }
                            return;
                        };
                        ui.row().w_fill().items_center().gap(8).children(|ui| {
                            ui.text(doc_title(doc)).font_semibold();
                            if doc.kind.as_deref() == Some("file") {
                                ui.badge("文件").primary();
                            } else {
                                ui.badge("文档");
                            }
                            if is_readonly {
                                ui.badge("只读预览").warning();
                            }
                            match preview_kind {
                                PreviewKind::Markdown => {
                                    ui.badge("Markdown").success();
                                }
                                PreviewKind::Code => {
                                    ui.badge("代码").primary();
                                }
                                PreviewKind::Image => {
                                    ui.badge("图片").success();
                                }
                                PreviewKind::Office => {
                                    ui.badge(office_preview_label(office)).primary();
                                }
                                PreviewKind::Media => {
                                    ui.badge("音视频").primary();
                                }
                                PreviewKind::Binary => {
                                    ui.badge("二进制");
                                }
                            }
                            if office_source_editable {
                                if docs_editing {
                                    ui.badge("源码编辑").primary();
                                } else {
                                    ui.badge("安全预览").success();
                                }
                            }
                            if let Some(size) = doc.size {
                                ui.text(format_human_size(size)).text_sm().muted();
                            }
                            ui.spacer();
                            if can_edit {
                                if let Some(error) = &save_error {
                                    if ui
                                        .button("保存失败 · 点击重试")
                                        .danger()
                                        .ghost()
                                        .small()
                                        .tooltip(error.clone())
                                        .clicked()
                                    {
                                        retry_save = true;
                                    }
                                } else if saving_now {
                                    ui.text("保存中…").text_sm().muted();
                                } else if dirty_now {
                                    ui.text("未保存").text_sm().muted();
                                } else if let Some(label) = &saved_label {
                                    ui.text(format!("已保存 {label}")).text_sm().muted();
                                }
                                if preview_kind == PreviewKind::Markdown
                                    && ui
                                        .button(if docs_editing {
                                            "所见即所得"
                                        } else {
                                            "源码"
                                        })
                                        .outline()
                                        .small()
                                        .icon(if docs_editing {
                                            IconName::Eye
                                        } else {
                                            IconName::Code
                                        })
                                        .clicked()
                                {
                                    toggle_edit = true;
                                    live_edit_exit = true;
                                }
                                if code_preview_file
                                    && ui
                                        .button(if doc_code_edit_mode {
                                            "高亮预览"
                                        } else {
                                            "编辑"
                                        })
                                        .outline()
                                        .small()
                                        .icon(if doc_code_edit_mode {
                                            IconName::Eye
                                        } else {
                                            IconName::Code
                                        })
                                        .clicked()
                                {
                                    toggle_code_edit = true;
                                }
                                if office_source_editable
                                    && ui
                                        .button(if docs_editing {
                                            "返回预览"
                                        } else {
                                            "切换源码编辑"
                                        })
                                        .outline()
                                        .small()
                                        .icon(if docs_editing {
                                            IconName::Eye
                                        } else {
                                            IconName::Code
                                        })
                                        .clicked()
                                {
                                    toggle_edit = true;
                                }
                                if ui
                                    .button("保存")
                                    .outline()
                                    .small()
                                    .clicked()
                                {
                                    save_now = true;
                                }
                            }
                        });

                        if !loading_content && content_error.is_none() {
                            ui.row().w_fill().items_center().gap(6).children(|ui| {
                                if matches!(
                                    preview_kind,
                                    PreviewKind::Markdown
                                        | PreviewKind::Code
                                        | PreviewKind::Office
                                ) && ui
                                    .button("复制全文")
                                    .ghost()
                                    .small()
                                    .icon(IconName::Copy)
                                    .clicked()
                                {
                                    copy_all = true;
                                }
                                if preview_kind == PreviewKind::Office {
                                    let svg_preview = matches!(
                                        office,
                                        Some(OfficePreview::SvgRaster { .. })
                                    );
                                    if !svg_preview {
                                        if ui.button("−").ghost().small().clicked() {
                                            office_zoom = (office_zoom - 0.1).max(0.5);
                                        }
                                        if ui
                                            .button(format!(
                                                "{:.0}%",
                                                office_zoom * 100.0
                                            ))
                                            .ghost()
                                            .small()
                                            .clicked()
                                        {
                                            office_zoom = 1.0;
                                        }
                                        if ui.button("+").ghost().small().clicked() {
                                            office_zoom = (office_zoom + 0.1).min(3.0);
                                        }
                                    }
                                    if ui
                                        .button(if office_source_editable {
                                            "系统浏览器打开"
                                        } else {
                                            "系统程序打开"
                                        })
                                        .outline()
                                        .small()
                                        .icon(IconName::ExternalLink)
                                        .clicked()
                                    {
                                        open_system = true;
                                    }
                                }
                                if preview_kind == PreviewKind::Binary
                                    && ui
                                        .button("系统程序打开")
                                        .outline()
                                        .small()
                                        .icon(IconName::ExternalLink)
                                        .clicked()
                                {
                                    open_system = true;
                                }
                                if matches!(
                                    preview_kind,
                                    PreviewKind::Markdown
                                        | PreviewKind::Code
                                        | PreviewKind::Office
                                        | PreviewKind::Image
                                        | PreviewKind::Media
                                        | PreviewKind::Binary
                                ) && ui
                                    .button("刷新")
                                    .ghost()
                                    .small()
                                    .icon(IconName::Refresh)
                                    .clicked()
                                {
                                    refresh_doc = true;
                                }
                                ui.spacer();
                                if preview_kind == PreviewKind::Code
                                    || preview_kind == PreviewKind::Markdown
                                    || office_source_editable
                                {
                                    ui.text("自动保存已开启").text_sm().muted();
                                }
                            });
                        }

                        let (_, content_area) = ui
                            .column()
                            .w_fill()
                            .h_fill()
                            .gap(8)
                            .children_with_response(|ui| {
                                if loading_content {
                                    ui.text("正在加载文档内容…").muted();
                                    return;
                                }
                                if let Some(error) = &content_error {
                                    ui.column()
                                        .w_fill()
                                        .max_w(560.0)
                                        .p(16)
                                        .gap(8)
                                        .bg(theme.surface)
                                        .border(1, theme.danger.alpha(0.5))
                                        .rounded_md()
                                        .children(|ui| {
                                            ui.text("文档内容加载失败")
                                                .font_semibold()
                                                .text_color(theme.danger);
                                            ui.text(error.clone()).text_sm().selectable();
                                            if ui
                                                .button("重试")
                                                .primary()
                                                .small()
                                                .icon(IconName::Refresh)
                                                .clicked()
                                            {
                                                retry_load = true;
                                            }
                                        });
                                    return;
                                }
                                match preview_kind {
                                    PreviewKind::Image => {
                                        let actions = render_image_viewer(
                                            ui,
                                            docs_bitmap.as_ref(),
                                            &document_display_name(doc),
                                            &mut image_preview,
                                            (right_width - 24.0).max(160.0),
                                            (window_size.1 - 240.0).max(160.0),
                                            doc_image_gallery_index,
                                            doc_image_gallery_total,
                                            false,
                                            "图片尚未加载完成。",
                                        );
                                        if actions.prev {
                                            image_gallery_delta = Some(-1);
                                        }
                                        if actions.next {
                                            image_gallery_delta = Some(1);
                                        }
                                    }
                                    PreviewKind::Media => {
                                        let filename = document_display_name(doc);
                                        let kind_label = match media_kind {
                                            Some(MediaKind::Video) => "视频",
                                            Some(MediaKind::Audio) => "音频",
                                            Some(MediaKind::Image) => "图片",
                                            None => "媒体",
                                        };
                                        let size = doc
                                            .size
                                            .unwrap_or(self.docs_content_bytes.len() as u64);
                                        ui.column()
                                            .w_fill()
                                            .max_w(520.0)
                                            .p(16)
                                            .gap(10)
                                            .bg(theme.surface)
                                            .border(1, theme.border)
                                            .rounded_lg()
                                            .children(|ui| {
                                                ui.row()
                                                    .w_fill()
                                                    .items_center()
                                                    .gap(8)
                                                    .children(|ui| {
                                                        ui.badge(kind_label).primary();
                                                        ui.text(&filename)
                                                            .font_semibold()
                                                            .truncate();
                                                    });
                                                ui.text(format!(
                                                    "文件类型：{} · 大小：{}",
                                                    kind_label,
                                                    format_human_size(size)
                                                ))
                                                .text_sm()
                                                .muted()
                                                .selectable();
                                                ui.row()
                                                    .w_fill()
                                                    .items_center()
                                                    .gap(8)
                                                    .children(|ui| {
                                                        if ui
                                                            .button("系统播放器打开")
                                                            .primary()
                                                            .small()
                                                            .icon(IconName::ExternalLink)
                                                            .clicked()
                                                        {
                                                            open_media_player = true;
                                                        }
                                                        if ui
                                                            .button("保存本地")
                                                            .outline()
                                                            .small()
                                                            .icon(IconName::Download)
                                                            .clicked()
                                                        {
                                                            save_local = true;
                                                        }
                                                    });
                                            });
                                    }
                                    PreviewKind::Binary => {
                                        let filename = document_display_name(doc);
                                        ui.column()
                                            .w_fill()
                                            .max_w(560.0)
                                            .p(16)
                                            .gap(10)
                                            .bg(theme.surface)
                                            .border(1, theme.border)
                                            .rounded_lg()
                                            .children(|ui| {
                                                ui.text(format!("文件：{filename}"))
                                                    .text_sm()
                                                    .selectable();
                                                ui.text(
                                                    "该文件为二进制格式，暂不支持内置预览，可用系统默认应用打开。",
                                                )
                                                .text_sm()
                                                .muted();
                                                if let Some(size) = doc.size {
                                                    ui.text(format!(
                                                        "大小：{}",
                                                        format_human_size(size)
                                                    ))
                                                    .text_sm()
                                                    .muted();
                                                }
                                                if ui
                                                    .button("系统程序打开")
                                                    .primary()
                                                    .small()
                                                    .icon(IconName::ExternalLink)
                                                    .clicked()
                                                {
                                                    open_system = true;
                                                }
                                            });
                                    }
                                    PreviewKind::Office => {
                                        if office_source_editable && docs_editing {
                                            ui.column()
                                                .w_fill()
                                                .h_fill()
                                                .gap(4)
                                                .children(|ui| {
                                                    ui.text(format!(
                                                        "源码编辑 · {} 行",
                                                        self.docs_content_text
                                                            .lines()
                                                            .count()
                                                            .max(1)
                                                    ))
                                                    .font_semibold()
                                                    .text_sm();
                                                    let resp = ui
                                                        .textarea(&mut self.docs_content_text)
                                                        .multiline(20)
                                                        .h_fill()
                                                        .mono()
                                                        .response();
                                                    if resp.changed() {
                                                        doc_edited = true;
                                                    }
                                                    ui.context_menu(&resp).children(|ui| {
                                                        if ui
                                                            .menu_item("复制")
                                                            .icon(IconName::Copy)
                                                            .clicked()
                                                        {
                                                            copy_text = Some(
                                                                self.docs_content_text.clone(),
                                                            );
                                                        }
                                                        ui.menu_separator();
                                                        if ui
                                                            .menu_item("刷新")
                                                            .icon(IconName::Refresh)
                                                            .clicked()
                                                        {
                                                            refresh_doc = true;
                                                        }
                                                    });
                                                });
                                        } else if let Some(preview) = office {
                                            if let OfficePreview::SvgRaster {
                                                width,
                                                height,
                                                rgba,
                                                ..
                                            } = preview
                                            {
                                                if let Some(bitmap) = cpui::Bitmap::from_rgba(
                                                    *width,
                                                    *height,
                                                    rgba.clone(),
                                                ) {
                                                    let _ = render_image_viewer(
                                                        ui,
                                                        Some(&bitmap),
                                                        &doc_title(doc),
                                                        &mut image_preview,
                                                        (right_width - 24.0).max(160.0),
                                                        (window_size.1 - 240.0).max(160.0),
                                                        0,
                                                        1,
                                                        false,
                                                        "SVG 渲染中…",
                                                    );
                                                } else {
                                                    ui.text("SVG 渲染结果无效，可用系统浏览器打开。")
                                                        .muted();
                                                }
                                            } else if let Some(action) = render_office_preview(
                                                ui,
                                                preview,
                                                office_markdown,
                                                sheet_index,
                                                pdf_page,
                                                pdf_bitmap.as_ref(),
                                                pdf_notice.as_deref(),
                                                office_zoom,
                                                &mut link_clicks,
                                            ) {
                                                office_action = Some(action);
                                            }
                                        } else {
                                            ui.text("正在解析文档…").muted();
                                        }
                                    }
                                    PreviewKind::Code => {
                                        if code_preview_file && !doc_code_edit_mode {
                                            render_code_preview(
                                                ui,
                                                &current_file_name,
                                                &self.docs_content_text,
                                                theme.is_dark(),
                                            );
                                        } else {
                                            ui.column()
                                                .w_fill()
                                                .h_fill()
                                                .gap(4)
                                                .children(|ui| {
                                                    ui.text(format!(
                                                        "直接编辑 · {} 行",
                                                        self.docs_content_text
                                                            .lines()
                                                            .count()
                                                            .max(1)
                                                    ))
                                                    .text_sm()
                                                    .muted();
                                                    let resp = ui
                                                        .textarea(&mut self.docs_content_text)
                                                        .multiline(20)
                                                        .h_fill()
                                                        .mono()
                                                        .response();
                                                    if resp.changed() {
                                                        doc_edited = true;
                                                    }
                                                    ui.context_menu(&resp).children(|ui| {
                                                        if ui
                                                            .menu_item("复制")
                                                            .icon(IconName::Copy)
                                                            .clicked()
                                                        {
                                                            copy_text = Some(
                                                                self.docs_content_text.clone(),
                                                            );
                                                        }
                                                        ui.menu_separator();
                                                        if ui
                                                            .menu_item("刷新")
                                                            .icon(IconName::Refresh)
                                                            .clicked()
                                                        {
                                                            refresh_doc = true;
                                                        }
                                                    });
                                                });
                                        }
                                    }
                                    PreviewKind::Markdown => {
                                        if docs_editing && can_edit {
                                            ui.column()
                                                .w_fill()
                                                .h_fill()
                                                .gap(4)
                                                .children(|ui| {
                                                    ui.text(format!(
                                                        "源码编辑 · {} 行",
                                                        self.docs_content_text
                                                            .lines()
                                                            .count()
                                                            .max(1)
                                                    ))
                                                    .font_semibold()
                                                    .text_sm();
                                                    let resp = ui
                                                        .textarea(&mut self.docs_content_text)
                                                        .multiline(20)
                                                        .h_fill()
                                                        .mono()
                                                        .autofocus()
                                                        .response();
                                                    if resp.changed() {
                                                        doc_edited = true;
                                                    }
                                                    ui.context_menu(&resp).children(|ui| {
                                                        if ui
                                                            .menu_item("复制")
                                                            .icon(IconName::Copy)
                                                            .clicked()
                                                        {
                                                            copy_text = Some(
                                                                self.docs_content_text.clone(),
                                                            );
                                                        }
                                                        ui.menu_separator();
                                                        if ui
                                                            .menu_item("刷新")
                                                            .icon(IconName::Refresh)
                                                            .clicked()
                                                        {
                                                            refresh_doc = true;
                                                        }
                                                    });
                                                });
                                        } else if can_edit {
                                            let mut clicked_block = false;
                                            let (_, scroll_resp) = ui
                                                .scroll()
                                                .w_fill()
                                                .h_fill()
                                                .children_with_response(|ui| {
                                                    ui.column()
                                                        .w_fill()
                                                        .gap(4)
                                                        .children(|ui| {
                                                            if live_blocks.is_empty()
                                                                && live_editing_block.is_none()
                                                            {
                                                                ui.text(
                                                                    "文档为空，点击下方「添加段落」开始编写。",
                                                                )
                                                                .text_sm()
                                                                .muted();
                                                            }
                                                            let active_edit_span = live_editing_block
                                                                .and_then(|idx| {
                                                                    live_editing_range.or_else(|| {
                                                                        live_blocks
                                                                            .get(idx)
                                                                            .map(|b| (b.start, b.end))
                                                                    })
                                                                });
                                                            let mut editor_rendered = false;
                                                            let mut render_editor_card =
                                                                |ui: &mut Ui<'_>,
                                                                 edit_idx: usize,
                                                                 edit_start: usize,
                                                                 edit_end: usize| {
                                                                    ui.key("live-block-editor", |ui| {
                                                                        ui.column()
                                                                            .w_fill()
                                                                            .p(8)
                                                                            .gap(4)
                                                                            .bg(theme.surface)
                                                                            .border(1, theme.accent)
                                                                            .rounded_md()
                                                                            .children(|ui| {
                                                                                ui.row()
                                                                                    .w_fill()
                                                                                    .items_center()
                                                                                    .justify_between()
                                                                                    .children(|ui| {
                                                                                        ui.text(format!(
                                                                                            "正在编辑第 {} 段 · 点击其他区域或按 Esc 完成",
                                                                                            edit_idx + 1
                                                                                        ))
                                                                                        .text_sm()
                                                                                        .muted();
                                                                                        if ui.button("完成").ghost().small().clicked() {
                                                                                            live_edit_exit = true;
                                                                                        }
                                                                                    });
                                                                                let resp = ui
                                                                                    .textarea(
                                                                                        &mut self.docs_editor_buffer,
                                                                                    )
                                                                                    .multiline(6)
                                                                                    .mono()
                                                                                    .autofocus()
                                                                                    .w_fill()
                                                                                    .response();
                                                                                if resp.changed() {
                                                                                    if self.docs_editor_buffer.contains('\r') {
                                                                                        self.docs_editor_buffer =
                                                                                            normalize_newlines(&self.docs_editor_buffer);
                                                                                    }
                                                                                    live_splice = Some((
                                                                                        edit_start,
                                                                                        edit_end,
                                                                                        self.docs_editor_buffer
                                                                                            .clone(),
                                                                                    ));
                                                                                }
                                                                                if resp.lost_focus() {
                                                                                    live_edit_lost_focus = true;
                                                                                }
                                                                            });
                                                                    });
                                                                };

                                                            for block in &live_blocks {
                                                                if let (Some(edit_idx), Some((edit_start, edit_end))) =
                                                                    (live_editing_block, active_edit_span)
                                                                {
                                                                    let overlaps_edit = block.start < edit_end
                                                                        && block.end > edit_start;
                                                                    if overlaps_edit {
                                                                        if !editor_rendered {
                                                                            render_editor_card(
                                                                                ui,
                                                                                edit_idx,
                                                                                edit_start,
                                                                                edit_end,
                                                                            );
                                                                            editor_rendered = true;
                                                                        }
                                                                        continue;
                                                                    }
                                                                    if !editor_rendered && block.start >= edit_start {
                                                                        render_editor_card(
                                                                            ui,
                                                                            edit_idx,
                                                                            edit_start,
                                                                            edit_end,
                                                                        );
                                                                        editor_rendered = true;
                                                                    }
                                                                }
                                                                ui.key(block.index, |ui| {
                                                                    let link_count_before =
                                                                        link_clicks.len();
                                                                    let (_, block_resp) = ui
                                                                        .row()
                                                                        .w_fill()
                                                                        .items_center()
                                                                        .justify_start()
                                                                        .gap(6)
                                                                        .px(6)
                                                                        .py(4)
                                                                        .rounded_md()
                                                                        .hover(|style| {
                                                                            style.bg(theme.muted)
                                                                        })
                                                                        .children_with_response(
                                                                            |ui| {
                                                                                ui.column()
                                                                                    .w_fill()
                                                                                    .gap(2)
                                                                                    .children(|ui| {
                                                                                        let parsed = winc_preview::markdown::parse(&block.raw);
                                                                                        render_selectable_markdown(ui, &parsed.blocks, &mut link_clicks);
                                                                                    });
                                                                                ui.icon(IconName::Edit)
                                                                                    .size(12.0)
                                                                                    .text_color(theme.muted_foreground);
                                                                            },
                                                                        );
                                                                    if (block_resp.clicked()
                                                                        || (block_resp.hovered()
                                                                            && ui.input().released))
                                                                        && link_clicks.len()
                                                                            == link_count_before
                                                                    {
                                                                        clicked_block = true;
                                                                        live_edit_request = Some((
                                                                            block.index,
                                                                            block.start,
                                                                            block.end,
                                                                            block.raw.clone(),
                                                                        ));
                                                                    }
                                                                });
                                                            }
                                                            if !editor_rendered {
                                                                if let (Some(edit_idx), Some((edit_start, edit_end))) =
                                                                    (live_editing_block, active_edit_span)
                                                                {
                                                                    render_editor_card(
                                                                        ui,
                                                                        edit_idx,
                                                                        edit_start,
                                                                        edit_end,
                                                                    );
                                                                }
                                                            }
                                                            let (_, append_resp) = ui
                                                                .row()
                                                                .w_fill()
                                                                .items_center()
                                                                .justify_start()
                                                                .gap(6)
                                                                .px(8)
                                                                .py(6)
                                                                .rounded_md()
                                                                .hover(|style| style.bg(theme.muted))
                                                                .children_with_response(|ui| {
                                                                    ui.text(if live_blocks.is_empty() {
                                                                        "+ 添加段落（点击开始编写）"
                                                                    } else {
                                                                        "+ 添加段落"
                                                                    })
                                                                    .text_sm()
                                                                    .muted();
                                                                });
                                                            if append_resp.clicked() {
                                                                live_append_paragraph = true;
                                                            }
                                                        });
                                                });
                                            if live_editing_block.is_some()
                                                && scroll_resp.clicked()
                                                && !clicked_block
                                            {
                                                live_edit_exit = true;
                                            }
                                        } else {
                                            ui.scroll().w_fill().h_fill().children(|ui| {
                                                for block in &live_blocks {
                                                    let parsed =
                                                        winc_preview::markdown::parse(&block.raw);
                                                    render_selectable_markdown(
                                                        ui,
                                                        &parsed.blocks,
                                                        &mut link_clicks,
                                                    );
                                                }
                                            });
                                        }
                                    }
                                }
                            });
                        ui.context_menu(&content_area).children(|ui| {
                            if ui
                                .menu_item("复制")
                                .icon(IconName::Copy)
                                .clicked()
                            {
                                copy_area = true;
                            }
                            ui.menu_separator();
                            if ui
                                .menu_item("刷新")
                                .icon(IconName::Refresh)
                                .clicked()
                            {
                                refresh_doc = true;
                            }
                        });
                    });
            });
        });

        self.docs_tree_width = docs_tree_width;
        self.docs_tree_drag = docs_tree_drag;
        if persist_docs_tree {
            self.settings.docs_tree_width = Some(docs_tree_width);
            self.save_settings();
        }
        if apply_initial_maximized {
            self.docs_window_applied_maximized = true;
        }
        if window_size.0 >= 1.0 && window_size.1 >= 1.0 {
            self.last_docs_window_size = window_size;
            let (clamped_w, clamped_h) =
                session_store::clamp_docs_window_size(window_size.0, window_size.1);
            let max_changed = self.settings.docs_window_maximized != is_maximized;
            let size_changed = !is_maximized
                && (self
                    .settings
                    .docs_window_width
                    .is_none_or(|w| (clamped_w - w).abs() > 0.5)
                    || self
                        .settings
                        .docs_window_height
                        .is_none_or(|h| (clamped_h - h).abs() > 0.5));
            if max_changed || size_changed {
                let now = current_epoch_ms();
                if max_changed
                    || self.last_docs_window_size_save_ms == 0
                    || now.saturating_sub(self.last_docs_window_size_save_ms) >= 400
                {
                    self.settings.docs_window_maximized = is_maximized;
                    if !is_maximized {
                        self.settings.docs_window_width = Some(clamped_w);
                        self.settings.docs_window_height = Some(clamped_h);
                    }
                    self.save_settings();
                    self.last_docs_window_size_save_ms = now;
                }
            }
        }

        if let Some((mode, parent)) = create_request {
            self.docs_create_mode = Some(mode);
            self.docs_create_name.clear();
            self.docs_create_parent = parent;
            self.docs_create_error = None;
        }
        if let Some(target) = rename_target {
            self.docs_rename_input = match &target {
                DocsManageTarget::Folder(folder) => folder.name.clone(),
                DocsManageTarget::Document(document) => doc_title(document),
            };
            self.docs_rename_error = None;
            self.docs_rename_target = Some(target);
        }
        if let Some(target) = delete_target {
            self.docs_delete_target = Some(target);
        }
        if let Some(item) = open_move_dialog {
            self.docs_move_target = Some(item);
        }
        if let Some(item) = self.docs_move_target.clone() {
            ui.open_dialog("docs-move");
            let current_loc = docs_ux::format_target_dir_label(
                &project_name,
                item.current_parent(),
                &self.doc_folders,
            );
            let candidates = docs_ux::eligible_move_target_folders(&item, &self.doc_folders);
            let mut chosen_target: Option<Option<String>> = None;
            let mut cancel_move = false;
            let title = if item.is_folder() {
                format!("移动目录 · {}", item.display_name())
            } else {
                format!("移动文档 · {}", item.display_name())
            };
            ui.dialog("docs-move").title(title).children(|ui| {
                ui.text(format!("当前位置：{current_loc}"))
                    .text_sm()
                    .muted();
                ui.text("请选择目标目录：").text_sm();
                ui.scroll().w_fill().max_h(280.0).gap(4).children(|ui| {
                    let root_is_current = item.current_parent().is_none();
                    let root_label = if root_is_current {
                        "项目根目录（当前位置）"
                    } else {
                        "项目根目录"
                    };
                    if ui
                        .button(root_label)
                        .outline()
                        .small()
                        .w_fill()
                        .disabled(root_is_current)
                        .clicked()
                    {
                        chosen_target = Some(None);
                    }
                    for (fid, path) in &candidates {
                        let is_current = item.current_parent() == Some(fid.as_str());
                        let label = if is_current {
                            format!("{path}（当前位置）")
                        } else {
                            path.clone()
                        };
                        if ui
                            .button(label)
                            .outline()
                            .small()
                            .w_fill()
                            .disabled(is_current)
                            .clicked()
                        {
                            chosen_target = Some(Some(fid.clone()));
                        }
                    }
                });
                ui.row().w_fill().justify_end().gap(8).children(|ui| {
                    if ui.button("取消").ghost().small().clicked() {
                        cancel_move = true;
                    }
                });
            });
            if ui.dialog_dismissed("docs-move") {
                cancel_move = true;
            }
            if cancel_move {
                self.docs_move_target = None;
                ui.close_dialog("docs-move");
            } else if let Some(target_folder) = chosen_target {
                execute_move = Some((item, target_folder));
                self.docs_move_target = None;
                ui.close_dialog("docs-move");
            }
        }
        if let Some((item, target_folder)) = execute_move {
            match docs_ux::validate_move(&item, target_folder.as_deref(), &self.doc_folders) {
                docs_ux::MoveValidation::Valid => {
                    let (parent_type, parent_id) = match target_folder.clone() {
                        Some(fid) => ("folder".to_string(), Some(fid)),
                        None => ("project".to_string(), None),
                    };
                    let target_label = docs_ux::format_target_dir_label(
                        &project_name,
                        target_folder.as_deref(),
                        &self.doc_folders,
                    );
                    match item {
                        docs_ux::DocMoveItem::Document { id, title, .. } => {
                            self.send_cmd(ClientCommand::MoveDocument {
                                project_id: project_id.clone(),
                                document_id: id,
                                parent_type,
                                parent_id,
                            });
                            self.docs_status =
                                Some(format!("正在移动文档「{title}」到「{target_label}」…"));
                        }
                        docs_ux::DocMoveItem::Folder { id, name, .. } => {
                            self.send_cmd(ClientCommand::MoveFolder {
                                project_id: project_id.clone(),
                                folder_id: id,
                                parent_type,
                                parent_id,
                            });
                            self.docs_status =
                                Some(format!("正在移动目录「{name}」到「{target_label}」…"));
                        }
                    }
                }
                docs_ux::MoveValidation::InvalidCycle => {
                    self.docs_status = Some("不能把目录移动到自身或其子目录下".into());
                }
                docs_ux::MoveValidation::NoOp => {}
            }
        }
        if dismiss_remote_conflict {
            self.docs_remote_conflict = false;
        }
        if load_latest_remote {
            self.docs_dirty = false;
            self.refresh_current_document();
        }
        if let Some(path) = copy_doc_path {
            match copy_text_to_clipboard(&path) {
                Ok(()) => {
                    self.docs_status = Some(format!("已复制文档路径：{path}"));
                }
                Err(error) => {
                    self.docs_status = Some(format!("复制失败：{error}"));
                }
            }
        }

        if let Some(mode) = self.docs_create_mode {
            ui.open_dialog("docs-create");
            let title = match mode {
                DocsCreateMode::Document => "新建文档",
                DocsCreateMode::Folder => "新建目录",
            };
            let parent_label = docs_ux::format_target_dir_label(
                &project_name,
                self.docs_create_parent.as_deref(),
                &self.doc_folders,
            );
            let mut name = std::mem::take(&mut self.docs_create_name);
            let create_error = self.docs_create_error.clone();
            let mut submit = false;
            let mut cancel = false;
            let dialog_result = ui.dialog("docs-create").title(title).children(|ui| {
                ui.text(format!("目标目录：{parent_label}"))
                    .text_sm()
                    .muted();
                if let Some(error) = &create_error {
                    ui.text(error.clone()).text_sm().text_color(theme.danger);
                }
                if ui
                    .text_input(&mut name)
                    .placeholder("请输入名称")
                    .autofocus()
                    .submitted()
                {
                    submit = true;
                }
                ui.row()
                    .w_fill()
                    .justify_end()
                    .gap(8)
                    .children(|ui| {
                        if ui.button("取消").ghost().small().clicked() {
                            cancel = true;
                        }
                        if ui.button("创建").primary().small().clicked() {
                            submit = true;
                        }
                    });
            });
            if ui.dialog_dismissed("docs-create") {
                cancel = true;
            }
            if cancel {
                self.docs_create_mode = None;
                self.docs_create_name.clear();
                self.docs_create_parent = None;
                self.docs_create_error = None;
                ui.close_dialog("docs-create");
            } else if dialog_result.is_some() && submit {
                let trimmed = name.trim().to_string();
                if trimmed.is_empty() {
                    self.docs_create_error = Some("名称不能为空".into());
                    self.docs_create_name = name;
                } else {
                    let (parent_type, parent_id) = match self.docs_create_parent.clone() {
                        Some(id) if !id.trim().is_empty() => {
                            (Some("folder".to_string()), Some(id))
                        }
                        _ => (None, None),
                    };
                    match mode {
                        DocsCreateMode::Document => {
                            self.send_cmd(ClientCommand::CreateDocument {
                                project_id: project_id.clone(),
                                title: trimmed.clone(),
                                content: format!("# {trimmed}\n"),
                                partition: "collaborative".to_string(),
                                parent_type,
                                parent_id,
                            });
                            self.docs_status = Some(format!("正在创建文档：{trimmed}"));
                        }
                        DocsCreateMode::Folder => {
                            self.send_cmd(ClientCommand::CreateFolder {
                                project_id: project_id.clone(),
                                name: trimmed.clone(),
                                parent_type,
                                parent_id,
                            });
                            self.docs_status = Some(format!("正在创建目录：{trimmed}"));
                        }
                    }
                    self.docs_create_mode = None;
                    self.docs_create_name.clear();
                    self.docs_create_parent = None;
                    self.docs_create_error = None;
                    ui.close_dialog("docs-create");
                }
            } else {
                self.docs_create_name = name;
            }
        }

        if let Some(target) = self.docs_rename_target.clone() {
            ui.open_dialog("docs-rename");
            let dialog_title = match &target {
                DocsManageTarget::Folder(_) => "重命名文件夹",
                DocsManageTarget::Document(_) => "重命名文档",
            };
            let field_label = match &target {
                DocsManageTarget::Folder(_) => "文件夹名称",
                DocsManageTarget::Document(_) => "文档标题",
            };
            let mut value = std::mem::take(&mut self.docs_rename_input);
            let rename_error = self.docs_rename_error.clone();
            let mut submit = false;
            let mut cancel = false;
            let dialog_result = ui.dialog("docs-rename").title(dialog_title).children(|ui| {
                ui.text(field_label).text_sm().muted();
                if let Some(error) = &rename_error {
                    ui.text(error.clone()).text_sm().text_color(theme.danger);
                }
                if ui
                    .text_input(&mut value)
                    .placeholder("请输入新名称")
                    .autofocus()
                    .submitted()
                {
                    submit = true;
                }
                ui.row().w_fill().justify_end().gap(8).children(|ui| {
                    if ui.button("取消").ghost().small().clicked() {
                        cancel = true;
                    }
                    if ui.button("保存").primary().small().clicked() {
                        submit = true;
                    }
                });
            });
            if ui.dialog_dismissed("docs-rename") {
                cancel = true;
            }
            if cancel {
                self.docs_rename_target = None;
                self.docs_rename_input.clear();
                self.docs_rename_error = None;
                ui.close_dialog("docs-rename");
            } else if dialog_result.is_some() && submit {
                let trimmed = value.trim().to_string();
                if trimmed.is_empty() {
                    self.docs_rename_error = Some("名称不能为空".into());
                    self.docs_rename_input = value;
                } else {
                    match &target {
                        DocsManageTarget::Folder(folder) => {
                            self.send_cmd(ClientCommand::RenameFolder {
                                project_id: project_id.clone(),
                                folder_id: folder.id.clone(),
                                name: trimmed.clone(),
                            });
                            self.docs_status = Some(format!("正在重命名文件夹：{trimmed}"));
                        }
                        DocsManageTarget::Document(document) => {
                            self.send_cmd(ClientCommand::RenameDocument {
                                project_id: project_id.clone(),
                                document_id: document.id.clone(),
                                title: trimmed.clone(),
                            });
                            self.docs_status = Some(format!("正在重命名文档：{trimmed}"));
                        }
                    }
                    self.docs_rename_target = None;
                    self.docs_rename_input.clear();
                    self.docs_rename_error = None;
                    ui.close_dialog("docs-rename");
                }
            } else {
                self.docs_rename_input = value;
            }
        }

        if let Some(target) = self.docs_delete_target.clone() {
            ui.open_dialog("docs-delete");
            let dialog_title = match &target {
                DocsManageTarget::Folder(_) => "删除文件夹",
                DocsManageTarget::Document(_) => "删除文档",
            };
            let name = match &target {
                DocsManageTarget::Folder(folder) => folder.name.clone(),
                DocsManageTarget::Document(document) => doc_title(document),
            };
            let detail = match &target {
                DocsManageTarget::Folder(_) => {
                    "文件夹内的子目录和文档也会一并删除，此操作不可撤销。"
                }
                DocsManageTarget::Document(_) => "删除后无法恢复，此操作不可撤销。",
            };
            let mut confirm = false;
            let mut cancel = false;
            let dialog_result = ui.dialog("docs-delete").title(dialog_title).children(|ui| {
                ui.text(format!("确定要删除「{name}」吗？")).font_semibold();
                ui.text(detail).text_sm().muted();
                ui.row().w_fill().justify_end().gap(8).children(|ui| {
                    if ui.button("取消").ghost().small().clicked() {
                        cancel = true;
                    }
                    if ui.button("删除").danger().small().clicked() {
                        confirm = true;
                    }
                });
            });
            if ui.dialog_dismissed("docs-delete") {
                cancel = true;
            }
            if cancel {
                self.docs_delete_target = None;
                ui.close_dialog("docs-delete");
            } else if dialog_result.is_some() && confirm {
                match &target {
                    DocsManageTarget::Folder(folder) => {
                        self.send_cmd(ClientCommand::DeleteFolder {
                            project_id: project_id.clone(),
                            folder_id: folder.id.clone(),
                        });
                        self.docs_status = Some(format!("正在删除文件夹：{}", folder.name));
                    }
                    DocsManageTarget::Document(document) => {
                        self.send_cmd(ClientCommand::DeleteDocument {
                            project_id: project_id.clone(),
                            document_id: document.id.clone(),
                        });
                        self.docs_status = Some(format!("正在删除文档：{}", doc_title(document)));
                    }
                }
                self.docs_delete_target = None;
                ui.close_dialog("docs-delete");
            }
        }

        if let Some((start, end, new_raw)) = live_splice {
            let (updated, next_range) =
                apply_live_block_edit(&self.docs_content_text, start, end, &new_raw);
            self.docs_live_editing_range = Some(next_range);
            if updated != self.docs_content_text {
                self.docs_content_text = updated;
                self.mark_docs_edited();
            }
        }
        if live_editing_block.is_some() && ui.key_pressed(Key::Escape) {
            live_edit_exit = true;
        }
        if live_edit_exit || live_edit_lost_focus {
            self.docs_live_editing_block = None;
            self.docs_live_editing_range = None;
            self.docs_editor_buffer.clear();
        }
        if let Some((index, start, end, raw)) = live_edit_request {
            self.docs_live_editing_block = Some(index);
            self.docs_live_editing_range = Some((start, end));
            self.docs_editor_buffer = normalize_newlines(&raw);
        }
        if live_append_paragraph {
            if !self.docs_content_text.is_empty() {
                if !self.docs_content_text.ends_with('\n') {
                    self.docs_content_text.push('\n');
                }
                if !self.docs_content_text.ends_with("\n\n") {
                    self.docs_content_text.push('\n');
                }
            }
            self.docs_content_text.push_str("新段落");
            let blocks = split_markdown_blocks(&self.docs_content_text);
            if let Some(last) = blocks.last() {
                self.docs_live_editing_block = Some(last.index);
                self.docs_live_editing_range = Some((last.start, last.end));
                self.docs_editor_buffer = normalize_newlines(&last.raw);
            }
            self.mark_docs_edited();
        }
        if doc_edited {
            if self.docs_content_text.contains('\r') {
                self.docs_content_text = normalize_newlines(&self.docs_content_text);
            }
            self.mark_docs_edited();
        }
        self.image_preview = image_preview;
        self.doc_code_edit_mode = doc_code_edit_mode;
        if toggle_edit && can_edit {
            self.docs_editing = !self.docs_editing;
            self.docs_live_editing_block = None;
            self.docs_live_editing_range = None;
            self.docs_editor_buffer.clear();
            if !self.docs_editing
                && self.docs_preview_kind == PreviewKind::Office
                && self.docs_office_source_editable()
            {
                self.reparse_current_office_preview();
            }
        }
        if toggle_code_edit && code_preview_file {
            self.doc_code_edit_mode = !self.doc_code_edit_mode;
            self.docs_live_editing_block = None;
            self.docs_live_editing_range = None;
            self.docs_editor_buffer.clear();
            self.image_preview.reset_fit();
        }
        if let Some(delta) = image_gallery_delta {
            let next_doc = current.and_then(|doc| {
                step_doc_image_gallery(&documents, doc, delta)
            });
            if let Some(doc) = next_doc {
                select_doc = Some(doc);
            }
        }
        if let Some(folder_id) = select_folder {
            self.docs_selected_folder = Some(folder_id);
        }
        if let Some(folder_id) = toggle_folder {
            if !self.expanded_folders.remove(&folder_id) {
                self.expanded_folders.insert(folder_id);
            }
        }
        if let Some(doc) = select_doc {
            self.select_document(doc);
        }
        if save_shortcut && can_edit || save_now || retry_save {
            self.start_docs_save();
        }
        if retry_load || refresh_doc {
            self.refresh_current_document();
        }
        if let Some(target) = pick_upload_target {
            let picked = rfd::FileDialog::new()
                .set_title("选择要上传到项目文档的文件")
                .pick_files();
            if let Some(paths) = picked
                && !paths.is_empty()
            {
                upload_request = Some((target, paths));
            }
        }
        if let Some((target, paths)) = upload_request {
            self.start_project_doc_upload(project_id.clone(), target, paths);
        }
        if files_hovering {
            let target_label = upload_target_folder
                .as_ref()
                .and_then(|id| self.doc_folders.iter().find(|folder| &folder.id == id))
                .map(|folder| folder.name.trim().to_string())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| "项目根目录".to_string());
            ui.overlay(Place::Center)
                .p(18)
                .bg_surface()
                .bordered()
                .rounded_lg()
                .shadow_lg()
                .children(|ui| {
                    ui.row().items_center().gap(8).children(|ui| {
                        ui.icon(IconName::Upload)
                            .size(18.0)
                            .text_color(theme.accent);
                        ui.text(format!("松开鼠标即可上传到「{target_label}」"))
                            .font_semibold();
                    });
                });
        }
        if fetch_docs {
            self.docs_status = Some("正在刷新项目文档…".into());
            self.docs_loaded_project = None;
            self.docs_load_error = None;
            self.send_cmd(ClientCommand::FetchProjectDocs {
                project_id: project_id.clone(),
            });
        }
        if quote_doc {
            self.quote_document_to_chat();
        }
        if let Some(title) = quote_title {
            self.quote_document_title_to_chat(&title);
        }
        if let Some(text) = copy_text {
            match copy_text_to_clipboard(&text) {
                Ok(()) => self.docs_status = Some("已复制到剪贴板".into()),
                Err(error) => {
                    self.docs_status =
                        Some(sanitize_user_feedback(&format!("复制失败：{error}")));
                }
            }
        }
        if copy_all {
            let text = if let Some(preview) = self.docs_office.as_ref() {
                preview.plain_text()
            } else {
                self.docs_content_text.clone()
            };
            match copy_text_to_clipboard(&text) {
                Ok(()) => self.docs_status = Some("已复制全文到剪贴板".into()),
                Err(error) => {
                    self.docs_status =
                        Some(sanitize_user_feedback(&format!("复制失败：{error}")));
                }
            }
        }
        if copy_area {
            let text = if let Some(preview) = self.docs_office.as_ref() {
                preview.plain_text()
            } else if !self.docs_content_text.is_empty() {
                self.docs_content_text.clone()
            } else {
                self.docs_current
                    .as_ref()
                    .map(document_display_name)
                    .unwrap_or_default()
            };
            match copy_text_to_clipboard(&text) {
                Ok(()) => self.docs_status = Some("已复制到剪贴板".into()),
                Err(error) => {
                    self.docs_status =
                        Some(sanitize_user_feedback(&format!("复制失败：{error}")));
                }
            }
        }
        if open_system {
            self.open_current_doc_with_system();
        }
        if open_media_player {
            self.open_current_media_with_player();
        }
        if save_local {
            self.save_current_doc_locally();
        }
        for click in link_clicks {
            let current_doc = self.docs_current.clone();
            self.handle_doc_link_click(ui, click, current_doc, None);
        }
        if let Some(doc_id) = open_new_doc_window {
            self.open_extra_doc_window(ui, &doc_id);
        }
        match office_action {
            Some(OfficeViewAction::PrevPage) => {
                if self.docs_pdf_page > 0 {
                    self.docs_pdf_page -= 1;
                    self.refresh_pdf_page_bitmap();
                }
            }
            Some(OfficeViewAction::NextPage) => {
                let page_count = match &self.docs_office {
                    Some(OfficePreview::Pdf { page_count, .. }) => *page_count,
                    _ => 0,
                };
                if self.docs_pdf_page + 1 < page_count {
                    self.docs_pdf_page += 1;
                    self.refresh_pdf_page_bitmap();
                }
            }
            Some(OfficeViewAction::SelectSheet(index)) => {
                self.docs_sheet_index = index;
            }
            Some(OfficeViewAction::OpenSystem) => {
                self.open_current_doc_with_system();
            }
            None => {}
        }
        let office_zoom = office_zoom.clamp(0.5, 3.0);
        if (office_zoom - self.docs_office_zoom).abs() > f32::EPSILON {
            self.docs_office_zoom = office_zoom;
            if matches!(
                self.docs_office,
                Some(OfficePreview::Pdf { page_count, .. }) if page_count > 0
            ) {
                self.refresh_pdf_page_bitmap();
            }
        }
        if sheet_index != self.docs_sheet_index && office_action.is_none() {
            self.docs_sheet_index = sheet_index;
        }
    }
}

struct MessageCardResult {
    quote_requested: bool,
    copy_raw: Option<String>,
    open_url: Option<String>,
    save_attachment: Option<ChatAttachment>,
    attachment_fetches: Vec<(String, String)>,
    retry_attachment_fetches: Vec<(String, String)>,
    open_media: Option<ChatAttachment>,
    open_chat_attachment: Option<ChatAttachment>,
    open_image: Option<(String, String)>,
    open_docs: bool,
    open_bot_task: Option<String>,
    topic_click: Option<String>,
    toggle_expand: bool,
    /// Quoted message id to jump to (clicked reply header).
    jump_to_message: Option<String>,
}

impl MessageCardResult {
    fn new() -> Self {
        Self {
            quote_requested: false,
            jump_to_message: None,
            copy_raw: None,
            open_url: None,
            save_attachment: None,
            attachment_fetches: Vec::new(),
            retry_attachment_fetches: Vec::new(),
            open_media: None,
            open_chat_attachment: None,
            open_image: None,
            open_docs: false,
            open_bot_task: None,
            topic_click: None,
            toggle_expand: false,
        }
    }
}

/// Returns the lowercased extension (without the dot) of a filename, ignoring path components.
fn attachment_extension_lower(filename: &str) -> String {
    let base = filename
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or(filename)
        .trim();
    base.rsplit_once('.')
        .map(|(_, ext)| ext.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

fn is_markdown_file_name(name: &str) -> bool {
    let ext = attachment_extension_lower(name);
    if matches!(ext.as_str(), "md" | "mdx" | "markdown" | "mdown" | "mkd" | "mkdn") {
        return true;
    }
    winc_preview::markdown::is_markdown(Path::new(name))
}

/// Maps a known raster image filename (case-insensitive) to its MIME type.
fn raster_image_mime_for_filename(filename: &str) -> Option<&'static str> {
    match attachment_extension_lower(filename).as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        _ => None,
    }
}

fn is_raster_image_filename(filename: &str) -> bool {
    raster_image_mime_for_filename(filename).is_some()
}

/// Decodes a chat attachment image (raster or SVG) into a bitmap.
fn decode_attachment_image(
    filename: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Result<cpui::Bitmap, String> {
    let mime = mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.contains("svg") || preview::is_svg_path(Path::new(filename)) {
        return preview::decode_svg_bitmap(&String::from_utf8_lossy(bytes));
    }
    preview::decode_image_bitmap(bytes)
}

/// Classification used by the "打开" button: built-in preview window vs. OS default app.
fn route_chat_attachment_open(attachment: &ChatAttachment) -> ChatAttachmentOpenRoute {
    let ext = attachment_extension_lower(&attachment.filename);
    if matches!(
        ext.as_str(),
        "txt" | "text"
            | "log"
            | "md"
            | "mdx"
            | "markdown"
            | "mdown"
            | "mkd"
            | "mkdn"
            | "rs"
            | "py"
            | "pyi"
            | "pyw"
            | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "go"
            | "java"
            | "kt"
            | "kts"
            | "c"
            | "cc"
            | "cpp"
            | "cxx"
            | "h"
            | "hh"
            | "hpp"
            | "cs"
            | "sql"
            | "sh"
            | "bash"
            | "zsh"
            | "swift"
            | "rb"
            | "php"
            | "lua"
            | "dart"
            | "scala"
            | "vue"
            | "svelte"
            | "css"
            | "scss"
            | "less"
            | "json"
            | "jsonc"
            | "json5"
            | "yaml"
            | "yml"
            | "toml"
            | "xml"
            | "ini"
            | "env"
            | "conf"
            | "cfg"
            | "properties"
            | "html"
            | "htm"
            | "xhtml"
            | "svg"
            | "xls"
            | "xlsx"
            | "xlsm"
            | "csv"
            | "tsv"
            | "tab"
            | "docx"
            | "docm"
            | "dotx"
            | "dotm"
            | "pptx"
            | "pptm"
            | "pdf"
    ) {
        return ChatAttachmentOpenRoute::BuiltinPreview;
    }
    // Known binary/archive/executable extensions always open with the OS application.
    if matches!(
        ext.as_str(),
        "zip" | "gz"
            | "tgz"
            | "tar"
            | "bz2"
            | "xz"
            | "7z"
            | "rar"
            | "exe"
            | "msi"
            | "dll"
            | "bin"
            | "so"
            | "dylib"
            | "dmg"
            | "pkg"
            | "deb"
            | "rpm"
            | "apk"
            | "iso"
            | "doc"
            | "ppt"
    ) {
        return ChatAttachmentOpenRoute::SystemOpen;
    }
    let mime = attachment
        .mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.starts_with("text/")
        || mime == "image/svg+xml"
        || mime == "application/pdf"
        || mime == "application/json"
        || mime == "application/xml"
        || mime == "application/yaml"
        || mime == "application/x-yaml"
        || mime == "application/toml"
        || mime == "application/msword"
        || mime == "application/vnd.ms-excel"
        || mime == "application/vnd.ms-powerpoint"
        || mime
            == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        || mime
            == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        || mime
            == "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    {
        return ChatAttachmentOpenRoute::BuiltinPreview;
    }
    ChatAttachmentOpenRoute::SystemOpen
}

/// Cache lookup for chat attachments: in-memory cached path first, then deterministic disk
/// cache path under the app's media temp directory.
fn resolve_cached_attachment_path(
    memory: &HashMap<String, PathBuf>,
    cache: &MediaTempCache,
    attachment: &ChatAttachment,
) -> Option<PathBuf> {
    let id = attachment.id.trim();
    if id.is_empty() {
        return None;
    }
    if let Some(path) = memory.get(id)
        && path.is_file()
    {
        return Some(path.clone());
    }
    let candidate = cache.cached_path(id, {
        let trimmed = attachment.filename.trim();
        if trimmed.is_empty() { "media.bin" } else { trimmed }
    });
    candidate.is_file().then_some(candidate)
}

/// Opens a cached local file with the OS default app on a detached background thread so the UI
/// thread never blocks.
fn spawn_open_with_system(path: PathBuf) {
    let _ = std::thread::Builder::new()
        .name("gteam-open-attachment".to_string())
        .spawn(move || {
            let _ = open::that_detached(&path);
        });
}

fn attachment_media_kind(attachment: &ChatAttachment) -> Option<MediaKind> {
    let declared = attachment.media_kind.trim().to_ascii_lowercase();
    let mime = attachment.mime_type.to_ascii_lowercase();
    let mime = mime.split(';').next().unwrap_or("").trim().to_string();
    // Bug #8: an attachment whose MIME or filename is clearly an image must always render as an
    // image even when the server returned an unexpected or missing `mediaKind`.
    if mime.starts_with("image/") || is_raster_image_filename(&attachment.filename) {
        return Some(MediaKind::Image);
    }
    // The server explicitly classifies generic attachments as `mediaKind: "file"`; always show
    // them as a Telegram-style file card instead of guessing from extension/MIME.
    if declared == "file" {
        return None;
    }
    let mime_kind = if mime.starts_with("audio/") {
        Some(MediaKind::Audio)
    } else if mime.starts_with("video/") {
        Some(MediaKind::Video)
    } else {
        None
    };
    let ext_kind = native_io::media_spec_for(&attachment.filename, None)
        .ok()
        .map(|spec| spec.media_kind);
    if let Some(kind) = mime_kind.or(ext_kind) {
        return Some(kind);
    }
    let base = attachment
        .filename
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or("")
        .trim();
    let ext = base
        .rsplit_once('.')
        .map(|(_, ext)| ext.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let known_non_media_ext = matches!(
        ext.as_str(),
        "doc"
            | "docx"
            | "pdf"
            | "xls"
            | "xlsx"
            | "ppt"
            | "pptx"
            | "txt"
            | "md"
            | "markdown"
            | "csv"
            | "json"
            | "zip"
            | "gz"
            | "tar"
            | "7z"
            | "rar"
            | "py"
            | "js"
            | "ts"
            | "rs"
            | "go"
            | "java"
            | "html"
            | "htm"
            | "xml"
            | "svg"
    );
    let mime_is_known_non_media = !mime.is_empty() && mime != "application/octet-stream";
    if mime_is_known_non_media || known_non_media_ext {
        return None;
    }
    match declared.as_str() {
        // A declared image is only trusted when no generic octet-stream MIME contradicts it; a
        // server-side default `mediaKind: "image"` must not hide uploaded documents.
        "image" if mime.is_empty() => Some(MediaKind::Image),
        "audio" => Some(MediaKind::Audio),
        "video" => Some(MediaKind::Video),
        _ => None,
    }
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

#[allow(dead_code)]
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
    [
        ".md", ".markdown", ".txt", ".doc", ".docx", ".pdf", ".xlsx", ".pptx",
        ".csv", ".json", ".py", ".js", ".ts", ".rs", ".go", ".java",
    ]
    .iter()
    .any(|ext| name.ends_with(ext))
}

fn self_mention_names(me: &User) -> Vec<String> {
    let mut names = Vec::new();
    let name = me.name.trim().to_lowercase();
    if !name.is_empty() {
        names.push(name);
    }
    if let Some((prefix, _)) = me.email.trim().split_once('@') {
        let prefix = prefix.trim().to_lowercase();
        if !prefix.is_empty() && !names.contains(&prefix) {
            names.push(prefix);
        }
    }
    for common in ["所有人", "all"] {
        if !names.contains(&common.to_string()) {
            names.push(common.to_string());
        }
    }
    names
}

fn run_is_self_mention(run: &ChatMdRun, names: &[String]) -> bool {
    if !run.style.mention {
        return false;
    }
    let token = run
        .text
        .trim_start_matches('@')
        .trim()
        .to_lowercase();
    names.iter().any(|name| name == &token)
}

fn message_context_menu(
    ui: &mut Ui<'_>,
    target: &cpui::Response,
    message: &ChatMessage,
    result: &mut MessageCardResult,
) {
    ui.context_menu(target).children(|ui| {
        if ui
            .menu_item("复制原文")
            .icon(IconName::Copy)
            .clicked()
        {
            result.copy_raw = Some(message.content.clone());
        }
        if ui
            .menu_item("回复 / 引用")
            .icon(IconName::Quote)
            .clicked()
        {
            result.quote_requested = true;
        }
        if let Some(first) = message.attachments.first() {
            ui.menu_separator();
            if ui
                .menu_item("查看大图 / 打开")
                .icon(IconName::ExternalLink)
                .clicked()
            {
                open_attachment_preview(first, result);
            }
            if ui
                .menu_item("保存附件")
                .icon(IconName::Download)
                .clicked()
            {
                result.save_attachment = Some(first.clone());
            }
        }
    });
}

fn render_chat_md_lines(
    ui: &mut Ui<'_>,
    lines: &[ChatMdLine],
    self_mention_names: &[String],
    message: &ChatMessage,
    result: &mut MessageCardResult,
    text_size: Option<f32>,
    force_bold: bool,
) {
    if lines.is_empty() || lines.iter().all(Vec::is_empty) {
        return;
    }
    let theme = ui.theme();
    let mut paragraph = ui
        .rich_text::<String>(|t| {
            for (line_index, line) in lines.iter().enumerate() {
                if line_index > 0 {
                    t.text("\n");
                }
                for run in line {
                    if run.text.is_empty() {
                        continue;
                    }
                    let is_self = run_is_self_mention(run, self_mention_names);
                    if run.link.is_none() && !run.style.code && !is_self && !run.style.mention {
                        let pieces = split_inline_topics(&run.text);
                        if pieces.iter().any(|piece| piece.1) {
                            for (piece, is_topic) in pieces {
                                if piece.is_empty() {
                                    continue;
                                }
                                let mut text_run = if is_topic {
                                    let topic = piece.trim_start_matches('#').to_string();
                                    t.tag(piece.as_str(), format!("topic:{topic}"))
                                        .bg(theme.accent.alpha(0.18))
                                        .text_color(theme.accent)
                                } else {
                                    t.text(piece.as_str())
                                };
                                if force_bold || run.style.bold {
                                    text_run = text_run.font_bold();
                                }
                                if run.style.italic {
                                    text_run = text_run.italic();
                                }
                            }
                            continue;
                        }
                    }
                    let mut text_run = if let Some(url) = &run.link {
                        t.link(run.text.as_str(), url.clone())
                    } else if run.style.code {
                        t.code(run.text.as_str())
                            .bg(if theme.is_dark() {
                                cpui::Color::hex(0x0f172a).alpha(0.55)
                            } else {
                                cpui::Color::hex(0xffffff).alpha(0.78)
                            })
                            .text_color(if theme.is_dark() {
                                cpui::Color::hex(0xf8fafc)
                            } else {
                                cpui::Color::hex(0x0f172a)
                            })
                    } else if is_self {
                        t.tag(run.text.as_str(), run.text.clone())
                            .bg(theme.warning.alpha(0.26))
                            .text_color(theme.danger)
                    } else if run.style.mention {
                        t.text(run.text.as_str()).text_color(theme.accent)
                    } else {
                        t.text(run.text.as_str())
                    };
                    if force_bold || run.style.bold {
                        text_run = text_run.font_bold();
                    }
                    if run.style.italic {
                        text_run = text_run.italic();
                    }
                }
            }
        })
        .w_fill()
        .selectable();
    if let Some(size) = text_size {
        paragraph = paragraph.text_size(size);
    }
    paragraph = paragraph.line_height(22.0);
    let (clicked, response) = paragraph.key_with_response();
    if let Some(key) = clicked {
        if let Some(topic) = key.strip_prefix("topic:") {
            if !topic.is_empty() {
                result.topic_click = Some(topic.to_string());
            }
        } else if let Some(url) = chat_markdown::safe_link_url(&key) {
            result.open_url = Some(url);
        }
    }
    message_context_menu(ui, &response, message, result);
}

fn render_chat_md_blocks(
    ui: &mut Ui<'_>,
    blocks: &[ChatMdBlock],
    self_mention_names: &[String],
    message: &ChatMessage,
    result: &mut MessageCardResult,
    font_size: docs_ux::ChatFontSize,
) {
    let theme = ui.theme();
    let body_px = font_size.body_px();
    let code_px = font_size.code_px();
    for block in blocks {
        match block {
            ChatMdBlock::Paragraph(lines) => {
                render_chat_md_lines(
                    ui,
                    lines,
                    self_mention_names,
                    message,
                    result,
                    Some(body_px),
                    false,
                );
            }
            ChatMdBlock::Heading { level, lines } => {
                let size = font_size.heading_px(*level);
                render_chat_md_lines(
                    ui,
                    lines,
                    self_mention_names,
                    message,
                    result,
                    Some(size),
                    true,
                );
            }
            ChatMdBlock::Code { lang, lines } => {
                let max_line_w = lines
                    .iter()
                    .map(|line| {
                        docs_ux::estimate_text_width_px(line, code_px * 0.64, code_px * 1.15)
                    })
                    .fold(0.0f32, f32::max);
                let inner_w = (max_line_w + 18.0).max((ui.available_width() - 24.0).max(200.0));
                ui.column()
                    .w_fill()
                    .p(8)
                    .gap(4)
                    .bg(theme.muted)
                    .border(1, theme.border)
                    .rounded(8)
                    .children(|ui| {
                        if !lang.trim().is_empty() {
                            ui.text(lang.trim()).text_sm().muted();
                        }
                        if lines.is_empty() {
                            ui.text("（空代码块）").text_sm().muted();
                        } else {
                            ui.scroll()
                                .both_axes()
                                .w_fill()
                                .max_h(360.0)
                                .children(|ui| {
                                    ui.column().w(inner_w).gap(2).children(|ui| {
                                        for line in lines {
                                            let shown = if line.is_empty() {
                                                " ".to_string()
                                            } else {
                                                line.clone()
                                            };
                                            ui.text(shown)
                                                .mono()
                                                .text_size(code_px)
                                                .selectable()
                                                .w(inner_w);
                                        }
                                    });
                                });
                        }
                    });
            }
            ChatMdBlock::Quote(inner) => {
                let dark = theme.is_dark();
                ui.row()
                    .w_fill()
                    .items_stretch()
                    .gap(8)
                    .p(8)
                    .bg(if dark {
                        cpui::Color::hex(0x0f172a).alpha(0.42)
                    } else {
                        cpui::Color::hex(0xffffff).alpha(0.72)
                    })
                    .border(
                        1,
                        if dark {
                            theme.accent.alpha(0.55)
                        } else {
                            theme.accent.alpha(0.38)
                        },
                    )
                    .rounded_md()
                    .children(|ui| {
                        ui.column()
                            .w(3.0)
                            .bg(theme.accent.alpha(if dark { 0.9 } else { 0.75 }))
                            .rounded_full();
                        ui.column().w_fill().gap(4).children(|ui| {
                            render_chat_md_blocks(
                                ui,
                                inner,
                                self_mention_names,
                                message,
                                result,
                                font_size,
                            );
                        });
                    });
            }
            ChatMdBlock::List {
                ordered,
                start,
                items,
            } => {
                for (index, item) in items.iter().enumerate() {
                    let marker = if let Some(done) = item.task {
                        if done {
                            "☑".to_string()
                        } else {
                            "☐".to_string()
                        }
                    } else if *ordered {
                        format!("{}.", start.saturating_add(index as u64))
                    } else {
                        "•".to_string()
                    };
                    ui.row().w_fill().items_start().gap(6).children(|ui| {
                        ui.text(marker).text_sm().selectable();
                        ui.column().w_fill().gap(2).children(|ui| {
                            render_chat_md_lines(
                                ui,
                                &item.lines,
                                self_mention_names,
                                message,
                                result,
                                None,
                                false,
                            );
                        });
                    });
                }
            }
            ChatMdBlock::Rule => {
                ui.separator();
            }
        }
    }
}

fn render_chat_markdown(
    ui: &mut Ui<'_>,
    markdown: Option<&ChatMarkdown>,
    content: &str,
    self_mention_names: &[String],
    message: &ChatMessage,
    result: &mut MessageCardResult,
    font_size: docs_ux::ChatFontSize,
) {
    if content.is_empty() {
        return;
    }
    match markdown {
        Some(markdown) => render_chat_md_blocks(
            ui,
            &markdown.blocks,
            self_mention_names,
            message,
            result,
            font_size,
        ),
        None => {
            let response = ui
                .text(content)
                .text_size(font_size.body_px())
                .selectable()
                .response();
            message_context_menu(ui, &response, message, result);
        }
    }
}

fn render_image_error_card(
    ui: &mut Ui<'_>,
    attachment: &ChatAttachment,
    error: &str,
    result: &mut MessageCardResult,
    width: f32,
    height: f32,
) {
    let theme = ui.theme();
    let can_retry = !attachment.id.is_empty() && !attachment.url.is_empty();
    ui.column()
        .w(width)
        .h(height)
        .items_center()
        .justify_center()
        .gap(6)
        .p(6)
        .bg(theme.muted)
        .border(1, theme.border)
        .rounded(8)
        .children(|ui| {
            ui.text("图片加载失败")
                .text_sm()
                .font_medium()
                .text_color(theme.danger);
            let detail = sanitize_user_feedback(error);
            if !detail.trim().is_empty() {
                ui.text(detail).text_size(10.0).muted().truncate();
            }
            ui.row().items_center().gap(6).children(|ui| {
                if ui
                    .button("重试")
                    .primary()
                    .small()
                    .disabled(!can_retry)
                    .clicked()
                    && can_retry
                {
                    result
                        .retry_attachment_fetches
                        .push((attachment.id.clone(), attachment.url.clone()));
                }
                if ui.button("保存原图").outline().small().clicked() {
                    result.save_attachment = Some(attachment.clone());
                }
            });
        });
}

fn render_images(
    ui: &mut Ui<'_>,
    images: &[&ChatAttachment],
    bitmaps: &HashMap<String, cpui::Bitmap>,
    bitmap_errors: &HashMap<String, String>,
    result: &mut MessageCardResult,
) {
    let theme = ui.theme();
    if images.len() == 1 {
        let attachment = images[0];
        if let Some(bitmap) = bitmaps.get(&attachment.id) {
            let (bw, bh) = bitmap.size();
            let (dw, dh) = telegram_image_box(bw, bh);
            let (_, image_response) = ui
                .column()
                .w(dw)
                .h(dh)
                .rounded(8)
                .overflow_hidden()
                .hover(|style| style.opacity(0.9))
                .children_with_response(|ui| {
                    ui.image(bitmap)
                        .size(dw, dh)
                        .alt(attachment.filename.as_str());
                });
            if image_response.clicked() {
                result.open_image =
                    Some((attachment.id.clone(), attachment.filename.clone()));
            }
        } else if let Some(error) = bitmap_errors.get(&attachment.id) {
            render_image_error_card(ui, attachment, error, result, 250.0, 168.0);
        } else {
            ui.column()
                .w(240.0)
                .h(160.0)
                .items_center()
                .justify_center()
                .bg(theme.muted)
                .border(1, theme.border)
                .rounded(8)
                .children(|ui| {
                    ui.text(format!("[图片] {}（加载中…）", attachment.filename))
                        .text_sm()
                        .muted();
                });
            if !attachment.id.is_empty() && !attachment.url.is_empty() {
                result
                    .attachment_fetches
                    .push((attachment.id.clone(), attachment.url.clone()));
            }
        }
        return;
    }
    ui.grid_cols(2).w_fill().gap(4).children(|ui| {
        for attachment in images {
            if let Some(bitmap) = bitmaps.get(&attachment.id) {
                let (bw, bh) = bitmap.size();
                let (dw, dh) = telegram_grid_image_box(bw, bh);
                let (_, image_response) = ui
                    .column()
                    .w(dw)
                    .h(dh)
                    .rounded(8)
                    .overflow_hidden()
                    .hover(|style| style.opacity(0.9))
                    .children_with_response(|ui| {
                        ui.image(bitmap)
                            .size(dw, dh)
                            .alt(attachment.filename.as_str());
                    });
                if image_response.clicked() {
                    result.open_image =
                        Some((attachment.id.clone(), attachment.filename.clone()));
                }
            } else if let Some(error) = bitmap_errors.get(&attachment.id) {
                render_image_error_card(ui, attachment, error, result, 150.0, 140.0);
            } else {
                ui.column()
                    .w(150.0)
                    .h(110.0)
                    .items_center()
                    .justify_center()
                    .bg(theme.muted)
                    .border(1, theme.border)
                    .rounded(8)
                    .children(|ui| {
                        ui.text("图片加载中…").text_sm().muted();
                    });
                if !attachment.id.is_empty() && !attachment.url.is_empty() {
                    result
                        .attachment_fetches
                        .push((attachment.id.clone(), attachment.url.clone()));
                }
            }
        }
    });
}

fn render_video_card(
    ui: &mut Ui<'_>,
    attachment: &ChatAttachment,
    downloading: bool,
    result: &mut MessageCardResult,
) {
    let size_label = format_human_size(attachment.size_bytes);
    let downloadable = !attachment.id.is_empty() && !attachment.url.is_empty();
    let mut open = false;
    let (_, card_response) = ui
        .stack()
        .w(280.0)
        .rounded(8)
        .overflow_hidden()
        .hover(|style| style.opacity(0.94))
        .children_with_response(|ui| {
            ui.column()
                .w_fill()
                .h(158.0)
                .items_center()
                .justify_center()
                .bg(cpui::Color::hex(0x17191f))
                .children(|ui| {
                    let (_, play_response) = ui
                        .column()
                        .size(44.0, 44.0)
                        .rounded_full()
                        .bg(cpui::Color {
                            r: 1.0,
                            g: 1.0,
                            b: 1.0,
                            a: 0.22,
                        })
                        .items_center()
                        .justify_center()
                        .hover(|style| {
                            style.bg(cpui::Color {
                                r: 1.0,
                                g: 1.0,
                                b: 1.0,
                                a: 0.32,
                            })
                        })
                        .children_with_response(|ui| {
                            ui.icon(if downloading {
                                IconName::Loader
                            } else {
                                IconName::Play
                            })
                            .size(20.0)
                            .text_color(cpui::Color::hex(0xffffff));
                        });
                    if play_response.clicked() {
                        open = true;
                    }
                });
            ui.row()
                .absolute()
                .bottom(8)
                .right(8)
                .px(8)
                .py(2)
                .rounded_full()
                .bg(cpui::Color {
                    r: 0.0,
                    g: 0.0,
                    b: 0.0,
                    a: 0.55,
                })
                .children(|ui| {
                    ui.text(format!("视频 · {size_label}"))
                        .text_sm()
                        .text_color(cpui::Color::hex(0xffffff));
                });
        });
    if card_response.clicked() {
        open = true;
    }
    if open && downloadable && !downloading {
        result.open_media = Some(attachment.clone());
    }
}

fn render_audio_card(
    ui: &mut Ui<'_>,
    attachment: &ChatAttachment,
    downloading: bool,
    result: &mut MessageCardResult,
) {
    let theme = ui.theme();
    let downloadable = !attachment.id.is_empty() && !attachment.url.is_empty();
    let mut open = false;
    let (_, bar_response) = ui
        .row()
        .w(252.0)
        .h(48.0)
        .items_center()
        .gap(10)
        .px(10)
        .py(6)
        .bg(theme.muted)
        .border(1, theme.border)
        .rounded(8)
        .hover(|style| style.bg(theme.surface))
        .children_with_response(|ui| {
            let (_, play_response) = ui
                .column()
                .size(36.0, 36.0)
                .rounded_full()
                .bg(theme.accent)
                .items_center()
                .justify_center()
                .hover(|style| style.opacity(0.9))
                .children_with_response(|ui| {
                    ui.icon(if downloading {
                        IconName::Loader
                    } else {
                        IconName::Play
                    })
                    .size(16.0)
                    .text_color(theme.accent_foreground);
                });
            if play_response.clicked() {
                open = true;
            }
            ui.column().w_fill().gap(5).children(|ui| {
                ui.row()
                    .w_fill()
                    .h(3.0)
                    .rounded_full()
                    .bg(theme.border)
                    .children(|ui| {
                        ui.column()
                            .w(18.0)
                            .h(3.0)
                            .rounded_full()
                            .bg(theme.accent)
                            .children(|_| {});
                    });
                ui.row().w_fill().items_center().gap(6).children(|ui| {
                    ui.text(&attachment.filename).text_sm().truncate();
                    ui.text(format_human_size(attachment.size_bytes))
                        .text_sm()
                        .muted();
                });
            });
        });
    if bar_response.clicked() {
        open = true;
    }
    if open && downloadable && !downloading {
        result.open_media = Some(attachment.clone());
    }
}

/// Icon, color and optional short type badge for a folder/file in the document tree.
fn doc_tree_icon_spec(
    is_folder: bool,
    expanded: bool,
    file_name: &str,
) -> (IconName, cpui::Color, Option<&'static str>) {
    if is_folder {
        let icon = if expanded {
            IconName::FolderOpen
        } else {
            IconName::Folder
        };
        return (icon, cpui::Color::hex(0xd97706), None);
    }
    let ext = attachment_extension_lower(file_name);
    match ext.as_str() {
        "md" | "mdx" | "markdown" => (
            IconName::FileMarkdown,
            cpui::Color::hex(0x4f46e5),
            None,
        ),
        "doc" | "docx" | "rtf" | "odt" => (
            IconName::FileText,
            cpui::Color::hex(0x2563eb),
            Some("Word"),
        ),
        "xls" | "xlsx" | "xlsm" | "csv" | "tsv" | "ods" => (
            IconName::Table,
            cpui::Color::hex(0x16a34a),
            None,
        ),
        "ppt" | "pptx" | "odp" => (
            IconName::FileText,
            cpui::Color::hex(0xea580c),
            Some("PPT"),
        ),
        "pdf" => (
            IconName::FileText,
            cpui::Color::hex(0xdc2626),
            Some("PDF"),
        ),
        "rs" | "py" | "pyi" | "pyw" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs"
        | "go" | "java" | "kt" | "kts" | "c" | "cc" | "cpp" | "cxx" | "h" | "hh"
        | "hpp" | "cs" | "sql" | "sh" | "bash" | "zsh" | "swift" | "rb" | "php"
        | "lua" | "dart" | "scala" => (
            IconName::FileCode,
            cpui::Color::hex(0x7c3aed),
            None,
        ),
        "json" | "yaml" | "yml" | "toml" | "xml" | "ini" | "env" | "conf" | "cfg"
        | "properties" => (
            IconName::FileCode,
            cpui::Color::hex(0x0284c7),
            None,
        ),
        "html" | "htm" | "xhtml" => (
            IconName::Code,
            cpui::Color::hex(0xf97316),
            None,
        ),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg" | "ico" | "bmp" => (
            IconName::Image,
            cpui::Color::hex(0x0d9488),
            None,
        ),
        "mp3" | "wav" | "m4a" | "ogg" | "flac" | "aac" => (
            IconName::FileAudio,
            cpui::Color::hex(0xdb2777),
            None,
        ),
        "mp4" | "mov" | "webm" | "mkv" | "avi" => (
            IconName::FileVideo,
            cpui::Color::hex(0x9333ea),
            None,
        ),
        "zip" | "tar" | "gz" | "tgz" | "7z" | "rar" | "bz2" | "xz" => (
            IconName::Archive,
            cpui::Color::hex(0xb45309),
            None,
        ),
        "txt" | "log" => (IconName::FileText, cpui::Color::hex(0x64748b), None),
        _ => (IconName::File, cpui::Color::hex(0x64748b), None),
    }
}

fn file_badge_style(filename: &str, mime_type: &str) -> (cpui::Color, IconName) {
    let lower = filename.to_ascii_lowercase();
    let ext = lower.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
    let mime = mime_type.to_ascii_lowercase();
    match ext {
        "pdf" => (cpui::Color::hex(0xdc2626), IconName::FileText),
        "doc" | "docx" | "rtf" | "odt" => (cpui::Color::hex(0x2563eb), IconName::FileText),
        "xls" | "xlsx" | "csv" | "ods" => (cpui::Color::hex(0x16a34a), IconName::Table),
        "ppt" | "pptx" | "odp" => (cpui::Color::hex(0xea580c), IconName::FileText),
        "zip" | "gz" | "tar" | "7z" | "rar" | "bz2" | "xz" => {
            (cpui::Color::hex(0xd97706), IconName::Archive)
        }
        "py" | "js" | "ts" | "tsx" | "rs" | "go" | "java" | "html" | "htm" | "css"
        | "json" | "xml" | "yaml" | "yml" | "md" | "markdown" | "sh" | "c" | "cpp" => {
            (cpui::Color::hex(0x7c3aed), IconName::FileCode)
        }
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" => {
            (cpui::Color::hex(0x0d9488), IconName::Image)
        }
        _ if mime.contains("pdf") => (cpui::Color::hex(0xdc2626), IconName::FileText),
        _ if mime.starts_with("image/") => (cpui::Color::hex(0x0d9488), IconName::Image),
        _ if mime.starts_with("text/") => (cpui::Color::hex(0x7c3aed), IconName::FileCode),
        _ => (cpui::Color::hex(0x64748b), IconName::File),
    }
}

fn render_file_card(
    ui: &mut Ui<'_>,
    attachment: &ChatAttachment,
    downloading: bool,
    open_error: Option<&str>,
    result: &mut MessageCardResult,
) {
    let theme = ui.theme();
    let (badge_color, icon) = file_badge_style(&attachment.filename, &attachment.mime_type);
    let mut open = false;
    let mut save = false;
    let (_, card_response) = ui
        .row()
        .w(260.0)
        .items_center()
        .gap(10)
        .p(8)
        .bg(theme.surface)
        .border(1, theme.border)
        .rounded(8)
        .hover(|style| style.bg(theme.muted))
        .children_with_response(|ui| {
            ui.column()
                .size(36.0, 36.0)
                .rounded(8)
                .bg(badge_color)
                .items_center()
                .justify_center()
                .children(|ui| {
                    ui.icon(icon)
                        .size(18.0)
                        .text_color(cpui::Color::hex(0xffffff));
                });
            ui.column().w_fill().gap(3).children(|ui| {
                ui.text(&attachment.filename)
                    .text_sm()
                    .font_medium()
                    .truncate();
                ui.row().w_fill().items_center().gap(6).children(|ui| {
                    ui.text(format_human_size(attachment.size_bytes))
                        .text_sm()
                        .muted();
                    ui.spacer();
                    if downloading {
                        ui.text("下载中…").text_sm().muted();
                    } else {
                        if ui.button("打开").ghost().small().clicked() {
                            open = true;
                        }
                        if ui.button("另存").ghost().small().clicked() {
                            save = true;
                        }
                    }
                });
                if !downloading && open_error.is_some() {
                    ui.text("打开失败，点击「打开」重试")
                        .text_size(10.0)
                        .text_color(theme.danger);
                }
            });
        });
    if card_response.clicked() && !save && !downloading {
        open = true;
    }
    if save {
        result.save_attachment = Some(attachment.clone());
    }
    if open && !downloading {
        result.open_chat_attachment = Some(attachment.clone());
    }
}

fn open_attachment_preview(attachment: &ChatAttachment, result: &mut MessageCardResult) {
    match attachment_media_kind(attachment) {
        Some(MediaKind::Image) => {
            result.open_image = Some((attachment.id.clone(), attachment.filename.clone()));
        }
        Some(MediaKind::Audio | MediaKind::Video) => {
            result.open_media = Some(attachment.clone());
        }
        None => {
            // Chat attachments never jump to project docs; route them to the built-in preview
            // window or the system default app instead.
            result.open_chat_attachment = Some(attachment.clone());
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn render_message_content(
    ui: &mut Ui<'_>,
    message: &ChatMessage,
    bitmaps: &HashMap<String, cpui::Bitmap>,
    bitmap_errors: &HashMap<String, String>,
    open_errors: &HashMap<String, String>,
    media_downloading: &HashSet<String>,
    markdown: Option<&ChatMarkdown>,
    self_mention_names: &[String],
    result: &mut MessageCardResult,
    font_size: docs_ux::ChatFontSize,
) {
    let theme = ui.theme();
    if let Some(reply) = &message.reply_to {
        let target_id = reply.id.trim().to_string();
        let clickable = !target_id.is_empty();
        let (_, quote_response) = ui
            .column()
            .w_fill()
            .p(6)
            .gap(2)
            .bg(theme.muted)
            .rounded_md()
            .when(clickable, |c| {
                c.hover(|style| {
                    style
                        .bg(theme.accent.alpha(0.16))
                        .border(1, theme.accent.alpha(0.45))
                })
            })
            .children_with_response(|ui| {
                ui.text(format!(
                    "回复 {}：{}",
                    reply.sender_name, reply.excerpt
                ))
                .text_sm()
                .muted();
            });
        if clickable {
            if quote_response.hovered() {
                ui.set_cursor(CursorIcon::Pointer);
            }
            if quote_response.clicked() {
                result.jump_to_message = Some(target_id);
            }
        }
    }
    let images: Vec<&ChatAttachment> = message
        .attachments
        .iter()
        .filter(|attachment| attachment_media_kind(attachment) == Some(MediaKind::Image))
        .collect();
    let others: Vec<&ChatAttachment> = message
        .attachments
        .iter()
        .filter(|attachment| attachment_media_kind(attachment) != Some(MediaKind::Image))
        .collect();
    let has_content = !message.content.is_empty();
    if !images.is_empty() {
        render_images(ui, &images, bitmaps, bitmap_errors, result);
        // Caption text under images, if present.
        if has_content {
            render_chat_markdown(
                ui,
                markdown,
                &message.content,
                self_mention_names,
                message,
                result,
                font_size,
            );
        }
    } else if has_content {
        render_chat_markdown(
            ui,
            markdown,
            &message.content,
            self_mention_names,
            message,
            result,
            font_size,
        );
    }
    for attachment in others {
        match attachment_media_kind(attachment) {
            Some(MediaKind::Video) => {
                render_video_card(
                    ui,
                    attachment,
                    media_downloading.contains(&attachment.id),
                    result,
                );
            }
            Some(MediaKind::Audio) => {
                render_audio_card(
                    ui,
                    attachment,
                    media_downloading.contains(&attachment.id),
                    result,
                );
            }
            Some(MediaKind::Image) => {}
            None => {
                render_file_card(
                    ui,
                    attachment,
                    media_downloading.contains(&attachment.id),
                    open_errors
                        .get(&attachment.id)
                        .map(|error| error.as_str()),
                    result,
                );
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
    let inline_topics = extract_chat_topics(&message.content);
    let topics: Vec<String> = message_topics(message)
        .into_iter()
        .filter(|topic| {
            !inline_topics
                .iter()
                .any(|inline| inline.eq_ignore_ascii_case(topic))
        })
        .collect();
    if !topics.is_empty() {
        ui.flow().w_fill().gap(4).children(|ui| {
            for topic in topics {
                let (_, pill_response) = ui
                    .row()
                    .px(8)
                    .py(2)
                    .bg(theme.accent.alpha(0.12))
                    .border(1, theme.accent.alpha(0.28))
                    .rounded_full()
                    .hover(|style| style.bg(theme.accent.alpha(0.22)))
                    .children_with_response(|ui| {
                        ui.text(format!("#{topic}"))
                            .text_sm()
                            .text_color(theme.accent);
                    });
                if pill_response.clicked() {
                    result.topic_click = Some(topic);
                }
            }
        });
    }
}

/// Maps a reaction's semantic tone to the status-dot color used in chat bubbles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReactionTone {
    Success,
    Progress,
    Default,
}

fn reaction_tone(reaction: &ChatMessageReaction) -> ReactionTone {
    let code = reaction.code.trim().to_ascii_lowercase();
    let emoji = reaction.emoji.trim();
    let label = reaction.label.trim();
    if matches!(code.as_str(), "bot_completed" | "completed" | "done")
        || emoji == "✅"
        || label == "已产出"
    {
        ReactionTone::Success
    } else if matches!(
        code.as_str(),
        "bot_in_progress" | "processing" | "in_progress"
    ) || matches!(emoji, "⏳" | "🔄" | "🟡")
        || label.contains("处理中")
    {
        ReactionTone::Progress
    } else {
        ReactionTone::Default
    }
}

fn reaction_pill_text(reaction: &ChatMessageReaction) -> String {
    let emoji = reaction.emoji.trim();
    let label = if !reaction.label.trim().is_empty() {
        reaction.label.trim()
    } else if !reaction.code.trim().is_empty() {
        reaction.code.trim()
    } else {
        "已收到"
    };
    let actor = if reaction.actor_name.trim().is_empty() {
        "成员"
    } else {
        reaction.actor_name.trim()
    };
    if emoji.is_empty() {
        format!("{label} · {actor}")
    } else {
        format!("{emoji} {label} · {actor}")
    }
}

fn render_reaction_pills(
    ui: &mut Ui<'_>,
    reactions: &[ChatMessageReaction],
    result: &mut MessageCardResult,
) {
    let theme = ui.theme();
    ui.flow().gap(4).children(|ui| {
        for reaction in reactions {
            let dot_color = match reaction_tone(reaction) {
                ReactionTone::Success => cpui::Color::hex(0x16A34A),
                ReactionTone::Progress => cpui::Color::hex(0xD97706),
                ReactionTone::Default => cpui::Color::hex(0x6366F1),
            };
            let label = reaction_pill_text(reaction);
            let task_id = reaction
                .task_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_string);
            let pill_bg = if task_id.is_some() {
                theme.accent.alpha(0.08)
            } else {
                theme.muted
            };
            let pill_border = if task_id.is_some() {
                theme.accent.alpha(0.25)
            } else {
                theme.border
            };
            let (_, pill_response) = ui
                .row()
                .items_center()
                .gap(4)
                .px(8)
                .py(2)
                .bg(pill_bg)
                .border(1, pill_border)
                .rounded_full()
                .hover(|style| style.bg(theme.accent.alpha(0.14)))
                .children_with_response(|ui| {
                    ui.text("●").text_size(9.0).text_color(dot_color);
                    ui.text(label).text_sm();
                });
            if pill_response.clicked()
                && let Some(task_id) = task_id
            {
                result.open_bot_task = Some(task_id);
            }
        }
    });
}

/// Places the floating hover action bar in the blank margin beside `bubble`, top-aligned
/// with it: on the left for own messages, on the right for others. When that side has no
/// room inside `viewport`, the bar is tucked just above the bubble's top edge (or just
/// below it when there is no room above). The result is always clamped into `viewport`.
fn hover_action_bar_position(
    bubble: cpui::Rect,
    viewport: cpui::Rect,
    is_self: bool,
    bar_w: f32,
    bar_h: f32,
) -> (f32, f32) {
    const GAP: f32 = 6.0;
    const PAD: f32 = 4.0;
    let min_x = viewport.x + PAD;
    let max_x = (viewport.x + viewport.w - bar_w - PAD).max(min_x);
    let min_y = viewport.y + PAD;
    let max_y = (viewport.y + viewport.h - bar_h - PAD).max(min_y);
    let side_x = if is_self {
        bubble.x - GAP - bar_w
    } else {
        bubble.x + bubble.w + GAP
    };
    if side_x >= min_x && side_x <= max_x {
        return (side_x, bubble.y.clamp(min_y, max_y));
    }
    let aligned_x = if is_self {
        bubble.x + bubble.w - bar_w
    } else {
        bubble.x
    };
    let x = aligned_x.clamp(min_x, max_x);
    let above = bubble.y - GAP - bar_h;
    if above >= min_y {
        return (x, above);
    }
    let below = bubble.y + bubble.h + GAP;
    (x, below.clamp(min_y, max_y))
}

/// WeChat-style message row: own messages right-aligned with an accent bubble, others left-aligned
/// with an avatar and neutral surface bubble. Messages mentioning the user get a warm highlight,
/// a left accent bar and an `@我` badge.
#[allow(clippy::too_many_arguments)]
#[allow(clippy::too_many_arguments)]
fn chat_message_bubble(
    ui: &mut Ui<'_>,
    message: &ChatMessage,
    self_user_id: &str,
    self_user_name: &str,
    bitmaps: &HashMap<String, cpui::Bitmap>,
    bitmap_errors: &HashMap<String, String>,
    open_errors: &HashMap<String, String>,
    media_downloading: &HashSet<String>,
    markdown: Option<&ChatMarkdown>,
    self_mention_names: &[String],
    avatar_bitmap: Option<&cpui::Bitmap>,
    highlight_mention: bool,
    highlighted: bool,
    column_width: f32,
    font_size: docs_ux::ChatFontSize,
    is_long_message: bool,
    is_expanded: bool,
) -> (MessageCardResult, bool, cpui::Rect) {
    let theme = ui.theme();
    let is_self = is_self_message(message, self_user_id);
    let mut bubble_hovered = false;
    let mut bubble_rect = cpui::Rect::default();
    let mut bubble_response_rect = cpui::Rect::default();
    let is_agent = message_is_agent(message);
    let sender_name = sender_display_name(message, self_user_id, self_user_name);
    let bubble_max = docs_ux::chat_bubble_max_width(column_width);
    let mut result = MessageCardResult::new();
    let mut render = |ui: &mut Ui<'_>| {
        ui.row()
            .w_fill()
            .items_start()
            .gap(8)
            .when(is_self, |s| s.justify_end())
            .children(|ui| {
                if !is_self {
                    show_avatar(ui, sender_name.clone(), 32.0, avatar_bitmap, false);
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
                                    if highlight_mention {
                                        ui.badge("@我").danger();
                                    }
                                    if is_agent {
                                        ui.badge("AI").primary();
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
                            || highlight_mention
                        {
                            ui.row()
                                .items_center()
                                .gap(6)
                                .children(|ui| {
                                    if is_agent {
                                        ui.text(&sender_name).text_sm().font_medium();
                                    }
                                    if highlight_mention {
                                        ui.badge("@我").danger();
                                    }
                                    if is_agent {
                                        ui.badge("AI").primary();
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
                        let bubble_bg = if highlighted {
                            theme.accent.alpha(0.28)
                        } else if highlight_mention {
                            theme.warning.alpha(0.18)
                        } else if is_self {
                            theme.accent.alpha(0.14)
                        } else {
                            theme.surface
                        };
                        let bubble_border = if highlighted {
                            theme.accent
                        } else if highlight_mention {
                            theme.danger.alpha(0.55)
                        } else if is_self {
                            theme.accent.alpha(0.30)
                        } else {
                            theme.border
                        };
                        let (_, hover_response) = ui
                            .column()
                            .gap(2)
                            .when(is_self, |s| s.items_end())
                            .children_with_response(|ui| {
                                let (_, bubble_response) = ui
                                    .column()
                                    .max_w(bubble_max)
                                    .p(10)
                                    .gap(6)
                                    .bg(bubble_bg)
                                    .border(if highlighted { 2 } else { 1 }, bubble_border)
                                    .rounded_lg()
                                    .children_with_response(|ui| {
                                        render_message_content(
                                            ui,
                                            message,
                                            bitmaps,
                                            bitmap_errors,
                                            open_errors,
                                            media_downloading,
                                            markdown,
                                            self_mention_names,
                                            &mut result,
                                            font_size,
                                        );
                                        if is_long_message {
                                            ui.row().w_fill().justify_end().children(|ui| {
                                                let label = if is_expanded {
                                                    "收起"
                                                } else {
                                                    "展开全文"
                                                };
                                                if ui.button(label).ghost().small().clicked() {
                                                    result.toggle_expand = true;
                                                }
                                            });
                                        }
                                    });
                                bubble_response_rect = bubble_response.rect();
                                message_context_menu(ui, &bubble_response, message, &mut result);
                                if let Some(created) = message.created_at.as_deref() {
                                    let exact = format_shanghai_datetime_seconds(created)
                                        .unwrap_or_else(|| created.to_string());
                                    ui.tooltip(&bubble_response, exact);
                                }
                                if !message.reactions.is_empty() {
                                    render_reaction_pills(ui, &message.reactions, &mut result);
                                }
                            });
                        bubble_hovered = hover_response.hovered();
                        bubble_rect = bubble_response_rect;
                    });
                if is_self {
                    let avatar_name = if sender_name.trim().is_empty() {
                        self_user_name.trim().to_string()
                    } else {
                        sender_name.clone()
                    };
                    let avatar_name = if avatar_name.trim().is_empty() {
                        "我".to_string()
                    } else {
                        avatar_name
                    };
                    show_avatar(ui, avatar_name, 32.0, avatar_bitmap, true);
                }
            });
    };
    if highlight_mention {
        ui.row().w_fill().items_stretch().gap(6).children(|ui| {
            ui.column().w(3.0).bg(theme.danger).rounded_full();
            render(ui);
        });
    } else {
        render(ui);
    }
    (result, bubble_hovered, bubble_rect)
}

/// Clean card layout used by the 待我拍板 / 产出 view.
fn message_card(
    ui: &mut Ui<'_>,
    message: &ChatMessage,
    bitmaps: &HashMap<String, cpui::Bitmap>,
    bitmap_errors: &HashMap<String, String>,
    open_errors: &HashMap<String, String>,
    media_downloading: &HashSet<String>,
    markdown: Option<&ChatMarkdown>,
    self_mention_names: &[String],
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
    let mut result = MessageCardResult::new();
    let (_, card_response) = ui
        .column()
        .w_fill()
        .p(10)
        .gap(6)
        .bg(background)
        .border(1, theme.border)
        .rounded_md()
        .children_with_response(|ui| {
            ui.row()
                .w_fill()
                .items_center()
                .gap(6)
                .children(|ui| {
                    ui.avatar(sender_name.clone()).size(24.0);
                    ui.text(&sender_name).font_semibold();
                    if is_agent {
                        ui.badge("AI").primary();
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
                    if ui.button("回复 / 引用").ghost().small().clicked() {
                        result.quote_requested = true;
                    }
                });
            render_message_content(
                ui,
                message,
                bitmaps,
                bitmap_errors,
                open_errors,
                media_downloading,
                markdown,
                self_mention_names,
                &mut result,
                docs_ux::ChatFontSize::Standard,
            );
            if !message.reactions.is_empty() {
                render_reaction_pills(ui, &message.reactions, &mut result);
            }
        });
    message_context_menu(ui, &card_response, message, &mut result);
    result
}

fn upsert_message(messages: &mut Vec<ChatMessage>, message: ChatMessage) {
    if let Some(existing) = messages.iter_mut().find(|existing| existing.id == message.id) {
        // Never wipe known attachments/reactions/topics when a partial update arrives without them.
        let preserved_attachments = if !existing.attachments.is_empty()
            && message.attachments.is_empty()
        {
            std::mem::take(&mut existing.attachments)
        } else {
            Vec::new()
        };
        let preserved_reactions = if !existing.reactions.is_empty() && message.reactions.is_empty() {
            std::mem::take(&mut existing.reactions)
        } else {
            Vec::new()
        };
        let preserved_topics = if !existing.topics.is_empty() && message.topics.is_empty() {
            std::mem::take(&mut existing.topics)
        } else {
            Vec::new()
        };
        *existing = message;
        if !preserved_attachments.is_empty() {
            existing.attachments = preserved_attachments;
        }
        if !preserved_reactions.is_empty() {
            existing.reactions = preserved_reactions;
        }
        if !preserved_topics.is_empty() {
            existing.topics = preserved_topics;
        }
    } else {
        messages.push(message);
    }
}

/// Applies a realtime `chat:reaction_updated` payload to a matching message in `messages`.
fn apply_reaction_update(
    messages: &mut Vec<ChatMessage>,
    message_id: &str,
    reactions: &[ChatMessageReaction],
) -> bool {
    if let Some(message) = messages.iter_mut().find(|message| message.id == message_id) {
        message.reactions = reactions.to_vec();
        true
    } else {
        false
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

#[allow(dead_code)]
fn short_id(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// Returns the first message id after `last_read_id` (or the first message when unread).
fn find_first_unread_id(messages: &[ChatMessage], last_read_id: Option<&str>) -> Option<String> {
    let first = messages.first()?.id.clone();
    let Some(last_read) = last_read_id.map(str::trim).filter(|id| !id.is_empty()) else {
        return Some(first);
    };
    if let Some(index) = messages.iter().position(|message| message.id == last_read) {
        messages.get(index + 1).map(|message| message.id.clone())
    } else {
        Some(first)
    }
}

fn format_unread_badge(count: usize) -> String {
    if count > 99 {
        "99+".to_string()
    } else {
        count.to_string()
    }
}

fn update_user_messages(
    messages: &mut [ChatMessage],
    user_id: &str,
    display_name: &str,
    avatar_url: Option<&str>,
) {
    let user_id = user_id.trim();
    if user_id.is_empty() {
        return;
    }
    for message in messages {
        if message.is_agent() {
            continue;
        }
        if message
            .sender_user_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|sender| sender == user_id)
        {
            message.sender_name = display_name.to_string();
            message.sender_avatar_url = avatar_url.map(str::to_string);
        }
    }
}

fn replace_case_insensitive(haystack: &str, needle: &str, replacement: &str) -> String {
    let lower = haystack.to_ascii_lowercase();
    let mut out = String::with_capacity(haystack.len());
    let mut last = 0;
    while let Some(position) = lower[last..].find(needle) {
        let absolute = last + position;
        out.push_str(&haystack[last..absolute]);
        out.push_str(replacement);
        last = absolute + needle.len();
    }
    out.push_str(&haystack[last..]);
    out
}

fn sanitize_banner_text(text: &str) -> String {
    let cleaned = text
        .split_whitespace()
        .map(|token| {
            let trimmed = token.trim_matches(|ch: char| !ch.is_ascii_alphanumeric());
            if trimmed.len() == 8 && trimmed.chars().all(|ch| ch.is_ascii_hexdigit()) {
                if trimmed != token {
                    token.replace(trimmed, "任务")
                } else {
                    "任务".to_string()
                }
            } else {
                token.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    let cleaned = replace_case_insensitive(&cleaned, "runner", "助手");
    let cleaned = replace_case_insensitive(&cleaned, "cpui", "桌面端");
    let cleaned = replace_case_insensitive(&cleaned, "winc", "桌面端");
    replace_case_insensitive(&cleaned, "phase 1 poc", "桌面端")
}

fn is_uuid_like(token: &str) -> bool {
    let parts: Vec<&str> = token.split('-').collect();
    parts.len() == 5
        && parts[0].len() == 8
        && parts[1].len() == 4
        && parts[2].len() == 4
        && parts[3].len() == 4
        && parts[4].len() == 12
        && parts
            .iter()
            .all(|part| part.chars().all(|ch| ch.is_ascii_hexdigit()))
}

fn token_looks_like_identifier(token: &str) -> bool {
    if token.len() < 8 {
        return false;
    }
    if is_uuid_like(token) {
        return true;
    }
    let is_hex_run = |value: &str| {
        value.len() >= 8 && value.chars().all(|ch| ch.is_ascii_hexdigit())
    };
    if is_hex_run(token) {
        return true;
    }
    token
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .any(is_hex_run)
}

fn redact_identifier_tokens(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut token = String::new();
    let flush = |token: &mut String, out: &mut String| {
        if token.is_empty() {
            return;
        }
        if token_looks_like_identifier(token) {
            out.push_str("详情");
        } else {
            out.push_str(token);
        }
        token.clear();
    };
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            token.push(ch);
        } else {
            flush(&mut token, &mut out);
            out.push(ch);
        }
    }
    flush(&mut token, &mut out);
    out
}

/// Sanitizes a user-visible status or feedback message so it never leaks raw hashes, UUIDs,
/// short hex identifiers, or internal implementation labels.
pub fn sanitize_user_feedback(text: &str) -> String {
    let redacted = redact_identifier_tokens(text);
    let cleaned = replace_case_insensitive(&redacted, "phase 1 poc", "桌面端");
    let cleaned = replace_case_insensitive(&cleaned, "winc", "桌面端");
    let cleaned = replace_case_insensitive(&cleaned, "cpui", "桌面端");
    replace_case_insensitive(&cleaned, "runner", "助手")
}

/// Formats the human-friendly AI task status banner.
///
/// Never exposes internal runner labels or raw task IDs; produces e.g.
/// `AI 助手（Claude）正在处理「修复登录问题…」· 已运行 12 秒 · 第 2 轮`.
pub fn format_ai_task_banner(
    adapter_or_name: &str,
    prompt_summary: &str,
    elapsed_secs: u64,
    step_label: Option<&str>,
) -> String {
    let raw_name = adapter_or_name.trim();
    let lower = raw_name.to_ascii_lowercase();
    let looks_like_task_id = raw_name.len() == 8
        && raw_name.chars().all(|ch| ch.is_ascii_hexdigit());
    let generic_name = raw_name.is_empty()
        || looks_like_task_id
        || lower.contains("runner")
        || lower == "builtin_readonly"
        || lower == "builtin"
        || lower == "readonly"
        || raw_name == "内置只读"
        || lower == "ai 助手"
        || raw_name == "AI 助手";
    let display_name = if generic_name {
        None
    } else if lower == "claude-code" || lower == "claude" {
        Some("Claude".to_string())
    } else if lower == "codex" {
        Some("Codex".to_string())
    } else {
        Some(sanitize_banner_text(raw_name))
    };
    let prefix = match display_name {
        Some(name) if !name.is_empty() => format!("AI 助手（{name}）"),
        _ => "AI 助手".to_string(),
    };
    let cleaned_prompt = sanitize_banner_text(prompt_summary);
    let summary = if cleaned_prompt.is_empty() {
        "当前任务".to_string()
    } else if cleaned_prompt.chars().count() > 20 {
        let truncated: String = cleaned_prompt.chars().take(20).collect();
        format!("{truncated}…")
    } else {
        cleaned_prompt
    };
    let mut banner = format!("{prefix}正在处理「{summary}」· 已运行 {elapsed_secs} 秒");
    if let Some(label) = step_label {
        let label = sanitize_banner_text(label);
        if !label.is_empty() {
            banner.push_str(&format!(" · {label}"));
        }
    }
    banner
}

fn resolve_message_avatar_url(
    message: &ChatMessage,
    me: &User,
    team_members: &[TeamMember],
    self_user_id: &str,
) -> Option<String> {
    if let Some(url) = message
        .sender_avatar_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
    {
        return Some(url.to_string());
    }
    // Agent messages in default bot mode intentionally carry sender_avatar_url = None;
    // do not fall back to the bound human user's avatar unless the backend returned it.
    if message_is_agent(message) {
        return None;
    }
    if is_self_message(message, self_user_id) {
        return me
            .avatar_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .map(str::to_string);
    }
    if let Some(sender_id) = message
        .sender_user_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        if let Some(member) = team_members
            .iter()
            .find(|member| member.user_id == sender_id)
            && let Some(url) = member
                .avatar_url
                .as_deref()
                .map(str::trim)
                .filter(|url| !url.is_empty())
        {
            return Some(url.to_string());
        }
    }
    let sender_name = message.sender_name.trim();
    if !sender_name.is_empty()
        && let Some(member) = team_members
            .iter()
            .find(|member| member.name.trim() == sender_name)
        && let Some(url) = member
            .avatar_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
    {
        return Some(url.to_string());
    }
    None
}

fn show_avatar(
    ui: &mut Ui<'_>,
    name: String,
    size: f32,
    bitmap: Option<&cpui::Bitmap>,
    accent: bool,
) {
    if let Some(bitmap) = bitmap {
        ui.avatar(name).size(size).image(bitmap);
    } else if accent {
        let theme = ui.theme();
        ui.avatar(name)
            .size(size)
            .bg(theme.accent)
            .text_color(theme.accent_foreground);
    } else {
        ui.avatar(name).size(size);
    }
}

fn member_rows_section(
    ui: &mut Ui<'_>,
    title: &str,
    rows: &[MemberRowData],
    avatar_cache: &HashMap<String, Option<cpui::Bitmap>>,
    picked: &mut Option<(String, ChatMention)>,
) {
    let theme = ui.theme();
    ui.text(title).text_sm().font_semibold().muted();
    if rows.is_empty() {
        ui.text("暂无成员").text_sm().muted();
        return;
    }
    for row in rows {
        let bitmap = row
            .avatar_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .and_then(|url| avatar_cache.get(url))
            .and_then(|bitmap| bitmap.as_ref());
        let (_, row_response) = ui
            .row()
            .w_fill()
            .items_center()
            .gap(10)
            .p(8)
            .rounded_md()
            .hover(|style| style.bg(theme.muted))
            .children_with_response(|ui| {
                show_avatar(ui, row.name.clone(), 34.0, bitmap, row.is_ai);
                ui.column().w_fill().gap(2).children(|ui| {
                    ui.row()
                        .w_fill()
                        .items_center()
                        .gap(6)
                        .children(|ui| {
                            ui.text(&row.name).font_medium().text_sm().truncate();
                            for badge in &row.badges {
                                match *badge {
                                    "创建者" => {
                                        ui.badge(*badge).primary();
                                    }
                                    "管理员" => {
                                        ui.badge(*badge).warning();
                                    }
                                    _ => {
                                        ui.badge(*badge);
                                    }
                                }
                            }
                            if let Some(online) = row.online {
                                ui.text("●")
                                    .text_size(10.0)
                                    .text_color(if online {
                                        theme.success
                                    } else {
                                        theme.muted_foreground
                                    });
                                ui.text(if online { "在线" } else { "离线" })
                                    .text_sm()
                                    .muted();
                            }
                            if let Some(adapter) = &row.adapter {
                                ui.text(adapter).text_sm().muted();
                            }
                        });
                    if !row.role.trim().is_empty() {
                        ui.text(format!("工作角色：{}", row.role.trim()))
                            .text_sm()
                            .muted()
                            .truncate();
                    } else if row.is_ai {
                        ui.text("AI 助手席位").text_sm().muted();
                    }
                });
                if ui
                    .button("@")
                    .outline()
                    .small()
                    .tooltip(format!("提及 @{}", row.name))
                    .clicked()
                {
                    *picked = Some((row.name.clone(), row.mention.clone()));
                }
            });
        if row_response.clicked() && picked.is_none() {
            *picked = Some((row.name.clone(), row.mention.clone()));
        }
    }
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

/// Builds the grouped `@` candidates: personal bots first (sorted by display name/handle),
/// then human members, then regular agent seats.
fn filtered_mention_candidates(
    members: &[TeamMember],
    seats: &[AgentSeat],
    query: &str,
) -> Vec<MentionCandidate> {
    let needle = query.trim().to_ascii_lowercase();
    let matches = |name: &str| needle.is_empty() || name.to_ascii_lowercase().contains(&needle);
    let mut personal_bots: Vec<MentionCandidate> = Vec::new();
    let mut regular_seats: Vec<MentionCandidate> = Vec::new();
    for seat in seats {
        if seat.id.trim().is_empty() {
            continue;
        }
        let display = seat.display_name.trim();
        let handle = seat.handle.trim();
        if seat.is_personal_bot {
            let owner_member = members
                .iter()
                .find(|m| !seat.owner_user_id.trim().is_empty() && m.user_id.trim() == seat.owner_user_id.trim());
            let use_account_identity = seat.uses_bound_account_identity();
            let owner_name = seat
                .owner_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| owner_member.map(|m| m.name.trim()).filter(|s| !s.is_empty()))
                .unwrap_or("");
            if display.is_empty() && handle.is_empty() && (!use_account_identity || owner_name.is_empty()) {
                continue;
            }
            if !needle.is_empty()
                && !matches(display)
                && !matches(handle)
                && !(use_account_identity && matches(owner_name))
            {
                continue;
            }
            let (label, avatar_url) = if use_account_identity && !owner_name.is_empty() {
                let avatar = seat
                    .owner_avatar_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|u| !u.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        owner_member
                            .and_then(|m| m.avatar_url.as_deref())
                            .map(str::trim)
                            .filter(|u| !u.is_empty())
                            .map(str::to_string)
                    });
                (owner_name.to_string(), avatar)
            } else if !display.is_empty() {
                (display.to_string(), None)
            } else {
                (handle.to_string(), None)
            };
            personal_bots.push(MentionCandidate {
                kind: MentionCandidateKind::PersonalBot,
                id: seat.id.clone(),
                label,
                handle: handle.to_string(),
                uses_account_identity: use_account_identity && !owner_name.is_empty(),
                online: seat.online,
                avatar_url,
            });
        } else {
            if display.is_empty() || !matches(display) {
                continue;
            }
            regular_seats.push(MentionCandidate {
                kind: MentionCandidateKind::AgentSeat,
                id: seat.id.clone(),
                label: display.to_string(),
                handle: handle.to_string(),
                uses_account_identity: false,
                online: seat.online,
                avatar_url: None,
            });
        }
    }
    personal_bots.sort_by(|a, b| {
        let key_a = a.label.to_ascii_lowercase();
        let key_b = b.label.to_ascii_lowercase();
        key_a
            .cmp(&key_b)
            .then_with(|| a.handle.to_ascii_lowercase().cmp(&b.handle.to_ascii_lowercase()))
    });
    let mut candidates = Vec::new();
    candidates.extend(personal_bots);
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
            handle: String::new(),
            uses_account_identity: false,
            online: false,
            avatar_url: member.avatar_url.clone(),
        });
    }
    candidates.extend(regular_seats);
    candidates
}

fn normalize_topic_name(name: &str) -> String {
    name.trim().trim_start_matches('#').trim().to_string()
}

fn normalized_topics(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in raw {
        let name = normalize_topic_name(item);
        if name.is_empty() {
            continue;
        }
        if seen.insert(name.to_lowercase()) {
            out.push(name);
        }
    }
    out
}

/// Topics attached to a message: explicit `topics` union tags extracted from content.
fn message_topics(message: &ChatMessage) -> Vec<String> {
    let extracted = extract_chat_topics(&message.content);
    let mut topics = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in message
        .topics
        .iter()
        .map(String::as_str)
        .chain(extracted.iter().map(String::as_str))
    {
        let name = normalize_topic_name(raw);
        if name.is_empty() {
            continue;
        }
        let key = name.to_lowercase();
        if seen.insert(key) {
            topics.push(name);
        }
    }
    topics
}

fn merge_project_topics(existing: &mut Vec<ChatTopic>, incoming: &[ChatTopic]) {
    for topic in incoming {
        let name = normalize_topic_name(&topic.name);
        if name.is_empty() {
            continue;
        }
        let mut topic = topic.clone();
        topic.name = name;
        if let Some(position) = existing
            .iter()
            .position(|candidate| candidate.name.eq_ignore_ascii_case(&topic.name))
        {
            let existing_last = existing[position]
                .last_used_at
                .as_deref()
                .and_then(timestamp_utc_seconds)
                .unwrap_or(i64::MIN);
            let incoming_last = topic
                .last_used_at
                .as_deref()
                .and_then(timestamp_utc_seconds)
                .unwrap_or(i64::MIN);
            if incoming_last >= existing_last {
                existing[position] = topic;
            } else if existing[position].message_count.is_none() {
                existing[position].message_count = topic.message_count;
            }
        } else {
            existing.push(topic);
        }
    }
}

/// Returns the byte offset of the active trailing `#topic` token and its query text.
///
/// The token is only recognized when `#` starts the input or follows whitespace/opening
/// punctuation, is not part of a URL fragment, and is not inside a code block or inline code span.
fn active_topic_query(input: &str) -> Option<(usize, String)> {
    fn is_topic_char(ch: char) -> bool {
        ch.is_alphanumeric() || matches!(ch, '_' | '-' | '.')
    }

    if input.is_empty() {
        return None;
    }
    // Reject when the caret is inside an unclosed fenced code block.
    let mut in_fence = false;
    let lines: Vec<&str> = input.split('\n').collect();
    let last_index = lines.len().saturating_sub(1);
    for line in &lines[..last_index] {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
        }
    }
    if in_fence {
        return None;
    }
    let line = *lines.last().unwrap_or(&"");
    let trimmed_line = line.trim_start();
    if trimmed_line.starts_with("```") || trimmed_line.starts_with("~~~") {
        return None;
    }
    let line_start = input.len().saturating_sub(line.len());

    let run_start = line
        .char_indices()
        .rev()
        .take_while(|(_, ch)| is_topic_char(*ch))
        .last()
        .map(|(index, _)| index)
        .unwrap_or(line.len());
    if run_start == 0 {
        return None;
    }
    let hash_index = run_start.checked_sub(1)?;
    if line.as_bytes().get(hash_index) != Some(&b'#') {
        return None;
    }
    let before = line[..hash_index].chars().next_back();
    let boundary_ok = before.is_none_or(|ch| {
        ch.is_whitespace()
            || matches!(
                ch,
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
                    | ':'
                    | '、'
                    | '!'
                    | '！'
                    | '?'
                    | '？'
                    | ';'
                    | '；'
            )
    });
    if !boundary_ok {
        return None;
    }
    if line[..hash_index].chars().filter(|ch| *ch == '`').count() % 2 == 1 {
        return None;
    }
    let query = line[run_start..].to_string();
    Some((line_start + hash_index, query))
}

/// Filters and orders topic names by most recently used first, matching prefix/substring
/// case-insensitively.
fn filter_topic_candidates(topics: &[ChatTopic], query: &str) -> Vec<String> {
    let needle = query.trim().trim_start_matches('#').to_lowercase();
    let mut ranked: Vec<(&ChatTopic, i64, usize)> = topics
        .iter()
        .enumerate()
        .filter_map(|(index, topic)| {
            let name = normalize_topic_name(&topic.name);
            if name.is_empty() {
                return None;
            }
            let stamp = topic
                .last_used_at
                .as_deref()
                .and_then(timestamp_utc_seconds)
                .or_else(|| topic.created_at.as_deref().and_then(timestamp_utc_seconds))
                .unwrap_or(i64::MIN);
            Some((topic, stamp, index))
        })
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.2.cmp(&b.2)));
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (topic, _, _) in ranked {
        let name = normalize_topic_name(&topic.name);
        let key = name.to_lowercase();
        if !seen.insert(key) {
            continue;
        }
        if !needle.is_empty() && !name.to_lowercase().contains(&needle) {
            continue;
        }
        out.push(name);
    }
    out
}

/// Replaces the active trailing `#prefix` with `#{topic_name} ` and returns the new text and the
/// cursor byte offset right after the trailing space.
fn apply_topic_completion(input: &str, topic_name: &str) -> (String, usize) {
    let name = normalize_topic_name(topic_name);
    if name.is_empty() {
        return (input.to_string(), input.len());
    }
    let out = match active_topic_query(input) {
        Some((start, _)) => {
            let mut prefix = input[..start].to_string();
            prefix.push('#');
            prefix.push_str(&name);
            prefix.push(' ');
            prefix
        }
        None => {
            let mut out = input.to_string();
            if !out.is_empty() && !out.chars().last().is_some_and(|ch| ch.is_whitespace()) {
                out.push(' ');
            }
            out.push('#');
            out.push_str(&name);
            out.push(' ');
            out
        }
    };
    let cursor = out.len();
    (out, cursor)
}

fn is_terminal_dead_task_status(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "canceled" | "cancelled" | "failed" | "timed_out"
    )
}

fn parse_bot_task_stage(raw: &str) -> Option<BotTaskStage> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "pending_claim" | "pending" | "unclaimed" => Some(BotTaskStage::PendingClaim),
        "in_progress" | "claimed" | "running" | "processing" | "dispatched" => {
            Some(BotTaskStage::InProgress)
        }
        "ready_for_review" | "completed" | "ready" => Some(BotTaskStage::ReadyForReview),
        "approved" | "accepted" => Some(BotTaskStage::Approved),
        "dismissed" | "ignored" | "rejected" | "canceled" | "cancelled" | "failed" | "timed_out" => {
            Some(BotTaskStage::Dismissed)
        }
        _ => None,
    }
}

fn bot_task_stage(task: &PersonalBotTask) -> BotTaskStage {
    if is_terminal_dead_task_status(&task.status) {
        return BotTaskStage::Dismissed;
    }
    if let Some(stage) = parse_bot_task_stage(&task.decision_status) {
        return stage;
    }
    parse_bot_task_stage(&task.status).unwrap_or(BotTaskStage::Unknown)
}

fn bot_task_key(task: &PersonalBotTask) -> String {
    let id = task.id.trim();
    if !id.is_empty() {
        id.to_string()
    } else {
        task.task_id.trim().to_string()
    }
}

fn merge_personal_bot_task(
    existing: &PersonalBotTask,
    incoming: PersonalBotTask,
) -> PersonalBotTask {
    let take_string = |new: &str, old: &str| {
        if new.trim().is_empty() {
            old.to_string()
        } else {
            new.to_string()
        }
    };
    let take_opt = |new: &Option<String>, old: &Option<String>| {
        if new
            .as_deref()
            .map(str::trim)
            .is_some_and(|value| !value.is_empty())
        {
            new.clone()
        } else {
            old.clone()
        }
    };
    PersonalBotTask {
        id: take_string(&incoming.id, &existing.id),
        task_id: take_string(&incoming.task_id, &existing.task_id),
        project_id: take_string(&incoming.project_id, &existing.project_id),
        project_name: take_opt(&incoming.project_name, &existing.project_name),
        project_accent_color: take_opt(&incoming.project_accent_color, &existing.project_accent_color),
        team_id: take_string(&incoming.team_id, &existing.team_id),
        seat_id: take_string(&incoming.seat_id, &existing.seat_id),
        seat_display_name: take_opt(&incoming.seat_display_name, &existing.seat_display_name),
        seat_handle: take_opt(&incoming.seat_handle, &existing.seat_handle),
        owner_user_id: take_string(&incoming.owner_user_id, &existing.owner_user_id),
        trigger_message_id: take_string(
            &incoming.trigger_message_id,
            &existing.trigger_message_id,
        ),
        trigger_content: take_opt(&incoming.trigger_content, &existing.trigger_content),
        trigger_sender_name: take_opt(
            &incoming.trigger_sender_name,
            &existing.trigger_sender_name,
        ),
        trigger_topics: if incoming.trigger_topics.is_empty() {
            existing.trigger_topics.clone()
        } else {
            incoming.trigger_topics
        },
        status: take_string(&incoming.status, &existing.status),
        decision_status: take_string(&incoming.decision_status, &existing.decision_status),
        summary: take_opt(&incoming.summary, &existing.summary),
        result_markdown: take_opt(&incoming.result_markdown, &existing.result_markdown),
        result_doc_id: take_opt(&incoming.result_doc_id, &existing.result_doc_id),
        claimed_by: take_opt(&incoming.claimed_by, &existing.claimed_by),
        claimed_at: take_opt(&incoming.claimed_at, &existing.claimed_at),
        created_at: take_opt(&incoming.created_at, &existing.created_at),
        updated_at: take_opt(&incoming.updated_at, &existing.updated_at),
        completed_at: take_opt(&incoming.completed_at, &existing.completed_at),
    }
}

fn resolve_bot_task_project_name(task: &PersonalBotTask, projects: &[Project]) -> Option<String> {
    task.project_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .or_else(|| {
            projects
                .iter()
                .find(|project| project.id == task.project_id)
                .map(|project| project.name.trim().to_string())
                .filter(|name| !name.is_empty())
        })
}

fn bot_task_seat_name(task: &PersonalBotTask) -> String {
    let display = task
        .seat_display_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let handle = task
        .seat_handle
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    if let Some(display) = display {
        display.to_string()
    } else if let Some(handle) = handle {
        handle.to_string()
    } else {
        "个人 Bot".to_string()
    }
}

fn task_display_time(task: &PersonalBotTask) -> Option<String> {
    [
        task.updated_at.as_deref(),
        task.completed_at.as_deref(),
        task.created_at.as_deref(),
        task.claimed_at.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::trim)
    .filter(|value| !value.is_empty())
    .find_map(format_shanghai_time)
}

fn excerpt_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    for (index, ch) in trimmed.chars().enumerate() {
        if index >= max_chars {
            out.push('…');
            break;
        }
        if ch == '\n' {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out
}

fn compact_preview_lines(text: &str, max_lines: usize, max_chars: usize) -> Vec<String> {
    let mut lines = Vec::new();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return lines;
    }
    for line in trimmed.lines() {
        if lines.len() >= max_lines {
            lines.push("…".to_string());
            break;
        }
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        lines.push(excerpt_chars(line, max_chars));
    }
    lines
}

fn build_bot_task_prompt(task: &PersonalBotTask, project_name: &str, seat_name: &str) -> String {
    let summary = task
        .summary
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .or_else(|| {
            task.trigger_content
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
        })
        .unwrap_or("请处理该任务");
    let trigger = task
        .trigger_content
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or("（无）");
    let topics = normalized_topics(&task.trigger_topics);
    let topics_line = if topics.is_empty() {
        "无".to_string()
    } else {
        topics
            .iter()
            .map(|topic| format!("#{topic}"))
            .collect::<Vec<_>>()
            .join(" ")
    };
    format!(
        "【GTeam 个人 Bot 任务指令】\n项目：{project_name}\n席位：{seat_name}\n任务摘要：{summary}\n触发消息：{trigger}\n关联话题：{topics_line}\n\n处理指引：\n1. 请使用 GTeam MCP 工具查询并认领该任务后再开始处理。\n2. 处理完成后通过 GTeam MCP 提交产出，并在客户端「待我拍板 / 产出」中确认。\n"
    )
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

fn format_shanghai_datetime_seconds(timestamp: &str) -> Option<String> {
    let utc_seconds = timestamp_utc_seconds(timestamp)?;
    let shanghai_seconds = utc_seconds + 8 * 3600;
    let day_number = shanghai_seconds.div_euclid(86400);
    let second_of_day = shanghai_seconds.rem_euclid(86400);
    let (out_year, out_month, out_day) = civil_from_days(day_number);
    let out_hour = second_of_day / 3600;
    let out_minute = (second_of_day % 3600) / 60;
    let out_second = second_of_day % 60;
    Some(format!(
        "{out_year:04}-{out_month:02}-{out_day:02} {out_hour:02}:{out_minute:02}:{out_second:02}"
    ))
}

/// Splits plain text into pieces so `#话题` can be rendered as a clickable tag.
fn split_inline_topics(text: &str) -> Vec<(String, bool)> {
    let chars: Vec<char> = text.chars().collect();
    let mut out: Vec<(String, bool)> = Vec::new();
    let mut plain = String::new();
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == '#' {
            let prev_ok = index == 0 || is_topic_boundary(chars[index - 1]);
            let mut end = index + 1;
            while end < chars.len() && is_topic_char(chars[end]) {
                end += 1;
            }
            let len = end - (index + 1);
            if prev_ok && len > 0 && len <= 40 {
                let topic: String = chars[index + 1..end].iter().collect();
                if !looks_like_hex_color(&topic) {
                    if !plain.is_empty() {
                        out.push((std::mem::take(&mut plain), false));
                    }
                    out.push((format!("#{topic}"), true));
                    index = end;
                    continue;
                }
            }
        }
        plain.push(chars[index]);
        index += 1;
    }
    if !plain.is_empty() {
        out.push((plain, false));
    }
    out
}

fn is_topic_char(ch: char) -> bool {
    ch.is_alphanumeric() || matches!(ch, '_' | '-' | '.')
}

fn is_topic_boundary(prev: char) -> bool {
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
        )
}

fn looks_like_hex_color(topic: &str) -> bool {
    let len = topic.len();
    (len == 3 || len == 4 || len == 6 || len == 8) && topic.bytes().all(|b| b.is_ascii_hexdigit())
}

fn format_shanghai_datetime(timestamp: &str) -> Option<String> {
    let utc_seconds = timestamp_utc_seconds(timestamp)?;
    let shanghai_seconds = utc_seconds + 8 * 3600;
    let day_number = shanghai_seconds.div_euclid(86400);
    let second_of_day = shanghai_seconds.rem_euclid(86400);
    let (out_year, out_month, out_day) = civil_from_days(day_number);
    let out_hour = second_of_day / 3600;
    let out_minute = (second_of_day % 3600) / 60;
    Some(format!(
        "{out_year:04}-{out_month:02}-{out_day:02} {out_hour:02}:{out_minute:02}"
    ))
}

fn format_invite_expiry(expires_at: Option<&str>) -> String {
    let Some(raw) = expires_at.map(str::trim).filter(|value| !value.is_empty()) else {
        return "长期有效".to_string();
    };
    match format_shanghai_datetime(raw) {
        Some(formatted) => format!("{formatted} (UTC+8)"),
        None => format!("{} (UTC+8)", sanitize_user_feedback(raw)),
    }
}

fn invite_status_label(invite: &TeamInvite) -> &'static str {
    if invite.is_expired {
        "已过期"
    } else if invite.is_exhausted
        || invite
            .max_uses
            .is_some_and(|max| max > 0 && invite.current_uses >= max)
    {
        "已用完"
    } else if invite.is_active {
        "有效"
    } else {
        "已失效"
    }
}

fn parse_invite_quota(input: &str, label: &str) -> Result<Option<u32>, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let value: u32 = trimmed
        .parse()
        .map_err(|_| format!("{label}需为非负整数"))?;
    if value == 0 {
        return Err(format!("{label}必须大于 0"));
    }
    Ok(Some(value))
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
    Folder {
        folder: ProjectFolder,
        depth: usize,
        expanded: bool,
    },
    Document {
        doc: ProjectDocument,
        depth: usize,
    },
}

fn folder_parent_id<'a>(
    folder: &'a ProjectFolder,
    folder_ids: &HashSet<String>,
) -> Option<&'a str> {
    if !matches!(folder.parent_type.as_deref(), None | Some("") | Some("folder")) {
        return None;
    }
    let parent_id = folder.parent_id.as_deref()?.trim();
    if parent_id.is_empty() || parent_id == folder.id {
        return None;
    }
    folder_ids.contains(parent_id).then_some(parent_id)
}

fn doc_parent_folder_id<'a>(
    doc: &'a ProjectDocument,
    folder_ids: &HashSet<String>,
) -> Option<&'a str> {
    if !matches!(doc.parent_type.as_deref(), None | Some("") | Some("folder")) {
        return None;
    }
    let parent_id = doc.parent_id.as_deref()?.trim();
    if parent_id.is_empty() {
        return None;
    }
    folder_ids.contains(parent_id).then_some(parent_id)
}

fn doc_matches_query(doc: &ProjectDocument, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    doc_title(doc).to_ascii_lowercase().contains(needle)
        || doc
            .file_name
            .as_deref()
            .unwrap_or("")
            .to_ascii_lowercase()
            .contains(needle)
}

#[allow(clippy::too_many_arguments)]
fn emit_folder_rows(
    folder: &ProjectFolder,
    depth: usize,
    folders: &[ProjectFolder],
    documents: &[ProjectDocument],
    folder_ids: &HashSet<String>,
    expanded: &HashSet<String>,
    searching: bool,
    needle: &str,
    rows: &mut Vec<DocListRow>,
    visited: &mut HashSet<String>,
) {
    if !visited.insert(folder.id.clone()) {
        return;
    }
    let child_folders: Vec<&ProjectFolder> = folders
        .iter()
        .filter(|child| folder_parent_id(child, folder_ids) == Some(folder.id.as_str()))
        .collect();
    let child_docs: Vec<&ProjectDocument> = documents
        .iter()
        .filter(|doc| doc_parent_folder_id(doc, folder_ids) == Some(folder.id.as_str()))
        .collect();
    if searching {
        let any_match = child_docs
            .iter()
            .any(|doc| doc_matches_query(doc, needle))
            || child_folders.iter().any(|child| {
                let mut seen = HashSet::new();
                folder_has_matching_doc(child, folders, documents, folder_ids, needle, &mut seen)
            });
        if !any_match {
            return;
        }
        rows.push(DocListRow::Folder {
            folder: folder.clone(),
            depth,
            expanded: true,
        });
        for child in child_folders {
            emit_folder_rows(
                child,
                depth + 1,
                folders,
                documents,
                folder_ids,
                expanded,
                searching,
                needle,
                rows,
                visited,
            );
        }
        for doc in child_docs {
            if doc_matches_query(doc, needle) {
                rows.push(DocListRow::Document {
                    doc: doc.clone(),
                    depth: depth + 1,
                });
            }
        }
    } else {
        let is_expanded = expanded.contains(&folder.id);
        rows.push(DocListRow::Folder {
            folder: folder.clone(),
            depth,
            expanded: is_expanded,
        });
        if is_expanded {
            for child in child_folders {
                emit_folder_rows(
                    child,
                    depth + 1,
                    folders,
                    documents,
                    folder_ids,
                    expanded,
                    searching,
                    needle,
                    rows,
                    visited,
                );
            }
            for doc in child_docs {
                rows.push(DocListRow::Document {
                    doc: doc.clone(),
                    depth: depth + 1,
                });
            }
        }
    }
}

fn folder_has_matching_doc(
    folder: &ProjectFolder,
    folders: &[ProjectFolder],
    documents: &[ProjectDocument],
    folder_ids: &HashSet<String>,
    needle: &str,
    seen: &mut HashSet<String>,
) -> bool {
    if !seen.insert(folder.id.clone()) {
        return false;
    }
    if documents.iter().any(|doc| {
        doc_parent_folder_id(doc, folder_ids) == Some(folder.id.as_str())
            && doc_matches_query(doc, needle)
    }) {
        return true;
    }
    folders.iter().any(|child| {
        folder_parent_id(child, folder_ids) == Some(folder.id.as_str())
            && folder_has_matching_doc(child, folders, documents, folder_ids, needle, seen)
    })
}

fn build_doc_tree_rows(
    folders: &[ProjectFolder],
    documents: &[ProjectDocument],
    expanded: &HashSet<String>,
    query: &str,
) -> Vec<DocListRow> {
    let folder_ids: HashSet<String> = folders.iter().map(|folder| folder.id.clone()).collect();
    let needle = query.trim().to_ascii_lowercase();
    let searching = !needle.is_empty();
    let mut rows = Vec::new();
    let mut visited: HashSet<String> = HashSet::new();
    for folder in folders {
        if folder_parent_id(folder, &folder_ids).is_none() {
            emit_folder_rows(
                folder,
                0,
                folders,
                documents,
                &folder_ids,
                expanded,
                searching,
                &needle,
                &mut rows,
                &mut visited,
            );
        }
    }
    for doc in documents {
        if doc_parent_folder_id(doc, &folder_ids).is_none()
            && (!searching || doc_matches_query(doc, &needle))
        {
            rows.push(DocListRow::Document {
                doc: doc.clone(),
                depth: 0,
            });
        }
    }
    rows
}

fn doc_title(doc: &ProjectDocument) -> String {
    if !doc.title.trim().is_empty() {
        doc.title.trim().to_string()
    } else if let Some(file_name) = doc
        .file_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        file_name.to_string()
    } else {
        "未命名文档".to_string()
    }
}

fn document_display_name(doc: &ProjectDocument) -> String {
    if let Some(file_name) = doc
        .file_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        file_name.to_string()
    } else {
        doc_title(doc)
    }
}

fn is_markdown_document(doc: &ProjectDocument) -> bool {
    let name = document_display_name(doc);
    if doc.kind.as_deref() == Some("file") {
        return winc_preview::markdown::is_markdown(Path::new(&name));
    }
    let ext = Path::new(&name)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(
        ext.as_str(),
        "txt"
            | "py"
            | "rs"
            | "js"
            | "ts"
            | "tsx"
            | "jsx"
            | "json"
            | "yaml"
            | "yml"
            | "toml"
            | "sh"
            | "css"
            | "html"
            | "htm"
            | "xml"
            | "sql"
            | "java"
            | "go"
            | "c"
            | "cpp"
            | "h"
            | "md"
            | "markdown"
            | "mdown"
            | "mkd"
            | "mkdn"
    ) {
        winc_preview::markdown::is_markdown(Path::new(&name))
    } else {
        true
    }
}

fn document_preview_kind(doc: &ProjectDocument) -> PreviewKind {
    if doc.kind.as_deref() == Some("file") {
        let name = document_display_name(doc);
        let mime = doc.mime_type.as_deref().unwrap_or("");
        match preview::classify_document_file(&name, mime, &[]) {
            DocumentFileKind::Image => PreviewKind::Image,
            DocumentFileKind::AudioVideo => PreviewKind::Media,
            DocumentFileKind::Svg
            | DocumentFileKind::Pdf
            | DocumentFileKind::Office
            | DocumentFileKind::Html => PreviewKind::Office,
            DocumentFileKind::Text => {
                if is_markdown_document(doc) {
                    PreviewKind::Markdown
                } else {
                    PreviewKind::Code
                }
            }
            DocumentFileKind::Binary => PreviewKind::Binary,
        }
    } else if is_markdown_document(doc) {
        PreviewKind::Markdown
    } else {
        PreviewKind::Code
    }
}

fn document_media_kind(doc: &ProjectDocument) -> Option<MediaKind> {
    let name = document_display_name(doc);
    let mime = doc.mime_type.as_deref().unwrap_or("");
    if let Ok(spec) = native_io::media_spec_for(&name, Some(mime)) {
        return Some(spec.media_kind);
    }
    let mime_lower = mime.to_ascii_lowercase();
    let base = mime_lower.split(';').next().unwrap_or("").trim();
    if base.starts_with("video/") {
        Some(MediaKind::Video)
    } else if base.starts_with("audio/") {
        Some(MediaKind::Audio)
    } else {
        None
    }
}

fn pdf_page_to_bitmap(page: &office_preview::PdfPageBitmap) -> Option<cpui::Bitmap> {
    cpui::Bitmap::from_rgba(page.width, page.height, page.rgba.clone())
}

fn refresh_extra_pdf_page(state: &mut ExtraDocWindowState) {
    let page_count = match &state.office {
        Some(OfficePreview::Pdf { page_count, .. }) => *page_count,
        _ => {
            state.pdf_bitmap = None;
            return;
        }
    };
    if page_count == 0 {
        state.pdf_bitmap = None;
        return;
    }
    state.pdf_page = state.pdf_page.min(page_count - 1);
    let scale = 1.25 * state.office_zoom.clamp(0.4, 3.0);
    match office_preview::render_pdf_page(&state.content_bytes, state.pdf_page, scale) {
        Ok(page) => {
            state.pdf_bitmap = pdf_page_to_bitmap(&page);
        }
        Err(error) => {
            state.pdf_bitmap = None;
            state.pdf_notice = Some(format!("无法渲染 PDF 页面：{error}"));
        }
    }
}

fn refresh_chat_preview_pdf_page(state: &mut ChatAttachmentPreviewState) {
    let page_count = match &state.office {
        Some(OfficePreview::Pdf { page_count, .. }) => *page_count,
        _ => {
            state.pdf_bitmap = None;
            return;
        }
    };
    if page_count == 0 {
        state.pdf_bitmap = None;
        return;
    }
    state.pdf_page = state.pdf_page.min(page_count - 1);
    let scale = 1.25 * state.office_zoom.clamp(0.4, 3.0);
    match office_preview::render_pdf_page(&state.bytes, state.pdf_page, scale) {
        Ok(page) => {
            state.pdf_bitmap = pdf_page_to_bitmap(&page);
            if state.pdf_bitmap.is_none() {
                state.pdf_notice = Some("PDF 页面位图无效".into());
            } else {
                state.pdf_notice = None;
            }
        }
        Err(error) => {
            state.pdf_bitmap = None;
            state.pdf_notice = Some(format!("无法渲染 PDF 页面：{error}"));
        }
    }
}

fn office_preview_label(preview: Option<&OfficePreview>) -> &'static str {
    match preview {
        Some(OfficePreview::DocxMarkdown { .. }) => "文档",
        Some(OfficePreview::HtmlSafe { .. }) => "网页",
        Some(OfficePreview::SvgRaster { .. }) => "SVG",
        Some(OfficePreview::Spreadsheet { .. }) => "表格",
        Some(OfficePreview::Pdf { .. }) => "PDF",
        Some(OfficePreview::Presentation { .. }) => "幻灯片",
        Some(OfficePreview::LegacyBinary { .. }) => "旧版 Office",
        Some(OfficePreview::Unsupported { .. }) | None => "文件",
    }
}

/// Formats the resend-code countdown label used on the forgot-password form.
fn format_reset_cooldown(remaining_seconds: u64) -> String {
    if remaining_seconds == 0 {
        "发送验证码".to_string()
    } else {
        format!("{remaining_seconds}s 后重发")
    }
}

/// Validates the new-password fields before a reset request is submitted.
fn validate_reset_passwords(password: &str, confirm: &str) -> Result<(), String> {
    let length = password.chars().count();
    if !(8..=128).contains(&length) {
        return Err("新密码长度需为 8-128 位".into());
    }
    if password != confirm {
        return Err("两次输入的新密码不一致".into());
    }
    Ok(())
}

/// Telegram-style single-image box: preserves aspect ratio, fits within 320×280 and keeps the
/// shorter side at least 72 px whenever the bounds allow it.
fn telegram_image_box(orig_width: u32, orig_height: u32) -> (f32, f32) {
    const MAX_W: f32 = 320.0;
    const MAX_H: f32 = 280.0;
    const MIN_SIDE: f32 = 72.0;
    if orig_width == 0 || orig_height == 0 {
        return (MIN_SIDE, MIN_SIDE);
    }
    let ow = orig_width as f32;
    let oh = orig_height as f32;
    let fit = (MAX_W / ow).min(MAX_H / oh).min(1.0);
    let mut w = ow * fit;
    let mut h = oh * fit;
    if w.min(h) < MIN_SIDE && w > 0.0 && h > 0.0 {
        let up = (MIN_SIDE / w.min(h))
            .min(MAX_W / w)
            .min(MAX_H / h);
        if up > 1.0 {
            w *= up;
            h *= up;
        }
    }
    (
        w.round().clamp(1.0, MAX_W),
        h.round().clamp(1.0, MAX_H),
    )
}

/// Compact two-column grid image box used for multi-image messages.
fn telegram_grid_image_box(orig_width: u32, orig_height: u32) -> (f32, f32) {
    const MAX_W: f32 = 156.0;
    const MAX_H: f32 = 140.0;
    const MIN_SIDE: f32 = 40.0;
    if orig_width == 0 || orig_height == 0 {
        return (MAX_W, 110.0);
    }
    let ow = orig_width as f32;
    let oh = orig_height as f32;
    let fit = (MAX_W / ow).min(MAX_H / oh).min(1.0);
    let mut w = ow * fit;
    let mut h = oh * fit;
    if w.min(h) < MIN_SIDE && w > 0.0 && h > 0.0 {
        let up = (MIN_SIDE / w.min(h))
            .min(MAX_W / w)
            .min(MAX_H / h);
        if up > 1.0 {
            w *= up;
            h *= up;
        }
    }
    (
        w.round().clamp(1.0, MAX_W),
        h.round().clamp(1.0, MAX_H),
    )
}

#[allow(dead_code)]
fn clamp_image_zoom(zoom: f32) -> f32 {
    if zoom.is_finite() {
        zoom.clamp(0.25, 4.0)
    } else {
        1.0
    }
}

fn dark_pill_button(ui: &mut Ui<'_>, label: &str, active: bool) -> bool {
    let light_text = cpui::Color::hex(0xf4f4f5);
    let (_, response) = ui
        .row()
        .px(10)
        .py(4)
        .rounded_md()
        .when(active, |style| style.bg(cpui::Color::hex(0x2563eb)))
        .when(!active, |style| {
            style.bg(cpui::Color {
                r: 1.0,
                g: 1.0,
                b: 1.0,
                a: 0.12,
            })
        })
        .hover(|style| style.opacity(0.85))
        .children_with_response(|ui| {
            ui.text(label).text_sm().text_color(light_text);
        });
    response.clicked()
}

fn markdown_inline_text(inline: &winc_preview::markdown::Inline) -> String {
    inline
        .text
        .replace(winc_preview::markdown::IMAGE_MARK, "[图片]")
}

fn render_markdown_inline(
    ui: &mut Ui<'_>,
    inline: &winc_preview::markdown::Inline,
    heading_level: Option<u8>,
    bold: bool,
    small: bool,
    link_clicks: &mut Vec<DocLinkClick>,
) {
    let has_links = inline.runs.iter().any(|run| run.style.link > 0);
    if !has_links {
        let text = markdown_inline_text(inline);
        match heading_level {
            Some(1) => {
                ui.title(text).selectable();
            }
            Some(2) => {
                if small {
                    ui.heading(text).text_sm().selectable();
                } else {
                    ui.heading(text).selectable();
                }
            }
            Some(_) => {
                let element = ui.text(text).font_semibold().selectable();
                if small {
                    let _ = element.text_sm();
                }
            }
            None => {
                let element = ui.text(text).selectable();
                let element = if bold { element.font_semibold() } else { element };
                if small {
                    let _ = element.text_sm();
                }
            }
        }
        return;
    }
    use winc_preview::markdown::Style as MdStyle;
    let heading_size = match heading_level {
        Some(1) => Some(28.0),
        Some(2) => Some(21.0),
        Some(3) => Some(18.0),
        Some(4) => Some(16.0),
        Some(_) => Some(15.0),
        None => None,
    };
    let mut element = ui
        .rich_text::<String>(|t| {
            for (range, style) in inline.runs() {
                if range.start >= inline.text.len() {
                    break;
                }
                let end = range.end.min(inline.text.len());
                if range.start >= end
                    || !inline.text.is_char_boundary(range.start)
                    || !inline.text.is_char_boundary(end)
                {
                    continue;
                }
                let seg = inline.text[range.start..end]
                    .replace(winc_preview::markdown::IMAGE_MARK, "[图片]");
                if seg.is_empty() {
                    continue;
                }
                if style.link > 0
                    && let Some(url) = inline.links.get((style.link - 1) as usize)
                {
                    let mut run = t.link(seg, url.clone());
                    if style.has(MdStyle::STRONG) || bold {
                        run = run.font_bold();
                    }
                    if style.has(MdStyle::EMPHASIS) {
                        run = run.italic();
                    }
                    if style.has(MdStyle::CODE) {
                        run = run.mono();
                    }
                    if style.has(MdStyle::STRIKE) {
                        run = run.line_through();
                    }
                    let _ = run;
                } else if style.has(MdStyle::CODE) {
                    let mut run = t.code(seg);
                    if style.has(MdStyle::STRONG) || bold {
                        run = run.font_bold();
                    }
                    if style.has(MdStyle::EMPHASIS) {
                        run = run.italic();
                    }
                    if style.has(MdStyle::STRIKE) {
                        run = run.line_through();
                    }
                    let _ = run;
                } else {
                    let mut run = t.text(seg);
                    if style.has(MdStyle::STRONG) || bold {
                        run = run.font_bold();
                    }
                    if style.has(MdStyle::EMPHASIS) {
                        run = run.italic();
                    }
                    if style.has(MdStyle::STRIKE) {
                        run = run.line_through();
                    }
                    let _ = run;
                }
            }
        })
        .selectable();
    if let Some(size) = heading_size {
        element = element.text_size(size);
    } else if small {
        element = element.text_sm();
    }
    let (clicked, response) = element.key_with_response();
    if let Some(url) = clicked {
        let new_window = !response.clicked() || ui.input().command;
        link_clicks.push(DocLinkClick {
            target: url,
            new_window,
        });
    }
    if !inline.links.is_empty() {
        ui.context_menu(&response).children(|ui| {
            for (index, url) in inline.links.iter().enumerate() {
                let label = if inline.links.len() == 1 {
                    "在新窗口打开".to_string()
                } else {
                    format!("在新窗口打开（链接 {}）", index + 1)
                };
                if ui
                    .menu_item(label)
                    .icon(IconName::ExternalLink)
                    .clicked()
                {
                    link_clicks.push(DocLinkClick {
                        target: url.clone(),
                        new_window: true,
                    });
                }
            }
        });
    }
}

fn render_selectable_markdown(
    ui: &mut Ui<'_>,
    blocks: &[winc_preview::markdown::Block],
    link_clicks: &mut Vec<DocLinkClick>,
) {
    use winc_preview::markdown::Block;
    let theme = ui.theme();
    for block in blocks {
        match block {
            Block::Paragraph(inline) => {
                if !inline.is_blank() {
                    render_markdown_inline(ui, inline, None, false, false, link_clicks);
                }
            }
            Block::Heading(level, inline) => {
                if inline.is_blank() {
                    continue;
                }
                render_markdown_inline(ui, inline, Some(*level), true, false, link_clicks);
            }
            Block::Code { lang, text, .. } => {
                ui.column()
                    .w_fill()
                    .p(8)
                    .gap(2)
                    .bg(theme.muted)
                    .border(1, theme.border)
                    .rounded_md()
                    .children(|ui| {
                        if !lang.trim().is_empty() {
                            ui.text(format!("代码 · {}", lang.trim()))
                                .text_sm()
                                .muted();
                        }
                        if text.is_empty() {
                            ui.text("（空代码块）").text_sm().muted();
                        } else {
                            for line in text.lines() {
                                let shown = if line.is_empty() {
                                    " ".to_string()
                                } else {
                                    line.to_string()
                                };
                                ui.text(shown).mono().text_sm().selectable();
                            }
                        }
                    });
            }
            Block::Quote(_alert, inner) => {
                ui.column()
                    .w_fill()
                    .pl(10)
                    .p(6)
                    .gap(4)
                    .border(1, theme.border)
                    .rounded_md()
                    .children(|ui| {
                        render_selectable_markdown(ui, inner, link_clicks);
                    });
            }
            Block::List(start, items) => {
                for (index, item) in items.iter().enumerate() {
                    let marker = if let Some(done) = item.task {
                        if done {
                            "☑".to_string()
                        } else {
                            "☐".to_string()
                        }
                    } else if let Some(start) = start {
                        format!("{}.", start + index as u64)
                    } else {
                        "•".to_string()
                    };
                    ui.row().w_fill().items_start().gap(6).children(|ui| {
                        ui.text(marker).selectable();
                        ui.column().w_fill().gap(2).children(|ui| {
                            render_selectable_markdown(ui, &item.blocks, link_clicks);
                        });
                    });
                }
            }
            Block::Table(_aligns, rows, _header) => {
                let raw_rows: Vec<Vec<String>> = rows
                    .iter()
                    .map(|row| row.iter().map(|cell| cell.text.clone()).collect())
                    .collect();
                let col_widths = docs_ux::estimate_markdown_table_column_widths(&raw_rows);
                let total_w: f32 = col_widths.iter().sum::<f32>() + 2.0;
                ui.scroll()
                    .both_axes()
                    .w_fill()
                    .children(|ui| {
                        ui.column()
                            .w(total_w)
                            .border(1, theme.border)
                            .rounded_md()
                            .children(|ui| {
                                for (row_index, row) in rows.iter().enumerate() {
                                    let is_header = row_index == 0;
                                    let row_bg = if is_header {
                                        theme.muted
                                    } else if row_index % 2 == 0 {
                                        theme.surface
                                    } else {
                                        theme.muted.alpha(0.35)
                                    };
                                    ui.row()
                                        .w(total_w)
                                        .bg(row_bg)
                                        .border(1, theme.border.alpha(0.6))
                                        .children(|ui| {
                                            for (col_index, cell) in row.iter().enumerate() {
                                                let col_w = col_widths
                                                    .get(col_index)
                                                    .copied()
                                                    .unwrap_or(140.0);
                                                ui.column()
                                                    .w(col_w)
                                                    .px(8)
                                                    .py(6)
                                                    .children(|ui| {
                                                        if cell.text.trim().is_empty() {
                                                            ui.text(" ").text_sm();
                                                        } else {
                                                            render_markdown_inline(
                                                                ui,
                                                                cell,
                                                                None,
                                                                is_header,
                                                                true,
                                                                link_clicks,
                                                            );
                                                        }
                                                    });
                                            }
                                        });
                                }
                            });
                    });
            }
            Block::Math(text, _) => {
                ui.text(text).mono().selectable();
            }
            Block::Rule(_) => {
                ui.separator();
            }
            Block::Footnote(label, inner) => {
                ui.text(format!("[{label}]")).text_sm().muted().selectable();
                ui.column().w_fill().pl(10).children(|ui| {
                    render_selectable_markdown(ui, inner, link_clicks);
                });
            }
            Block::Details {
                summary, blocks, ..
            } => {
                ui.row().items_center().gap(4).children(|ui| {
                    ui.text("▾").font_medium();
                    render_markdown_inline(ui, summary, None, true, false, link_clicks);
                });
                ui.column().w_fill().pl(10).children(|ui| {
                    render_selectable_markdown(ui, blocks, link_clicks);
                });
            }
        }
    }
}

fn office_notice_card(
    ui: &mut Ui<'_>,
    title: &str,
    message: &str,
    action: &mut Option<OfficeViewAction>,
) {
    let theme = ui.theme();
    ui.column()
        .w_fill()
        .max_w(560.0)
        .p(16)
        .gap(10)
        .bg(theme.surface)
        .border(1, theme.border)
        .rounded_lg()
        .children(|ui| {
            ui.text(title).font_semibold();
            ui.text(message).text_sm().muted().selectable();
            if ui
                .button("系统程序打开")
                .primary()
                .small()
                .icon(IconName::ExternalLink)
                .clicked()
            {
                *action = Some(OfficeViewAction::OpenSystem);
            }
        });
}


/// Renders a selectable, line-numbered syntax-highlighted code preview.
fn render_code_preview(ui: &mut Ui<'_>, file_name: &str, source: &str, dark: bool) {
    let theme = ui.theme();
    if source.is_empty() {
        ui.column()
            .w_fill()
            .h_fill()
            .p(12)
            .gap(4)
            .bg(theme.surface)
            .border(1, theme.border)
            .rounded_md()
            .children(|ui| {
                ui.text(format!("{file_name} · 高亮预览")).text_sm().muted();
                ui.text("（空文件）").text_sm().muted();
            });
        return;
    }
    let doc = preview::tokenize_code(file_name, source);
    let line_count = doc.lines.len().max(1);
    let digits = line_count.to_string().len().max(2);
    let gutter_width = (digits as f32 * 8.5 + 18.0).max(42.0);
    let fg = theme.foreground;
    let muted = theme.muted_foreground;
    ui.scroll().both_axes().w_fill().h_fill().children(|ui| {
        ui.column()
            .w_fill()
            .p(8)
            .gap(0)
            .bg(theme.surface)
            .border(1, theme.border)
            .rounded_md()
            .children(|ui| {
                for (index, line) in doc.lines.iter().enumerate() {
                    let line_tokens = doc.tokens.get(index);
                    ui.row().w_fill().items_start().children(|ui| {
                        ui.column()
                            .w(gutter_width)
                            .pr(12.0)
                            .items_end()
                            .children(|ui| {
                                ui.text(format!("{:>width$}", index + 1, width = digits))
                                    .mono()
                                    .text_size(13.0)
                                    .text_color(muted);
                            });
                        ui.rich_text::<()>(|t| {
                            if line.is_empty() {
                                t.text(" ").mono().text_color(fg);
                                return;
                            }
                            let chars: Vec<char> = line.chars().collect();
                            let mut cursor = 0usize;
                            if let Some(tokens) = line_tokens {
                                for token in tokens {
                                    let start = token.start.min(chars.len());
                                    let end = token.end.min(chars.len());
                                    if start > cursor {
                                        let chunk: String =
                                            chars[cursor..start].iter().collect();
                                        if !chunk.is_empty() {
                                            t.text(chunk).mono().text_color(fg);
                                        }
                                    }
                                    if end > start && end > cursor {
                                        let from = cursor.max(start);
                                        let chunk: String =
                                            chars[from..end].iter().collect();
                                        if !chunk.is_empty() {
                                            t.text(chunk).mono().text_color(
                                                preview::token_color(token.kind, dark),
                                            );
                                        }
                                        cursor = end;
                                    }
                                }
                            }
                            if cursor < chars.len() {
                                let rest: String = chars[cursor..].iter().collect();
                                if !rest.is_empty() {
                                    t.text(rest).mono().text_color(fg);
                                }
                            }
                        })
                        .text_size(13.0)
                        .line_height(20.0)
                        .w_fill()
                        .selectable();
                    });
                }
            });
    });
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct ImageViewerActions {
    prev: bool,
    next: bool,
}

fn image_toolbar_button(
    ui: &mut Ui<'_>,
    label: &str,
    active: bool,
    dark_chrome: bool,
    disabled: bool,
) -> bool {
    if dark_chrome {
        let light_text = cpui::Color::hex(0xf4f4f5);
        let (_, response) = ui
            .row()
            .px(10)
            .py(4)
            .rounded_md()
            .when(disabled, |style| style.opacity(0.4))
            .when(active, |style| style.bg(cpui::Color::hex(0x2563eb)))
            .when(!active, |style| {
                style.bg(cpui::Color {
                    r: 1.0,
                    g: 1.0,
                    b: 1.0,
                    a: 0.12,
                })
            })
            .hover(|style| style.opacity(if disabled { 0.4 } else { 0.85 }))
            .children_with_response(|ui| {
                ui.text(label).text_sm().text_color(light_text);
            });
        !disabled && response.clicked()
    } else if disabled {
        ui.button(label).ghost().small().disabled(true).clicked()
    } else if active {
        ui.button(label).primary().small().clicked()
    } else {
        ui.button(label).ghost().small().clicked()
    }
}

/// Shared image viewer used by the document window, chat attachment preview, and chat lightbox.
///
/// Supports left-drag panning, wheel zoom (25%..=500%), gallery prev/next + counter, and the
/// bottom zoom toolbar.
#[allow(clippy::too_many_arguments)]
fn render_image_viewer(
    ui: &mut Ui<'_>,
    bitmap: Option<&cpui::Bitmap>,
    filename: &str,
    state: &mut preview::ImagePreviewState,
    viewport_width: f32,
    viewport_height: f32,
    gallery_index: usize,
    gallery_total: usize,
    dark_chrome: bool,
    placeholder: &str,
) -> ImageViewerActions {
    let theme = ui.theme();
    let vw = viewport_width.max(120.0);
    let vh = viewport_height.max(120.0);
    let (bw, bh) = bitmap.map(|bitmap| bitmap.size()).unwrap_or((0, 0));
    let fit_scale = if bw > 0 && bh > 0 {
        (((vw - 16.0).max(64.0)) / bw as f32)
            .min(((vh - 16.0).max(64.0)) / bh as f32)
            .min(1.0)
    } else {
        1.0
    };
    let scale = if state.fit_to_window {
        fit_scale
    } else {
        state
            .zoom
            .clamp(preview::IMAGE_ZOOM_MIN, preview::IMAGE_ZOOM_MAX)
    };
    let dw = (bw as f32 * scale).max(1.0);
    let dh = (bh as f32 * scale).max(1.0);
    let offset_x = ((vw - dw) / 2.0) + state.pan_x;
    let offset_y = ((vh - dh) / 2.0) + state.pan_y;
    let viewport_bg = if dark_chrome {
        cpui::Color {
            r: 0.0,
            g: 0.0,
            b: 0.0,
            a: 0.30,
        }
    } else {
        theme.muted.alpha(0.45)
    };
    let toolbar_bg = if dark_chrome {
        cpui::Color::hex(0x18181b)
    } else {
        theme.surface
    };
    let toolbar_border = if dark_chrome {
        cpui::Color {
            r: 1.0,
            g: 1.0,
            b: 1.0,
            a: 0.12,
        }
    } else {
        theme.border
    };
    let toolbar_text = if dark_chrome {
        cpui::Color::hex(0xf4f4f5)
    } else {
        theme.foreground
    };

    let (_, viewport_response) = ui
        .column()
        .w_fill()
        .h(vh)
        .bg(viewport_bg)
        .rounded(8)
        .overflow_hidden()
        .children_with_response(|ui| {
            if let Some(bitmap) = bitmap {
                ui.stack().w_fill().h_fill().children(|ui| {
                    ui.image(bitmap)
                        .size(dw, dh)
                        .absolute()
                        .left(offset_x)
                        .top(offset_y)
                        .alt(filename);
                });
            } else {
                ui.column()
                    .w_fill()
                    .h_fill()
                    .items_center()
                    .justify_center()
                    .children(|ui| {
                        ui.text(placeholder)
                            .text_sm()
                            .text_color(toolbar_text);
                    });
            }
        });

    let rect = viewport_response.rect();
    let pointer = ui.pointer();
    let pointer_inside = pointer.is_some_and(|(x, y)| {
        x >= rect.x && x <= rect.right() && y >= rect.y && y <= rect.bottom()
    });
    let pressed = ui.input().pressed;
    let down = ui.input().down;
    let released = ui.input().released;
    let scroll = ui.input().scroll;
    if bitmap.is_some() {
        if pointer_inside && pressed {
            if state.fit_to_window {
                state.zoom = fit_scale;
                state.fit_to_window = false;
            }
            if let Some((x, y)) = pointer {
                state.begin_drag(x, y);
            }
        }
        if state.dragging {
            if let Some((x, y)) = pointer {
                if down {
                    state.update_drag(x, y);
                } else {
                    state.end_drag();
                }
            } else {
                state.end_drag();
            }
            if released {
                state.end_drag();
            }
        }
        if pointer_inside && scroll != 0.0 {
            if state.fit_to_window {
                state.zoom = fit_scale;
                state.fit_to_window = false;
            }
            state.zoom_wheel(-scroll);
        }
    }
    if state.dragging || (pointer_inside && bitmap.is_some()) {
        ui.set_cursor(if state.dragging {
            CursorIcon::Grabbing
        } else {
            CursorIcon::Grab
        });
    }

    let total = gallery_total.max(1);
    let index = gallery_index.min(total.saturating_sub(1));
    let mut actions = ImageViewerActions::default();
    ui.row()
        .w_fill()
        .justify_center()
        .items_center()
        .children(|ui| {
            ui.row()
                .items_center()
                .gap(4)
                .px(10)
                .py(4)
                .bg(toolbar_bg)
                .border(1, toolbar_border)
                .rounded_full()
                .children(|ui| {
                    if image_toolbar_button(ui, "←", false, dark_chrome, total <= 1) {
                        actions.prev = true;
                    }
                    ui.text(format!("{} / {}", index + 1, total))
                        .text_sm()
                        .text_color(toolbar_text)
                        .tabular_nums(true);
                    if image_toolbar_button(ui, "→", false, dark_chrome, total <= 1) {
                        actions.next = true;
                    }
                    ui.text("│").text_sm().text_color(toolbar_text);
                    if image_toolbar_button(ui, "−", false, dark_chrome, bitmap.is_none()) {
                        if state.fit_to_window {
                            state.zoom = fit_scale;
                            state.fit_to_window = false;
                        }
                        state.zoom_out();
                    }
                    ui.text(format!("{}%", state.zoom_percent()))
                        .text_sm()
                        .text_color(toolbar_text)
                        .tabular_nums(true);
                    if image_toolbar_button(ui, "+", false, dark_chrome, bitmap.is_none()) {
                        if state.fit_to_window {
                            state.zoom = fit_scale;
                            state.fit_to_window = false;
                        }
                        state.zoom_in();
                    }
                    let actual_active = !state.fit_to_window
                        && (state.zoom - 1.0).abs() <= 0.001;
                    if image_toolbar_button(
                        ui,
                        "1:1",
                        actual_active,
                        dark_chrome,
                        bitmap.is_none(),
                    ) {
                        state.reset_actual_size();
                    }
                    if image_toolbar_button(
                        ui,
                        "适应窗口",
                        state.fit_to_window,
                        dark_chrome,
                        bitmap.is_none(),
                    ) {
                        state.reset_fit();
                    }
                });
        });
    actions
}

/// Folder key used to group image documents for gallery navigation.
fn doc_image_folder_key(doc: &ProjectDocument) -> Option<&str> {
    match doc.parent_type.as_deref() {
        Some("folder") => doc
            .parent_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty()),
        _ => None,
    }
}

/// Collects ordered image documents in the same folder as `current`, falling back to all image
/// documents in the project when the current folder only holds one image.
fn collect_doc_image_gallery(
    documents: &[ProjectDocument],
    current: &ProjectDocument,
) -> Vec<ProjectDocument> {
    let all_images: Vec<ProjectDocument> = documents
        .iter()
        .filter(|doc| document_preview_kind(doc) == PreviewKind::Image)
        .cloned()
        .collect();
    let current_key = doc_image_folder_key(current);
    let same_folder: Vec<ProjectDocument> = all_images
        .iter()
        .filter(|doc| doc_image_folder_key(doc) == current_key)
        .cloned()
        .collect();
    let mut gallery = if same_folder.len() > 1 {
        same_folder
    } else if !all_images.is_empty() {
        all_images
    } else {
        vec![current.clone()]
    };
    if !gallery.iter().any(|doc| doc.id == current.id) {
        gallery.push(current.clone());
    }
    gallery
}

fn step_doc_image_gallery(
    documents: &[ProjectDocument],
    current: &ProjectDocument,
    delta: isize,
) -> Option<ProjectDocument> {
    let gallery = collect_doc_image_gallery(documents, current);
    if gallery.len() <= 1 {
        return None;
    }
    let index = gallery
        .iter()
        .position(|doc| doc.id == current.id)
        .unwrap_or(0);
    let next = preview::step_gallery_index(index, gallery.len(), delta);
    gallery.get(next).cloned()
}

/// Collects ordered image attachments from chat messages for the lightbox gallery.
fn collect_chat_image_gallery(
    messages: &[ChatMessage],
    fallback_project_id: &str,
) -> Vec<ChatImageGalleryEntry> {
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    for message in messages {
        for attachment in &message.attachments {
            if attachment_media_kind(attachment) != Some(MediaKind::Image) {
                continue;
            }
            let id = attachment.id.trim().to_string();
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            let filename = if attachment.filename.trim().is_empty() {
                "图片".to_string()
            } else {
                attachment.filename.clone()
            };
            let project_id = if message.project_id.trim().is_empty() {
                fallback_project_id.to_string()
            } else {
                message.project_id.clone()
            };
            entries.push(ChatImageGalleryEntry {
                project_id,
                attachment_id: id,
                filename,
                url: attachment.url.clone(),
            });
        }
    }
    entries
}

fn docx_heading_display_size(level: u8) -> f32 {
    match level.clamp(1, 6) {
        1 => 24.0,
        2 => 19.0,
        3 => 16.0,
        4 => 15.0,
        _ => 14.5,
    }
}

fn render_docx_table(
    ui: &mut Ui<'_>,
    table: &office_preview::DocxTable,
    scale: f32,
    paper_bg: cpui::Color,
) {
    if table.is_empty() {
        return;
    }
    let dark = ui.theme().is_dark();
    let border = cpui::Color::hex(office_preview::docx_table_border_color(dark));
    let header_bg = cpui::Color::hex(office_preview::docx_table_header_color(dark));
    let widths = table.column_widths();
    let total_width = widths.iter().sum::<f32>() + table.columns.saturating_sub(1) as f32;
    let rows = table.all_rows();
    let text_size = (office_preview::DOCX_TABLE_FONT_SIZE * scale).clamp(10.0, 30.0);
    let min_row_h = (30.0 * scale).clamp(22.0, 54.0);
    ui.column()
        .w(total_width.max(120.0))
        .border(1, border)
        .rounded_md()
        .bg(border)
        .gap(1)
        .children(|ui| {
            for (row_index, row) in rows.iter().enumerate() {
                let is_header = table.has_header && row_index == 0;
                let row_bg = if is_header { header_bg } else { paper_bg };
                ui.row().w_fill().gap(1).items_stretch().children(|ui| {
                    for col in 0..table.columns {
                        let cell = row.get(col).map(String::as_str).unwrap_or("");
                        let width = widths.get(col).copied().unwrap_or(120.0);
                        let align = table
                            .alignments
                            .get(col)
                            .copied()
                            .unwrap_or(office_preview::DocxAlign::Left);
                        ui.row()
                            .w(width)
                            .min_h(min_row_h)
                            .px((10.0 * scale).clamp(6.0, 18.0))
                            .py((6.0 * scale).clamp(4.0, 12.0))
                            .items_center()
                            .when(align == office_preview::DocxAlign::Center, |style| {
                                style.justify_center()
                            })
                            .when(align == office_preview::DocxAlign::Right, |style| {
                                style.justify_end()
                            })
                            .bg(row_bg)
                            .children(|ui| {
                                let shown = if cell.trim().is_empty() { " " } else { cell };
                                ui.text(shown)
                                    .text_size(text_size)
                                    .line_height(text_size * 1.45)
                                    .when(is_header, |text| text.font_semibold())
                                    .selectable();
                            });
                    }
                });
            }
        });
}

fn render_docx_block(
    ui: &mut Ui<'_>,
    block: &office_preview::DocxBlock,
    scale: f32,
    paper_bg: cpui::Color,
) {
    let theme = ui.theme();
    let style = office_preview::docx_block_style(block);
    let margin_top = style.margin_top * scale;
    let margin_bottom = style.margin_bottom * scale;
    match block {
        office_preview::DocxBlock::Heading { level, text } => {
            let size = docx_heading_display_size(*level) * scale;
            ui.column()
                .w_fill()
                .mt(margin_top)
                .mb(margin_bottom)
                .children(|ui| {
                    ui.text(text)
                        .text_size(size)
                        .line_height(size * 1.3)
                        .font_bold()
                        .text_color(theme.foreground)
                        .selectable();
                });
        }
        office_preview::DocxBlock::Paragraph { text } => {
            let size = 14.5 * scale;
            ui.column()
                .w_fill()
                .mt(margin_top)
                .mb(margin_bottom)
                .children(|ui| {
                    ui.text(text)
                        .text_size(size)
                        .line_height(size * 1.65)
                        .text_color(theme.foreground)
                        .selectable();
                });
        }
        office_preview::DocxBlock::ListItem { marker, text, .. } => {
            let size = 14.5 * scale;
            let marker = if marker.trim().is_empty() {
                "•".to_string()
            } else {
                marker.clone()
            };
            ui.column()
                .w_fill()
                .pl(style.indent * scale)
                .mt(margin_top)
                .mb(margin_bottom)
                .children(|ui| {
                    ui.row().w_fill().items_start().gap(6).children(|ui| {
                        ui.text(marker)
                            .text_size(size)
                            .line_height(size * 1.65)
                            .text_color(theme.muted_foreground)
                            .w(24.0 * scale)
                            .selectable();
                        ui.text(text)
                            .text_size(size)
                            .line_height(size * 1.65)
                            .text_color(theme.foreground)
                            .selectable();
                    });
                });
        }
        office_preview::DocxBlock::Table(table) => {
            ui.column()
                .w_fill()
                .mt(margin_top)
                .mb(margin_bottom)
                .children(|ui| {
                    render_docx_table(ui, table, scale, paper_bg);
                });
        }
        office_preview::DocxBlock::Code { language, text } => {
            let size = 13.0 * scale;
            ui.column()
                .w_fill()
                .mt(margin_top)
                .mb(margin_bottom)
                .children(|ui| {
                    ui.column()
                        .w_fill()
                        .p(10)
                        .gap(4)
                        .bg(theme.muted)
                        .border(1, theme.border)
                        .rounded_md()
                        .children(|ui| {
                            if !language.trim().is_empty() {
                                ui.text(format!("代码 · {}", language.trim()))
                                    .text_sm()
                                    .muted();
                            }
                            if text.is_empty() {
                                ui.text("（空代码块）").text_sm().muted();
                            } else {
                                for line in text.lines() {
                                    ui.text(if line.is_empty() { " " } else { line })
                                        .mono()
                                        .text_size(size)
                                        .line_height(size * 1.45)
                                        .selectable();
                                }
                            }
                        });
                });
        }
    }
}

/// Word reading-paper renderer shared by the document window and chat attachment preview.
fn render_word_preview(ui: &mut Ui<'_>, blocks: &[office_preview::DocxBlock], zoom: f32) {
    let theme = ui.theme();
    let scale = zoom.clamp(0.5, 3.0);
    let available = ui.available_width();
    let paper_width = office_preview::docx_paper_width(if available > 120.0 {
        available - 24.0
    } else {
        office_preview::DOCX_PAPER_MAX_WIDTH
    });
    let paper_width = paper_width.max(240.0);
    ui.scroll().w_fill().h_fill().children(|ui| {
        ui.row().w_fill().justify_center().children(|ui| {
            ui.column()
                .w(paper_width)
                .max_w(office_preview::DOCX_PAPER_MAX_WIDTH)
                .px((32.0 * scale).clamp(18.0, 56.0))
                .py((24.0 * scale).clamp(16.0, 48.0))
                .bg(theme.surface)
                .border(1, theme.border)
                .rounded_lg()
                .gap(0)
                .children(|ui| {
                    if blocks.is_empty() {
                        ui.text("（空文档）").text_sm().muted();
                    }
                    for block in blocks {
                        render_docx_block(ui, block, scale, theme.surface);
                    }
                });
        });
    });
}

/// Spreadsheet renderer shared by the document window and chat attachment preview.
fn render_spreadsheet_preview(
    ui: &mut Ui<'_>,
    sheets: &[office_preview::SheetData],
    sheet_index: usize,
    zoom: f32,
) -> Option<OfficeViewAction> {
    if sheets.is_empty() {
        ui.text("表格为空").muted();
        return None;
    }
    let theme = ui.theme();
    let dark = theme.is_dark();
    let mut action: Option<OfficeViewAction> = None;
    let selected = sheet_index.min(sheets.len() - 1);
    ui.column()
        .w_fill()
        .h_fill()
        .gap(8)
        .children(|ui| {
            ui.flow().w_fill().gap(4).children(|ui| {
                for (index, sheet) in sheets.iter().enumerate() {
                    let label = if sheet.name.trim().is_empty() {
                        format!("Sheet{}", index + 1)
                    } else {
                        sheet.name.clone()
                    };
                    let active = index == selected;
                    let clicked = if active {
                        ui.button(label).primary().small().clicked()
                    } else {
                        ui.button(label).outline().small().clicked()
                    };
                    if clicked && !active {
                        action = Some(OfficeViewAction::SelectSheet(index));
                    }
                }
            });
            let sheet = &sheets[selected];
            let column_widths =
                office_preview::compute_sheet_column_widths(&sheet.rows, 64.0, 280.0);
            let columns = column_widths.len();
            let has_header = office_preview::detect_header_row(&sheet.rows);
            let row_count = sheet.rows.len();
            let row_num_width = 46.0_f32;
            let scale = zoom.clamp(0.5, 3.0);
            let text_size = (13.0 * scale).clamp(10.0, 24.0);
            let row_height = (28.0 * scale).clamp(24.0, 46.0);
            let grid = if dark {
                cpui::Color::hex(0x334155)
            } else {
                cpui::Color::hex(0xe2e8f0)
            };
            let header_bg = if dark {
                cpui::Color::hex(0x1e293b)
            } else {
                cpui::Color::hex(0xf1f5f9)
            };
            let zebra_bg = if dark {
                cpui::Color::hex(0x111827)
            } else {
                cpui::Color::hex(0xf8fafc)
            };
            let base_bg = theme.surface;
            let row_num_bg = theme.muted;
            let total_width = row_num_width
                + column_widths.iter().sum::<f32>()
                + columns as f32
                + 1.0;
            ui.scroll().both_axes().w_fill().h_fill().children(|ui| {
                ui.column()
                    .w(total_width.max(row_num_width + 2.0))
                    .border(1, grid)
                    .rounded_md()
                    .bg(grid)
                    .gap(1)
                    .children(|ui| {
                        if row_count == 0 {
                            ui.row()
                                .w_fill()
                                .min_h(row_height)
                                .px(12.0)
                                .items_center()
                                .bg(base_bg)
                                .children(|ui| {
                                    ui.text("（空工作表）").text_sm().muted();
                                });
                            return;
                        }
                        for row_index in 0..row_count {
                            let is_header = has_header && row_index == 0;
                            let data_index = if has_header {
                                row_index.saturating_sub(1)
                            } else {
                                row_index
                            };
                            let row_bg = if is_header {
                                header_bg
                            } else if data_index % 2 == 1 {
                                zebra_bg
                            } else {
                                base_bg
                            };
                            ui.row().w_fill().gap(1).items_stretch().children(|ui| {
                                ui.row()
                                    .w(row_num_width)
                                    .min_h(row_height)
                                    .px(8.0)
                                    .items_center()
                                    .justify_end()
                                    .bg(row_num_bg)
                                    .children(|ui| {
                                        ui.text(format!("{}", sheet.row_number(row_index)))
                                            .text_size(text_size)
                                            .text_color(theme.muted_foreground)
                                            .tabular_nums(true);
                                    });
                                for col in 0..columns {
                                    let cell = sheet.display_cell(row_index, col);
                                    let shown = if cell.trim().is_empty() { " " } else { cell };
                                    let numeric = office_preview::is_numeric_cell(cell);
                                    let width =
                                        column_widths.get(col).copied().unwrap_or(64.0);
                                    ui.row()
                                        .w(width)
                                        .min_h(row_height)
                                        .px(10.0)
                                        .items_center()
                                        .when(numeric, |style| style.justify_end())
                                        .bg(row_bg)
                                        .children(|ui| {
                                            ui.text(shown)
                                                .text_size(text_size)
                                                .when(is_header, |text| text.font_semibold())
                                                .text_color(theme.foreground)
                                                .selectable();
                                        });
                                }
                            });
                        }
                    });
            });
        });
    action
}

fn render_office_preview(
    ui: &mut Ui<'_>,
    preview: &OfficePreview,
    office_markdown: Option<&winc_preview::markdown::Markdown>,
    sheet_index: usize,
    pdf_page: usize,
    pdf_bitmap: Option<&cpui::Bitmap>,
    pdf_notice: Option<&str>,
    zoom: f32,
    link_clicks: &mut Vec<DocLinkClick>,
) -> Option<OfficeViewAction> {
    let theme = ui.theme();
    let mut action: Option<OfficeViewAction> = None;
    match preview {
        OfficePreview::DocxMarkdown { blocks, .. } => {
            render_word_preview(ui, blocks, zoom);
        }
        OfficePreview::HtmlSafe { markdown, .. } => {
            let fallback;
            let parsed = match office_markdown {
                Some(parsed) => parsed,
                None => {
                    fallback = winc_preview::markdown::parse(markdown);
                    &fallback
                }
            };
            ui.scroll().w_fill().h_fill().children(|ui| {
                ui.column()
                    .w_fill()
                    .gap(6)
                    .text_size(14.0 * zoom)
                    .children(|ui| {
                        render_selectable_markdown(ui, &parsed.blocks, link_clicks);
                    });
            });
        }
        OfficePreview::SvgRaster {
            width,
            height,
            rgba,
            ..
        } => {
            match cpui::Bitmap::from_rgba(*width, *height, rgba.clone()) {
                Some(bitmap) => {
                    let (bw, bh) = bitmap.size();
                    ui.scroll().both_axes().w_fill().h_fill().children(|ui| {
                        ui.row()
                            .w_fill()
                            .justify_center()
                            .items_center()
                            .children(|ui| {
                                ui.image(&bitmap)
                                    .size((bw as f32).max(1.0), (bh as f32).max(1.0))
                                    .alt("SVG 图片");
                            });
                    });
                }
                None => {
                    office_notice_card(
                        ui,
                        "SVG 预览",
                        "SVG 图片尺寸与像素数据不匹配",
                        &mut action,
                    );
                }
            }
        }
        OfficePreview::Spreadsheet { sheets } => {
            action = render_spreadsheet_preview(ui, sheets, sheet_index, zoom);
        }
        OfficePreview::Pdf { page_count, .. } => {
            let total = *page_count;
            if total == 0 {
                let message = pdf_notice.unwrap_or(
                    "当前平台暂不支持内置 PDF 渲染，请点击「系统程序打开」查看",
                );
                office_notice_card(ui, "PDF 预览", message, &mut action);
            } else {
                let current = pdf_page.min(total - 1);
                ui.row().w_fill().items_center().gap(8).children(|ui| {
                    if ui
                        .button("上一页")
                        .outline()
                        .small()
                        .disabled(current == 0)
                        .clicked()
                    {
                        action = Some(OfficeViewAction::PrevPage);
                    }
                    ui.text(format!("第 {} / {} 页", current + 1, total))
                        .text_sm();
                    if ui
                        .button("下一页")
                        .outline()
                        .small()
                        .disabled(current + 1 >= total)
                        .clicked()
                    {
                        action = Some(OfficeViewAction::NextPage);
                    }
                    ui.spacer();
                    ui.text(format!("缩放 {:.0}%", zoom * 100.0))
                        .text_sm()
                        .muted();
                });
                if let Some(bitmap) = pdf_bitmap {
                    let (bw, bh) = bitmap.size();
                    ui.scroll().both_axes().w_fill().h_fill().children(|ui| {
                        ui.column().w_fill().items_center().children(|ui| {
                            ui.image(bitmap)
                                .size((bw as f32).max(1.0), (bh as f32).max(1.0))
                                .alt("PDF 页面");
                        });
                    });
                } else {
                    let message =
                        pdf_notice.unwrap_or("PDF 页面尚未渲染，请点击「系统程序打开」查看");
                    office_notice_card(ui, "PDF 预览", message, &mut action);
                }
            }
        }
        OfficePreview::Presentation { slides } => {
            ui.scroll().w_fill().h_fill().children(|ui| {
                ui.column()
                    .w_fill()
                    .gap(10)
                    .text_size(14.0 * zoom)
                    .children(|ui| {
                        if slides.is_empty() {
                            ui.text("演示文稿为空").muted();
                        }
                        for (index, slide) in slides.iter().enumerate() {
                            let number = if slide.index > 0 {
                                slide.index
                            } else {
                                index + 1
                            };
                            ui.column()
                                .w_fill()
                                .p(12)
                                .gap(4)
                                .bg(theme.surface)
                                .border(1, theme.border)
                                .rounded_md()
                                .children(|ui| {
                                    ui.text(format!("幻灯片 {number}"))
                                        .font_semibold()
                                        .selectable();
                                    if slide.lines.is_empty() {
                                        ui.text("（无文本）").text_sm().muted();
                                    }
                                    for line in &slide.lines {
                                        ui.text(line).selectable();
                                    }
                                });
                        }
                    });
            });
        }
        OfficePreview::LegacyBinary { notice, ext } => {
            let title = format!("旧版 Office 格式（.{ext}）");
            office_notice_card(ui, &title, notice, &mut action);
        }
        OfficePreview::Unsupported { error } => {
            office_notice_card(ui, "无法预览", error, &mut action);
        }
    }
    action
}

fn current_shanghai_hhmm() -> String {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    let shanghai_seconds = seconds + 8 * 3600;
    let second_of_day = shanghai_seconds.rem_euclid(86400);
    let hour = second_of_day / 3600;
    let minute = (second_of_day % 3600) / 60;
    format!("{hour:02}:{minute:02}")
}

fn decode_document_image(doc: &ProjectDocument, bytes: &[u8]) -> Option<cpui::Bitmap> {
    let name = document_display_name(doc);
    let path = Path::new(&name);
    let doc_mime = doc.mime_type.as_deref().unwrap_or("").to_ascii_lowercase();
    let is_svg = doc_mime.contains("svg") || preview::is_svg_path(path);
    if is_svg {
        let text = String::from_utf8_lossy(bytes);
        return preview::decode_svg_bitmap(&text).ok();
    }
    if doc_mime.starts_with("image/") || preview::is_image_path(path) {
        return preview::decode_image_bitmap(bytes).ok();
    }
    preview::decode_image_bitmap(bytes).ok()
}

fn parse_cli_preset(value: &str) -> CliPreset {
    match value.trim().to_ascii_lowercase().as_str() {
        "codex" => CliPreset::Codex,
        "custom" => CliPreset::Custom,
        _ => CliPreset::ClaudeCode,
    }
}

#[allow(dead_code)]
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

impl GTeamApp {
    /// Total unread message count across all projects.
    fn total_unread_count(&self) -> usize {
        self.unread_counts.values().copied().sum()
    }

    /// Updates focus state; regaining foreground focus automatically stops flashing/attention
    /// and clears unread badges for the currently viewed project.
    fn handle_window_focus_change(&mut self, focused_now: bool) {
        if focused_now && !self.window_focused {
            self.pending_attention = None;
            self.pending_cancel_attention = true;
            if let Some(active_id) = self.selected_project.clone() {
                self.unread_counts.remove(&active_id);
                self.unread_mentions.remove(&active_id);
                if let Some(latest) = self.chat_messages.last().cloned() {
                    self.record_project_last_read(&active_id, &latest);
                }
            }
        }
        self.window_focused = focused_now;
    }

    /// Pushes unread title, Dock/taskbar badge, Windows tray red-dot, and attention state to CPUI.
    fn sync_native_window_alerts(&mut self, ui: &mut Ui<'_>) {
        let total_unread = self.total_unread_count();
        let title = notify::format_window_title(total_unread);
        if title != self.last_window_title {
            ui.set_title(&title);
            self.last_window_title = title;
        }
        let badge = notify::format_dock_badge(total_unread);
        if badge != self.last_badge_text {
            match badge.as_deref() {
                Some(text) => ui.set_badge(text),
                None => ui.clear_badge(),
            }
            self.last_badge_text = badge;
        }
        if let Some(tray) = self.tray.as_mut() {
            tray.set_unread_count(total_unread);
        }
        if self.pending_cancel_attention || self.window_focused {
            if self.pending_cancel_attention {
                ui.cancel_attention();
                self.pending_cancel_attention = false;
            }
            self.pending_attention = None;
        } else if let Some(attention) = self.pending_attention {
            ui.request_attention(attention);
        }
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
        self.expire_stale_active_task(current_epoch_ms());
        self.open_pending_chat_preview_windows(ui);
        if !self.mcp_sync_done {
            self.mcp_sync_done = true;
            self.sync_mcp_paths(false);
        }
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
        let chat_preview_key = self
            .chat_attachment_preview_windows
            .keys()
            .find(|key| Window::named(format!("chat-attachment-preview-{key}")) == ui.window())
            .cloned();
        if let Some(key) = chat_preview_key {
            self.chat_attachment_preview_window_ui(ui, &key);
            return;
        }
        let extra_window_name = self
            .extra_doc_windows
            .keys()
            .find(|name| Window::named((*name).clone()) == ui.window())
            .cloned();
        if let Some(window_name) = extra_window_name {
            self.extra_doc_window_ui(ui, &window_name);
            return;
        }
        if ui.window() != Window::MAIN {
            ui.empty("窗口已关闭")
                .description("请关闭此窗口，返回主窗口继续操作。");
            return;
        }
        // Track window focus transitions and synchronize title bar, Dock/taskbar badge,
        // system tray red-dot, and OS window attention (FlashWindowEx / Dock bounce / urgency).
        if ui.window() == Window::MAIN {
            self.handle_window_focus_change(ui.window_focused() && !self.main_hidden);
            self.sync_native_window_alerts(ui);
        }
        // Persist main-window geometry (clamped) while it changes, throttled to avoid disk churn
        // during drag-resize.
        if ui.window() == Window::MAIN {
            let (width, height) = ui.window_size();
            if width >= 1.0 && height >= 1.0 {
                self.last_window_size = (width, height);
                let (clamped_w, clamped_h) =
                    session_store::clamp_window_size(width, height);
                if (clamped_w - self.settings.window_width).abs() > 0.5
                    || (clamped_h - self.settings.window_height).abs() > 0.5
                {
                    let now = current_epoch_ms();
                    if self.last_window_size_save_ms == 0
                        || now.saturating_sub(self.last_window_size_save_ms) >= 400
                    {
                        self.settings.window_width = clamped_w;
                        self.settings.window_height = clamped_h;
                        self.save_settings();
                        self.last_window_size_save_ms = now;
                    }
                }
            }
        }
        match self.screen {
            Screen::Login => self.login_ui(ui),
            Screen::Workspace => {
                // CPUI 0.4.3 exposes window-level file drop events; route dropped files into
                // the existing upload pipeline.
                let dropped: Vec<PathBuf> = ui.dropped_files().to_vec();
                if !dropped.is_empty()
                    && !self.settings_open
                    && !self.tutorial_open
                    && self.selected_project.is_some()
                {
                    for path in dropped {
                        self.start_upload_from_path(&path);
                    }
                }
                self.workspace_ui(ui)
            }
        }
    }

    fn close_requested(&mut self, window: Window) -> bool {
        let preview_key = self
            .chat_attachment_preview_windows
            .keys()
            .find(|key| Window::named(format!("chat-attachment-preview-{key}")) == window)
            .cloned();
        if let Some(key) = preview_key {
            self.chat_attachment_preview_windows.remove(&key);
            return true;
        }
        let extra_name = self
            .extra_doc_windows
            .keys()
            .find(|name| Window::named((*name).clone()) == window)
            .cloned();
        if let Some(name) = extra_name {
            self.extra_doc_windows.remove(&name);
            return true;
        }
        if window == Window::named("project-docs") {
            self.docs_window_seen_open = false;
            self.docs_window_was_focused = false;
            let (width, height) = self.last_docs_window_size;
            if width >= 1.0 && height >= 1.0 && !self.settings.docs_window_maximized {
                let (clamped_w, clamped_h) = session_store::clamp_docs_window_size(width, height);
                self.settings.docs_window_width = Some(clamped_w);
                self.settings.docs_window_height = Some(clamped_h);
            }
            self.docs_window_applied_maximized = false;
            self.docs_drag_state = None;
            self.save_settings();
        }
        if window == Window::MAIN {
            let (width, height) = self.last_window_size;
            if width >= 1.0 && height >= 1.0 {
                let (clamped_w, clamped_h) = session_store::clamp_window_size(width, height);
                if (clamped_w - self.settings.window_width).abs() > 0.5
                    || (clamped_h - self.settings.window_height).abs() > 0.5
                {
                    self.settings.window_width = clamped_w;
                    self.settings.window_height = clamped_h;
                    self.save_settings();
                }
            }
        }
        if window == Window::MAIN
            && !self.quitting
            && self.tray.as_ref().is_some_and(|tray| tray.is_active())
        {
            self.pending_hide_main = true;
            self.main_hidden = true;
            if let Some(waker) = self.waker.as_ref() {
                waker.wake();
            }
            return false;
        }
        true
    }

    fn update(&mut self, app: &mut AppControl<'_>) {
        self.pump_native_io();
        let total_unread = self.total_unread_count();
        self.tray
            .get_or_insert_with(|| tray::TrayHandle::new(app.waker().clone()))
            .set_unread_count(total_unread);
        let mut opened_main_now = false;
        if !self.main_opened {
            self.main_opened = true;
            app.open_window(Window::MAIN, self.main_window_options());
            opened_main_now = true;
        }
        if std::mem::take(&mut self.pending_hide_main) {
            app.hide_window(Window::MAIN);
        }
        let actions = self
            .tray
            .as_ref()
            .map(|tray| tray.drain_actions())
            .unwrap_or_default();
        for action in actions {
            match action {
                tray::TrayAction::Open => {
                    self.main_hidden = false;
                    if app.windows().contains(&Window::MAIN) {
                        app.focus_window(Window::MAIN);
                    } else {
                        app.open_window(Window::MAIN, self.main_window_options());
                        self.main_opened = true;
                    }
                }
                tray::TrayAction::Quit => {
                    self.quitting = true;
                    app.quit();
                }
            }
        }
        if !opened_main_now
            && !self.tray.as_ref().is_some_and(|tray| tray.is_active())
            && !app.windows().contains(&Window::MAIN)
        {
            app.quit();
        }
    }
}

#[cfg(windows)]
#[allow(dead_code)]
fn tray_icon_dependency_anchor() -> Option<tray_icon::TrayIcon> {
    None
}

fn main() -> Result<(), cpui::Error> {
    let app = GTeamApp::new();
    let options = app.main_window_options();
    cpui::run_in_background(options, app)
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

        // Bug #8: clear image MIME/extension wins even when the server returned an
        // unexpected `mediaKind: "file"` classification.
        let declared_file = ChatAttachment {
            media_kind: "file".into(),
            filename: "clip.png".into(),
            mime_type: "image/png".into(),
            ..ChatAttachment::default()
        };
        assert_eq!(attachment_media_kind(&declared_file), Some(MediaKind::Image));

        assert_eq!(attachment_media_kind(&ChatAttachment::default()), None);
    }

    #[test]
    fn non_image_document_attachments_are_classified_as_generic_files() {
        for (filename, mime) in [
            ("report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
            ("slides.pdf", "application/pdf"),
            ("script.py", "text/x-python"),
            ("archive.zip", "application/zip"),
            ("README", "application/octet-stream"),
        ] {
            let attachment = ChatAttachment {
                id: "a1".into(),
                filename: filename.into(),
                mime_type: mime.into(),
                media_kind: "image".into(),
                ..ChatAttachment::default()
            };
            assert_eq!(
                attachment_media_kind(&attachment),
                None,
                "{filename} must not be treated as an image"
            );
        }
        assert!(attachment_looks_like_document(&ChatAttachment {
            filename: "report.docx".into(),
            ..ChatAttachment::default()
        }));
        assert!(attachment_looks_like_document(&ChatAttachment {
            filename: "slides.pdf".into(),
            ..ChatAttachment::default()
        }));
        assert!(attachment_looks_like_document(&ChatAttachment {
            filename: "script.py".into(),
            ..ChatAttachment::default()
        }));
    }

    #[test]
    fn ai_task_banner_is_human_readable_without_internal_labels_or_task_ids() {
        let banner = format_ai_task_banner("claude-code", "修复登录问题", 12, None);
        assert_eq!(
            banner,
            "AI 助手（Claude）正在处理「修复登录问题」· 已运行 12 秒"
        );
        let with_round = format_ai_task_banner("Claude", "修复登录问题", 12, Some("第 2 轮"));
        assert!(with_round.starts_with("AI 助手（Claude）正在处理"));
        assert!(with_round.ends_with("· 第 2 轮"));
        let legacy_label = ["内置只读 ", "R", "u", "n", "n", "e", "r"].concat();
        let generic = format_ai_task_banner(
            &legacy_label,
            "这是一段非常非常长的问题描述用于测试截断逻辑和隐藏内部信息",
            5,
            Some("调用工具：read_file"),
        );
        assert!(generic.contains("AI 助手正在处理"));
        assert!(generic.contains('…'));
        assert!(generic.ends_with("· 调用工具：read_file"));
        assert!(!generic.to_lowercase().contains("runner"));
        let sanitized = format_ai_task_banner("ce8f1078", "任务 ce8f1078 修复", 0, None);
        assert!(!sanitized.contains("ce8f1078"));
        assert!(!sanitized.to_lowercase().contains("runner"));
    }

    #[test]
    fn unread_helpers_compute_divider_and_badge_label() {
        let messages = vec![
            ChatMessage { id: "m1".into(), ..ChatMessage::default() },
            ChatMessage { id: "m2".into(), ..ChatMessage::default() },
            ChatMessage { id: "m3".into(), ..ChatMessage::default() },
        ];
        assert_eq!(find_first_unread_id(&messages, Some("m1")), Some("m2".into()));
        assert_eq!(find_first_unread_id(&messages, Some("m3")), None);
        assert_eq!(find_first_unread_id(&messages, None), Some("m1".into()));
        assert_eq!(find_first_unread_id(&messages, Some("missing")), Some("m1".into()));
        assert_eq!(find_first_unread_id(&[], Some("m1")), None);
        assert_eq!(format_unread_badge(3), "3");
        assert_eq!(format_unread_badge(99), "99");
        assert_eq!(format_unread_badge(100), "99+");
    }

    #[test]
    fn per_project_cache_drafts_and_unread_divider_survive_switches() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.me = User {
            id: "u1".into(),
            name: "Ada".into(),
            email: "ada@example.com".into(),
            ..User::default()
        };
        app.user_id = "u1".into();
        app.user_name = "Ada".into();
        app.projects = vec![
            Project { id: "p1".into(), name: "项目一".into(), team_id: "t1".into(), ..Project::default() },
            Project { id: "p2".into(), name: "项目二".into(), team_id: "t1".into(), ..Project::default() },
        ];
        app.selected_project = Some("p1".into());
        app.chat_messages = vec![
            ChatMessage { id: "m1".into(), project_id: "p1".into(), content: "one".into(), ..ChatMessage::default() },
            ChatMessage { id: "m2".into(), project_id: "p1".into(), content: "two".into(), ..ChatMessage::default() },
        ];
        app.message_input = "p1 草稿".into();
        app.reply_to_message = Some(app.chat_messages[1].clone());
        app.pending_attachments.push(PendingAttachment {
            local_id: 1,
            attachment_id: Some("att-1".into()),
            filename: "report.docx".into(),
            is_image: false,
            uploading: false,
            error: None,
            bitmap: None,
        });
        app.pending_upload_queue.push_back(1);

        app.select_project("p2".into());
        assert!(app.message_input.is_empty());
        assert!(app.pending_attachments.is_empty());
        assert!(app.reply_to_message.is_none());
        assert!(app.chat_messages.is_empty());
        assert_eq!(app.chat_cache.get("p1").map(Vec::len), Some(2));
        assert_eq!(
            app.project_drafts.get("p1").map(|draft| draft.chat_draft.as_str()),
            Some("p1 草稿")
        );
        app.message_input = "p2 草稿".into();

        app.select_project("p1".into());
        assert_eq!(app.message_input, "p1 草稿");
        assert_eq!(app.pending_attachments.len(), 1);
        assert_eq!(
            app.pending_attachments[0].attachment_id.as_deref(),
            Some("att-1")
        );
        assert!(app.reply_to_message.is_some());
        assert_eq!(app.chat_messages.len(), 2);
        assert_eq!(
            app.project_drafts.get("p2").map(|draft| draft.chat_draft.as_str()),
            Some("p2 草稿")
        );

        // Cross-project @mention: unread badge state and divider on entering.
        let mention = ChatMessage {
            id: "m3".into(),
            project_id: "p2".into(),
            sender_user_id: Some("u2".into()),
            sender_name: "Bob".into(),
            sender_avatar_url: Some("/av/bob".into()),
            content: "@Ada 请看一下".into(),
            created_at: Some("2026-12-24T10:00:00Z".into()),
            ..ChatMessage::default()
        };
        app.handle_event(ClientEvent::MessageCreated(mention.clone()));
        assert_eq!(app.unread_counts.get("p2").copied(), Some(1));
        assert_eq!(
            app.unread_mentions.get("p2").cloned(),
            Some(vec!["m3".to_string()])
        );
        // Seed p2 cache with an already-read message plus the mention.
        app.chat_cache.insert(
            "p2".into(),
            vec![
                ChatMessage { id: "m2-old".into(), project_id: "p2".into(), sender_user_id: Some("u2".into()), ..ChatMessage::default() },
                mention,
            ],
        );
        app.settings
            .last_read_message_ids
            .insert("p2".into(), "m2-old".into());
        app.select_project("p2".into());
        assert_eq!(app.new_messages_divider_before_id.as_deref(), Some("m3"));
        assert_eq!(app.active_unread_mention_ids, vec!["m3".to_string()]);
        assert_eq!(app.unread_counts.get("p2").copied(), None);
        assert!(!app.unread_mentions.contains_key("p2"));
        assert_eq!(
            app.settings.last_read_message_ids.get("p2").map(String::as_str),
            Some("m3")
        );

        // Divider stays until the user sends a new message.
        let loaded = vec![
            ChatMessage { id: "m2-old".into(), project_id: "p2".into(), ..ChatMessage::default() },
            ChatMessage { id: "m3".into(), project_id: "p2".into(), content: "@Ada 请看一下".into(), ..ChatMessage::default() },
            ChatMessage { id: "m4".into(), project_id: "p2".into(), content: "new".into(), ..ChatMessage::default() },
        ];
        app.handle_event(ClientEvent::MessagesLoaded {
            project_id: "p2".into(),
            filter: "all".into(),
            messages: loaded,
            has_more: false,
            generation: app.chat_fetch_gen,
        });
        assert_eq!(app.new_messages_divider_before_id.as_deref(), Some("m3"));
        app.message_input = "收到".into();
        app.send_chat_message();
        assert!(app.new_messages_divider_before_id.is_none());

        // Stale response updates the cache but not the active chat.
        app.handle_event(ClientEvent::MessagesLoaded {
            project_id: "p2".into(),
            filter: "all".into(),
            messages: vec![ChatMessage {
                id: "stale".into(),
                project_id: "p2".into(),
                ..ChatMessage::default()
            }],
            has_more: true,
            generation: app.chat_fetch_gen.wrapping_sub(1),
        });
        assert_ne!(app.chat_messages.first().map(|m| m.id.as_str()), Some("stale"));
        assert_eq!(
            app.chat_cache.get("p2").and_then(|messages| messages.first()).map(|m| m.id.as_str()),
            Some("stale")
        );
    }

    #[test]
    fn attachment_upload_failure_preserves_draft_and_blocks_text_only_send() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.selected_project = Some("p1".into());
        app.message_input = "请看附件".into();
        app.pending_attachments.push(PendingAttachment {
            local_id: 7,
            attachment_id: None,
            filename: "report.docx".into(),
            is_image: false,
            uploading: true,
            error: None,
            bitmap: None,
        });
        app.pending_upload_queue.push_back(7);
        app.handle_event(ClientEvent::AttachmentUploadFailed {
            project_id: "p1".into(),
            error: "服务器拒绝".into(),
        });
        assert_eq!(app.pending_attachments.len(), 1);
        assert_eq!(app.pending_attachments[0].error.as_deref(), Some("服务器拒绝"));
        assert!(!app.pending_attachments[0].uploading);
        assert_eq!(app.message_input, "请看附件");
        assert!(app.send_error.as_deref().is_some_and(|msg| msg.contains("草稿")));

        app.send_chat_message();
        assert!(!app.sending_message);
        assert_eq!(app.message_input, "请看附件");
        assert_eq!(app.pending_attachments.len(), 1);
        assert!(app.send_error.as_deref().is_some_and(|msg| msg.contains("已取消发送")));
    }

    #[test]
    fn ai_task_state_clears_on_cancel_failure_completion_stale_and_reconnect() {
        use crate::protocol::RunnerTask;
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.projects = vec![
            Project { id: "p1".into(), name: "项目一".into(), team_id: "t1".into(), ..Project::default() },
            Project { id: "p2".into(), name: "项目二".into(), team_id: "t1".into(), ..Project::default() },
        ];
        app.selected_project = Some("p1".into());
        let running = |task_id: &str, project_id: &str| RunnerProgress {
            task_id: task_id.into(),
            project_id: project_id.into(),
            round: 1,
            status: "running".into(),
            prompt_summary: "修复登录".into(),
            step_label: Some("准备中".into()),
            tool_calls: Vec::new(),
            output_summary: None,
        };
        app.handle_event(ClientEvent::TaskProgress {
            adapter_or_name: "Claude".into(),
            progress: running("t-local", "p1"),
        });
        assert_eq!(
            app.active_runner_task.as_ref().map(|task| task.task_id.as_str()),
            Some("t-local")
        );

        // Stale server-pushed active task for another task never creates a zombie banner.
        app.handle_event(ClientEvent::TaskUpdated(RunnerTask {
            id: "remote-task".into(),
            project_id: "p1".into(),
            status: "running".into(),
            ..RunnerTask::default()
        }));
        assert_eq!(
            app.active_runner_task.as_ref().map(|task| task.task_id.as_str()),
            Some("t-local")
        );

        // Cancel HTTP failure (e.g. 404/409) still clears local state.
        app.handle_event(ClientEvent::TaskCanceled {
            task_id: "t-local".into(),
            ok: false,
            error: Some("HTTP 404".into()),
        });
        assert!(app.active_runner_task.is_none());

        // Terminal progress clears the bar.
        app.handle_event(ClientEvent::TaskProgress {
            adapter_or_name: "Claude".into(),
            progress: running("t-2", "p1"),
        });
        app.handle_event(ClientEvent::TaskProgress {
            adapter_or_name: "Claude".into(),
            progress: RunnerProgress {
                task_id: "t-2".into(),
                project_id: "p1".into(),
                round: 1,
                status: "failed".into(),
                prompt_summary: "修复登录".into(),
                step_label: Some("处理失败".into()),
                tool_calls: Vec::new(),
                output_summary: Some("超时".into()),
            },
        });
        assert!(app.active_runner_task.is_none());

        // Matching server task update to a terminal status also clears.
        app.handle_event(ClientEvent::TaskProgress {
            adapter_or_name: "Claude".into(),
            progress: running("t-3", "p1"),
        });
        app.handle_event(ClientEvent::TaskUpdated(RunnerTask {
            id: "t-3".into(),
            project_id: "p1".into(),
            status: "completed".into(),
            ..RunnerTask::default()
        }));
        assert!(app.active_runner_task.is_none());

        // WebSocket reconnect clears local task state.
        app.handle_event(ClientEvent::TaskProgress {
            adapter_or_name: "Claude".into(),
            progress: running("t-4", "p1"),
        });
        app.handle_event(ClientEvent::WsStatus(WsStatus::Connecting));
        assert!(app.active_runner_task.is_none());

        // Switching projects clears a task belonging to another project.
        app.handle_event(ClientEvent::TaskProgress {
            adapter_or_name: "Claude".into(),
            progress: running("t-5", "p1"),
        });
        app.select_project("p2".into());
        assert!(app.active_runner_task.is_none());

        // Stale tasks auto-expire after the timeout without progress.
        app.select_project("p1".into());
        app.handle_event(ClientEvent::TaskProgress {
            adapter_or_name: "Claude".into(),
            progress: running("t-6", "p1"),
        });
        if let Some(task) = app.active_runner_task.as_mut() {
            task.last_update_ms = current_epoch_ms()
                .saturating_sub(AI_TASK_STALE_TIMEOUT_MS + 1);
        }
        app.expire_stale_active_task(current_epoch_ms());
        assert!(app.active_runner_task.is_none());
    }

    #[test]
    fn profile_update_refreshes_me_team_members_and_cached_messages() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.me = User {
            id: "u1".into(),
            name: "旧名字".into(),
            email: "ada@example.com".into(),
            ..User::default()
        };
        app.user_id = "u1".into();
        app.user_name = "旧名字".into();
        app.selected_project = Some("p1".into());
        app.team_members = vec![TeamMember {
            user_id: "u1".into(),
            name: "旧名字".into(),
            ..TeamMember::default()
        }];
        let old_message = ChatMessage {
            id: "m1".into(),
            project_id: "p1".into(),
            sender_user_id: Some("u1".into()),
            sender_name: "旧名字".into(),
            content: "hi".into(),
            ..ChatMessage::default()
        };
        app.chat_messages = vec![old_message.clone()];
        app.chat_cache.insert("p1".into(), vec![old_message]);

        app.handle_event(ClientEvent::ProfileUpdated {
            user: User {
                id: "u1".into(),
                email: "ada@example.com".into(),
                name: "新名字".into(),
                avatar_url: Some("/api/avatars/u1".into()),
                created_at: None,
                teams: Vec::new(),
            },
        });
        assert_eq!(app.user_name, "新名字");
        assert_eq!(app.me.avatar_url.as_deref(), Some("/api/avatars/u1"));
        assert_eq!(app.team_members[0].name, "新名字");
        assert_eq!(
            app.team_members[0].avatar_url.as_deref(),
            Some("/api/avatars/u1")
        );
        assert_eq!(app.chat_messages[0].sender_name, "新名字");
        assert_eq!(
            app.chat_messages[0].sender_avatar_url.as_deref(),
            Some("/api/avatars/u1")
        );
        assert_eq!(
            app.chat_cache["p1"][0].sender_name,
            "新名字"
        );
        assert_eq!(
            app.chat_cache["p1"][0].sender_avatar_url.as_deref(),
            Some("/api/avatars/u1")
        );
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
                parent_type: Some("folder".into()),
                parent_id: Some("f1".into()),
                ..ProjectFolder::default()
            },
        ];
        let documents = vec![
            ProjectDocument {
                id: "d1".into(),
                project_id: "p1".into(),
                title: "架构".into(),
                parent_type: Some("folder".into()),
                parent_id: Some("f1".into()),
                ..ProjectDocument::default()
            },
            ProjectDocument {
                id: "d2".into(),
                project_id: "p1".into(),
                title: "发布说明".into(),
                ..ProjectDocument::default()
            },
        ];
        let mut expanded = HashSet::new();
        expanded.insert("f1".to_string());
        let rows = build_doc_tree_rows(&folders, &documents, &expanded, "");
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
                .filter(|row| matches!(row, DocListRow::Document { .. }))
                .count(),
            2
        );
        // Collapsed folders hide their nested rows.
        let collapsed = build_doc_tree_rows(&folders, &documents, &HashSet::new(), "");
        assert_eq!(
            collapsed
                .iter()
                .filter(|row| matches!(row, DocListRow::Folder { .. }))
                .count(),
            1
        );
        assert_eq!(
            collapsed
                .iter()
                .filter(|row| matches!(row, DocListRow::Document { .. }))
                .count(),
            1
        );
        // Search auto-expands branches with hits.
        let filtered = build_doc_tree_rows(&folders, &documents, &HashSet::new(), "发布");
        assert_eq!(filtered.len(), 1);
        assert!(matches!(&filtered[0], DocListRow::Document { doc, .. } if doc.id == "d2"));
        let filtered_nested = build_doc_tree_rows(&folders, &documents, &HashSet::new(), "架");
        assert_eq!(filtered_nested.len(), 2);
        assert!(matches!(
            &filtered_nested[1],
            DocListRow::Document { doc, depth } if doc.id == "d1" && *depth == 1
        ));
    }

    #[test]
    fn document_preview_classification_and_zoom_helpers() {
        let md = ProjectDocument {
            id: "d1".into(),
            kind: Some("file".into()),
            file_name: Some("README.md".into()),
            ..ProjectDocument::default()
        };
        assert!(is_markdown_document(&md));
        assert_eq!(document_preview_kind(&md), PreviewKind::Markdown);

        for name in ["notes.txt", "main.py", "app.tsx", "config.json"] {
            let doc = ProjectDocument {
                id: name.into(),
                kind: Some("file".into()),
                file_name: Some(name.into()),
                ..ProjectDocument::default()
            };
            assert!(!is_markdown_document(&doc), "{name} must be direct-edit");
            assert_eq!(document_preview_kind(&doc), PreviewKind::Code);
        }
        let docx = ProjectDocument {
            id: "d2".into(),
            kind: Some("file".into()),
            file_name: Some("report.docx".into()),
            ..ProjectDocument::default()
        };
        assert_eq!(document_preview_kind(&docx), PreviewKind::Office);
        let html = ProjectDocument {
            id: "d-html".into(),
            kind: Some("file".into()),
            file_name: Some("page.html".into()),
            ..ProjectDocument::default()
        };
        assert_eq!(document_preview_kind(&html), PreviewKind::Office);
        let svg = ProjectDocument {
            id: "d-svg".into(),
            kind: Some("file".into()),
            file_name: Some("diagram.svg".into()),
            ..ProjectDocument::default()
        };
        assert_eq!(document_preview_kind(&svg), PreviewKind::Office);
        let pdf = ProjectDocument {
            id: "d3".into(),
            kind: Some("file".into()),
            file_name: Some("slides.pdf".into()),
            ..ProjectDocument::default()
        };
        assert_eq!(document_preview_kind(&pdf), PreviewKind::Office);
        let png = ProjectDocument {
            id: "d4".into(),
            kind: Some("file".into()),
            file_name: Some("shot.png".into()),
            ..ProjectDocument::default()
        };
        assert_eq!(document_preview_kind(&png), PreviewKind::Image);
        let mp4 = ProjectDocument {
            id: "d5".into(),
            kind: Some("file".into()),
            file_name: Some("clip.mp4".into()),
            ..ProjectDocument::default()
        };
        assert_eq!(document_preview_kind(&mp4), PreviewKind::Media);
        assert_eq!(document_media_kind(&mp4), Some(MediaKind::Video));
        let mp3 = ProjectDocument {
            id: "d6".into(),
            kind: Some("file".into()),
            file_name: Some("voice.mp3".into()),
            ..ProjectDocument::default()
        };
        assert_eq!(document_media_kind(&mp3), Some(MediaKind::Audio));
        let collaborative = ProjectDocument {
            id: "d7".into(),
            title: "协作文档".into(),
            content: "# 标题".into(),
            ..ProjectDocument::default()
        };
        assert!(is_markdown_document(&collaborative));
        assert_eq!(
            document_preview_kind(&collaborative),
            PreviewKind::Markdown
        );

        assert_eq!(clamp_image_zoom(0.01), 0.25);
        assert_eq!(clamp_image_zoom(9.0), 4.0);
        assert_eq!(clamp_image_zoom(f32::NAN), 1.0);
        assert_eq!(clamp_image_zoom(1.5), 1.5);
        let hhmm = current_shanghai_hhmm();
        assert_eq!(hhmm.len(), 5);
        assert_eq!(hhmm.as_bytes()[2], b':');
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
    fn inline_topic_split_marks_hash_topics_and_skips_hex_colors() {
        let pieces = split_inline_topics("讨论 #发版清单 和颜色 #fff 以及 #接口对齐");
        let topics: Vec<String> = pieces
            .iter()
            .filter(|(_, is_topic)| *is_topic)
            .map(|(text, _)| text.clone())
            .collect();
        assert_eq!(topics, vec!["#发版清单".to_string(), "#接口对齐".to_string()]);
        assert_eq!(
            format_shanghai_datetime_seconds("2026-12-25T05:40:28.000Z").as_deref(),
            Some("2026-12-25 13:40:28")
        );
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

    #[test]
    fn telegram_image_box_respects_bounds_and_aspect_ratio() {
        assert_eq!(telegram_image_box(4000, 3000), (320.0, 240.0));
        assert_eq!(telegram_image_box(800, 600), (320.0, 240.0));
        assert_eq!(telegram_image_box(100, 100), (100.0, 100.0));
        assert_eq!(telegram_image_box(300, 600), (140.0, 280.0));
        assert_eq!(telegram_image_box(30, 30), (72.0, 72.0));
        assert_eq!(telegram_image_box(0, 100), (72.0, 72.0));
        for (ow, oh) in [
            (4000, 3000),
            (800, 600),
            (100, 100),
            (300, 600),
            (30, 30),
            (1920, 1080),
            (200, 50),
        ] {
            let (w, h) = telegram_image_box(ow, oh);
            assert!(w <= 320.0 && h <= 280.0, "{ow}x{oh} -> {w}x{h}");
            assert!(w >= 71.9 && h >= 71.9, "{ow}x{oh} -> {w}x{h}");
            let expected_ratio = ow as f32 / oh as f32;
            let actual_ratio = w / h;
            assert!(
                (expected_ratio - actual_ratio).abs() / expected_ratio < 0.05,
                "{ow}x{oh} -> {w}x{h} must preserve aspect ratio"
            );
        }
        // Extreme aspect ratios still stay within bounds.
        let (w, h) = telegram_image_box(1000, 100);
        assert!(w <= 320.0 && h <= 280.0);
        let (w, h) = telegram_grid_image_box(800, 600);
        assert!(w <= 156.0 && h <= 140.0);
    }

    #[test]
    fn forgot_password_validation_countdown_and_success_reset_flow() {
        assert_eq!(format_reset_cooldown(0), "发送验证码");
        assert_eq!(format_reset_cooldown(1), "1s 后重发");
        assert_eq!(format_reset_cooldown(60), "60s 后重发");
        assert!(validate_reset_passwords("password123", "password124").is_err());
        assert!(validate_reset_passwords("short", "short").is_err());
        assert!(validate_reset_passwords("password123", "password123").is_ok());

        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.screen = Screen::Login;
        app.login_view = LoginView::ForgotPassword;
        app.server_url = "https://gteam.example.com".into();
        app.email = "ada@example.com".into();
        app.reset_code = "123456".into();
        app.reset_password = "newpass123".into();
        app.reset_confirm = "different123".into();
        app.submit_password_reset();
        assert!(
            app.auth_feedback
                .as_ref()
                .is_some_and(|(is_error, error)| *is_error && error.contains("不一致")),
            "confirm mismatch must block submission: {:?}",
            app.auth_feedback
        );
        assert!(!app.reset_submitting);

        app.handle_event(ClientEvent::PasswordResetCodeSent {
            message: "验证码已发送".into(),
            cooldown_seconds: 60,
        });
        assert!(!app.reset_sending_code);
        assert_eq!(app.auth_feedback, Some((false, "验证码已发送".into())));
        assert!(app.reset_cooldown_until_ms > current_epoch_ms());

        app.auth_feedback = None;
        app.reset_password = "newpass123".into();
        app.reset_confirm = "newpass123".into();
        app.handle_event(ClientEvent::PasswordResetSucceeded {
            message: "密码重置成功".into(),
        });
        assert_eq!(app.login_view, LoginView::Login);
        assert!(app.reset_password.is_empty());
        assert!(app.reset_confirm.is_empty());
        assert!(app.auth_feedback.as_ref().is_some_and(|(is_error, _)| !*is_error));
        assert_eq!(app.server_url, "https://gteam.example.com");
        assert_eq!(app.email, "ada@example.com");
        assert_eq!(
            app.auth_feedback,
            Some((false, "密码已重置，请使用新密码登录。".into()))
        );
    }

    #[test]
    fn user_feedback_sanitization_redacts_identifiers_and_internal_labels() {
        let raw = "任务 6f1c8c2a-1b2c-4d5e-9f00-123456789abc 失败，hash ce8f1078，Runner/CPUI/Winc/Phase 1 PoC";
        let sanitized = sanitize_user_feedback(raw);
        assert!(!sanitized.contains("6f1c8c2a"));
        assert!(!sanitized.contains("123456789abc"));
        assert!(!sanitized.contains("ce8f1078"));
        assert!(!sanitized.to_lowercase().contains("runner"));
        assert!(!sanitized.to_lowercase().contains("cpui"));
        assert!(!sanitized.to_lowercase().contains("winc"));
        assert!(!sanitized.to_lowercase().contains("phase 1 poc"));
        assert!(sanitized.contains("任务"));
        assert!(sanitized.contains("失败"));
        assert_eq!(sanitize_user_feedback("保存成功"), "保存成功");
        assert_eq!(sanitize_user_feedback("文档 foo.md 已保存"), "文档 foo.md 已保存");
    }

    #[test]
    fn background_events_never_touch_global_status_message() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.selected_project = Some("p1".into());
        app.status_message = None;
        app.handle_event(ClientEvent::WsStatus(WsStatus::Connecting));
        assert!(app.status_message.is_none());
        app.handle_event(ClientEvent::MediaDownloadFailed {
            attachment_id: "att-1".into(),
            error: "boom".into(),
        });
        assert!(app.status_message.is_none());
        app.handle_event(ClientEvent::AttachmentFetchFailed {
            project_id: "p1".into(),
            attachment_id: "att-1".into(),
            error: "boom".into(),
        });
        assert!(app.status_message.is_none());
        app.handle_event(ClientEvent::AvatarLoaded {
            avatar_url: "/api/avatars/u1".into(),
            bytes: Vec::new(),
        });
        assert!(app.status_message.is_none());
        app.handle_event(ClientEvent::TeamMembersLoaded {
            team_id: "t1".into(),
            members: Vec::new(),
        });
        assert!(app.status_message.is_none());
        app.handle_event(ClientEvent::TaskProgress {
            adapter_or_name: "Claude".into(),
            progress: RunnerProgress {
                task_id: "task-12345678".into(),
                project_id: "p1".into(),
                round: 1,
                status: "completed".into(),
                prompt_summary: "修复问题".into(),
                step_label: None,
                tool_calls: Vec::new(),
                output_summary: None,
            },
        });
        assert!(app.status_message.is_none());
        // Isolated modal/panel feedback stays out of the global status field too.
        app.handle_event(ClientEvent::InviteActionFailed {
            error: "邀请接口失败".into(),
        });
        assert!(app.status_message.is_none());
        assert!(app.members_feedback.is_some());
    }

    #[test]
    fn invite_helpers_format_expiry_status_quotas_and_join_link_flow() {
        let usable = TeamInvite {
            id: "inv-1".into(),
            code: "ABC123".into(),
            is_active: true,
            max_uses: Some(20),
            current_uses: 3,
            expires_at: Some("2026-12-23T09:30:00.000Z".into()),
            ..TeamInvite::default()
        };
        assert_eq!(invite_status_label(&usable), "有效");
        assert_eq!(
            format_invite_expiry(usable.expires_at.as_deref()),
            "2026-12-23 17:30 (UTC+8)"
        );
        assert_eq!(format_invite_expiry(None), "长期有效");
        assert_eq!(
            invite_status_label(&TeamInvite {
                is_expired: true,
                ..usable.clone()
            }),
            "已过期"
        );
        assert_eq!(
            invite_status_label(&TeamInvite {
                is_exhausted: true,
                ..usable.clone()
            }),
            "已用完"
        );
        assert_eq!(
            invite_status_label(&TeamInvite {
                max_uses: Some(3),
                current_uses: 3,
                ..usable.clone()
            }),
            "已用完"
        );
        assert_eq!(parse_invite_quota("", "有效期(天)"), Ok(None));
        assert_eq!(parse_invite_quota("7", "有效期(天)"), Ok(Some(7)));
        assert!(parse_invite_quota("0", "有效期(天)").is_err());
        assert!(parse_invite_quota("abc", "有效期(天)").is_err());

        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.screen = Screen::Login;
        app.login_view = LoginView::JoinInvite;
        app.server_url = String::new();
        app.email = "new@example.com".into();
        app.join_invite_input =
            "gteam://join?server=https%3A%2F%2Fteam.example.com&invite=INVITE42".into();
        app.join_password = "short".into();
        app.submit_join_invite();
        assert_eq!(app.server_url, "https://team.example.com");
        assert!(
            app.auth_feedback
                .as_ref()
                .is_some_and(|(is_error, message)| *is_error && message.contains("至少 8 位"))
        );
        assert!(!app.login_loading);
    }

    #[test]
    fn on_demand_text_document_loading_caches_content_and_reports_failures() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        let doc = ProjectDocument {
            id: "doc-1".into(),
            project_id: "p1".into(),
            title: "需求".into(),
            kind: Some("text".into()),
            ..ProjectDocument::default()
        };
        app.select_document(doc.clone());
        assert!(app.docs_loading_content);
        assert!(app.docs_current.is_some());
        assert!(!app.docs_text_cache.contains_key("doc-1"));
        app.handle_event(ClientEvent::DocumentContentLoaded {
            document: doc.clone(),
            content_bytes: b"# Title\n\nbody".to_vec(),
            text_content: Some("# Title\n\nbody".into()),
        });
        assert!(!app.docs_loading_content);
        assert!(app.docs_content_error.is_none());
        assert_eq!(
            app.docs_text_cache.get("doc-1").map(String::as_str),
            Some("# Title\n\nbody")
        );
        assert_eq!(app.docs_preview_kind, PreviewKind::Markdown);
        assert_eq!(app.docs_content_text, "# Title\n\nbody");

        let md_file = ProjectDocument {
            id: "doc-2".into(),
            project_id: "p1".into(),
            title: "guide.md".into(),
            kind: Some("file".into()),
            file_name: Some("guide.md".into()),
            ..ProjectDocument::default()
        };
        app.select_document(md_file);
        assert!(app.docs_loading_content);
        app.handle_event(ClientEvent::DocumentContentFailed {
            document_id: "doc-2".into(),
            error: "网络异常".into(),
        });
        assert!(!app.docs_loading_content);
        assert!(
            app.docs_content_error
                .as_deref()
                .is_some_and(|error| error.contains("网络异常"))
        );

        let plain = ProjectDocument {
            id: "doc-3".into(),
            project_id: "p1".into(),
            title: "notes.txt".into(),
            kind: Some("text".into()),
            ..ProjectDocument::default()
        };
        app.select_document(plain.clone());
        assert!(app.docs_loading_content);
        app.handle_event(ClientEvent::DocumentContentLoaded {
            document: plain,
            content_bytes: b"plain notes".to_vec(),
            text_content: Some("plain notes".into()),
        });
        assert_eq!(app.docs_preview_kind, PreviewKind::Code);
        assert_eq!(
            app.docs_text_cache.get("doc-3").map(String::as_str),
            Some("plain notes")
        );
    }

    #[test]
    fn whitespace_only_message_is_not_sent() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.selected_project = Some("p1".into());
        app.message_input = "   \n\t  ".into();
        app.send_chat_message();
        assert!(!app.sending_message);
        assert!(app.send_error.is_none());
        assert_eq!(app.message_input, "   \n\t  ");

        // With a ready attachment, an empty text body is allowed.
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
    }

    #[test]
    fn mention_candidate_requests_focus_and_caret_at_end() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.message_input = "你好 @小".into();
        let candidate = MentionCandidate {
            kind: MentionCandidateKind::Member,
            id: "u1".into(),
            label: "小明".into(),
            handle: String::new(),
            uses_account_identity: false,
            online: false,
            avatar_url: None,
        };
        app.apply_mention_candidate(&candidate);
        assert_eq!(app.message_input, "你好 @小明 ");
        assert!(!app.mention_picker_open);
        assert!(app.pending_focus_chat_input);
        assert!(app.pending_chat_cursor_end);
        assert_eq!(app.pending_mentions.len(), 1);
        assert_eq!(app.pending_mentions[0].label, "小明");
    }



    #[test]
    fn thumbnail_local_id_map_preserves_bitmap_across_upload_race() {
        // Case A: thumbnail arrives before the upload response.
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.selected_project = Some("p1".into());
        app.pending_attachments.push(PendingAttachment {
            local_id: 5,
            attachment_id: None,
            filename: "PHOTO.PNG".into(),
            is_image: true,
            uploading: true,
            error: None,
            bitmap: None,
        });
        app.pending_upload_queue.push_back(5);
        app.handle_native_io(NativeIoEvent::AttachmentThumbnailReady {
            local_id: 5,
            width: 2,
            height: 2,
            rgba: vec![255; 16],
        });
        assert!(app.pending_attachments[0].bitmap.is_some());
        assert!(app.attachment_bitmaps.is_empty());
        app.handle_event(ClientEvent::AttachmentUploaded {
            project_id: "p1".into(),
            attachment_ids: vec!["att-1".into()],
        });
        assert_eq!(
            app.pending_attachment_id_by_local.get(&5).map(String::as_str),
            Some("att-1")
        );
        assert!(app.attachment_bitmaps.contains_key("att-1"));

        // Case B: upload finishes and composer clears before the thumbnail arrives.
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.selected_project = Some("p1".into());
        app.pending_attachments.push(PendingAttachment {
            local_id: 9,
            attachment_id: None,
            filename: "photo.jpg".into(),
            is_image: true,
            uploading: true,
            error: None,
            bitmap: None,
        });
        app.pending_upload_queue.push_back(9);
        app.handle_event(ClientEvent::AttachmentUploaded {
            project_id: "p1".into(),
            attachment_ids: vec!["att-2".into()],
        });
        app.complete_message_send();
        assert!(app.pending_attachments.is_empty());
        assert!(app.attachment_bitmaps.is_empty());
        app.handle_native_io(NativeIoEvent::AttachmentThumbnailReady {
            local_id: 9,
            width: 2,
            height: 2,
            rgba: vec![128; 16],
        });
        assert!(app.attachment_bitmaps.contains_key("att-2"));
    }

    #[test]
    fn upsert_message_preserves_existing_attachments_when_update_has_none() {
        let attachment = ChatAttachment {
            id: "att-9".into(),
            filename: "shot.png".into(),
            mime_type: "image/png".into(),
            media_kind: "image".into(),
            ..ChatAttachment::default()
        };
        let mut messages = vec![ChatMessage {
            id: "m1".into(),
            content: "old".into(),
            attachments: vec![attachment.clone()],
            ..ChatMessage::default()
        }];
        upsert_message(
            &mut messages,
            ChatMessage {
                id: "m1".into(),
                content: "new".into(),
                attachments: Vec::new(),
                ..ChatMessage::default()
            },
        );
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "new");
        assert_eq!(messages[0].attachments, vec![attachment.clone()]);

        // A non-empty incoming attachment list still replaces the old one.
        let replacement = ChatAttachment {
            id: "att-10".into(),
            filename: "next.png".into(),
            ..ChatAttachment::default()
        };
        upsert_message(
            &mut messages,
            ChatMessage {
                id: "m1".into(),
                content: "newer".into(),
                attachments: vec![replacement.clone()],
                ..ChatMessage::default()
            },
        );
        assert_eq!(messages[0].attachments, vec![replacement]);
    }

    #[test]
    fn uppercase_image_extensions_and_media_kind_fallback_are_case_insensitive() {
        for (name, expected_mime) in [
            ("PHOTO.PNG", "image/png"),
            ("Pic.JPG", "image/jpeg"),
            ("Pic.JPEG", "image/jpeg"),
            ("Anim.GIF", "image/gif"),
            ("web.WEBP", "image/webp"),
            ("scan.BMP", "image/bmp"),
        ] {
            let spec = native_io::validate_chat_attachment(name, None, 128).unwrap();
            assert_eq!(spec.mime_type, expected_mime, "{name}");
            assert_eq!(spec.media_kind, Some(MediaKind::Image), "{name}");
            assert_eq!(native_io::chat_attachment_mime(name, None), expected_mime);
            assert_eq!(
                client::attachment_mime_for_name(name),
                Some(expected_mime),
                "{name}"
            );
        }
        assert_eq!(
            native_io::media_spec_for("PIC.BMP", None).unwrap().mime_type,
            "image/bmp"
        );

        // MIME or known extension wins even when the server returned mediaKind "file" or "".
        for attachment in [
            ChatAttachment {
                media_kind: "file".into(),
                filename: "PHOTO.PNG".into(),
                mime_type: "image/png".into(),
                ..ChatAttachment::default()
            },
            ChatAttachment {
                media_kind: String::new(),
                filename: "Pic.JPG".into(),
                mime_type: String::new(),
                ..ChatAttachment::default()
            },
            ChatAttachment {
                media_kind: "file".into(),
                filename: "blob".into(),
                mime_type: "IMAGE/WEBP".into(),
                ..ChatAttachment::default()
            },
            ChatAttachment {
                media_kind: "file".into(),
                filename: "scan.BMP".into(),
                mime_type: "application/octet-stream".into(),
                ..ChatAttachment::default()
            },
        ] {
            assert_eq!(
                attachment_media_kind(&attachment),
                Some(MediaKind::Image),
                "{:?}",
                attachment.filename
            );
        }
        let docx = ChatAttachment {
            media_kind: "image".into(),
            filename: "report.DOCX".into(),
            mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                .into(),
            ..ChatAttachment::default()
        };
        assert_eq!(attachment_media_kind(&docx), None);
    }

    #[test]
    fn attachment_fetch_error_state_is_recorded_and_retry_resets_it() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.selected_project = Some("p1".into());
        app.status_message = None;
        app.attachment_requests.insert("att-1".into());

        app.handle_event(ClientEvent::AttachmentFetchFailed {
            project_id: "p1".into(),
            attachment_id: "att-1".into(),
            error: "HTTP 502".into(),
        });
        assert!(!app.attachment_requests.contains("att-1"));
        assert!(
            app.attachment_bitmap_errors
                .get("att-1")
                .is_some_and(|error| error.contains("502"))
        );
        assert!(app.status_message.is_none());

        // Retry clears the error and re-queues the request.
        app.retry_attachment_fetch("p1", "att-1", "/api/attachments/att-1");
        assert!(!app.attachment_bitmap_errors.contains_key("att-1"));
        assert!(app.attachment_requests.contains("att-1"));
        assert!(app.status_message.is_none());

        // A decode failure on fetched bytes is also recorded instead of swallowed.
        app.attachment_requests.insert("att-2".into());
        app.handle_event(ClientEvent::AttachmentFetched {
            project_id: "p1".into(),
            attachment_id: "att-2".into(),
            bytes: b"not an image".to_vec(),
        });
        assert!(!app.attachment_requests.contains("att-2"));
        assert!(
            app.attachment_bitmap_errors
                .get("att-2")
                .is_some_and(|error| error.contains("图片解码失败"))
        );
        assert!(!app.attachment_bitmaps.contains_key("att-2"));
        assert!(app.status_message.is_none());

        // A successful decode clears a previously recorded error.
        app.attachment_bitmap_errors
            .insert("att-3".into(), "旧错误".into());
        app.attachment_requests.insert("att-3".into());
        app.handle_event(ClientEvent::AttachmentFetched {
            project_id: "p1".into(),
            attachment_id: "att-3".into(),
            bytes: LOGO_PNG.to_vec(),
        });
        assert!(!app.attachment_requests.contains("att-3"));
        assert!(!app.attachment_bitmap_errors.contains_key("att-3"));
        assert!(app.attachment_bitmaps.contains_key("att-3"));
    }

    #[test]
    fn route_chat_attachment_open_classifies_builtin_preview_vs_system_open() {
        let by_name = |name: &str| ChatAttachment {
            id: "att".into(),
            filename: name.into(),
            ..ChatAttachment::default()
        };
        for name in [
            "main.rs",
            "README.md",
            "notes.markdown",
            "config.json",
            "settings.yaml",
            "Cargo.toml",
            "notes.txt",
            "report.docx",
            "REPORT.DOCX",
            "sheet.xlsx",
            "legacy.xls",
            "data.xlsm",
            "data.csv",
            "data.tsv",
            "slides.pptx",
            "paper.pdf",
            "index.html",
            "logo.svg",
            "app.py",
            "server.ts",
        ] {
            assert_eq!(
                route_chat_attachment_open(&by_name(name)),
                ChatAttachmentOpenRoute::BuiltinPreview,
                "{name}"
            );
        }
        for name in [
            "archive.zip",
            "setup.exe",
            "binary.bin",
            "bundle.tar.gz",
            "lib.dll",
            "legacy.doc",
            "legacy.ppt",
        ] {
            assert_eq!(
                route_chat_attachment_open(&by_name(name)),
                ChatAttachmentOpenRoute::SystemOpen,
                "{name}"
            );
        }
        assert_eq!(
            route_chat_attachment_open(&ChatAttachment {
                filename: "notes".into(),
                mime_type: "text/plain".into(),
                ..ChatAttachment::default()
            }),
            ChatAttachmentOpenRoute::BuiltinPreview
        );
        assert_eq!(
            route_chat_attachment_open(&ChatAttachment {
                filename: "blob".into(),
                mime_type: "application/octet-stream".into(),
                ..ChatAttachment::default()
            }),
            ChatAttachmentOpenRoute::SystemOpen
        );
    }

    #[test]
    fn attachment_cache_lookup_hits_memory_and_disk_and_misses() {
        let dir = std::env::temp_dir().join(format!(
            "gteam-attachment-cache-test-{}-{}",
            std::process::id(),
            current_epoch_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let cache = MediaTempCache::with_dir(dir.clone());
        let disk_path = cache
            .write_media("att-1", "report.pdf", b"%PDF-1.7 test")
            .unwrap();
        assert!(disk_path.is_file());

        let attachment = ChatAttachment {
            id: "att-1".into(),
            filename: "report.pdf".into(),
            ..ChatAttachment::default()
        };
        let memory = HashMap::new();
        assert_eq!(
            resolve_cached_attachment_path(&memory, &cache, &attachment),
            Some(disk_path.clone())
        );

        // Memory hit takes precedence when the recorded path exists on disk.
        let memory_path = dir.join("memory-copy.pdf");
        std::fs::write(&memory_path, b"memory").unwrap();
        let mut memory = HashMap::new();
        memory.insert("att-1".into(), memory_path.clone());
        assert_eq!(
            resolve_cached_attachment_path(&memory, &cache, &attachment),
            Some(memory_path)
        );

        // Stale memory entry falls back to the deterministic disk cache path.
        let mut stale_memory = HashMap::new();
        stale_memory.insert("att-1".into(), dir.join("missing.pdf"));
        assert_eq!(
            resolve_cached_attachment_path(&stale_memory, &cache, &attachment),
            Some(disk_path)
        );

        // Unknown attachment and empty id miss.
        let missing = ChatAttachment {
            id: "att-2".into(),
            filename: "report.pdf".into(),
            ..ChatAttachment::default()
        };
        assert_eq!(
            resolve_cached_attachment_path(&memory, &cache, &missing),
            None
        );
        let empty_id = ChatAttachment {
            id: String::new(),
            filename: "report.pdf".into(),
            ..ChatAttachment::default()
        };
        assert_eq!(
            resolve_cached_attachment_path(&memory, &cache, &empty_id),
            None
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn builtin_preview_state_classifies_common_attachment_types() {
        let state = ChatAttachmentPreviewState::new(
            ChatAttachment {
                id: "a1".into(),
                filename: "notes.md".into(),
                ..ChatAttachment::default()
            },
            b"# Title\n\nBody".to_vec(),
        );
        assert_eq!(state.preview_kind, PreviewKind::Markdown);

        let state = ChatAttachmentPreviewState::new(
            ChatAttachment {
                id: "a2".into(),
                filename: "data.csv".into(),
                ..ChatAttachment::default()
            },
            b"name,score\nAda,10\n".to_vec(),
        );
        assert_eq!(state.preview_kind, PreviewKind::Office);
        assert!(matches!(state.office, Some(OfficePreview::Spreadsheet { .. })));

        let state = ChatAttachmentPreviewState::new(
            ChatAttachment {
                id: "a3".into(),
                filename: "page.html".into(),
                ..ChatAttachment::default()
            },
            b"<h1>Hello</h1><script>alert(1)</script>".to_vec(),
        );
        assert_eq!(state.preview_kind, PreviewKind::Office);
        assert!(matches!(state.office, Some(OfficePreview::HtmlSafe { .. })));

        let state = ChatAttachmentPreviewState::new(
            ChatAttachment {
                id: "a4".into(),
                filename: "logo.svg".into(),
                ..ChatAttachment::default()
            },
            br#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>"#.to_vec(),
        );
        assert_eq!(state.preview_kind, PreviewKind::Office);
        assert!(matches!(state.office, Some(OfficePreview::SvgRaster { .. })));

        let state = ChatAttachmentPreviewState::new(
            ChatAttachment {
                id: "a5".into(),
                filename: "main.rs".into(),
                ..ChatAttachment::default()
            },
            b"fn main() { println!(\"hi\"); }\n".to_vec(),
        );
        assert_eq!(state.preview_kind, PreviewKind::Code);
        assert!(state.content_text.contains("fn main"));
    }

    #[test]
    fn doc_tree_icon_spec_covers_file_categories_and_colors() {
        let folder = doc_tree_icon_spec(true, false, "");
        assert_eq!(folder.0, IconName::Folder);
        assert_eq!(folder.1, cpui::Color::hex(0xd97706));
        let open = doc_tree_icon_spec(true, true, "");
        assert_eq!(open.0, IconName::FolderOpen);
        assert_eq!(open.1, cpui::Color::hex(0xd97706));

        let cases: [(&str, IconName, u32, Option<&str>); 16] = [
            ("README.md", IconName::FileMarkdown, 0x4f46e5, None),
            ("Report.DOCX", IconName::FileText, 0x2563eb, Some("Word")),
            ("sheet.xlsx", IconName::Table, 0x16a34a, None),
            ("data.csv", IconName::Table, 0x16a34a, None),
            ("slides.pptx", IconName::FileText, 0xea580c, Some("PPT")),
            ("paper.pdf", IconName::FileText, 0xdc2626, Some("PDF")),
            ("main.rs", IconName::FileCode, 0x7c3aed, None),
            ("config.json", IconName::FileCode, 0x0284c7, None),
            ("settings.toml", IconName::FileCode, 0x0284c7, None),
            ("index.html", IconName::Code, 0xf97316, None),
            ("logo.svg", IconName::Image, 0x0d9488, None),
            ("photo.JPG", IconName::Image, 0x0d9488, None),
            ("voice.mp3", IconName::FileAudio, 0xdb2777, None),
            ("clip.mp4", IconName::FileVideo, 0x9333ea, None),
            ("bundle.zip", IconName::Archive, 0xb45309, None),
            ("notes.txt", IconName::FileText, 0x64748b, None),
        ];
        for (name, icon, color, badge) in cases {
            let spec = doc_tree_icon_spec(false, false, name);
            assert_eq!(spec.0, icon, "{name}");
            assert_eq!(spec.1, cpui::Color::hex(color), "{name}");
            assert_eq!(spec.2, badge, "{name}");
        }
        let unknown = doc_tree_icon_spec(false, false, "LICENSE");
        assert_eq!(unknown.0, IconName::File);
        assert_eq!(unknown.1, cpui::Color::hex(0x64748b));
        assert_eq!(unknown.2, None);
    }

    #[test]
    fn profile_team_info_resolves_active_team_and_fallbacks() {
        let me = User {
            id: "u1".into(),
            name: "Ada".into(),
            email: "ada@example.com".into(),
            teams: vec![
                crate::protocol::UserTeamRole {
                    team_id: "t1".into(),
                    team_name: "设计组".into(),
                    role: "设计师".into(),
                    is_admin: false,
                },
                crate::protocol::UserTeamRole {
                    team_id: "t2".into(),
                    team_name: "研发组".into(),
                    role: String::new(),
                    is_admin: true,
                },
            ],
            ..User::default()
        };
        let active = resolve_profile_team_info(&me, Some("t2"), None, false);
        assert_eq!(active.team_name, "研发组");
        assert_eq!(active.role, "管理员");
        let fallback_team = resolve_profile_team_info(&me, Some("unknown"), None, false);
        assert_eq!(fallback_team.team_name, "设计组");
        assert_eq!(fallback_team.role, "设计师");

        let empty = User::default();
        let fallback = resolve_profile_team_info(&empty, None, Some("成员"), false);
        assert_eq!(fallback.team_name, "未加入团队");
        assert_eq!(fallback.role, "成员");
        let admin = resolve_profile_team_info(&empty, None, None, true);
        assert_eq!(admin.role, "管理员");
    }

    #[test]
    fn profile_feedback_stays_isolated_from_global_status_message() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.status_message = None;
        app.settings_feedback = None;
        app.nickname_input = "新昵称".into();
        app.save_nickname();
        assert_eq!(
            app.profile_feedback,
            Some((false, "正在保存昵称…".to_string()))
        );
        assert!(app.settings_feedback.is_none());
        assert!(app.status_message.is_none());

        app.nickname_input = "   ".into();
        app.save_nickname();
        assert!(
            app.profile_feedback
                .as_ref()
                .is_some_and(|(is_error, message)| *is_error && message.contains("昵称保存失败"))
        );
        assert!(app.status_message.is_none());

        app.profile_feedback = None;
        app.handle_event(ClientEvent::ProfileUpdateFailed {
            error: "服务器拒绝".into(),
        });
        assert!(
            app.profile_feedback
                .as_ref()
                .is_some_and(|(is_error, message)| *is_error && message.contains("个人资料更新失败"))
        );
        assert!(app.settings_feedback.is_none());
        assert!(app.status_message.is_none());
    }

    #[test]
    fn sidebar_widths_initialize_clamped_from_session_settings() {
        let defaults = GTeamApp::with_settings(AppSettings::default());
        assert_eq!(defaults.main_sidebar_width, 236.0);
        assert_eq!(defaults.docs_tree_width, 260.0);

        let custom = GTeamApp::with_settings(AppSettings {
            window_width: 1180.0,
            main_sidebar_width: Some(300.0),
            docs_tree_width: Some(120.0),
            ..AppSettings::default()
        });
        assert_eq!(custom.main_sidebar_width, 300.0);
        assert_eq!(custom.docs_tree_width, 180.0);

        let capped = GTeamApp::with_settings(AppSettings {
            window_width: 600.0,
            main_sidebar_width: Some(400.0),
            docs_tree_width: Some(400.0),
            ..AppSettings::default()
        });
        // 45% of 600 = 270.
        assert_eq!(capped.main_sidebar_width, 270.0);
        assert_eq!(capped.docs_tree_width, 270.0);
    }

    #[test]
    fn topic_autocomplete_helpers_detect_filter_and_complete() {
        assert_eq!(active_topic_query("#"), Some((0, String::new())));
        assert_eq!(active_topic_query("hello #alpha"), Some((6, "alpha".into())));
        assert_eq!(active_topic_query("讨论 #发版"), Some((7, "发版".into())));
        assert_eq!(active_topic_query("hello\n#tag"), Some((6, "tag".into())));
        assert_eq!(
            active_topic_query("(#中文_1-2.x"),
            Some((1, "中文_1-2.x".into()))
        );
        assert_eq!(active_topic_query("hello #"), Some((6, String::new())));

        // Not active inside words, URL fragments, code fences or inline code spans.
        assert_eq!(active_topic_query("hello #alpha beta"), None);
        assert_eq!(active_topic_query("https://example.com/page#anchor"), None);
        assert_eq!(active_topic_query("https://example.com/#点"), None);
        assert_eq!(active_topic_query("see foo#bar"), None);
        assert_eq!(active_topic_query("`#code"), None);
        assert_eq!(active_topic_query("```\n#code"), None);
        assert_eq!(active_topic_query("## 标题"), None);
        assert_eq!(
            active_topic_query("```\ncode\n```\n#after"),
            Some((13, "after".into()))
        );

        let topics = vec![
            ChatTopic {
                name: "Alpha".into(),
                last_used_at: Some("2026-01-01T00:00:00Z".into()),
                ..ChatTopic::default()
            },
            ChatTopic {
                name: "发版清单".into(),
                last_used_at: Some("2026-01-03T00:00:00Z".into()),
                ..ChatTopic::default()
            },
            ChatTopic {
                name: "beta".into(),
                last_used_at: Some("2026-01-02T00:00:00Z".into()),
                ..ChatTopic::default()
            },
            ChatTopic {
                name: "#alpha".into(),
                last_used_at: Some("2025-12-01T00:00:00Z".into()),
                ..ChatTopic::default()
            },
        ];
        assert_eq!(
            filter_topic_candidates(&topics, ""),
            vec!["发版清单", "beta", "Alpha"]
        );
        assert_eq!(filter_topic_candidates(&topics, "#发"), vec!["发版清单"]);
        assert_eq!(filter_topic_candidates(&topics, "AL"), vec!["Alpha"]);
        assert_eq!(filter_topic_candidates(&topics, "ET"), vec!["beta"]);
        assert!(filter_topic_candidates(&topics, "zzz").is_empty());

        let (completed, cursor) = apply_topic_completion("讨论 #发", "发版清单");
        assert_eq!(completed, "讨论 #发版清单 ");
        assert_eq!(cursor, completed.len());
        assert_eq!(cursor, "讨论 #发版清单 ".len());

        let (appended, appended_cursor) = apply_topic_completion("hello", "#topic");
        assert_eq!(appended, "hello #topic ");
        assert_eq!(appended_cursor, appended.len());

        let (unchanged, unchanged_cursor) = apply_topic_completion("hello", "#");
        assert_eq!(unchanged, "hello");
        assert_eq!(unchanged_cursor, "hello".len());
    }

    #[test]
    fn upsert_message_preserves_reactions_and_topics_when_incoming_omits_them() {
        let reaction = ChatMessageReaction {
            id: Some("r1".into()),
            message_id: "m1".into(),
            emoji: "👀".into(),
            code: "bot_received".into(),
            label: "已收到".into(),
            actor_name: "Hunter_bot".into(),
            ..ChatMessageReaction::default()
        };
        let mut messages = vec![ChatMessage {
            id: "m1".into(),
            content: "old".into(),
            reactions: vec![reaction.clone()],
            topics: vec!["发版".into()],
            ..ChatMessage::default()
        }];
        upsert_message(
            &mut messages,
            ChatMessage {
                id: "m1".into(),
                content: "new".into(),
                ..ChatMessage::default()
            },
        );
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "new");
        assert_eq!(messages[0].reactions, vec![reaction.clone()]);
        assert_eq!(messages[0].topics, vec!["发版".to_string()]);

        // Non-empty incoming values still replace the old ones.
        let newer = ChatMessageReaction {
            id: Some("r2".into()),
            message_id: "m1".into(),
            emoji: "✅".into(),
            code: "bot_completed".into(),
            label: "已产出".into(),
            ..ChatMessageReaction::default()
        };
        upsert_message(
            &mut messages,
            ChatMessage {
                id: "m1".into(),
                content: "newer".into(),
                reactions: vec![newer.clone()],
                topics: vec!["新话题".into()],
                ..ChatMessage::default()
            },
        );
        assert_eq!(messages[0].reactions, vec![newer]);
        assert_eq!(messages[0].topics, vec!["新话题".to_string()]);
    }

    #[test]
    fn reaction_updated_event_merges_active_messages_and_cache() {
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.selected_project = Some("p1".into());
        let base = ChatMessage {
            id: "m1".into(),
            project_id: "p1".into(),
            content: "hi".into(),
            ..ChatMessage::default()
        };
        app.chat_messages = vec![base.clone()];
        app.chat_cache.insert("p1".into(), vec![base]);
        app.chat_cache.insert(
            "p2".into(),
            vec![ChatMessage {
                id: "m9".into(),
                project_id: "p2".into(),
                ..ChatMessage::default()
            }],
        );
        let reactions = vec![ChatMessageReaction {
            id: Some("r1".into()),
            message_id: "m1".into(),
            emoji: "👀".into(),
            code: "bot_received".into(),
            label: "已收到".into(),
            actor_name: "Hunter_bot".into(),
            task_id: Some("task-1".into()),
            ..ChatMessageReaction::default()
        }];
        app.handle_event(ClientEvent::ReactionUpdated {
            project_id: "p1".into(),
            message_id: "m1".into(),
            reactions: reactions.clone(),
        });
        assert_eq!(app.chat_messages[0].reactions, reactions);
        assert_eq!(
            app.chat_cache.get("p1").unwrap()[0].reactions,
            reactions
        );

        let other_reactions = vec![ChatMessageReaction {
            id: Some("r2".into()),
            message_id: "m9".into(),
            emoji: "🎉".into(),
            ..ChatMessageReaction::default()
        }];
        app.handle_event(ClientEvent::ReactionUpdated {
            project_id: "p2".into(),
            message_id: "m9".into(),
            reactions: other_reactions.clone(),
        });
        assert_eq!(app.chat_messages[0].reactions, reactions);
        assert_eq!(
            app.chat_cache.get("p2").unwrap()[0].reactions,
            other_reactions
        );
    }

    #[test]
    fn mention_candidates_surface_personal_bots_with_handle_insertion() {
        let members = vec![TeamMember {
            user_id: "u1".into(),
            name: "Alice".into(),
            ..TeamMember::default()
        }];
        let seats = vec![
            AgentSeat {
                id: "s-regular".into(),
                display_name: "Builder".into(),
                ..AgentSeat::default()
            },
            AgentSeat {
                id: "s-bot-1".into(),
                display_name: "小助手".into(),
                handle: "hunter_bot".into(),
                is_personal_bot: true,
                online: true,
                ..AgentSeat::default()
            },
            AgentSeat {
                id: "s-bot-2".into(),
                display_name: "Alpha Bot".into(),
                handle: "alpha_bot".into(),
                is_personal_bot: true,
                online: false,
                ..AgentSeat::default()
            },
        ];
        let all = filtered_mention_candidates(&members, &seats, "");
        assert_eq!(all.len(), 4);
        assert_eq!(all[0].kind, MentionCandidateKind::PersonalBot);
        assert_eq!(all[0].label, "Alpha Bot");
        assert_eq!(all[0].handle, "alpha_bot");
        assert_eq!(all[1].kind, MentionCandidateKind::PersonalBot);
        assert_eq!(all[1].label, "小助手");
        assert_eq!(all[2].kind, MentionCandidateKind::Member);
        assert_eq!(all[2].label, "Alice");
        assert_eq!(all[3].kind, MentionCandidateKind::AgentSeat);
        assert_eq!(all[3].label, "Builder");

        // Search matches personal-bot handle and display name.
        let by_handle = filtered_mention_candidates(&members, &seats, "hunter");
        assert_eq!(by_handle.len(), 1);
        assert_eq!(by_handle[0].id, "s-bot-1");
        assert_eq!(by_handle[0].insert_label(), "hunter_bot");
        assert_eq!(by_handle[0].to_mention().kind, "agent_seat");
        assert_eq!(by_handle[0].to_mention().label, "hunter_bot");

        let by_display = filtered_mention_candidates(&members, &seats, "alpha");
        assert_eq!(by_display.len(), 1);
        assert_eq!(by_display[0].insert_label(), "alpha_bot");

        // Insertion uses the handle and keeps focus/caret at the end.
        let mut app = GTeamApp::with_settings(AppSettings::default());
        app.message_input = "你好 @hun".into();
        app.apply_mention_candidate(&by_handle[0]);
        assert_eq!(app.message_input, "你好 @hunter_bot ");
        assert!(app.pending_focus_chat_input);
        assert!(app.pending_chat_cursor_end);
        assert_eq!(app.pending_mentions.len(), 1);
        assert_eq!(app.pending_mentions[0].label, "hunter_bot");

        // Empty handle falls back to the display name.
        let fallback_seats = vec![AgentSeat {
            id: "s-fallback".into(),
            display_name: "Fallback Bot".into(),
            is_personal_bot: true,
            ..AgentSeat::default()
        }];
        let fallback = filtered_mention_candidates(&[], &fallback_seats, "fallback");
        assert_eq!(fallback.len(), 1);
        assert_eq!(fallback[0].insert_label(), "Fallback Bot");
    }

    #[test]
    fn bot_task_stage_filters_use_decision_status() {
        let task = |decision_status: &str, status: &str| PersonalBotTask {
            id: "t1".into(),
            decision_status: decision_status.into(),
            status: status.into(),
            ..PersonalBotTask::default()
        };
        assert_eq!(
            bot_task_stage(&task("pending_claim", "pending")),
            BotTaskStage::PendingClaim
        );
        assert_eq!(
            bot_task_stage(&task("in_progress", "")),
            BotTaskStage::InProgress
        );
        assert_eq!(
            bot_task_stage(&task("ready_for_review", "completed")),
            BotTaskStage::ReadyForReview
        );
        assert_eq!(
            bot_task_stage(&task("approved", "")),
            BotTaskStage::Approved
        );
        assert_eq!(
            bot_task_stage(&task("dismissed", "")),
            BotTaskStage::Dismissed
        );
        assert_eq!(
            bot_task_stage(&task("none", "pending")),
            BotTaskStage::PendingClaim
        );

        let open = task("ready_for_review", "");
        assert!(BotTaskFilter::All.matches(&open));
        assert!(BotTaskFilter::ReadyForReview.matches(&open));
        assert!(!BotTaskFilter::Done.matches(&open));
        assert!(BotTaskFilter::Done.matches(&task("approved", "")));
        assert!(BotTaskFilter::Done.matches(&task("dismissed", "")));
        assert!(BotTaskStage::PendingClaim.is_open());
        assert!(!BotTaskStage::Approved.is_open());

        let prompt = build_bot_task_prompt(
            &PersonalBotTask {
                summary: Some("整理发版清单".into()),
                trigger_content: Some("请整理 #发版清单".into()),
                trigger_topics: vec!["发版清单".into()],
                ..PersonalBotTask::default()
            },
            "GTeam",
            "Hunter",
        );
        assert!(prompt.contains("GTeam"));
        assert!(prompt.contains("整理发版清单"));
        assert!(prompt.contains("#发版清单"));
        assert!(prompt.contains("MCP"));
        assert!(!prompt.contains("Runner"));
        assert!(!prompt.contains("token"));
    }

    #[test]
    fn project_crud_events_update_state_and_fallback_selection() {
        let mut app = GTeamApp::new();
        app.me = User {
            id: "u1".into(),
            email: "hunter@example.com".into(),
            name: "Hunter".into(),
            teams: vec![crate::protocol::UserTeamRole {
                team_id: "t1".into(),
                team_name: "核心团队".into(),
                role: "负责人".into(),
                is_admin: true,
            }],
            ..User::default()
        };
        assert_eq!(app.default_create_project_team_id(), "t1");

        app.open_create_project_modal();
        app.project_modal_busy = true;
        app.handle_event(ClientEvent::ProjectCreated(Project {
            id: "p1".into(),
            team_id: "t1".into(),
            name: "浙江会务系统".into(),
            ..Project::default()
        }));
        assert!(app.project_modal_mode.is_none());
        assert!(!app.project_modal_busy);
        assert_eq!(app.projects.len(), 1);
        assert_eq!(app.selected_project.as_deref(), Some("p1"));

        app.handle_event(ClientEvent::ProjectCreated(Project {
            id: "p2".into(),
            team_id: "t1".into(),
            name: "大兴安岭".into(),
            ..Project::default()
        }));
        assert_eq!(app.projects.len(), 2);
        assert_eq!(app.selected_project.as_deref(), Some("p1"));

        app.handle_event(ClientEvent::ProjectUpdated(Project {
            id: "p1".into(),
            team_id: "t1".into(),
            name: "浙江会务系统".into(),
            archived_at: Some("2026-12-25T10:30:00Z".into()),
            ..Project::default()
        }));
        assert!(app.projects.iter().find(|p| p.id == "p1").unwrap().is_archived());

        app.open_delete_project_modal(&Project {
            id: "p1".into(),
            name: "浙江会务系统".into(),
            ..Project::default()
        });
        app.project_delete_busy = true;
        app.handle_event(ClientEvent::ProjectDeleted {
            project_id: "p1".into(),
            name: Some("浙江会务系统".into()),
        });
        assert!(app.project_delete_target.is_none());
        assert!(!app.project_delete_busy);
        assert_eq!(app.projects.len(), 1);
        assert_eq!(app.selected_project.as_deref(), Some("p2"));

        app.open_create_project_modal();
        app.project_modal_busy = true;
        app.handle_event(ClientEvent::ProjectMutationFailed {
            action: "创建项目".into(),
            error: "需要管理员权限".into(),
        });
        assert!(!app.project_modal_busy);
        assert!(app
            .project_modal_error
            .as_deref()
            .unwrap_or_default()
            .contains("需要管理员权限"));
    }

    #[test]
    fn switch_to_server_validates_and_updates_profiles() {
        let mut app = GTeamApp::new();
        assert!(app.switch_to_server("   ", None).is_err());
        assert!(app.switch_to_server("ftp://bad.host", None).is_err());

        app.server_url = "https://s5.qikangkang.com:18443".into();
        app.user_email = "hunter@example.com".into();
        app.settings.upsert_server_profile(
            "https://staging.example.com",
            Some("测试服"),
            Some("test@example.com"),
        );

        app.switch_to_server("https://staging.example.com/", None)
            .expect("switch to staging");
        assert_eq!(app.server_url, "https://staging.example.com");
        assert_eq!(app.email, "test@example.com");
        assert_eq!(app.screen, Screen::Login);
        assert_eq!(app.settings.saved_servers.len(), 2);
        assert_eq!(app.settings.saved_servers[0].url, "https://staging.example.com");
        assert_eq!(app.settings.saved_servers[1].url, "https://s5.qikangkang.com:18443");
    }

    #[test]
    fn dead_bot_tasks_never_appear_pending_claim() {
        for dead in ["canceled", "cancelled", "failed", "timed_out"] {
            let mut task = PersonalBotTask::default();
            task.status = dead.to_string();
            task.decision_status = "pending_claim".to_string();
            assert_eq!(bot_task_stage(&task), BotTaskStage::Dismissed);
            assert!(!BotTaskFilter::PendingClaim.matches(&task));
            assert!(BotTaskFilter::Done.matches(&task));
        }
    }

    #[test]
    fn select_project_auto_switches_to_chat_tab() {
        let mut app = GTeamApp::new();
        app.projects = vec![
            Project {
                id: "p1".into(),
                name: "项目A".into(),
                accent_color: Some("#059669".into()),
                ..Default::default()
            },
            Project {
                id: "p2".into(),
                name: "项目B".into(),
                accent_color: Some("#DC2626".into()),
                ..Default::default()
            },
        ];
        app.active_tab = WorkspaceTab::BotTasks;
        app.select_project("p2".into());
        assert_eq!(app.selected_project.as_deref(), Some("p2"));
        assert_eq!(app.active_tab, WorkspaceTab::Chat);
    }

    #[test]
    fn project_accent_color_parses_hex_and_falls_back_deterministically() {
        assert!(parse_hex_color("#2563EB").is_some());
        assert!(parse_hex_color("invalid").is_none());
        let p1 = Project {
            id: "proj-a".into(),
            accent_color: Some("#059669".into()),
            ..Default::default()
        };
        let p2 = Project {
            id: "proj-b".into(),
            accent_color: None,
            ..Default::default()
        };
        assert_eq!(project_accent_color(&p1), cpui::Color::hex(0x059669));
        assert_eq!(project_accent_color(&p2), project_accent_color(&p2));
    }

    #[test]
    fn bot_task_filter_includes_merged_group_decision_and_artifact_views() {
        assert_eq!(
            BotTaskFilter::GroupDecisions.decision_filter(),
            Some(DecisionFilter::Decisions)
        );
        assert_eq!(
            BotTaskFilter::GroupArtifacts.decision_filter(),
            Some(DecisionFilter::Artifacts)
        );
        assert_eq!(BotTaskFilter::All.decision_filter(), None);
    }

    #[test]
    fn background_messages_trigger_alerts_by_mode_and_focus_regain_clears_active_unread() {
        let mut app = GTeamApp::new();
        app.user_id = "u1".to_string();
        app.me = User {
            id: "u1".to_string(),
            name: "Hunter".to_string(),
            email: "hunter@example.com".to_string(),
            ..User::default()
        };
        app.selected_project = Some("p1".to_string());
        app.chat_messages.push(ChatMessage {
            id: "m0".to_string(),
            project_id: "p1".to_string(),
            sender_user_id: Some("u1".to_string()),
            sender_name: "Hunter".to_string(),
            content: "我发的消息".to_string(),
            ..ChatMessage::default()
        });
        assert_eq!(
            app.settings.notification_mode,
            NotificationMode::MentionsAndReplies
        );

        // Foreground focused window does not trigger attention even on @mention.
        app.window_focused = true;
        app.handle_event(ClientEvent::MessageCreated(ChatMessage {
            id: "m1".to_string(),
            project_id: "p1".to_string(),
            sender_user_id: Some("u2".to_string()),
            sender_name: "Bob".to_string(),
            content: "@Hunter 前台消息".to_string(),
            ..ChatMessage::default()
        }));
        assert_eq!(app.pending_attention, None);
        assert_eq!(app.total_unread_count(), 0);

        // Switch window to background/unfocused.
        app.handle_window_focus_change(false);

        // Regular message in default MentionsAndReplies mode: increments unread, no attention.
        app.handle_event(ClientEvent::MessageCreated(ChatMessage {
            id: "m2".to_string(),
            project_id: "p1".to_string(),
            sender_user_id: Some("u2".to_string()),
            sender_name: "Bob".to_string(),
            content: "普通群聊消息".to_string(),
            ..ChatMessage::default()
        }));
        assert_eq!(app.pending_attention, None);
        assert_eq!(app.unread_counts.get("p1").copied(), Some(1));
        assert_eq!(notify::format_window_title(app.total_unread_count()), "(1) GTeam");

        // Quoted reply to my message triggers Critical attention and marks unread_mentions.
        app.handle_event(ClientEvent::MessageCreated(ChatMessage {
            id: "m3".to_string(),
            project_id: "p1".to_string(),
            sender_user_id: Some("u2".to_string()),
            sender_name: "Bob".to_string(),
            content: "同意这个方案".to_string(),
            reply_to: Some(crate::protocol::ChatReplyPreview {
                id: "m0".to_string(),
                sender_name: "Hunter".to_string(),
                ..crate::protocol::ChatReplyPreview::default()
            }),
            ..ChatMessage::default()
        }));
        assert_eq!(app.pending_attention, Some(cpui::Attention::Critical));
        assert_eq!(app.unread_counts.get("p1").copied(), Some(2));
        assert_eq!(
            app.unread_mentions.get("p1").cloned(),
            Some(vec!["m3".to_string()])
        );

        // Another project also receives a regular message under AllMessages mode.
        app.settings.notification_mode = NotificationMode::AllMessages;
        app.pending_attention = None;
        app.handle_event(ClientEvent::MessageCreated(ChatMessage {
            id: "m4".to_string(),
            project_id: "p2".to_string(),
            sender_user_id: Some("u3".to_string()),
            sender_name: "Carol".to_string(),
            content: "项目二新进展".to_string(),
            ..ChatMessage::default()
        }));
        assert_eq!(app.pending_attention, Some(cpui::Attention::Informational));
        assert_eq!(app.total_unread_count(), 3);
        assert_eq!(notify::format_window_title(app.total_unread_count()), "(3) GTeam");

        // Regaining focus stops attention and clears active project p1 unread, keeping p2 unread.
        app.handle_window_focus_change(true);
        assert_eq!(app.pending_attention, None);
        assert!(app.pending_cancel_attention);
        assert_eq!(app.unread_counts.get("p1").copied(), None);
        assert!(!app.unread_mentions.contains_key("p1"));
        assert_eq!(app.unread_counts.get("p2").copied(), Some(1));
        assert_eq!(notify::format_window_title(app.total_unread_count()), "(1) GTeam");
    }
}

/// Index of `target_id` in the currently loaded chat messages.
fn resolve_jump_target_index(messages: &[ChatMessage], target_id: &str) -> Option<usize> {
    let target_id = target_id.trim();
    if target_id.is_empty() {
        return None;
    }
    messages.iter().position(|message| message.id == target_id)
}

/// What to do when the user clicks a quoted message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JumpResolution {
    Found(usize),
    LoadOlder,
    Missing,
}

fn resolve_jump(messages: &[ChatMessage], target_id: &str, has_more: bool) -> JumpResolution {
    match resolve_jump_target_index(messages, target_id) {
        Some(index) => JumpResolution::Found(index),
        None if has_more => JumpResolution::LoadOlder,
        None => JumpResolution::Missing,
    }
}

/// Scroll offset that brings a message rect into view near the top of the viewport.
fn jump_scroll_offset(
    current_offset: f32,
    message_top: f32,
    viewport_top: f32,
    viewport_height: f32,
) -> f32 {
    let margin = (viewport_height * 0.25).clamp(16.0, 120.0);
    (current_offset + (message_top - viewport_top) - margin).max(0.0)
}

/// 「回到最新消息」 is shown whenever the chat is scrolled away from the bottom.
fn back_to_latest_visible(at_end: bool, has_messages: bool) -> bool {
    has_messages && !at_end
}

fn back_to_latest_label(new_count: usize) -> String {
    if new_count > 0 {
        format!("↓ 回到最新消息 ({new_count})")
    } else {
        "↓ 回到最新消息".to_string()
    }
}

const JUMP_HIGHLIGHT_DURATION: std::time::Duration = std::time::Duration::from_millis(2500);

#[cfg(test)]
mod hover_action_bar_tests {
    use super::hover_action_bar_position;

    fn rect(x: f32, y: f32, w: f32, h: f32) -> cpui::Rect {
        cpui::Rect { x, y, w, h }
    }

    #[test]
    fn hover_bar_sits_beside_bubble_and_never_below_it() {
        let viewport = rect(0.0, 0.0, 900.0, 600.0);
        // Own message on the right: bar goes to the left of the bubble, top-aligned.
        let own = rect(520.0, 200.0, 300.0, 80.0);
        let (x, y) = hover_action_bar_position(own, viewport, true, 220.0, 30.0);
        assert!(x + 220.0 <= own.x, "bar must end before the bubble starts");
        assert_eq!(y, own.y);
        assert!(y + 30.0 <= own.y + own.h, "bar must not spill below the bubble");

        // Other person's message on the left: bar goes to the right of the bubble.
        let other = rect(60.0, 320.0, 300.0, 60.0);
        let (x, y) = hover_action_bar_position(other, viewport, false, 220.0, 30.0);
        assert!(x >= other.x + other.w, "bar must start after the bubble ends");
        assert_eq!(y, other.y);
    }

    #[test]
    fn hover_bar_falls_back_above_bubble_and_stays_in_viewport() {
        let viewport = rect(0.0, 0.0, 500.0, 600.0);
        // Wide own bubble leaves no room on its left: tuck above the top edge.
        let wide = rect(20.0, 200.0, 460.0, 80.0);
        let (x, y) = hover_action_bar_position(wide, viewport, true, 220.0, 30.0);
        assert!(y + 30.0 <= wide.y);
        assert!(x >= viewport.x && x + 220.0 <= viewport.x + viewport.w);

        // No room beside and no room above: below, still inside the viewport.
        let top = rect(20.0, 0.0, 460.0, 80.0);
        let (x, y) = hover_action_bar_position(top, viewport, true, 220.0, 30.0);
        assert!(y >= top.y + top.h);
        assert!(x >= viewport.x && x + 220.0 <= viewport.x + viewport.w);
        assert!(y + 30.0 <= viewport.y + viewport.h);

        // Bubble partly scrolled above the viewport: bar is clamped into view.
        let partial = rect(520.0, -20.0, 300.0, 80.0);
        let (_, y) = hover_action_bar_position(partial, viewport, true, 220.0, 30.0);
        assert!(y >= viewport.y);
    }
}

#[cfg(test)]
mod project_doc_upload_ui_tests {
    use super::*;

    fn folder(id: &str, parent: Option<&str>) -> ProjectFolder {
        ProjectFolder {
            id: id.into(),
            project_id: "p1".into(),
            name: format!("目录{id}"),
            parent_type: Some(if parent.is_some() { "folder" } else { "project" }.into()),
            parent_id: parent.map(str::to_string),
            ..Default::default()
        }
    }

    fn document(id: &str, parent: Option<&str>) -> ProjectDocument {
        ProjectDocument {
            id: id.into(),
            project_id: "p1".into(),
            title: format!("{id}.txt"),
            kind: Some("file".into()),
            parent_type: Some(if parent.is_some() { "folder" } else { "project" }.into()),
            parent_id: parent.map(str::to_string),
            ..Default::default()
        }
    }

    #[test]
    fn upload_target_prefers_selected_folder_then_open_document_folder() {
        let mut app = GTeamApp::new();
        app.doc_folders = vec![folder("f1", None), folder("f2", Some("f1"))];
        assert_eq!(app.docs_upload_target_folder(), None);
        app.docs_current = Some(document("d1", Some("f2")));
        assert_eq!(app.docs_upload_target_folder().as_deref(), Some("f2"));
        app.docs_selected_folder = Some("f1".into());
        assert_eq!(app.docs_upload_target_folder().as_deref(), Some("f1"));
        app.docs_selected_folder = None;
        app.docs_current = Some(document("d2", None));
        assert_eq!(app.docs_upload_target_folder(), None);
    }

    #[test]
    fn upload_events_update_and_clear_uploading_state() {
        let mut app = GTeamApp::new();
        app.selected_project = Some("p1".into());
        app.docs_uploading = true;
        app.handle_event(ClientEvent::ProjectDocUploadProgress {
            project_id: "p1".into(),
            file_name: "a.txt".into(),
            index: 1,
            total: 3,
            loaded: 0,
            total_bytes: 0,
        });
        assert!(app.docs_uploading);
        assert_eq!(app.docs_status.as_deref(), Some("正在上传 a.txt (1/3)…"));

        app.handle_event(ClientEvent::ProjectDocUploaded {
            project_id: "p1".into(),
            document: document("d9", None),
        });
        app.handle_event(ClientEvent::ProjectDocUploadFailed {
            project_id: "p1".into(),
            file_name: "b.txt".into(),
            error: "同一位置已有同名文档".into(),
        });
        app.handle_event(ClientEvent::ProjectDocUploadFinished {
            project_id: "p1".into(),
            uploaded: 1,
            failed: 1,
            last_document_id: Some("d9".into()),
            notes: vec![],
        });
        assert!(!app.docs_uploading);
        let status = app.docs_status.clone().unwrap();
        assert!(status.contains("已上传 1 个文件"), "{status}");
        assert!(status.contains("b.txt：同一位置已有同名文档"), "{status}");
        assert_eq!(app.docs_select_after_upload.as_deref(), Some("d9"));

        // Reload keeps the upload summary and selects the uploaded document.
        app.handle_event(ClientEvent::ProjectDocsLoaded {
            project_id: "p1".into(),
            folders: vec![],
            documents: vec![document("d9", None)],
        });
        assert_eq!(app.docs_status.as_deref(), Some(status.as_str()));
        assert_eq!(app.docs_selected_id.as_deref(), Some("d9"));
        assert!(app.docs_select_after_upload.is_none());
    }

    #[test]
    fn failed_batch_clears_uploading_state_and_reports_reason() {
        let mut app = GTeamApp::new();
        app.selected_project = Some("p1".into());
        app.docs_uploading = true;
        app.handle_event(ClientEvent::ProjectDocUploadFinished {
            project_id: "p1".into(),
            uploaded: 0,
            failed: 0,
            last_document_id: None,
            notes: vec!["文件夹「空目录」中没有可上传的文件".into()],
        });
        assert!(!app.docs_uploading);
        let status = app.docs_status.clone().unwrap();
        assert!(status.contains("没有上传任何文件"), "{status}");
        assert!(status.contains("空目录"), "{status}");

        // A batch for another project still clears the busy flag.
        app.docs_uploading = true;
        app.handle_event(ClientEvent::ProjectDocUploadFinished {
            project_id: "other".into(),
            uploaded: 1,
            failed: 0,
            last_document_id: None,
            notes: vec![],
        });
        assert!(!app.docs_uploading);
    }
}
