//! Built-in Rust read-only Agent Runner.
//!
//! Adapted from the GTeam M1-0 `redaction.ts` and `readonlyRunner.ts`. The engine listens for
//! `runner:task_assigned` / `runner:cancel` WebSocket events, runs an OpenAI-compatible
//! tool-calling loop against the GTeam server's `/api/ai/chat/completions` proxy using only the
//! read-only sandbox tools, redacts secrets from every tool output and final reply, and posts
//! the answer back to the project chat with `asAgentSeatId` + `runnerTaskId`.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use base64::Engine as _;
use regex::Regex;
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedSender;
use url::Url;

use crate::protocol::{
    ChatAttachment, RunnerCancelPayload, RunnerTaskAssignedPayload, WS_RUNNER_CANCEL,
    WS_RUNNER_TASK_ASSIGNED, WsServerEvent, runner_task_status_message,
};
use crate::runner_sandbox::{
    is_sensitive_rel_str, runner_git_log_diff, runner_grep, runner_list_files, runner_read_file,
};

pub const HARD_MAX_ROUNDS: u32 = 3;
const DEFAULT_MAX_ROUNDS: u32 = 3;
const DEFAULT_MAX_TOOL_TURNS: usize = 6;
const DEFAULT_TASK_TIMEOUT: Duration = Duration::from_secs(90);
const DEFAULT_MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_IMAGES_PER_TASK: usize = 3;
const ALLOWED_IMAGE_MIMES: &[&str] = &["image/png", "image/jpeg", "image/webp", "image/gif"];
const REDACTED: &str = "[REDACTED]";

// ---------------------------------------------------------------------------
// Secret redaction (adapted from redaction.ts)
// ---------------------------------------------------------------------------

fn secret_patterns() -> &'static [(Regex, &'static str)] {
    static PATTERNS: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let raw: [(&str, &str); 14] = [
            // PEM private key block.
            (
                r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
                "[REDACTED_PRIVATE_KEY]",
            ),
            // Server-side encrypted ciphertext.
            (r"\benc:v1:[A-Za-z0-9+/=_-]{16,}\b", REDACTED),
            // JWT.
            (
                r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{10,}\b",
                REDACTED,
            ),
            // Common cloud / model vendor API keys.
            (
                r"\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,})\b",
                REDACTED,
            ),
            (r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b", REDACTED),
            (r"\bgithub_pat_[A-Za-z0-9_]{20,}\b", REDACTED),
            (r"\bglpat-[A-Za-z0-9_-]{16,}\b", REDACTED),
            (r"\bxox[baprs]-[A-Za-z0-9-]{16,}\b", REDACTED),
            (r"\bAKIA[0-9A-Z]{16}\b", REDACTED),
            (r"\bAIza[0-9A-Za-z_-]{30,}\b", REDACTED),
            // Authorization header / Bearer tokens.
            (
                r#"(?i)(\bAuthorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"'`]+"#,
                "$1[REDACTED]",
            ),
            (r"(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}", "$1[REDACTED]"),
            // Credentials embedded in URLs (postgres://user:pass@host).
            (
                r"(?i)\b([a-z][a-z0-9+.-]*://[^/\s:@]+:)([^/\s@]+)(@)",
                "$1[REDACTED]$3",
            ),
            // Common KEY / SECRET / TOKEN / PASSWORD assignments.
            (
                r#"(?i)(\b[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|SMTP_PASS|DB_PASS|SECRET|TOKEN)\s*[:=]\s*["']?)([^\s"'`,;]{8,})(["']?)"#,
                "$1[REDACTED]$3",
            ),
        ];
        raw.iter()
            .map(|(pattern, replacement)| {
                (
                    Regex::new(pattern).expect("valid redaction regex"),
                    *replacement,
                )
            })
            .collect()
    })
}

/// Redacts high-risk secrets/credentials from Runner tool outputs and final chat replies.
pub fn redact_secrets(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = input.to_string();
    for (re, replacement) in secret_patterns() {
        out = re.replace_all(&out, *replacement).into_owned();
    }
    out
}

/// Front-end-side pre-check kept in sync with the Rust sandbox denylist.
pub fn is_sensitive_rel_path(rel_path: &str) -> bool {
    is_sensitive_rel_str(rel_path)
}

// ---------------------------------------------------------------------------
// Attachment URL / SSRF guard
// ---------------------------------------------------------------------------

