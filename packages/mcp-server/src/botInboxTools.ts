import type { AxiosInstance } from 'axios';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import WebSocket from 'ws';

export const BOT_TASKS_RESOURCE_URI = 'gteam://me/bot-tasks';

export const gteamBotInboxTool: Tool = {
  name: 'gteam_bot_inbox',
  description:
    '个人 <昵称>_bot 任务收件箱（待我拍板 / 产出）：列出待认领任务（list）、原子认领防并发冲突（claim）、提交处理产出并把原消息静默反应升级为 ✅ 已产出（complete），或读取任务触发消息及群聊上下文（context）。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'claim', 'complete', 'context'],
        description: '操作类型：list=列出待办任务，claim=认领任务，complete=提交产出，context=拉取任务与群聊上下文'
      },
      status: {
        type: 'string',
        enum: ['open', 'ready_for_review', 'all'],
        description: 'list 时的状态过滤（默认 open）'
      },
      projectId: {
        type: 'string',
        description: '项目 ID（claim / complete / context 必填，list 可选）'
      },
      taskId: {
        type: 'string',
        description: '任务 ID（claim / complete / context 必填）'
      },
      claimedBy: {
        type: 'string',
        description: 'claim 时的认领者标识（如 claude-code / cursor / codex）'
      },
      resultMarkdown: {
        type: 'string',
        description: 'complete 时提交的 Markdown 产出正文'
      },
      resultDocId: {
        type: 'string',
        description: 'complete 时可选关联的文档 ID'
      },
      publishToChat: {
        type: 'boolean',
        description: 'complete 时是否同时以个人 Bot 自身身份把产出发布到群聊（默认 false）'
      },
      limit: {
        type: 'number',
        description: 'list/context 返回条数上限（默认 20）'
      },
      team: {
        type: 'string',
        description: '可选：团队名称或服务器地址（多团队时指定）'
      }
    },
    required: ['action']
  }
};

export interface GteamBotInboxArgs {
  action: 'list' | 'claim' | 'complete' | 'context';
  status?: 'open' | 'ready_for_review' | 'all';
  projectId?: string;
  taskId?: string;
  claimedBy?: string;
  resultMarkdown?: string;
  resultDocId?: string;
  publishToChat?: boolean;
  limit?: number;
  team?: string;
}

export async function gteamBotInbox(
  api: AxiosInstance,
  args: GteamBotInboxArgs
): Promise<any> {
  const action = args?.action;
  if (!action) {
    throw new Error('缺少 action 参数（支持 list / claim / complete / context）');
  }

  if (action === 'list') {
    const params: Record<string, any> = {};
    if (args.status) params.status = args.status;
    if (args.projectId) params.projectId = args.projectId;
    if (typeof args.limit === 'number' && args.limit > 0) params.limit = args.limit;
    const res = await api.get('/api/me/bot-tasks', { params });
    return res.data?.data ?? res.data;
  }

  if (action === 'claim') {
    if (!args.projectId || !args.taskId) {
      throw new Error('claim 需要同时提供 projectId 和 taskId');
    }
    const res = await api.post(
      `/api/projects/${encodeURIComponent(args.projectId)}/runner-tasks/${encodeURIComponent(args.taskId)}/claim`,
      { claimedBy: args.claimedBy || process.env.GTEAM_AGENT_NAME || 'mcp-agent' }
    );
    return res.data?.data ?? res.data;
  }

  if (action === 'complete') {
    if (!args.projectId || !args.taskId) {
      throw new Error('complete 需要同时提供 projectId 和 taskId');
    }
    if (!args.resultMarkdown && !args.resultDocId) {
      throw new Error('complete 需要提供 resultMarkdown 或 resultDocId');
    }
    const body: Record<string, unknown> = {
      resultMarkdown: args.resultMarkdown,
      resultDocId: args.resultDocId
    };
    if (args.publishToChat !== undefined) {
      body.publishToChat = args.publishToChat;
    }
    const res = await api.post(
      `/api/projects/${encodeURIComponent(args.projectId)}/runner-tasks/${encodeURIComponent(args.taskId)}/complete`,
      body
    );
    return res.data?.data ?? res.data;
  }

  if (action === 'context') {
    if (!args.projectId || !args.taskId) {
      throw new Error('context 需要同时提供 projectId 和 taskId');
    }
    const [inboxRes, chatRes] = await Promise.all([
      api.get('/api/me/bot-tasks', { params: { status: 'all', projectId: args.projectId, limit: 100 } }),
      api.get(`/api/projects/${encodeURIComponent(args.projectId)}/chat/messages`, {
        params: { limit: Math.min(Math.max(args.limit ?? 20, 1), 50) }
      })
    ]);
    const list: any[] = inboxRes.data?.data ?? [];
    const task = list.find((t) => t.id === args.taskId) ?? null;
    const recentMessages: any[] = chatRes.data?.data?.messages ?? chatRes.data?.data ?? [];
    return { task, recentMessages };
  }

  throw new Error(`不支持的 action: ${String(action)}`);
}

