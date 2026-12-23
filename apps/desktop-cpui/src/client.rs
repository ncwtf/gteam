//! Async client worker: REST calls, WebSocket realtime connection and Runner dispatch.
//!
//! The CPUI UI thread communicates with this worker only through `std::sync::mpsc` channels:
//! it sends [`ClientCommand`] values and receives [`ClientEvent`] values. Internally the worker
//! runs a Tokio multi-thread runtime; a small bridge thread forwards the std command receiver
//! into a Tokio channel. Every emitted event wakes the CPUI window through the [`Waker`].

use std::collections::{HashMap, VecDeque};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio_tungstenite::{connect_async, tungstenite::Message};

use crate::protocol::{
    AgentSeat, AgentSeatPresencePayload, ApiEnvelope, ChatMessage, LoginRequest, LoginResponse,
    MessagesData,
    Project, RunnerTask, SendMessageRequest, UpdateSeatRequest, User,
    WS_AGENT_SEAT_PRESENCE, WS_AUTH_ERROR, WS_AUTH_SUCCESS, WS_CHAT_MESSAGE_CREATED,
    WS_RUNNER_CANCEL, WS_RUNNER_TASK_ASSIGNED, WS_RUNNER_TASK_UPDATED, WsServerEvent,
    auth_message, runner_hello_message,
};
use crate::runner_engine::{AgentRunnerEngine, RunnerConfig};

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
    Hello(Vec<String>),
    Close,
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
    match serde_json::from_str::<ApiEnvelope<T>>(&text) {
        Ok(envelope) if envelope.success => {
            envelope.data.ok_or_else(|| "服务器未返回数据".to_string())
        }
        Ok(envelope) => Err(envelope
            .error
            .or(envelope.message)
            .unwrap_or_else(|| format!("请求失败（HTTP {}）", status.as_u16()))),
        Err(_) if status.is_success() => {
            serde_json::from_str::<T>(&text).map_err(|error| format!("解析响应失败：{error}"))
        }
        Err(_) => {
            let snippet: String = text.chars().take(200).collect();
            Err(format!("请求失败（HTTP {}）：{}", status.as_u16(), snippet))
        }
    }
}

async fn client_main(mut commands: UnboundedReceiver<ClientCommand>, sink: EventSink) {
    let http = reqwest::Client::builder()
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let repo_roots: Arc<RwLock<HashMap<String, String>>> = Arc::new(RwLock::new(HashMap::new()));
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
                        tokio::spawn(async move {
                            ws_session(
                                ws_base, ws_token, control_rx, out_rx, ws_engine, ws_roots, ws_sink,
                            )
                            .await;
                        });
                        // Keep the original sender alive through the engine; drop the extra clone.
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
                    mentions: Vec::new(),
                    attachment_ids: Vec::new(),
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
                    let _ = control.send(WsControl::Hello(project_ids.clone()));
                }
                sink.emit(ClientEvent::RepoBindingUpdated {
                    project_id,
                    repo_root: normalized,
                    project_ids,
                });
            }
            ClientCommand::Shutdown => {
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

async fn ws_session(
    server_url: String,
    token: String,
    mut control_rx: UnboundedReceiver<WsControl>,
    mut out_rx: UnboundedReceiver<String>,
    engine: AgentRunnerEngine,
    repo_roots: Arc<RwLock<HashMap<String, String>>>,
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
                            Some(WsControl::Hello(_)) => {}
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
                                    let mut project_ids: Vec<String> = repo_roots
                                        .read()
                                        .map(|roots| roots.keys().cloned().collect())
                                        .unwrap_or_default();
                                    project_ids.sort();
                                    if write
                                        .send(Message::text(runner_hello_message(&project_ids)))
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
                                        handle_ws_event(&event, &engine, &sink);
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
                        Some(WsControl::Hello(project_ids)) => {
                            if authed
                                && write
                                    .send(Message::text(runner_hello_message(&project_ids)))
                                    .await
                                    .is_err()
                            {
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
                    Some(WsControl::Hello(_)) => {}
                }
            }
        }
    }
    sink.emit(ClientEvent::WsStatus(WsStatus::Disconnected));
}

fn handle_ws_event(event: &WsServerEvent, engine: &AgentRunnerEngine, sink: &EventSink) {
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
        WS_RUNNER_TASK_ASSIGNED | WS_RUNNER_CANCEL => {
            let _ = engine.handle_ws_message(event);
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
}