fn normalize_server_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// Resolves an attachment URL only when it points at the same origin as the configured GTeam
/// server; arbitrary external URLs are rejected to prevent SSRF and token leakage.
pub fn resolve_attachment_url(server_url: &str, attachment_url: &str) -> Option<String> {
    let base = normalize_server_url(server_url);
    let base_url = Url::parse(&base).ok()?;
    if !matches!(base_url.scheme(), "http" | "https") {
        return None;
    }
    let trimmed = attachment_url.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('/') {
        let target = Url::parse(&format!("{base}{trimmed}")).ok()?;
        if !matches!(target.scheme(), "http" | "https") || !same_origin(&base_url, &target) {
            return None;
        }
        if !target.username().is_empty() || target.password().is_some() {
            return None;
        }
        return Some(target.to_string());
    }
    let target = Url::parse(trimmed).ok()?;
    if !matches!(target.scheme(), "http" | "https") || !same_origin(&base_url, &target) {
        return None;
    }
    if !target.username().is_empty() || target.password().is_some() {
        return None;
    }
    Some(target.to_string())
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

// ---------------------------------------------------------------------------
// Read-only OpenAI tool definitions
// ---------------------------------------------------------------------------

pub fn readonly_tool_definitions() -> Value {
    json!([
        {
            "type": "function",
            "function": {
                "name": "list_files",
                "description": "列出当前项目本地仓库下的文件与子目录（只读，自动跳过 .git / node_modules 与敏感文件）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "subdir": { "type": "string", "description": "可选，仓库内相对子目录路径" },
                        "maxEntries": { "type": "integer", "description": "可选，最多返回条目数（默认 200，上限 500）" }
                    },
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "grep",
                "description": "在当前项目本地仓库的源码文本中按关键词（不区分大小写）检索匹配行（只读，自动跳过二进制与敏感文件）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "要搜索的关键词" },
                        "subdir": { "type": "string", "description": "可选，限定搜索的相对子目录" },
                        "maxMatches": { "type": "integer", "description": "可选，最多返回匹配条数（默认 50，上限 100）" }
                    },
                    "required": ["query"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "按行号范围只读查看当前项目本地仓库内的文本文件（严禁读取 .env / 密钥等敏感文件）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "仓库内相对文件路径" },
                        "startLine": { "type": "integer", "description": "起始行号（从 1 开始，默认 1）" },
                        "endLine": { "type": "integer", "description": "结束行号（默认读取 200 行，上限 400 行）" }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "git_log_diff",
                "description": "只读查看本地仓库的最近提交日志、状态或变更摘要（仅支持 log / status / diff / show）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "mode": { "type": "string", "enum": ["log", "status", "diff", "show"] },
                        "commit": { "type": "string", "description": "仅 mode=show 时可选，合法的 git commit 引用（默认 HEAD）" },
                        "limit": { "type": "integer", "description": "仅 mode=log 时可选，最近条数（默认 10，上限 30）" }
                    },
                    "required": ["mode"],
                    "additionalProperties": false
                }
            }
        }
    ])
}

const SYSTEM_PROMPT: &str = "你是 GTeam 项目群内成员专属的内置只读代码助手（builtin_readonly）。\n你只能使用提供的只读工具（list_files、grep、read_file、git_log_diff）查阅当前绑定的本地代码仓库来回答群内问题。\n严禁臆造不存在的文件、接口或行号；如果仓库里找不到依据，请直接说明未找到并指出需要人工确认的点。\n严禁输出任何密钥、Token、密码、私钥或 .env 内容。\n回复保持简洁、直接、结构清晰，使用中文回答。";

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

fn tool_error(message: &str) -> String {
    json!({ "error": redact_secrets(message) }).to_string()
}

/// Runs one read-only tool by name with JSON arguments, returning redacted JSON output.
pub fn execute_tool(repo_root: &str, name: &str, raw_args: &str) -> String {
    let args: Value = if raw_args.trim().is_empty() {
        Value::Object(Default::default())
    } else {
        match serde_json::from_str(raw_args) {
            Ok(value) => value,
            Err(_) => return tool_error("工具参数不是合法 JSON"),
        }
    };
    let str_arg = |key: &str| args.get(key).and_then(Value::as_str);
    let usize_arg = |key: &str| {
        args.get(key)
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok())
    };

    let result = match name {
        "list_files" => runner_list_files(repo_root, str_arg("subdir"), usize_arg("maxEntries"))
            .and_then(|res| serde_json::to_string(&res).map_err(|e| e.to_string())),
        "grep" => {
            let query = str_arg("query").unwrap_or("");
            if query.trim().is_empty() {
                return tool_error("缺少必填参数 query");
            }
            runner_grep(
                repo_root,
                query,
                str_arg("subdir"),
                usize_arg("maxMatches"),
            )
            .and_then(|res| serde_json::to_string(&res).map_err(|e| e.to_string()))
        }
        "read_file" => {
            let rel_path = str_arg("path").unwrap_or("");
            if rel_path.trim().is_empty() {
                return tool_error("缺少必填参数 path");
            }
            if is_sensitive_rel_path(rel_path) {
                return tool_error("敏感文件已由只读沙箱拦截，禁止读取");
            }
            runner_read_file(
                repo_root,
                rel_path,
                usize_arg("startLine"),
                usize_arg("endLine"),
            )
            .and_then(|res| serde_json::to_string(&res).map_err(|e| e.to_string()))
        }
        "git_log_diff" => {
            let mode = str_arg("mode").unwrap_or("");
            if !matches!(mode, "log" | "status" | "diff" | "show") {
                return tool_error("仅支持只读模式 log / status / diff / show");
            }
            runner_git_log_diff(repo_root, mode, str_arg("commit"), usize_arg("limit"))
                .and_then(|res| serde_json::to_string(&res).map_err(|e| e.to_string()))
        }
        _ => return tool_error(&format!("未允许的只读工具：{name}")),
    };

    match result {
        Ok(json) => redact_secrets(&json),
        Err(error) => tool_error(&error),
    }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskOutcome {
    Completed,
    Canceled,
    Failed,
    Skipped,
}