export const gteamPollBotEventsTool: Tool = {
  name: 'gteam_poll_bot_events',
  description:
    '面向无公网端口的本地 Agent（如 Codex / Claude Code）：按游标拉取或长轮询当前账号个人 Bot 的群聊事件（chat.mention / chat.reply / bot_task.created）。无需配置 Outgoing Webhook 即可被动接收 @ 提及、引用回复和新任务。',
  inputSchema: {
    type: 'object',
    properties: {
      since: {
        type: 'string',
        description: '上次返回的 nextCursor（单调递增事件 ID，或 ISO 时间戳）；不传则从头拉取或获取当前游标'
      },
      cursor: {
        type: 'string',
        description: 'since 的别名，与 since 等价'
      },
      botId: {
        type: 'string',
        description: '可选：仅拉取指定个人 Bot 席位 ID 的事件'
      },
      botHandle: {
        type: 'string',
        description: '可选：仅拉取指定个人 Bot Handle（如 hunter_bot）的事件'
      },
      projectId: {
        type: 'string',
        description: '可选：仅拉取指定项目的事件'
      },
      limit: {
        type: 'number',
        description: '最多返回事件条数（1-100，默认 20）'
      },
      waitSeconds: {
        type: 'number',
        description: '可选：长轮询等待秒数（0-25，默认 0 立即返回；有新事件会立刻唤醒返回）'
      },
      waitMs: {
        type: 'number',
        description: '可选：长轮询等待毫秒数（0-25000；若同时传 waitMs 与 waitSeconds，以 waitMs 为准）'
      },
      team: {
        type: 'string',
        description: '可选：团队名称或服务器地址（多团队时指定）'
      }
    },
    required: []
  }
};

export interface GteamPollBotEventsArgs {
  since?: string;
  cursor?: string;
  botId?: string;
  botHandle?: string;
  projectId?: string;
  limit?: number;
  waitSeconds?: number;
  waitMs?: number;
  team?: string;
}

export async function gteamPollBotEvents(
  api: AxiosInstance,
  args: GteamPollBotEventsArgs = {}
): Promise<any> {
  const params: Record<string, any> = {};
  const sinceVal = args.since ?? args.cursor;
  if (sinceVal !== undefined && sinceVal !== null && String(sinceVal).trim() !== '') {
    params.since = String(sinceVal).trim();
  }
  if (args.botId) params.botId = args.botId;
  if (args.botHandle) params.botHandle = args.botHandle;
  if (args.projectId) params.projectId = args.projectId;
  if (typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0) {
    params.limit = Math.min(100, Math.max(1, Math.floor(args.limit)));
  }
  let waitMs = 0;
  if (typeof args.waitMs === 'number' && Number.isFinite(args.waitMs) && args.waitMs > 0) {
    waitMs = Math.min(25_000, Math.floor(args.waitMs));
  } else if (
    typeof args.waitSeconds === 'number' &&
    Number.isFinite(args.waitSeconds) &&
    args.waitSeconds > 0
  ) {
    waitMs = Math.min(25_000, Math.floor(args.waitSeconds * 1000));
  }
  if (waitMs > 0) {
    params.waitMs = waitMs;
  }

  const res = await api.get('/api/bots/events', {
    params,
    timeout: Math.max(30_000, waitMs + 10_000)
  });
  return res.data?.data ?? res.data;
}

