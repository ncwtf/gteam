import type { TeamConnection } from '@gteam/shared';
import axios from 'axios';

function createChatApiClient(connection: TeamConnection) {
  return axios.create({
    baseURL: connection.serverUrl.replace(/\/+$/, ''),
    headers: connection.token
      ? { Authorization: `Bearer ${connection.token}` }
      : undefined
  });
}

export type ProjectWorkspaceTab = 'chat' | 'decisions' | 'files';
export type ChatMessageFilter = 'all' | 'decisions' | 'artifacts';
export type ChatMessageKind = 'chat' | 'handoff' | 'decision_needed' | 'artifact';
export type ChatSenderType = 'user' | 'agent';
export type RunnerMode = 'builtin_readonly' | 'cli';
export type RunnerTaskStatus =
  | 'queued'
  | 'dispatched'
  | 'running'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'escalated';

export interface ChatMention {
  kind: 'user' | 'agent';
  id: string;
  label: string;
}

export interface ChatReplyPreview {
  id: string;
  senderName: string;
  senderType: ChatSenderType;
  excerpt: string;
  hasAttachments: boolean;
}

export interface ChatAttachment {
  id: string;
  filename: string;
  mimeType: string;
  mediaKind: 'image' | 'audio' | 'video';
  sizeBytes: number;
  url: string;
  thumbUrl: string;
}

export interface ChatMessage {
  id: string;
  projectId: string;
  senderUserId: string;
  senderType: ChatSenderType;
  senderAgentSeatId: string | null;
  senderName: string;
  content: string;
  messageKind: ChatMessageKind;
  replyTo: ChatReplyPreview | null;
  mentions: ChatMention[];
  attachments: ChatAttachment[];
  rootThreadId: string | null;
  round: number;
  createdAt: string;
}

export interface AgentSeat {
  id: string;
  projectId: string;
  ownerUserId: string;
  ownerName: string;
  displayName: string;
  roleLabel: string;
  runnerMode: RunnerMode;
  enabled: boolean;
  online: boolean;
  activeTaskCount: number;
}

export interface RunnerTask {
  id: string;
  projectId: string;
  seatId: string;
  ownerUserId: string;
  triggerMessageId: string;
  replyToMessageId: string | null;
  rootThreadId: string | null;
  round: number;
  status: RunnerTaskStatus;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MentionCandidate {
  kind: 'user' | 'agent';
  id: string;
  label: string;
  subtitle: string;
  online?: boolean;
}

export interface MemberOption {
  userId: string;
  name: string;
  roleLabel?: string;
}

export const CHAT_ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif'
]);

export const CHAT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const CHAT_WS_EVENT_TYPES = {
  MESSAGE_CREATED: 'chat:message_created',
  AGENT_SEAT_PRESENCE: 'agent_seat:presence',
  RUNNER_TASK_UPDATED: 'runner:task_updated'
} as const;

export function isChatWsEventType(type: unknown): boolean {
  return (
    type === CHAT_WS_EVENT_TYPES.MESSAGE_CREATED ||
    type === CHAT_WS_EVENT_TYPES.AGENT_SEAT_PRESENCE ||
    type === CHAT_WS_EVENT_TYPES.RUNNER_TASK_UPDATED
  );
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function normalizeChatAttachment(raw: any): ChatAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = asString(raw.id);
  if (!id) return null;
  const mimeType = asString(raw.mimeType ?? raw.mime_type, 'application/octet-stream');
  const rawKind = asString(raw.mediaKind ?? raw.media_kind);
  const mediaKind: 'image' | 'audio' | 'video' =
    rawKind === 'audio' || rawKind === 'video' ? rawKind : 'image';
  const url = asString(raw.url);
  return {
    id,
    filename: asString(raw.filename, 'attachment'),
    mimeType,
    mediaKind,
    sizeBytes: asNumber(raw.sizeBytes ?? raw.size_bytes, 0),
    url,
    thumbUrl: asString(raw.thumbUrl ?? raw.thumb_url, url)
  };
}

export function normalizeChatMention(raw: any): ChatMention | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = asString(raw.id);
  const label = asString(raw.label);
  if (!id || !label) return null;
  const kind = raw.kind === 'agent' ? 'agent' : 'user';
  return { kind, id, label };
}

export function normalizeChatReplyPreview(raw: any): ChatReplyPreview | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = asString(raw.id);
  if (!id) return null;
  return {
    id,
    senderName: asString(raw.senderName ?? raw.sender_name, '成员'),
    senderType: (raw.senderType ?? raw.sender_type) === 'agent' ? 'agent' : 'user',
    excerpt: asString(raw.excerpt),
    hasAttachments: Boolean(raw.hasAttachments ?? raw.has_attachments)
  };
}