#[derive(Debug, Clone)]
pub struct RunnerConfig {
    pub server_url: String,
    pub token: String,
    pub max_rounds: u32,
    pub max_tool_turns: usize,
    pub task_timeout: Duration,
    pub max_image_bytes: usize,
}

impl RunnerConfig {
    pub fn new(server_url: impl Into<String>, token: impl Into<String>) -> Self {
        Self {
            server_url: normalize_server_url(&server_url.into()),
            token: token.into(),
            max_rounds: DEFAULT_MAX_ROUNDS,
            max_tool_turns: DEFAULT_MAX_TOOL_TURNS,
            task_timeout: DEFAULT_TASK_TIMEOUT,
            max_image_bytes: DEFAULT_MAX_IMAGE_BYTES,
        }
    }
}

/// Local task lifecycle/progress payload forwarded to the UI thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerProgress {
    pub task_id: String,
    pub project_id: String,
    pub round: u32,
    /// `"running"`, `"completed"`, `"failed"` or `"canceled"`.
    pub status: String,
    pub prompt_summary: String,
    pub step_label: Option<String>,
    pub tool_calls: Vec<String>,
    pub output_summary: Option<String>,
}

type ProgressListener = Arc<dyn Fn(RunnerProgress) + Send + Sync>;

fn summarize_progress_text(text: &str, max_chars: usize) -> String {
    let cleaned = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.chars().count() <= max_chars {
        cleaned
    } else {
        let truncated: String = cleaned.chars().take(max_chars).collect();
        format!("{truncated}…")
    }
}

fn payload_prompt_summary(payload: &RunnerTaskAssignedPayload) -> String {
    if let Some(message) = payload
        .messages
        .iter()
        .rev()
        .find(|message| !message.content.trim().is_empty())
    {
        return summarize_progress_text(&redact_secrets(&message.content), 40);
    }
    if let Some(summary) = payload
        .context_summary
        .as_deref()
        .filter(|summary| !summary.trim().is_empty())
    {
        return summarize_progress_text(&redact_secrets(summary), 40);
    }
    "处理群聊请求".to_string()
}

#[derive(Debug)]
enum TaskError {
    Canceled,
    Failed(String),
}

#[derive(Clone)]
pub struct AgentRunnerEngine {
    inner: Arc<Inner>,
}

struct Inner {
    config: RunnerConfig,
    client: reqwest::Client,
    repo_roots: Arc<RwLock<HashMap<String, String>>>,
    active: Mutex<HashMap<String, Arc<AtomicBool>>>,
    seen_idempotency: Mutex<HashSet<String>>,
    ws_tx: UnboundedSender<String>,
    progress: Mutex<Option<ProgressListener>>,
}

