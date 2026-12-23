//! Async client worker: REST calls, WebSocket realtime connection and Runner dispatch.
//!
//! The CPUI UI thread communicates with this worker only through `std::sync::mpsc` channels:
//! it sends [`ClientCommand`] values and receives [`ClientEvent`] values. Internally the worker
//! runs a Tokio multi-thread runtime; a small bridge thread forwards the std command receiver
//! into a Tokio channel. Every emitted event wakes the CPUI window through the [`Waker`].

use std::collections::{HashMap, VecDeque};
use std::path::Path;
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
    AgentSeat, AgentSeatPresencePayload, ApiEnvelope, AttachmentUploadResponse, ChatMention,
    ChatMessage, LoginRequest, LoginResponse, MessagesData, Project, RunnerCancelPayload,
    RunnerTask, RunnerTaskAssignedPayload, SendMessageRequest, UpdateSeatRequest, User,
    WS_AGENT_SEAT_PRESENCE, WS_AUTH_ERROR, WS_AUTH_SUCCESS, WS_CHAT_MESSAGE_CREATED,
    WS_RUNNER_CANCEL, WS_RUNNER_TASK_ASSIGNED, WS_RUNNER_TASK_UPDATED, WsServerEvent,
    auth_message, runner_hello_message_with_mode, runner_task_status_message,
};
use crate::runner_engine::{AgentRunnerEngine, RunnerConfig, redact_secrets};

