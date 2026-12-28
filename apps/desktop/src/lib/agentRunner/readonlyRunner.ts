import { invoke } from '@tauri-apps/api/core';
import { isSensitiveRelPath, redactSecrets } from './redaction';
import type {
  RunnerAttachmentRef,
  RunnerCancelPayload,
  RunnerGitResult,
  RunnerGrepResult,
  RunnerListFilesResult,
  RunnerReadFileResult,
  RunnerRuntimeConfig,
  RunnerTaskAssignedPayload,
  RunnerToolExecutor,
} from './types';

const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_MAX_TOOL_TURNS = 6;
const DEFAULT_TASK_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES_PER_TASK = 3;
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export const READONLY_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: '列出当前项目本地仓库下的文件与子目录（只读，自动跳过 .git / node_modules 与敏感文件）。',
      parameters: {
        type: 'object',
        properties: {
          subdir: { type: 'string', description: '可选，仓库内相对子目录路径' },
          maxEntries: { type: 'integer', description: '可选，最多返回条目数（默认 200，上限 500）' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: '在当前项目本地仓库的源码文本中按关键词（不区分大小写）检索匹配行（只读，自动跳过二进制与敏感文件）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要搜索的关键词' },
          subdir: { type: 'string', description: '可选，限定搜索的相对子目录' },
          maxMatches: { type: 'integer', description: '可选，最多返回匹配条数（默认 50，上限 100）' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '按行号范围只读查看当前项目本地仓库内的文本文件（严禁读取 .env / 密钥等敏感文件）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '仓库内相对文件路径' },
          startLine: { type: 'integer', description: '起始行号（从 1 开始，默认 1）' },
          endLine: { type: 'integer', description: '结束行号（默认读取 200 行，上限 400 行）' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_log_diff',
      description: '只读查看本地仓库的最近提交日志、状态或变更摘要（仅支持 log / status / diff / show）。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['log', 'status', 'diff', 'show'] },
          commit: { type: 'string', description: '仅 mode=show 时可选，合法的 git commit 引用（默认 HEAD）' },
          limit: { type: 'integer', description: '仅 mode=log 时可选，最近条数（默认 10，上限 30）' },
        },
        required: ['mode'],
        additionalProperties: false,
      },
    },
  },
] as const;

export function createTauriToolExecutor(): RunnerToolExecutor {
  return {
    listFiles(repoRoot, subdir, maxEntries) {
      return invoke<RunnerListFilesResult>('runner_list_files', {
        repoRoot,
        subdir: subdir ?? null,
        maxEntries: maxEntries ?? null,
      });
    },
    readFile(repoRoot, relPath, startLine, endLine) {
      return invoke<RunnerReadFileResult>('runner_read_file', {
        repoRoot,
        relPath,
        startLine: startLine ?? null,
        endLine: endLine ?? null,
      });
    },
    grep(repoRoot, query, subdir, maxMatches) {
      return invoke<RunnerGrepResult>('runner_grep', {
        repoRoot,
        query,
        subdir: subdir ?? null,
        maxMatches: maxMatches ?? null,
      });
    },
    gitLogDiff(repoRoot, mode, commit, limit) {
      return invoke<RunnerGitResult>('runner_git_log_diff', {
        repoRoot,
        mode,
        commit: commit ?? null,
        limit: limit ?? null,
      });
    },
  };
}

function normalizeServerUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function resolveAttachmentUrl(serverUrl: string, attachmentUrl: string): string | null {
  const base = normalizeServerUrl(serverUrl);
  const trimmed = attachmentUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) {
    return `${base}${trimmed}`;
  }
  // 仅允许同源 GTeam 服务端附件地址，绝不拉取任意外部 URL（防 SSRF/凭据泄露）
  try {
    const baseParsed = new URL(base);
    const targetParsed = new URL(trimmed);
    if (baseParsed.origin !== targetParsed.origin) return null;
    return targetParsed.toString();
  } catch {
    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function fetchImageAsDataUrl(
  attachment: RunnerAttachmentRef,
  config: RunnerRuntimeConfig,
  signal: AbortSignal,
): Promise<string | null> {
  const mime = (attachment.mimeType || '').toLowerCase().split(';')[0].trim();
  if (!ALLOWED_IMAGE_MIMES.has(mime)) return null;
  const fullUrl = resolveAttachmentUrl(config.serverUrl, attachment.url);
  if (!fullUrl) return null;

  const fetchImpl = config.fetchImpl ?? fetch;
  const res = await fetchImpl(fullUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${config.token}` },
    signal,
  });
  if (!res.ok) return null;
  const buf = new Uint8Array(await res.arrayBuffer());
  const maxBytes = config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) return null;
  return `data:${mime};base64,${bytesToBase64(buf)}`;
}

type OpenAIMessage =
  | { role: 'system'; content: string }
  | {
      role: 'user';
      content:
        | string
        | Array<
            | { type: 'text'; text: string }
            | { type: 'image_url'; image_url: { url: string } }
          >;
    }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }>;
    }
  | { role: 'tool'; tool_call_id: string; content: string };

interface OpenAIChatCompletionResponse {
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }>;
    };
  }>;
}

const SYSTEM_PROMPT = [
  '你是 GTeam 项目群内成员专属的内置只读代码助手（builtin_readonly）。',
  '你只能使用提供的只读工具（list_files、grep、read_file、git_log_diff）查阅当前绑定的本地代码仓库来回答群内问题。',
  '严禁臆造不存在的文件、接口或行号；如果仓库里找不到依据，请直接说明未找到并指出需要人工确认的点。',
  '严禁输出任何密钥、Token、密码、私钥或 .env 内容。',
  '回复保持简洁、直接、结构清晰，使用中文回答。',
].join('\n');

async function buildInitialMessages(
  task: RunnerTaskAssignedPayload,
  config: RunnerRuntimeConfig,
  signal: AbortSignal,
): Promise<OpenAIMessage[]> {
  const parts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
  const headerLines: string[] = [];
  if (task.contextSummary?.trim()) {
    headerLines.push(`【项目上下文摘要】\n${redactSecrets(task.contextSummary.trim())}`);
  }
  headerLines.push('【项目群最近对话】');

  let imageCount = 0;
  for (const msg of task.messages) {
    const tag = msg.senderType === 'agent' ? 'Agent' : '成员';
    headerLines.push(`[${tag}] ${msg.senderName}: ${redactSecrets(msg.content || '')}`);
  }
  parts.push({ type: 'text', text: headerLines.join('\n') });

  // 按需拉取同源鉴权图片附件并转为 base64 data URL 喂给多模态模型
  for (const msg of task.messages) {
    for (const att of msg.attachments ?? []) {
      if (imageCount >= MAX_IMAGES_PER_TASK) break;
      if (signal.aborted) break;
      const dataUrl = await fetchImageAsDataUrl(att, config, signal).catch(() => null);
      if (dataUrl) {
        parts.push({ type: 'image_url', image_url: { url: dataUrl } });
        imageCount += 1;
      }
    }
    if (imageCount >= MAX_IMAGES_PER_TASK) break;
  }

  return [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: imageCount > 0 ? parts : parts[0].type === 'text' ? parts[0].text : '',
    },
  ];
}

async function runSingleToolCall(
  name: string,
  rawArgs: string,
  repoRoot: string,
  executor: RunnerToolExecutor,
): Promise<string> {
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    return JSON.stringify({ error: '工具参数不是合法 JSON' });
  }

  try {
    switch (name) {
      case 'list_files': {
        const subdir = typeof args.subdir === 'string' ? args.subdir : undefined;
        const maxEntries = typeof args.maxEntries === 'number' ? args.maxEntries : undefined;
        const res = await executor.listFiles(repoRoot, subdir, maxEntries);
        return redactSecrets(JSON.stringify(res));
      }
      case 'grep': {
        const query = typeof args.query === 'string' ? args.query : '';
        if (!query.trim()) return JSON.stringify({ error: '缺少必填参数 query' });
        const subdir = typeof args.subdir === 'string' ? args.subdir : undefined;
        const maxMatches = typeof args.maxMatches === 'number' ? args.maxMatches : undefined;
        const res = await executor.grep(repoRoot, query, subdir, maxMatches);
        return redactSecrets(JSON.stringify(res));
      }
      case 'read_file': {
        const relPath = typeof args.path === 'string' ? args.path : '';
        if (!relPath.trim()) return JSON.stringify({ error: '缺少必填参数 path' });
        if (isSensitiveRelPath(relPath)) {
          return JSON.stringify({ error: '敏感文件已由只读沙箱拦截，禁止读取' });
        }
        const startLine = typeof args.startLine === 'number' ? args.startLine : undefined;
        const endLine = typeof args.endLine === 'number' ? args.endLine : undefined;
        const res = await executor.readFile(repoRoot, relPath, startLine, endLine);
        return redactSecrets(JSON.stringify(res));
      }
      case 'git_log_diff': {
        const mode = typeof args.mode === 'string' ? args.mode : '';
        if (mode !== 'log' && mode !== 'status' && mode !== 'diff' && mode !== 'show') {
          return JSON.stringify({ error: '仅支持只读模式 log / status / diff / show' });
        }
        const commit = typeof args.commit === 'string' ? args.commit : undefined;
        const limit = typeof args.limit === 'number' ? args.limit : undefined;
        const res = await executor.gitLogDiff(repoRoot, mode, commit, limit);
        return redactSecrets(JSON.stringify(res));
      }
      default:
        return JSON.stringify({ error: `未允许的只读工具：${name}` });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return JSON.stringify({ error: redactSecrets(msg) });
  }
}

export class AgentRunnerManager {
  private readonly config: RunnerRuntimeConfig;
  private readonly toolExecutor: RunnerToolExecutor;
  private readonly activeTasks = new Map<string, AbortController>();
  private readonly seenIdempotencyKeys = new Set<string>();

  constructor(config: RunnerRuntimeConfig) {
    this.config = config;
    this.toolExecutor = config.toolExecutor ?? createTauriToolExecutor();
  }

  /** WS 认证成功后发送 runner:hello 声明在线并触发服务端补派离线队列。 */
  sendHello(projectIds: string[]): void {
    const unique = Array.from(new Set(projectIds.map((id) => id.trim()).filter(Boolean)));
    this.config.sendWs({
      type: 'runner:hello',
      projectIds: unique,
      runnerMode: 'builtin_readonly',
    });
  }

  /** 统一入口：路由服务端推送的 runner:task_assigned 与 runner:cancel 事件。 */
  handleWsMessage(event: { type?: string; payload?: unknown } & Record<string, unknown>): boolean {
    const type = event.type;
    if (type === 'runner:task_assigned') {
      const raw = (event.payload ?? event) as RunnerTaskAssignedPayload & { id?: string };
      const taskId = raw?.taskId || raw?.id;
      if (taskId && raw?.projectId && raw?.seatId) {
        void this.executeTask({ ...raw, taskId });
        return true;
      }
      return false;
    }
    if (type === 'runner:cancel') {
      const raw = (event.payload ?? event) as RunnerCancelPayload & { id?: string };
      const taskId = raw?.taskId || raw?.id;
      if (taskId) {
        this.cancelTask(taskId, raw.reason);
        return true;
      }
      return false;
    }
    return false;
  }

  isTaskRunning(taskId: string): boolean {
    return this.activeTasks.has(taskId);
  }

  getActiveTaskIds(): string[] {
    return Array.from(this.activeTasks.keys());
  }

  cancelTask(taskId: string, reason?: string): boolean {
    const controller = this.activeTasks.get(taskId);
    if (!controller) return false;
    controller.abort(reason || 'canceled');
    return true;
  }

  dispose(): void {
    for (const controller of this.activeTasks.values()) {
      controller.abort('disposed');
    }
    this.activeTasks.clear();
  }

  async executeTask(task: RunnerTaskAssignedPayload): Promise<'completed' | 'canceled' | 'failed' | 'skipped'> {
    // 幂等防重复跑
    if (this.activeTasks.has(task.taskId) || (task.idempotencyKey && this.seenIdempotencyKeys.has(task.idempotencyKey))) {
      return 'skipped';
    }

    const maxRounds = task.maxRounds ?? DEFAULT_MAX_ROUNDS;
    if (typeof task.round === 'number' && task.round > maxRounds) {
      this.config.sendWs({
        type: 'runner:task_status',
        taskId: task.taskId,
        status: 'failed',
        error: `已达到自动接力轮次上限（${maxRounds} 轮），请人工拍板`,
      });
      return 'failed';
    }

    const controller = new AbortController();
    this.activeTasks.set(task.taskId, controller);
    if (task.idempotencyKey) this.seenIdempotencyKeys.add(task.idempotencyKey);

    const timeoutMs = this.config.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
    const timeoutId = setTimeout(() => controller.abort('timeout'), timeoutMs);

    try {
      this.config.sendWs({
        type: 'runner:task_status',
        taskId: task.taskId,
        status: 'running',
      });

      const repoRoot = await this.config.resolveProjectRepoRoot(task.projectId);
      if (controller.signal.aborted) {
        return this.reportCanceled(task.taskId);
      }
      if (!repoRoot || !repoRoot.trim()) {
        throw new Error('当前项目尚未绑定本地代码仓库目录，内置只读 Runner 无法查阅代码');
      }

      const messages = await buildInitialMessages(task, this.config, controller.signal);
      if (controller.signal.aborted) {
        return this.reportCanceled(task.taskId);
      }

      const maxToolTurns = this.config.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS;
      const fetchImpl = this.config.fetchImpl ?? fetch;
      const aiUrl = `${normalizeServerUrl(this.config.serverUrl)}/api/ai/chat/completions`;

      let finalReply = '';
      for (let turn = 0; turn <= maxToolTurns; turn += 1) {
        if (controller.signal.aborted) {
          return this.reportCanceled(task.taskId);
        }

        const allowTools = turn < maxToolTurns;
        const body: Record<string, unknown> = {
          messages,
          ...(allowTools
            ? {
                tools: READONLY_TOOL_DEFINITIONS,
                tool_choice: 'auto',
              }
            : {}),
        };

        const res = await fetchImpl(aiUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.token}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`AI 代理请求失败（HTTP ${res.status}）：${redactSecrets(text.slice(0, 200))}`);
        }

        const data = (await res.json()) as OpenAIChatCompletionResponse;
        const choiceMsg = data.choices?.[0]?.message;
        if (!choiceMsg) {
          throw new Error('AI 代理返回内容为空');
        }

        const toolCalls = choiceMsg.tool_calls ?? [];
        if (allowTools && toolCalls.length > 0) {
          messages.push({
            role: 'assistant',
            content: choiceMsg.content ?? null,
            tool_calls: toolCalls,
          });
          for (const tc of toolCalls) {
            if (controller.signal.aborted) {
              return this.reportCanceled(task.taskId);
            }
            const toolOutput = await runSingleToolCall(
              tc.function.name,
              tc.function.arguments,
              repoRoot,
              this.toolExecutor,
            );
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: toolOutput,
            });
          }
          continue;
        }

        finalReply = (choiceMsg.content ?? '').trim();
        break;
      }

      if (controller.signal.aborted) {
        return this.reportCanceled(task.taskId);
      }

      if (!finalReply) {
        throw new Error('AI 未生成有效回复内容');
      }

      // 入群前做最终密钥/凭据脱敏
      const safeReply = redactSecrets(finalReply);
      const postUrl = `${normalizeServerUrl(this.config.serverUrl)}/api/projects/${encodeURIComponent(task.projectId)}/chat/messages`;
      const postRes = await fetchImpl(postUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.token}`,
        },
        body: JSON.stringify({
          content: safeReply,
          replyToMessageId: task.replyToMessageId ?? task.triggerMessageId,
          messageKind: 'chat',
          asAgentSeatId: task.seatId,
          runnerTaskId: task.taskId,
        }),
        signal: controller.signal,
      });

      if (!postRes.ok) {
        const errText = await postRes.text().catch(() => '');
        throw new Error(`Runner 回复入群失败（HTTP ${postRes.status}）：${redactSecrets(errText.slice(0, 200))}`);
      }

      return 'completed';
    } catch (err) {
      if (controller.signal.aborted) {
        return this.reportCanceled(task.taskId);
      }
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      this.config.onLog?.('error', `[AgentRunner] task ${task.taskId} failed: ${message}`);
      this.config.sendWs({
        type: 'runner:task_status',
        taskId: task.taskId,
        status: 'failed',
        error: message,
      });
      return 'failed';
    } finally {
      clearTimeout(timeoutId);
      this.activeTasks.delete(task.taskId);
    }
  }

  private reportCanceled(taskId: string): 'canceled' {
    this.config.sendWs({
      type: 'runner:task_status',
      taskId,
      status: 'canceled',
    });
    return 'canceled';
  }
}