impl AgentRunnerEngine {
    pub fn new(
        config: RunnerConfig,
        repo_roots: Arc<RwLock<HashMap<String, String>>>,
        ws_tx: UnboundedSender<String>,
    ) -> Self {
        let client = reqwest::Client::builder()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            inner: Arc::new(Inner {
                config,
                client,
                repo_roots,
                active: Mutex::new(HashMap::new()),
                seen_idempotency: Mutex::new(HashSet::new()),
                ws_tx,
                progress: Mutex::new(None),
            }),
        }
    }

    /// Installs a listener that receives local task lifecycle/progress updates.
    pub fn set_progress_listener(
        &self,
        listener: impl Fn(RunnerProgress) + Send + Sync + 'static,
    ) {
        if let Ok(mut guard) = self.inner.progress.lock() {
            *guard = Some(Arc::new(listener));
        }
    }

    pub fn emit_progress(&self, progress: RunnerProgress) {
        let listener = self
            .inner
            .progress
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        if let Some(listener) = listener {
            listener(progress);
        }
    }

    pub fn set_repo_roots(&self, roots: HashMap<String, String>) {
        if let Ok(mut guard) = self.inner.repo_roots.write() {
            *guard = roots;
        }
    }

    /// Routes a server WebSocket event. Returns `true` when the event was handled by the runner.
    pub fn handle_ws_message(&self, event: &WsServerEvent) -> bool {
        match event.event_type.as_str() {
            WS_RUNNER_TASK_ASSIGNED => {
                let Ok(payload) = event.payload_as::<RunnerTaskAssignedPayload>() else {
                    return false;
                };
                if payload.task_id().is_empty()
                    || payload.project_id().is_empty()
                    || payload.seat_id().is_empty()
                {
                    return false;
                }
                let engine = self.clone();
                match tokio::runtime::Handle::try_current() {
                    Ok(handle) => {
                        handle.spawn(async move {
                            let _ = engine.execute_task(payload).await;
                        });
                        true
                    }
                    Err(_) => false,
                }
            }
            WS_RUNNER_CANCEL => {
                let Ok(payload) = event.payload_as::<RunnerCancelPayload>() else {
                    return false;
                };
                let task_id = payload.task_id();
                if task_id.is_empty() {
                    return false;
                }
                self.cancel_task(task_id, payload.reason.as_deref())
            }
            _ => false,
        }
    }

    #[allow(dead_code)]
    pub fn is_task_running(&self, task_id: &str) -> bool {
        self.inner
            .active
            .lock()
            .map(|active| active.contains_key(task_id))
            .unwrap_or(false)
    }

    #[allow(dead_code)]
    pub fn active_task_ids(&self) -> Vec<String> {
        self.inner
            .active
            .lock()
            .map(|active| active.keys().cloned().collect())
            .unwrap_or_default()
    }

    pub fn cancel_task(&self, task_id: &str, _reason: Option<&str>) -> bool {
        let Ok(active) = self.inner.active.lock() else {
            return false;
        };
        let Some(flag) = active.get(task_id) else {
            return false;
        };
        flag.store(true, Ordering::SeqCst);
        true
    }

    pub fn dispose(&self) {
        if let Ok(active) = self.inner.active.lock() {
            for flag in active.values() {
                flag.store(true, Ordering::SeqCst);
            }
        }
    }

    fn emit_status(&self, task_id: &str, status: &str, error: Option<&str>) {
        let message = runner_task_status_message(task_id, status, error);
        let _ = self.inner.ws_tx.send(message);
    }

    /// Executes an assigned runner task end to end.
    pub async fn execute_task(&self, payload: RunnerTaskAssignedPayload) -> TaskOutcome {
        let task_id = payload.task_id().to_string();
        let idempotency_key = payload.task.idempotency_key.trim().to_string();
        if task_id.is_empty() {
            return TaskOutcome::Failed;
        }

        // Idempotency dedupe: active task or an already-seen idempotency key.
        {
            let already_active = self
                .inner
                .active
                .lock()
                .map(|active| active.contains_key(&task_id))
                .unwrap_or(false);
            let already_seen = !idempotency_key.is_empty()
                && self
                    .inner
                    .seen_idempotency
                    .lock()
                    .map(|seen| seen.contains(&idempotency_key))
                    .unwrap_or(false);
            if already_active || already_seen {
                return TaskOutcome::Skipped;
            }
        }

        // Hard cap: never auto-chain beyond 3 rounds, even if a caller asks for more.
        let max_rounds = payload
            .max_rounds
            .unwrap_or(self.inner.config.max_rounds.max(1))
            .min(HARD_MAX_ROUNDS)
            .max(1);
        let project_id = payload.project_id().to_string();
        let round = payload.task.round;
        let prompt_summary = payload_prompt_summary(&payload);
        if payload.task.round > max_rounds {
            let message = format!("已达到自动接力轮次上限（{max_rounds} 轮），请人工拍板");
            self.emit_status(&task_id, "failed", Some(&message));
            self.emit_progress(RunnerProgress {
                task_id: task_id.clone(),
                project_id,
                round,
                status: "failed".into(),
                prompt_summary,
                step_label: Some("处理失败".into()),
                tool_calls: Vec::new(),
                output_summary: Some(message),
            });
            return TaskOutcome::Failed;
        }

        let cancel = Arc::new(AtomicBool::new(false));
        {
            if let Ok(mut active) = self.inner.active.lock() {
                active.insert(task_id.clone(), Arc::clone(&cancel));
            }
            if !idempotency_key.is_empty() {
                if let Ok(mut seen) = self.inner.seen_idempotency.lock() {
                    seen.insert(idempotency_key);
                }
            }
        }

        self.emit_progress(RunnerProgress {
            task_id: task_id.clone(),
            project_id: project_id.clone(),
            round,
            status: "running".into(),
            prompt_summary: prompt_summary.clone(),
            step_label: Some("准备中".into()),
            tool_calls: Vec::new(),
            output_summary: None,
        });

        let outcome = match tokio::time::timeout(
            self.inner.config.task_timeout,
            self.run_task(&payload, &task_id, &cancel),
        )
        .await
        {
            Ok(Ok(())) => TaskOutcome::Completed,
            Ok(Err(TaskError::Canceled)) => {
                self.emit_status(&task_id, "canceled", None);
                TaskOutcome::Canceled
            }
            Ok(Err(TaskError::Failed(message))) => {
                let message = redact_secrets(&message);
                self.emit_status(&task_id, "failed", Some(&message));
                TaskOutcome::Failed
            }
            Err(_) => {
                if cancel.load(Ordering::SeqCst) {
                    self.emit_status(&task_id, "canceled", None);
                    TaskOutcome::Canceled
                } else {
                    let message = format!(
                        "任务超时（{} 秒）",
                        self.inner.config.task_timeout.as_secs()
                    );
                    self.emit_status(&task_id, "failed", Some(&message));
                    TaskOutcome::Failed
                }
            }
        };

        match &outcome {
            TaskOutcome::Completed | TaskOutcome::Skipped => {}
            TaskOutcome::Canceled => self.emit_progress(RunnerProgress {
                task_id: task_id.clone(),
                project_id: project_id.clone(),
                round,
                status: "canceled".into(),
                prompt_summary: prompt_summary.clone(),
                step_label: Some("已取消".into()),
                tool_calls: Vec::new(),
                output_summary: None,
            }),
            TaskOutcome::Failed => self.emit_progress(RunnerProgress {
                task_id: task_id.clone(),
                project_id: project_id.clone(),
                round,
                status: "failed".into(),
                prompt_summary: prompt_summary.clone(),
                step_label: Some("处理失败".into()),
                tool_calls: Vec::new(),
                output_summary: Some("AI 助手处理任务失败".into()),
            }),
        }

        if let Ok(mut active) = self.inner.active.lock() {
            active.remove(&task_id);
        }
        outcome
    }

    async fn run_task(
        &self,
        payload: &RunnerTaskAssignedPayload,
        task_id: &str,
        cancel: &Arc<AtomicBool>,
    ) -> Result<(), TaskError> {
        self.emit_status(task_id, "running", None);

        let repo_root = self
            .inner
            .repo_roots
            .read()
            .ok()
            .and_then(|roots| roots.get(payload.project_id()).cloned())
            .unwrap_or_default();
        if cancel.load(Ordering::SeqCst) {
            return Err(TaskError::Canceled);
        }
        if repo_root.trim().is_empty() {
            return Err(TaskError::Failed(
                "当前项目尚未绑定本地代码仓库目录，内置只读 AI 助手无法查阅代码".into(),
            ));
        }

        let mut messages = self.build_initial_messages(payload, cancel).await?;
        if cancel.load(Ordering::SeqCst) {
            return Err(TaskError::Canceled);
        }

        let max_tool_turns = self.inner.config.max_tool_turns;
        let ai_url = format!(
            "{}/api/ai/chat/completions",
            normalize_server_url(&self.inner.config.server_url)
        );
        let mut final_reply = String::new();
        let mut tool_labels: Vec<String> = Vec::new();
        let project_id = payload.project_id().to_string();
        let round = payload.task.round;
        let prompt_summary = payload_prompt_summary(payload);

        for turn in 0..=max_tool_turns {
            if cancel.load(Ordering::SeqCst) {
                return Err(TaskError::Canceled);
            }
            let allow_tools = turn < max_tool_turns;
            let mut body = json!({ "messages": messages });
            if allow_tools {
                body["tools"] = readonly_tool_definitions();
                body["tool_choice"] = json!("auto");
            }

            let started = std::time::Instant::now();
            let response = self
                .send_json(reqwest::Method::POST, &ai_url, Some(&body), cancel)
                .await?;
            let status = response.status();
            if !status.is_success() {
                let text = self.response_text(response, cancel).await.unwrap_or_default();
                let snippet: String = text.chars().take(200).collect();
                return Err(TaskError::Failed(format!(
                    "AI 代理请求失败（HTTP {}）：{}",
                    status.as_u16(),
                    redact_secrets(&snippet)
                )));
            }
            let data: Value = self.response_json(response, cancel).await?;
            let _ = started;
            let choice_msg = data
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|choices| choices.first())
                .and_then(|choice| choice.get("message"))
                .cloned()
                .ok_or_else(|| TaskError::Failed("AI 代理返回内容为空".into()))?;

            let content = choice_msg
                .get("content")
                .and_then(Value::as_str)
                .map(str::to_string);
            let tool_calls = choice_msg
                .get("tool_calls")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();

            if allow_tools && !tool_calls.is_empty() {
                messages.push(json!({
                    "role": "assistant",
                    "content": content,
                    "tool_calls": tool_calls,
                }));
                for call in &tool_calls {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(TaskError::Canceled);
                    }
                    let function = call.get("function").cloned().unwrap_or(Value::Null);
                    let name = function.get("name").and_then(Value::as_str).unwrap_or("");
                    let args = function
                        .get("arguments")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let call_id = call.get("id").and_then(Value::as_str).unwrap_or("");
                    let output = execute_tool(&repo_root, name, args);
                    let tool_label = if name.trim().is_empty() {
                        "工具调用".to_string()
                    } else {
                        name.trim().to_string()
                    };
                    if !tool_labels.iter().any(|label| label == &tool_label) {
                        tool_labels.push(tool_label.clone());
                        if tool_labels.len() > 8 {
                            tool_labels.remove(0);
                        }
                    }
                    let output_summary =
                        Some(summarize_progress_text(&redact_secrets(&output), 80));
                    self.emit_progress(RunnerProgress {
                        task_id: task_id.to_string(),
                        project_id: project_id.clone(),
                        round,
                        status: "running".into(),
                        prompt_summary: prompt_summary.clone(),
                        step_label: Some(format!("调用工具：{tool_label}")),
                        tool_calls: tool_labels.clone(),
                        output_summary,
                    });
                    messages.push(json!({
                        "role": "tool",
                        "tool_call_id": call_id,
                        "content": output,
                    }));
                }
                continue;
            }

            final_reply = content.unwrap_or_default().trim().to_string();
            break;
        }

        if cancel.load(Ordering::SeqCst) {
            return Err(TaskError::Canceled);
        }
        if final_reply.is_empty() {
            return Err(TaskError::Failed("AI 未生成有效回复内容".into()));
        }

        let safe_reply = redact_secrets(&final_reply);
        let post_url = format!(
            "{}/api/projects/{}/chat/messages",
            normalize_server_url(&self.inner.config.server_url),
            percent_encode_segment(payload.project_id())
        );
        let mut post_body = json!({
            "content": safe_reply,
            "messageKind": "chat",
            "asAgentSeatId": payload.seat_id(),
            "runnerTaskId": task_id,
        });
        if let Some(reply_to) = payload.reply_to_message_id() {
            post_body["replyToMessageId"] = json!(reply_to);
        }
        let response = self
            .send_json(reqwest::Method::POST, &post_url, Some(&post_body), cancel)
            .await?;
        let status = response.status();
        if !status.is_success() {
            let text = self.response_text(response, cancel).await.unwrap_or_default();
            let snippet: String = text.chars().take(200).collect();
            return Err(TaskError::Failed(format!(
                "AI 助手回复入群失败（HTTP {}）：{}",
                status.as_u16(),
                redact_secrets(&snippet)
            )));
        }
        self.emit_progress(RunnerProgress {
            task_id: task_id.to_string(),
            project_id: project_id.clone(),
            round,
            status: "completed".into(),
            prompt_summary: prompt_summary.clone(),
            step_label: Some("已完成".into()),
            tool_calls: tool_labels,
            output_summary: Some(summarize_progress_text(&safe_reply, 120)),
        });
        Ok(())
    }

    async fn build_initial_messages(
        &self,
        payload: &RunnerTaskAssignedPayload,
        cancel: &Arc<AtomicBool>,
    ) -> Result<Vec<Value>, TaskError> {
        let mut header_lines = Vec::new();
        if let Some(summary) = payload.context_summary.as_deref() {
            let trimmed = summary.trim();
            if !trimmed.is_empty() {
                header_lines.push(format!("【项目上下文摘要】\n{}", redact_secrets(trimmed)));
            }
        }
        header_lines.push("【项目群最近对话】".to_string());
        for msg in &payload.messages {
            let tag = if msg.sender_type == "agent" {
                "Agent"
            } else {
                "成员"
            };
            header_lines.push(format!(
                "[{}] {}: {}",
                tag,
                msg.sender_name,
                redact_secrets(&msg.content)
            ));
        }
        let header = header_lines.join("\n");
        let mut parts: Vec<Value> = vec![json!({ "type": "text", "text": header })];

        let mut image_count = 0usize;
        'outer: for msg in &payload.messages {
            for attachment in &msg.attachments {
                if image_count >= MAX_IMAGES_PER_TASK {
                    break 'outer;
                }
                if cancel.load(Ordering::SeqCst) {
                    return Err(TaskError::Canceled);
                }
                if let Some(data_url) = self
                    .fetch_image_as_data_url(attachment, cancel)
                    .await?
                {
                    parts.push(json!({
                        "type": "image_url",
                        "image_url": { "url": data_url }
                    }));
                    image_count += 1;
                }
            }
        }

        let user_content = if image_count > 0 {
            Value::Array(parts)
        } else {
            Value::String(header)
        };
        Ok(vec![
            json!({ "role": "system", "content": SYSTEM_PROMPT }),
            json!({ "role": "user", "content": user_content }),
        ])
    }

    async fn fetch_image_as_data_url(
        &self,
        attachment: &ChatAttachment,
        cancel: &Arc<AtomicBool>,
    ) -> Result<Option<String>, TaskError> {
        let mime = attachment
            .mime_type
            .to_lowercase()
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        if !ALLOWED_IMAGE_MIMES.contains(&mime.as_str()) {
            return Ok(None);
        }
        let Some(full_url) = resolve_attachment_url(&self.inner.config.server_url, &attachment.url)
        else {
            return Ok(None);
        };
        let request = self
            .inner
            .client
            .get(&full_url)
            .header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {}", self.inner.config.token),
            );
        let response = match cancellable(cancel, request.send()).await? {
            Ok(response) => response,
            Err(_) => return Ok(None),
        };
        if !response.status().is_success() {
            return Ok(None);
        }
        let bytes = match cancellable(cancel, response.bytes()).await? {
            Ok(bytes) => bytes,
            Err(_) => return Ok(None),
        };
        if bytes.is_empty() || bytes.len() > self.inner.config.max_image_bytes {
            return Ok(None);
        }
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(Some(format!("data:{mime};base64,{encoded}")))
    }

    async fn send_json(
        &self,
        method: reqwest::Method,
        url: &str,
        body: Option<&Value>,
        cancel: &Arc<AtomicBool>,
    ) -> Result<reqwest::Response, TaskError> {
        let mut request = self
            .inner
            .client
            .request(method, url)
            .header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {}", self.inner.config.token),
            );
        if let Some(body) = body {
            request = request.json(body);
        }
        match cancellable(cancel, request.send()).await? {
            Ok(response) => Ok(response),
            Err(error) => Err(TaskError::Failed(format!("请求失败：{error}"))),
        }
    }

    async fn response_text(
        &self,
        response: reqwest::Response,
        cancel: &Arc<AtomicBool>,
    ) -> Result<String, TaskError> {
        match cancellable(cancel, response.text()).await? {
            Ok(text) => Ok(text),
            Err(_) => Ok(String::new()),
        }
    }

    async fn response_json(
        &self,
        response: reqwest::Response,
        cancel: &Arc<AtomicBool>,
    ) -> Result<Value, TaskError> {
        match cancellable(cancel, response.json::<Value>()).await? {
            Ok(value) => Ok(value),
            Err(error) => Err(TaskError::Failed(format!(
                "AI 代理返回内容解析失败：{error}"
            ))),
        }
    }
}