#[derive(Debug, Clone)]
pub enum ClientCommand {
    Login {
        server_url: String,
        email: String,
        password: String,
    },
    FetchProjects,
    FetchMessages {
        project_id: String,
        filter: String,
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
    SetRepoBinding {
        project_id: String,
        repo_root: Option<String>,
    },
    Shutdown,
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
    ProjectsLoaded(Vec<Project>),
    MessagesLoaded {
        project_id: String,
        filter: String,
        messages: Vec<ChatMessage>,
        #[allow(dead_code)]
        has_more: bool,
    },
    MessageCreated(ChatMessage),
    SeatsLoaded {
        project_id: String,
        seats: Vec<AgentSeat>,
    },
    SeatUpdated(AgentSeat),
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
    WsStatus(WsStatus),
    Error(String),
    Info(String),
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
                        let shutdown = matches!(command, ClientCommand::Shutdown);
                        if async_tx.send(command).is_err() || shutdown {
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
struct EventSink {
    tx: Sender<ClientEvent>,
    waker: cpui::Waker,
}

impl EventSink {
    fn emit(&self, event: ClientEvent) {
        let _ = self.tx.send(event);
        self.waker.wake();
    }
}

#[derive(Clone)]
struct AuthState {
    server_url: String,
    token: String,
}

enum WsControl {
    Hello,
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

fn percent_encode_segment(segment: &str) -> String {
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

fn api_url(base: &str, path: &str) -> String {
    format!("{}{}", normalize_server_url(base), path)
}

/// Image attachment limit (10 MB); kept for existing image-fetch callers.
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

/// Client-side pre-validation of a chat attachment: images <=10MB, audio <=25MB, video <=50MB.
pub fn validate_attachment_path(path: &Path) -> Result<(String, &'static str, u64), String> {
    native_io::validate_attachment_path(path)
}

/// Validates in-memory attachment bytes against the M2-0 contract.
pub fn validate_attachment_bytes(
    filename: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Result<native_io::MediaSpec, String> {
    let hint = (!mime_type.trim().is_empty()).then_some(mime_type);
    native_io::validate_media_bytes(filename, hint, bytes.len() as u64)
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

fn decode_envelope<T: DeserializeOwned>(status: reqwest::StatusCode, text: &str) -> Result<T, String> {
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

async fn api_request<T: DeserializeOwned>(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    token: Option<&str>,
    body: Option<&Value>,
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
    project_id: &str,
    filename: &str,
    mime: &str,
    bytes: &[u8],
) -> Result<Vec<String>, String> {
    let boundary = next_multipart_boundary();
    let body = build_multipart_body(&boundary, filename, mime, bytes);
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

async fn post_cli_reply(
    http: &reqwest::Client,
    server_url: &str,
    token: &str,
    project_id: &str,
    seat_id: &str,
    task_id: &str,
    reply_to: Option<&str>,
    content: &str,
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
        .map_err(|error| format!("Runner 回复入群请求失败：{error}"))?;
    let status = response.status();
    if !status.is_success() {
        let snippet: String = response
            .text()
            .await
            .unwrap_or_default()
            .chars()
            .take(200)
            .collect();
        return Err(format!(
            "Runner 回复入群失败（HTTP {}）：{}",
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

    tokio::spawn(async move {
        let _ = ws_tx.send(runner_task_status_message(&task_id, "running", None));
        let outcome: Result<String, String> = async {
            if repo_root.trim().is_empty() {
                return Err(
                    "当前项目尚未绑定本地代码仓库目录，外部 CLI Runner 无法执行".to_string(),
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
                )
                .await
                {
                    Ok(()) => {}
                    Err(error) => {
                        let redacted = redact_secrets(&error);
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
                    let _ = ws_tx.send(runner_task_status_message(&task_id, "canceled", None));
                } else {
                    let redacted = redact_secrets(&error);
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

async fn client_main(mut commands: UnboundedReceiver<ClientCommand>, sink: EventSink) {
    let http = reqwest::Client::builder()
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let repo_roots: Arc<RwLock<HashMap<String, String>>> = Arc::new(RwLock::new(HashMap::new()));
    let runner_mode: Arc<RwLock<RunnerModeState>> =
        Arc::new(RwLock::new(RunnerModeState::default()));
    let cli_cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let cli_repo_lock: Arc<tokio::sync::Mutex<()>> = Arc::new(tokio::sync::Mutex::new(()));
    let mut auth: Option<AuthState> = None;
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
                )
                .await
                {
                    Ok(login) => {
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
                        let (out_tx, out_rx) = unbounded_channel::<String>();
                        let (control_tx, control_rx) = unbounded_channel::<WsControl>();
                        let runner = AgentRunnerEngine::new(
                            RunnerConfig::new(&base, &login.token),
                            Arc::clone(&repo_roots),
                            out_tx.clone(),
                        );
                        let ws_engine = runner.clone();
                        let ws_sink = sink.clone();
                        let ws_base = base.clone();
                        let ws_token = login.token.clone();
                        let ws_roots = Arc::clone(&repo_roots);
                        let ws_mode = Arc::clone(&runner_mode);
                        let ws_cancels = Arc::clone(&cli_cancels);
                        let ws_repo_lock = Arc::clone(&cli_repo_lock);
                        let ws_tx = out_tx.clone();
                        let ws_http = http.clone();
                        tokio::spawn(async move {
                            ws_session(
                                ws_base, ws_token, control_rx, out_rx, ws_engine, ws_roots, ws_mode,
                                ws_cancels, ws_repo_lock, ws_tx, ws_http, ws_sink,
                            )
                            .await;
                        });
                        // Keep the original sender alive through the engine and ws_session.
                        drop(out_tx);
                        engine = Some(runner);
                        ws_control = Some(control_tx);
                        auth = Some(AuthState {
                            server_url: base.clone(),
                            token: login.token.clone(),
                        });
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
            ClientCommand::FetchProjects => {
                let Some(state) = auth.as_ref().cloned() else {
                    sink.emit(ClientEvent::Error("尚未登录".into()));
                    continue;
                };
                match api_request::<Vec<Project>>(
                    &http,
                    reqwest::Method::GET,
                    &api_url(&state.server_url, "/api/projects"),
                    Some(&state.token),
                    None,
                )
                .await
                {
                    Ok(projects) => sink.emit(ClientEvent::ProjectsLoaded(projects)),
                    Err(error) => sink.emit(ClientEvent::Error(format!("获取项目组失败：{error}"))),
                }
            }
            ClientCommand::FetchMessages { project_id, filter } => {
                let Some(state) = auth.as_ref().cloned() else {
                    sink.emit(ClientEvent::Error("尚未登录".into()));
                    continue;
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
                        project_id, filter
                    ),
                );
                match api_request::<MessagesData>(
                    &http,
                    reqwest::Method::GET,
                    &url,
                    Some(&state.token),
                    None,
                )
                .await
                {
                    Ok(data) => sink.emit(ClientEvent::MessagesLoaded {
                        project_id,
                        filter,
                        messages: data.messages,
                        has_more: data.has_more,
                    }),
                    Err(error) => sink.emit(ClientEvent::Error(format!("获取聊天消息失败：{error}"))),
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
                let Some(state) = auth.as_ref().cloned() else {
                    sink.emit(ClientEvent::Error("尚未登录".into()));
                    continue;
                };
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
                };
                let body = match serde_json::to_value(&payload) {
                    Ok(value) => value,
                    Err(error) => {
                        sink.emit(ClientEvent::Error(format!("序列化消息失败：{error}")));
                        continue;
                    }
                };
                let url = api_url(
                    &state.server_url,
                    &format!("/api/projects/{project_id}/chat/messages"),
                );
                match api_request::<ChatMessage>(
                    &http,
                    reqwest::Method::POST,
                    &url,
                    Some(&state.token),
                    Some(&body),
                )
                .await
                {
                    Ok(message) => sink.emit(ClientEvent::MessageCreated(message)),
                    Err(error) => sink.emit(ClientEvent::Error(format!("发送消息失败：{error}"))),
                }
            }
            ClientCommand::UploadAttachment {
                project_id,
                file_path,
            } => {
                let Some(state) = auth.as_ref().cloned() else {
                    sink.emit(ClientEvent::Error("尚未登录".into()));
                    continue;
                };
                let path = std::path::PathBuf::from(file_path.trim());
                let (filename, mime, _size) = match validate_attachment_path(&path) {
                    Ok(validated) => validated,
                    Err(error) => {
                        sink.emit(ClientEvent::Error(format!("附件校验失败：{error}")));
                        continue;
                    }
                };
                let bytes = match std::fs::read(&path) {
                    Ok(bytes) => bytes,
                    Err(error) => {
                        sink.emit(ClientEvent::Error(format!("读取附件失败：{error}")));
                        continue;
                    }
                };
                if let Err(error) = validate_attachment_bytes(&filename, mime, &bytes) {
                    sink.emit(ClientEvent::Error(format!("附件校验失败：{error}")));
                    continue;
                }
                match upload_attachment_bytes(
                    &http, &state, &project_id, &filename, mime, &bytes,
                )
                .await
                {
                    Ok(attachment_ids) => sink.emit(ClientEvent::AttachmentUploaded {
                        project_id,
                        attachment_ids,
                    }),
                    Err(error) => sink.emit(ClientEvent::Error(error)),
                }
            }
            ClientCommand::UploadAttachmentBytes {
                project_id,
                filename,
                mime_type,
                bytes,
            } => {
                let Some(state) = auth.as_ref().cloned() else {
                    sink.emit(ClientEvent::Error("尚未登录".into()));
                    continue;
                };
                let spec = match validate_attachment_bytes(&filename, &mime_type, &bytes) {
                    Ok(spec) => spec,
                    Err(error) => {
                        sink.emit(ClientEvent::Error(format!("附件校验失败：{error}")));
                        continue;
                    }
                };
                match upload_attachment_bytes(
                    &http, &state, &project_id, &filename, spec.mime_type, &bytes,
                )
                .await
                {
                    Ok(attachment_ids) => sink.emit(ClientEvent::AttachmentUploaded {
                        project_id,
                        attachment_ids,
                    }),
                    Err(error) => sink.emit(ClientEvent::Error(error)),
                }
            }
            ClientCommand::FetchAttachment {
                project_id,
                attachment_id,
                url,
            } => {
                let Some(state) = auth.as_ref().cloned() else {
                    sink.emit(ClientEvent::Error("尚未登录".into()));
                    continue;
                };
                let Some(full_url) = resolve_same_origin_attachment_url(&state.server_url, &url)
                else {
                    sink.emit(ClientEvent::AttachmentFetchFailed {
                        project_id,
                        attachment_id,
                        error: "附件地址与服务器不同源，已拒绝加载".into(),
                    });
                    continue;
                };
                let response = http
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
                        continue;
                    }
                };
                let status = response.status();
                if !status.is_success() {
                    sink.emit(ClientEvent::AttachmentFetchFailed {
                        project_id,
                        attachment_id,
                        error: format!("加载附件失败（HTTP {}）", status.as_u16()),
                    });
                    continue;
                }
                let bytes = match response.bytes().await {
                    Ok(bytes) => bytes,
                    Err(error) => {
                        sink.emit(ClientEvent::AttachmentFetchFailed {
                            project_id,
                            attachment_id,
                            error: format!("读取附件失败：{error}"),
                        });
                        continue;
                    }
                };
                if bytes.is_empty() || bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
                    sink.emit(ClientEvent::AttachmentFetchFailed {
                        project_id,
                        attachment_id,
                        error: "附件内容为空或超过 10MB 限制".into(),
                    });
                    continue;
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
                let Some(state) = auth.as_ref().cloned() else {
                    sink.emit(ClientEvent::MediaDownloadFailed {
                        attachment_id,
                        error: "尚未登录".into(),
                    });
                    continue;
                };
                let Some(full_url) = resolve_same_origin_attachment_url(&state.server_url, &url)
                else {
                    sink.emit(ClientEvent::MediaDownloadFailed {
                        attachment_id,
                        error: "媒体地址与服务器不同源，已拒绝下载".into(),
                    });
                    continue;
                };
                let max_bytes = native_io::media_spec_for(&filename, None)
                    .map(|spec| spec.max_bytes)
                    .unwrap_or(MAX_VIDEO_ATTACHMENT_BYTES);
                let response = http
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
                        continue;
                    }
                };
                let status = response.status();
                if !status.is_success() {
                    sink.emit(ClientEvent::MediaDownloadFailed {
                        attachment_id,
                        error: format!("下载媒体失败（HTTP {}）", status.as_u16()),
                    });
                    continue;
                }
                let bytes = match response.bytes().await {
                    Ok(bytes) => bytes,
                    Err(error) => {
                        sink.emit(ClientEvent::MediaDownloadFailed {
                            attachment_id,
                            error: format!("读取媒体失败：{error}"),
                        });
                        continue;
                    }
                };
                if bytes.is_empty() || bytes.len() as u64 > max_bytes {
                    sink.emit(ClientEvent::MediaDownloadFailed {
                        attachment_id,
                        error: "媒体内容为空或超过大小限制".into(),
                    });
                    continue;
                }
                sink.emit(ClientEvent::MediaDownloaded {
                    attachment_id,
                    filename,
                    bytes: bytes.to_vec(),
                });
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
                        "已切换到外部 CLI Runner（适配器：{adapter_name}）"
                    )));
                } else {
                    if let Ok(mut state) = runner_mode.write() {
                        state.mode = RunnerMode::BuiltinReadonly;
                    }
                    sink.emit(ClientEvent::Info("已切换到内置只读 Runner".into()));
                }
                if let Some(control) = ws_control.as_ref() {
                    let _ = control.send(WsControl::Hello);
                }
            }
            ClientCommand::FetchAgentSeats { project_id } => {
                let Some(state) = auth.as_ref().cloned() else {
                    sink.emit(ClientEvent::Error("尚未登录".into()));
                    continue;
                };
                let url = api_url(
                    &state.server_url,
                    &format!("/api/projects/{project_id}/agent-seats"),
                );
                match api_request::<Vec<AgentSeat>>(
                    &http,
                    reqwest::Method::GET,
                    &url,
                    Some(&state.token),
                    None,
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
                let Some(state) = auth.as_ref().cloned() else {
                    sink.emit(ClientEvent::Error("尚未登录".into()));
                    continue;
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
                    &format!("/api/projects/{project_id}/agent-seats/me"),
                );
                match api_request::<AgentSeat>(
                    &http,
                    reqwest::Method::PUT,
                    &url,
                    Some(&state.token),
                    Some(&body),
                )
                .await
                {
                    Ok(seat) => sink.emit(ClientEvent::SeatUpdated(seat)),
                    Err(error) => sink.emit(ClientEvent::Error(format!("保存席位失败：{error}"))),
                }
            }
            ClientCommand::CancelTask {
                project_id,
                task_id,
            } => {
                let Some(state) = auth.as_ref().cloned() else {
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
            ClientCommand::SetRepoBinding {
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
            ClientCommand::Shutdown => {
                if let Ok(cancels) = cli_cancels.lock() {
                    for flag in cancels.values() {
                        flag.store(true, Ordering::SeqCst);
                    }
                }
                if let Some(control) = ws_control.take() {
                    let _ = control.send(WsControl::Close);
                }
                if let Some(runner) = engine.take() {
                    runner.dispose();
                }
                break;
            }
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
    ws_tx: UnboundedSender<String>,
    http: reqwest::Client,
    sink: EventSink,
) {
    let ws_url = to_ws_url(&server_url);
    let mut control_open = true;

    loop {
        if !control_open {
            break;
        }
        sink.emit(ClientEvent::WsStatus(WsStatus::Connecting));
        let connect_result = connect_async(ws_url.as_str()).await;
        let socket = match connect_result {
            Ok((socket, _response)) => socket,
            Err(error) => {
                sink.emit(ClientEvent::WsStatus(WsStatus::Disconnected));
                sink.emit(ClientEvent::Info(format!("实时连接失败：{error}")));
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                    control = control_rx.recv(), if control_open => {
                        match control {
                            Some(WsControl::Close) | None => {
                                control_open = false;
                            }
                            Some(WsControl::Hello) => {}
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
                                }
                                WS_AUTH_ERROR => {
                                    let error = value
                                        .get("error")
                                        .and_then(Value::as_str)
                                        .unwrap_or("实时连接认证失败")
                                        .to_string();
                                    sink.emit(ClientEvent::WsStatus(WsStatus::Error(error)));
                                    auth_failed = true;
                                    break 'session;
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
                    Some(WsControl::Hello) => {}
                }
            }
        }
    }
    sink.emit(ClientEvent::WsStatus(WsStatus::Disconnected));
}

fn handle_ws_event(event: &WsServerEvent, sink: &EventSink) {
    match event.event_type.as_str() {
        WS_CHAT_MESSAGE_CREATED => {
            if let Ok(message) = event.payload_as::<ChatMessage>() {
                sink.emit(ClientEvent::MessageCreated(message));
            }
        }
        WS_AGENT_SEAT_PRESENCE => {
            if let Ok(payload) = event.payload_as::<AgentSeatPresencePayload>() {
                let project_id = if payload.project_id.is_empty() {
                    event.project_id.clone().unwrap_or_default()
                } else {
                    payload.project_id.clone()
                };
                sink.emit(ClientEvent::SeatPresence {
                    project_id,
                    seat_id: payload.seat_id,
                    online: payload.online,
                });
            }
        }
        WS_RUNNER_TASK_UPDATED => {
            if let Ok(task) = event.payload_as::<RunnerTask>() {
                sink.emit(ClientEvent::TaskUpdated(task));
            }
        }
        _ => {}
    }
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
    fn attachment_pre_validation_accepts_supported_images_and_rejects_unsafe_files() {
        let dir = std::env::temp_dir().join(format!("gteam-cpui-attach-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        for name in ["shot.png", "photo.JPG", "pic.jpeg", "anim.webp", "loop.GIF"] {
            let path = dir.join(name);
            std::fs::write(&path, b"fake-image-bytes").unwrap();
            assert!(
                validate_attachment_path(&path).is_ok(),
                "{name} should be accepted"
            );
        }

        for name in ["vector.svg", "page.html", "script.js", "notes.txt"] {
            let path = dir.join(name);
            std::fs::write(&path, b"<svg></svg>").unwrap();
            assert!(
                validate_attachment_path(&path).is_err(),
                "{name} should be rejected"
            );
        }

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

        let _ = std::fs::remove_dir_all(&dir);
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
}