export function normalizeChatMessage(raw: any): ChatMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = asString(raw.id);
  if (!id) return null;
  const rawKind = asString(raw.messageKind ?? raw.message_kind, 'chat');
  const messageKind: ChatMessageKind =
    rawKind === 'handoff' || rawKind === 'decision_needed' || rawKind === 'artifact'
      ? rawKind
      : 'chat';
  const mentions = Array.isArray(raw.mentions)
    ? raw.mentions.map(normalizeChatMention).filter((item: ChatMention | null): item is ChatMention => item !== null)
    : [];
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments.map(normalizeChatAttachment).filter((item: ChatAttachment | null): item is ChatAttachment => item !== null)
    : [];
  return {
    id,
    projectId: asString(raw.projectId ?? raw.project_id),
    senderUserId: asString(raw.senderUserId ?? raw.sender_user_id),
    senderType: (raw.senderType ?? raw.sender_type) === 'agent' ? 'agent' : 'user',
    senderAgentSeatId: asString(raw.senderAgentSeatId ?? raw.sender_agent_seat_id) || null,
    senderName: asString(raw.senderName ?? raw.sender_name, '成员'),
    content: asString(raw.content),
    messageKind,
    replyTo: normalizeChatReplyPreview(raw.replyTo ?? raw.reply_to),
    mentions,
    attachments,
    rootThreadId: asString(raw.rootThreadId ?? raw.root_thread_id) || null,
    round: asNumber(raw.round, 0),
    createdAt: asString(raw.createdAt ?? raw.created_at, new Date().toISOString())
  };
}

export function normalizeAgentSeat(raw: any): AgentSeat | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = asString(raw.id);
  if (!id) return null;
  return {
    id,
    projectId: asString(raw.projectId ?? raw.project_id),
    ownerUserId: asString(raw.ownerUserId ?? raw.owner_user_id),
    ownerName: asString(raw.ownerName ?? raw.owner_name),
    displayName: asString(raw.displayName ?? raw.display_name, '项目 Agent'),
    roleLabel: asString(raw.roleLabel ?? raw.role_label, '开发'),
    runnerMode: (raw.runnerMode ?? raw.runner_mode) === 'cli' ? 'cli' : 'builtin_readonly',
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    online: Boolean(raw.online),
    activeTaskCount: asNumber(raw.activeTaskCount ?? raw.active_task_count, 0)
  };
}

export function normalizeRunnerTask(raw: any): RunnerTask | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = asString(raw.id ?? raw.taskId);
  if (!id) return null;
  const rawStatus = asString(raw.status, 'queued');
  const validStatuses: RunnerTaskStatus[] = [
    'queued',
    'dispatched',
    'running',
    'completed',
    'failed',
    'canceled',
    'escalated'
  ];
  const status: RunnerTaskStatus = validStatuses.includes(rawStatus as RunnerTaskStatus)
    ? (rawStatus as RunnerTaskStatus)
    : 'queued';
  return {
    id,
    projectId: asString(raw.projectId ?? raw.project_id),
    seatId: asString(raw.seatId ?? raw.seat_id),
    ownerUserId: asString(raw.ownerUserId ?? raw.owner_user_id),
    triggerMessageId: asString(raw.triggerMessageId ?? raw.trigger_message_id),
    replyToMessageId: asString(raw.replyToMessageId ?? raw.reply_to_message_id) || null,
    rootThreadId: asString(raw.rootThreadId ?? raw.root_thread_id) || null,
    round: asNumber(raw.round, 1),
    status,
    errorMessage: asString(raw.errorMessage ?? raw.error_message ?? raw.error) || null,
    createdAt: asString(raw.createdAt ?? raw.created_at, new Date().toISOString()),
    updatedAt: asString(raw.updatedAt ?? raw.updated_at, new Date().toISOString())
  };
}

export function isActiveRunnerTaskStatus(status: RunnerTaskStatus): boolean {
  return status === 'queued' || status === 'dispatched' || status === 'running';
}