/// Waits until `flag` becomes true, polling at a short interval.
pub async fn wait_for_cancel(flag: Arc<AtomicBool>) {
    while !flag.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn cancellable<F: Future>(
    flag: &Arc<AtomicBool>,
    fut: F,
) -> Result<F::Output, TaskError> {
    if flag.load(Ordering::SeqCst) {
        return Err(TaskError::Canceled);
    }
    let watcher = wait_for_cancel(Arc::clone(flag));
    tokio::select! {
        out = fut => Ok(out),
        _ = watcher => Err(TaskError::Canceled),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::RunnerTask;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn redact_secrets_covers_common_credentials() {
        let openai = "key=sk-proj-abcdefghijklmnopqrstuvwxyz123456";
        assert!(!redact_secrets(openai).contains("sk-proj-"));
        assert!(redact_secrets(openai).contains(REDACTED));

        let bearer = "Authorization: Bearer abcdefghijklmnopqrstuvwxyz";
        let out = redact_secrets(bearer);
        assert!(out.contains("Bearer [REDACTED]"));
        assert!(!out.contains("abcdefghijklmnopqrstuvwxyz"));

        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
        assert_eq!(redact_secrets(jwt), REDACTED);

        let pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
        let out = redact_secrets(pem);
        assert!(out.contains("[REDACTED_PRIVATE_KEY]"));
        assert!(!out.contains("MIIEowIBAAKCAQEA"));

        let gh = "ghp_1234567890abcdefghijKLMNOP";
        assert_eq!(redact_secrets(gh), REDACTED);

        let slack = "xoxb-1234567890-abcdefghijk";
        assert_eq!(redact_secrets(slack), REDACTED);

        let env = "API_KEY=supersecretvalue123";
        assert_eq!(redact_secrets(env), "API_KEY=[REDACTED]");

        let db = "postgres://user:topsecret@db.example.com/app";
        assert_eq!(redact_secrets(db), "postgres://user:[REDACTED]@db.example.com/app");

        let enc = "enc:v1:ABCDEFGHIJKLMNOPQRSTUV";
        assert_eq!(redact_secrets(enc), REDACTED);

        // Harmless text and example templates are left intact.
        let plain = "PORT=3000 is the local dev port for this service.";
        assert_eq!(redact_secrets(plain), plain);
    }

    #[test]
    fn attachment_url_guard_rejects_external_origins() {
        let server = "https://gteam.example.com/";
        assert_eq!(
            resolve_attachment_url(server, "/api/projects/p/chat/attachments/a").as_deref(),
            Some("https://gteam.example.com/api/projects/p/chat/attachments/a")
        );
        assert_eq!(
            resolve_attachment_url(
                server,
                "https://gteam.example.com/api/projects/p/chat/attachments/a"
            )
            .as_deref(),
            Some("https://gteam.example.com/api/projects/p/chat/attachments/a")
        );
        assert!(resolve_attachment_url(server, "https://evil.example/x.png").is_none());
        assert!(resolve_attachment_url(server, "http://gteam.example.com/x.png").is_none());
        assert!(resolve_attachment_url(server, "file:///etc/passwd").is_none());
        assert!(resolve_attachment_url(server, "").is_none());
        assert!(resolve_attachment_url(server, "https://user:pass@gteam.example.com/x").is_none());
        assert!(resolve_attachment_url(
            "http://localhost:3000",
            "http://localhost:3000/api/x"
        )
        .is_some());
        assert!(resolve_attachment_url(
            "http://localhost:3000",
            "http://localhost:4000/api/x"
        )
        .is_none());
    }

    fn temp_repo() -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gteam-cpui-engine-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/lib.rs"), "pub fn greet() { println!(\"hello\"); }\n").unwrap();
        fs::write(dir.join(".env"), "API_KEY=supersecretvalue123\n").unwrap();
        dir
    }

    #[test]
    fn execute_tool_reads_sandbox_and_blocks_sensitive_paths() {
        let dir = temp_repo();
        let root = dir.to_str().unwrap();

        let listed: Value =
            serde_json::from_str(&execute_tool(root, "list_files", "{}")).unwrap();
        let entries = listed["entries"].as_array().unwrap();
        assert!(entries.iter().any(|v| v == "src/lib.rs"));
        assert!(!entries.iter().any(|v| v == ".env"));

        let read: Value = serde_json::from_str(&execute_tool(
            root,
            "read_file",
            r#"{"path":"src/lib.rs"}"#,
        ))
        .unwrap();
        assert!(read["content"].as_str().unwrap().contains("greet"));

        let blocked = execute_tool(root, "read_file", r#"{"path":".env"}"#);
        assert!(blocked.contains("敏感文件"));
        assert!(!blocked.contains("supersecretvalue123"));

        let grep: Value =
            serde_json::from_str(&execute_tool(root, "grep", r#"{"query":"greet"}"#)).unwrap();
        assert_eq!(grep["matches"].as_array().unwrap().len(), 1);

        let bad_mode = execute_tool(root, "git_log_diff", r#"{"mode":"push"}"#);
        assert!(bad_mode.contains("error"));
        let bad_tool = execute_tool(root, "delete_repo", "{}");
        assert!(bad_tool.contains("未允许"));
        let bad_args = execute_tool(root, "grep", "not-json");
        assert!(bad_args.contains("合法 JSON"));

        let _ = fs::remove_dir_all(&dir);
    }

    fn test_engine(
        repo_roots: HashMap<String, String>,
    ) -> (
        AgentRunnerEngine,
        tokio::sync::mpsc::UnboundedReceiver<String>,
    ) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let engine = AgentRunnerEngine::new(
            RunnerConfig::new("http://127.0.0.1:9", "test-token"),
            Arc::new(RwLock::new(repo_roots)),
            tx,
        );
        (engine, rx)
    }

    fn task_payload(task_id: &str, round: u32, idempotency_key: &str) -> RunnerTaskAssignedPayload {
        RunnerTaskAssignedPayload {
            task: RunnerTask {
                id: task_id.to_string(),
                idempotency_key: idempotency_key.to_string(),
                project_id: "project-1".to_string(),
                team_id: "team-1".to_string(),
                seat_id: "seat-1".to_string(),
                owner_user_id: "user-1".to_string(),
                trigger_message_id: "msg-1".to_string(),
                round,
                status: "dispatched".to_string(),
                ..RunnerTask::default()
            },
            ..RunnerTaskAssignedPayload::default()
        }
    }

    #[tokio::test]
    async fn round_hard_cap_allows_round_three_and_rejects_round_four() {
        let (engine, mut rx) = test_engine(HashMap::new());

        // Round 3 is within max_rounds (3) and must proceed past the round guard into `running`.
        let payload_r3 = task_payload("task-round-3", 3, "idem-round-3");
        let _ = engine.execute_task(payload_r3).await;
        let first_r3: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
        assert_eq!(first_r3["taskId"], "task-round-3");
        assert_eq!(first_r3["status"], "running");
        let _ = rx.recv().await; // missing-repo failure

        // Round 4 exceeds HARD_MAX_ROUNDS (3) even if a caller passes a larger max_rounds.
        let mut payload_r4 = task_payload("task-round-4", 4, "idem-round-4");
        payload_r4.max_rounds = Some(10);
        let outcome = engine.execute_task(payload_r4).await;
        assert_eq!(outcome, TaskOutcome::Failed);

        let message = rx.recv().await.unwrap();
        let value: Value = serde_json::from_str(&message).unwrap();
        assert_eq!(value["type"], "runner:task_status");
        assert_eq!(value["taskId"], "task-round-4");
        assert_eq!(value["status"], "failed");
        assert!(value["error"].as_str().unwrap().contains("轮次上限"));
        assert!(!engine.is_task_running("task-round-4"));
    }

    #[tokio::test]
    async fn idempotency_dedupe_and_missing_repo_failure() {
        let (engine, mut rx) = test_engine(HashMap::new());
        let payload = task_payload("task-a", 1, "idem-a");
        let outcome = engine.execute_task(payload.clone()).await;
        assert_eq!(outcome, TaskOutcome::Failed);

        // running + failed status messages.
        let first: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
        assert_eq!(first["status"], "running");
        let second: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
        assert_eq!(second["status"], "failed");
        assert!(second["error"].as_str().unwrap().contains("尚未绑定本地代码仓库"));

        // Same idempotency key is skipped, and emits no status.
        let outcome = engine.execute_task(payload).await;
        assert_eq!(outcome, TaskOutcome::Skipped);
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn cancellation_flag_interrupts_waiting_future() {
        let flag = Arc::new(AtomicBool::new(false));
        let setter = Arc::clone(&flag);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            setter.store(true, Ordering::SeqCst);
        });
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            cancellable(&flag, std::future::pending::<()>()),
        )
        .await
        .expect("cancellation should resolve promptly");
        assert!(matches!(result, Err(TaskError::Canceled)));
    }

    #[test]
    fn cancel_task_unknown_returns_false() {
        let (engine, _rx) = test_engine(HashMap::new());
        assert!(!engine.cancel_task("missing", None));
        assert!(engine.active_task_ids().is_empty());
    }

    #[test]
    fn tool_definitions_expose_only_readonly_tools() {
        let defs = readonly_tool_definitions();
        let names: Vec<&str> = defs
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["function"]["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["list_files", "grep", "read_file", "git_log_diff"]);
    }
}