export function isChannelModeEnabled(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (argv.includes('--channel')) return true;
  const raw = String(env.GTEAM_MCP_CHANNEL ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function buildWsUrl(serverUrl: string): string {
  const trimmed = serverUrl.replace(/\/+$/, '');
  if (trimmed.startsWith('https://')) {
    return `wss://${trimmed.slice('https://'.length)}/ws`;
  }
  if (trimmed.startsWith('http://')) {
    return `ws://${trimmed.slice('http://'.length)}/ws`;
  }
  return `${trimmed}/ws`;
}

export interface ChannelDispatchPayload {
  taskId: string;
  projectId: string;
  seatId?: string;
  seatHandle?: string;
  triggerMessageId?: string;
  content?: string;
  topics?: string[];
}

export function formatClaudeChannelNotification(payload: ChannelDispatchPayload): {
  method: 'notifications/claude/channel';
  params: { content: string; meta: Record<string, string> };
} {
  const summary = payload.content
    ? payload.content.slice(0, 400)
    : `收到新的个人 Bot 任务（${payload.taskId}）`;
  return {
    method: 'notifications/claude/channel',
    params: {
      content: `[GTeam 个人 Bot 任务] ${summary}\n请调用 gteam_bot_inbox(action="claim", projectId="${payload.projectId}", taskId="${payload.taskId}") 认领，完成后调用 gteam_bot_inbox(action="complete", ...) 提交产出。`,
      meta: {
        task_id: payload.taskId,
        project_id: payload.projectId,
        seat_handle: payload.seatHandle || '',
        trigger_message_id: payload.triggerMessageId || '',
        topics: Array.isArray(payload.topics) ? payload.topics.join(',') : ''
      }
    }
  };
}

export interface BotTaskBridgeOptions {
  serverUrl: string;
  getToken: () => string | null;
  enableClaudeChannel: boolean;
  onChannelNotification?: (notification: { method: string; params: Record<string, any> }) => void;
  onResourceUpdated?: (uri: string) => void;
}

/**
 * 可选的个人 Bot WebSocket 推送桥：
 * - 当开启 --channel / GTEAM_MCP_CHANNEL=1 时，收到 runner:task_dispatch 自动推送 notifications/claude/channel；
 * - 当客户端订阅了 gteam://me/bot-tasks 时，推送 MCP SEP-3415 notifications/resources/updated。
 */
export class BotTaskChannelBridge {
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = 2000;
  private resourceSubscribed = false;
  private authedUserId: string | null = null;
  private dispatchedTaskIds: Set<string> = new Set();

  constructor(private readonly opts: BotTaskBridgeOptions) {}

  setResourceSubscribed(subscribed: boolean): void {
    this.resourceSubscribed = subscribed;
    if (subscribed && !this.ws && !this.stopped) {
      this.start();
    }
  }

  start(): void {
    if (this.stopped || this.ws) return;
    const token = this.opts.getToken();
    if (!token) return;
    try {
      const ws = new WebSocket(buildWsUrl(this.opts.serverUrl));
      this.ws = ws;
      ws.on('open', () => {
        this.reconnectDelayMs = 2000;
        const freshToken = this.opts.getToken() || token;
        ws.send(JSON.stringify({ type: 'auth', token: freshToken }));
      });
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw));
          if (msg?.type === 'auth_success' && typeof msg.userId === 'string') {
            this.authedUserId = msg.userId;
            return;
          }
          const d = msg?.payload ?? msg?.data;
          if (!d || typeof d !== 'object') return;
          const taskId = d.taskId ?? d.id;
          if (!taskId) return;
          const tid = String(taskId);

          const isTargetedDispatch = msg?.type === 'runner:task_dispatch';
          const isPendingTaskUpdate =
            msg?.type === 'runner:task_updated' &&
            (d.decisionStatus === 'pending_claim' || d.status === 'queued');

          if (!isTargetedDispatch && !isPendingTaskUpdate) return;
          if (this.authedUserId && d.ownerUserId && String(d.ownerUserId) !== this.authedUserId) {
            return;
          }
          if (this.dispatchedTaskIds.has(tid)) return;
          this.dispatchedTaskIds.add(tid);
          if (this.dispatchedTaskIds.size > 500) {
            const first = this.dispatchedTaskIds.values().next().value;
            if (first) this.dispatchedTaskIds.delete(first);
          }

          if (this.opts.enableClaudeChannel && this.opts.onChannelNotification) {
            this.opts.onChannelNotification(
              formatClaudeChannelNotification({
                taskId: tid,
                projectId: String(d.projectId || msg.projectId || ''),
                seatId: d.seatId ? String(d.seatId) : undefined,
                seatHandle: d.seatHandle ? String(d.seatHandle) : (d.seatDisplayName ? String(d.seatDisplayName) : undefined),
                triggerMessageId: d.triggerMessageId ? String(d.triggerMessageId) : undefined,
                content: typeof d.content === 'string' ? d.content : (typeof d.summary === 'string' ? d.summary : undefined),
                topics: Array.isArray(d.topics) ? d.topics : undefined
              })
            );
          }
          if (this.resourceSubscribed && this.opts.onResourceUpdated) {
            this.opts.onResourceUpdated(BOT_TASKS_RESOURCE_URI);
          }
        } catch {
          // 忽略非 JSON 消息
        }
      });
      ws.on('close', () => {
        this.ws = null;
        this.scheduleReconnect();
      });
      ws.on('error', () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (!this.opts.enableClaudeChannel && !this.resourceSubscribed) return;
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start();
    }, delay);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