export function mergeChatMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const msg of existing) byId.set(msg.id, msg);
  for (const msg of incoming) byId.set(msg.id, msg);
  return Array.from(byId.values()).sort((a, b) => {
    const timeDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * 克制的通知策略：普通群消息静默未读，只有 @我、待我拍板、或产出就绪时才弹托盘通知。
 */
export function shouldNotifyChatMessage(
  rawMessage: unknown,
  currentUserId: string | undefined
): { notify: boolean; title: string; body: string } {
  const msg = normalizeChatMessage(rawMessage);
  if (!msg) return { notify: false, title: '', body: '' };
  if (currentUserId && msg.senderUserId === currentUserId && msg.senderType === 'user') {
    return { notify: false, title: '', body: '' };
  }
  const mentionedMe = Boolean(
    currentUserId &&
    msg.mentions.some((m) => m.kind === 'user' && m.id === currentUserId)
  );
  if (msg.messageKind === 'decision_needed') {
    return {
      notify: true,
      title: `待我拍板 · ${msg.senderName}`,
      body: msg.content.slice(0, 120) || 'Agent 需要你确认业务决策'
    };
  }
  if (msg.messageKind === 'artifact') {
    return {
      notify: true,
      title: `产出待验收 · ${msg.senderName}`,
      body: msg.content.slice(0, 120) || '项目群有新的产出待查看'
    };
  }
  if (mentionedMe) {
    return {
      notify: true,
      title: `${msg.senderName} 在项目群 @了你`,
      body: msg.content.slice(0, 120) || '[图片消息]'
    };
  }
  return { notify: false, title: '', body: '' };
}

export function validateChatImageFile(file: { type?: string; size?: number; name?: string }): string | null {
  const mime = (file.type || '').toLowerCase();
  if (!CHAT_ALLOWED_IMAGE_TYPES.has(mime)) {
    return `仅支持 PNG / JPEG / WEBP / GIF 图片（不支持 ${mime || file.name || '该格式'}）`;
  }
  if (typeof file.size === 'number' && file.size > CHAT_MAX_IMAGE_BYTES) {
    return '单张图片大小不能超过 10MB';
  }
  return null;
}

export interface MentionTriggerMatch {
  start: number;
  end: number;
  query: string;
}

export function detectMentionTrigger(text: string, cursorPos: number): MentionTriggerMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const atIndex = before.lastIndexOf('@');
  if (atIndex === -1) return null;
  if (atIndex > 0) {
    const prevChar = before[atIndex - 1];
    if (!/\s|[([{\u3000-\u303f\uff00-\uffef]/.test(prevChar)) return null;
  }
  const query = before.slice(atIndex + 1);
  if (/[\s\n]/.test(query)) return null;
  return { start: atIndex, end: safeCursor, query };
}

export function insertMentionToken(
  text: string,
  trigger: MentionTriggerMatch,
  candidate: MentionCandidate
): { nextText: string; nextCursor: number; mention: ChatMention } {
  const token = `@${candidate.label} `;
  const nextText = text.slice(0, trigger.start) + token + text.slice(trigger.end);
  return {
    nextText,
    nextCursor: trigger.start + token.length,
    mention: {
      kind: candidate.kind,
      id: candidate.id,
      label: candidate.label
    }
  };
}

export function extractUsedMentions(text: string, tracked: ChatMention[]): ChatMention[] {
  const seen = new Set<string>();
  const result: ChatMention[] = [];
  for (const mention of tracked) {
    const key = `${mention.kind}:${mention.id}`;
    if (seen.has(key)) continue;
    if (text.includes(`@${mention.label}`)) {
      seen.add(key);
      result.push(mention);
    }
  }
  return result;
}

export function filterMentionCandidates(
  query: string,
  members: MemberOption[],
  seats: AgentSeat[]
): MentionCandidate[] {
  const q = query.trim().toLowerCase();
  const candidates: MentionCandidate[] = [];

  for (const seat of seats) {
    if (!seat.enabled) continue;
    candidates.push({
      kind: 'agent',
      id: seat.id,
      label: seat.displayName,
      subtitle: `${seat.roleLabel} Agent · ${seat.online ? '在线' : '离线'}`,
      online: seat.online
    });
  }

  for (const member of members) {
    candidates.push({
      kind: 'user',
      id: member.userId,
      label: member.name,
      subtitle: member.roleLabel ? `成员 · ${member.roleLabel}` : '团队成员'
    });
  }

  if (!q) return candidates;
  return candidates.filter((item) => (
    item.label.toLowerCase().includes(q) ||
    item.subtitle.toLowerCase().includes(q)
  ));
}

export async function fetchChatMessages(
  connection: TeamConnection,
  projectId: string,
  options?: { before?: string; limit?: number; filter?: ChatMessageFilter }
): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
  const api = createChatApiClient(connection);
  const params = new URLSearchParams();
  if (options?.before) params.set('before', options.before);
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.filter) params.set('filter', options.filter);
  const qs = params.toString();
  const url = `/api/projects/${encodeURIComponent(projectId)}/chat/messages${qs ? `?${qs}` : ''}`;
  const res = await api.get(url);
  if (res.data?.success === false) {
    throw new Error(res.data.error || '加载群聊消息失败');
  }
  const data = res.data?.data || {};
  const rawList = Array.isArray(data.messages) ? data.messages : Array.isArray(data) ? data : [];
  const messages = rawList
    .map(normalizeChatMessage)
    .filter((item: ChatMessage | null): item is ChatMessage => item !== null);
  return {
    messages: mergeChatMessages([], messages),
    hasMore: Boolean(data.hasMore)
  };
}

export async function sendChatMessage(
  connection: TeamConnection,
  projectId: string,
  payload: {
    content: string;
    replyToMessageId?: string;
    mentions?: ChatMention[];
    attachmentIds?: string[];
    messageKind?: ChatMessageKind;
  }
): Promise<ChatMessage> {
  const api = createChatApiClient(connection);
  const res = await api.post(
    `/api/projects/${encodeURIComponent(projectId)}/chat/messages`,
    payload
  );
  if (res.data?.success === false) {
    throw new Error(res.data.error || '发送消息失败');
  }
  const msg = normalizeChatMessage(res.data?.data);
  if (!msg) throw new Error('服务端返回的消息格式异常');
  return msg;
}

export async function uploadChatAttachment(
  connection: TeamConnection,
  projectId: string,
  file: File
): Promise<ChatAttachment> {
  const validationError = validateChatImageFile(file);
  if (validationError) throw new Error(validationError);
  const formData = new FormData();
  formData.append('file', file);
  const baseUrl = connection.serverUrl.replace(/\/+$/, '');
  const response = await fetch(
    `${baseUrl}/api/projects/${encodeURIComponent(projectId)}/chat/attachments`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${connection.token}`
      },
      body: formData
    }
  );
  let payload: any = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || payload?.success === false) {
    throw new Error(payload?.error || `上传图片失败（HTTP ${response.status}）`);
  }
  const attachment = normalizeChatAttachment(payload?.data);
  if (!attachment) throw new Error('服务端返回的附件格式异常');
  return attachment;
}

export async function fetchAttachmentBlobUrl(
  connection: TeamConnection,
  projectId: string,
  attachmentId: string,
  variant?: 'thumb'
): Promise<string> {
  const baseUrl = connection.serverUrl.replace(/\/+$/, '');
  const qs = variant === 'thumb' ? '?variant=thumb' : '';
  const response = await fetch(
    `${baseUrl}/api/projects/${encodeURIComponent(projectId)}/chat/attachments/${encodeURIComponent(attachmentId)}${qs}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${connection.token}`
      }
    }
  );
  if (!response.ok) {
    throw new Error(`加载附件失败（HTTP ${response.status}）`);
  }
  const blob = await response.blob();
  return URL.createObjectURL(blob);
}

export async function fetchAgentSeats(
  connection: TeamConnection,
  projectId: string
): Promise<AgentSeat[]> {
  const api = createChatApiClient(connection);
  const res = await api.get(`/api/projects/${encodeURIComponent(projectId)}/agent-seats`);
  if (res.data?.success === false) {
    throw new Error(res.data.error || '加载 Agent 席位失败');
  }
  const list = Array.isArray(res.data?.data) ? res.data.data : [];
  return list
    .map(normalizeAgentSeat)
    .filter((item: AgentSeat | null): item is AgentSeat => item !== null);
}

export async function upsertMyAgentSeat(
  connection: TeamConnection,
  projectId: string,
  payload: {
    displayName: string;
    roleLabel: string;
    runnerMode: RunnerMode;
    enabled: boolean;
  }
): Promise<AgentSeat> {
  const api = createChatApiClient(connection);
  const res = await api.put(
    `/api/projects/${encodeURIComponent(projectId)}/agent-seats/me`,
    payload
  );
  if (res.data?.success === false) {
    throw new Error(res.data.error || '保存 Agent 席位失败');
  }
  const seat = normalizeAgentSeat(res.data?.data);
  if (!seat) throw new Error('服务端返回的席位格式异常');
  return seat;
}

export async function fetchActiveRunnerTasks(
  connection: TeamConnection,
  projectId: string
): Promise<RunnerTask[]> {
  const api = createChatApiClient(connection);
  const res = await api.get(
    `/api/projects/${encodeURIComponent(projectId)}/runner-tasks?status=active`
  );
  if (res.data?.success === false) {
    throw new Error(res.data.error || '加载自动接力任务失败');
  }
  const list = Array.isArray(res.data?.data) ? res.data.data : [];
  return list
    .map(normalizeRunnerTask)
    .filter((item: RunnerTask | null): item is RunnerTask => item !== null);
}

export async function cancelRunnerTask(
  connection: TeamConnection,
  projectId: string,
  taskId: string
): Promise<void> {
  const api = createChatApiClient(connection);
  const res = await api.post(
    `/api/projects/${encodeURIComponent(projectId)}/runner-tasks/${encodeURIComponent(taskId)}/cancel`
  );
  if (res.data?.success === false) {
    throw new Error(res.data.error || '中止任务失败');
  }
}
