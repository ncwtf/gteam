import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent, KeyboardEvent } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { useStore } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import {
  CHAT_WS_EVENT_TYPES,
  cancelRunnerTask,
  detectMentionTrigger,
  extractUsedMentions,
  fetchActiveRunnerTasks,
  fetchAgentSeats,
  fetchAttachmentBlobUrl,
  fetchChatMessages,
  filterMentionCandidates,
  insertMentionToken,
  isActiveRunnerTaskStatus,
  mergeChatMessages,
  normalizeChatMessage,
  normalizeRunnerTask,
  sendChatMessage,
  uploadChatAttachment,
  upsertMyAgentSeat,
  validateChatImageFile,
  type AgentSeat,
  type ChatAttachment,
  type ChatMention,
  type ChatMessage,
  type ChatMessageKind,
  type MemberOption,
  type MentionCandidate,
  type MentionTriggerMatch,
  type RunnerMode,
  type RunnerTask
} from '../lib/projectChat';
import ErrorBanner from './ErrorBanner';
import Modal from './Modal';
import SimpleMarkdown from './SimpleMarkdown';

export interface ProjectChatRoomProps {
  connection: TeamConnection;
  projectId: string;
  projectName: string;
  mode: 'chat' | 'decisions';
  members: MemberOption[];
  hasLocalSyncRoot: boolean;
  onJumpToChatMessage?: (messageId: string) => void;
  focusMessageId?: string | null;
  onFocusMessageHandled?: () => void;
  onOpenSettings: () => void;
  onSeatsChange?: (seats: AgentSeat[]) => void;
}

function formatChatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(date);
  } catch {
    return date.toLocaleTimeString();
  }
}

function messageKindBadge(kind: ChatMessageKind): { label: string; className: string } | null {
  if (kind === 'decision_needed') return { label: '待我拍板', className: 'chat-kind-decision' };
  if (kind === 'artifact') return { label: '产出', className: 'chat-kind-artifact' };
  if (kind === 'handoff') return { label: '交接', className: 'chat-kind-handoff' };
  return null;
}

function runnerTaskStatusText(status: RunnerTask['status']): string {
  if (status === 'queued') return '排队中';
  if (status === 'dispatched') return '已派发';
  if (status === 'running') return '查代码中';
  return status;
}

interface ChatAttachmentThumbProps {
  connection: TeamConnection;
  projectId: string;
  attachment: ChatAttachment;
  onPreview: (blobUrl: string, filename: string) => void;
}

function ChatAttachmentThumb({
  connection,
  projectId,
  attachment,
  onPreview
}: ChatAttachmentThumbProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;
    if (attachment.mediaKind !== 'image') return undefined;
    setFailed(false);
    fetchAttachmentBlobUrl(connection, projectId, attachment.id, 'thumb')
      .then((url) => {
        if (!active) {
          URL.revokeObjectURL(url);
          return;
        }
        createdUrl = url;
        setBlobUrl(url);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [connection.id, connection.serverUrl, connection.token, projectId, attachment.id, attachment.mediaKind]);

  if (attachment.mediaKind !== 'image') {
    return (
      <div className="chat-attachment-file">
        <span>{attachment.filename}</span>
      </div>
    );
  }

  if (failed) {
    return (
      <div className="chat-attachment-fallback" title={attachment.filename}>
        图片加载失败（{attachment.filename}）
      </div>
    );
  }

  if (!blobUrl) {
    return <div className="chat-attachment-loading">加载图片...</div>;
  }

  return (
    <button
      type="button"
      className="chat-attachment-thumb-btn"
      onClick={() => onPreview(blobUrl, attachment.filename)}
      title={`点击查看大图：${attachment.filename}`}
    >
      <img src={blobUrl} alt={attachment.filename} className="chat-attachment-thumb" />
    </button>
  );
}

export default function ProjectChatRoom({
  connection,
  projectId,
  projectName,
  mode,
  members,
  hasLocalSyncRoot,
  onJumpToChatMessage,
  focusMessageId,
  onFocusMessageHandled,
  onOpenSettings,
  onSeatsChange
}: ProjectChatRoomProps) {
  const lastChatEvent = useStore((state) => state.teamData[connection.id]?.lastChatEvent ?? null);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [decisionFilter, setDecisionFilter] = useState<'all' | 'decisions' | 'artifacts'>('all');
  const [seats, setSeats] = useState<AgentSeat[]>([]);
  const [activeTasks, setActiveTasks] = useState<RunnerTask[]>([]);
  const [cancelingTaskId, setCancelingTaskId] = useState<string | null>(null);

  // Composer state
  const [draft, setDraft] = useState('');
  const [messageKind, setMessageKind] = useState<ChatMessageKind>('chat');
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const [trackedMentions, setTrackedMentions] = useState<ChatMention[]>([]);
  const [mentionTrigger, setMentionTrigger] = useState<MentionTriggerMatch | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [pendingAttachments, setPendingAttachments] = useState<
    Array<{ attachment: ChatAttachment; previewUrl: string }>
  >([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [sending, setSending] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  // Highlight / Lightbox / Seat setup modal
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; filename: string } | null>(null);
  const [dismissedLegacyBanner, setDismissedLegacyBanner] = useState(false);
  const [seatModalOpen, setSeatModalOpen] = useState(false);
  const [seatDisplayName, setSeatDisplayName] = useState('');
  const [seatRoleLabel, setSeatRoleLabel] = useState('前端');
  const [seatRunnerMode, setSeatRunnerMode] = useState<RunnerMode>('builtin_readonly');
  const [seatEnabled, setSeatEnabled] = useState(true);
  const [savingSeat, setSavingSeat] = useState(false);

  const listRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingAttachmentsRef = useRef(pendingAttachments);
  pendingAttachmentsRef.current = pendingAttachments;

  useEffect(() => {
    return () => {
      for (const item of pendingAttachmentsRef.current) {
        URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const mySeat = useMemo(
    () => seats.find((seat) => seat.ownerUserId === connection.userId) ?? null,
    [seats, connection.userId]
  );

  const seatsById = useMemo(() => {
    const map = new Map<string, AgentSeat>();
    for (const seat of seats) map.set(seat.id, seat);
    return map;
  }, [seats]);

  const mentionCandidates = useMemo(() => {
    if (!mentionTrigger) return [];
    return filterMentionCandidates(mentionTrigger.query, members, seats);
  }, [mentionTrigger, members, seats]);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionTrigger?.query, mentionCandidates.length]);

  const loadInitial = useCallback(async () => {
    if (!connection.token) return;
    setLoading(true);
    setError(null);
    try {
      const [msgRes, seatList, taskList] = await Promise.all([
        fetchChatMessages(connection, projectId, { limit: 50, filter: 'all' }),
        fetchAgentSeats(connection, projectId).catch(() => [] as AgentSeat[]),
        fetchActiveRunnerTasks(connection, projectId).catch(() => [] as RunnerTask[])
      ]);
      setMessages(msgRes.messages);
      setHasMore(msgRes.hasMore);
      setSeats(seatList);
      onSeatsChange?.(seatList);
      setActiveTasks(taskList.filter((t) => isActiveRunnerTaskStatus(t.status)));
    } catch (err) {
      setError(getApiErrorMessage(err, '加载项目群聊失败'));
    } finally {
      setLoading(false);
    }
  }, [connection, projectId, onSeatsChange]);

  useEffect(() => {
    setMessages([]);
    setHasMore(false);
    setReplyTarget(null);
    setTrackedMentions([]);
    setMentionTrigger(null);
    setDismissedLegacyBanner(false);
    void loadInitial();
  }, [projectId, connection.id, connection.token, loadInitial]);

  // Real-time WS updates
  useEffect(() => {
    if (!lastChatEvent) return;
    const type = lastChatEvent.type as unknown as string;
    const payload = lastChatEvent.payload as any;
    if (!payload) return;

    if (type === CHAT_WS_EVENT_TYPES.MESSAGE_CREATED) {
      const msg = normalizeChatMessage(payload);
      if (msg && msg.projectId === projectId) {
        setMessages((prev) => mergeChatMessages(prev, [msg]));
      }
      return;
    }

    if (type === CHAT_WS_EVENT_TYPES.AGENT_SEAT_PRESENCE) {
      if (payload.projectId === projectId && payload.seatId) {
        setSeats((prev) => {
          const next = prev.map((seat) =>
            seat.id === payload.seatId ? { ...seat, online: Boolean(payload.online) } : seat
          );
          onSeatsChange?.(next);
          return next;
        });
      }
      return;
    }

    if (type === CHAT_WS_EVENT_TYPES.RUNNER_TASK_UPDATED) {
      const task = normalizeRunnerTask(payload);
      if (task && task.projectId === projectId) {
        setActiveTasks((prev) => {
          const filtered = prev.filter((item) => item.id !== task.id);
          return isActiveRunnerTaskStatus(task.status) ? [...filtered, task] : filtered;
        });
      }
    }
  }, [lastChatEvent, projectId, onSeatsChange]);

  const scrollToMessage = useCallback((messageId: string) => {
    const container = listRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightedId(messageId);
      window.setTimeout(() => {
        setHighlightedId((current) => (current === messageId ? null : current));
      }, 2200);
    }
  }, []);

  useEffect(() => {
    if (mode === 'chat' && focusMessageId && messages.length > 0) {
      scrollToMessage(focusMessageId);
      onFocusMessageHandled?.();
    }
  }, [mode, focusMessageId, messages.length, scrollToMessage, onFocusMessageHandled]);

  const loadOlder = async () => {
    if (!hasMore || loadingOlder || messages.length === 0) return;
    setLoadingOlder(true);
    try {
      const oldestId = messages[0].id;
      const res = await fetchChatMessages(connection, projectId, {
        before: oldestId,
        limit: 50,
        filter: 'all'
      });
      setMessages((prev) => mergeChatMessages(res.messages, prev));
      setHasMore(res.hasMore);
    } catch (err) {
      setError(getApiErrorMessage(err, '加载更早消息失败'));
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleUploadFiles = async (files: File[]) => {
    const imageFiles = files.filter((file) => file.type.startsWith('image/'));
    if (imageFiles.length === 0) {
      setError('当前仅支持上传 PNG / JPEG / WEBP / GIF 图片');
      return;
    }
    setError(null);
    setUploadingCount((c) => c + imageFiles.length);
    for (const file of imageFiles) {
      const validationError = validateChatImageFile(file);
      if (validationError) {
        setError(validationError);
        setUploadingCount((c) => Math.max(0, c - 1));
        continue;
      }
      try {
        const uploaded = await uploadChatAttachment(connection, projectId, file);
        const previewUrl = URL.createObjectURL(file);
        setPendingAttachments((prev) => [...prev, { attachment: uploaded, previewUrl }]);
      } catch (err) {
        setError(getApiErrorMessage(err, `上传图片 ${file.name} 失败`));
      } finally {
        setUploadingCount((c) => Math.max(0, c - 1));
      }
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(event.clipboardData?.items || []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      event.preventDefault();
      void handleUploadFiles(imageFiles);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length > 0) {
      void handleUploadFiles(files);
    }
  };

  const removePendingAttachment = (id: string) => {
    setPendingAttachments((prev) => {
      const target = prev.find((item) => item.attachment.id === id);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((item) => item.attachment.id !== id);
    });
  };

  const applyMentionCandidate = (candidate: MentionCandidate) => {
    if (!mentionTrigger) return;
    const { nextText, nextCursor, mention } = insertMentionToken(draft, mentionTrigger, candidate);
    setDraft(nextText);
    setTrackedMentions((prev) => [...prev, mention]);
    setMentionTrigger(null);
    window.requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const handleDraftChange = (value: string, cursorPos: number) => {
    setDraft(value);
    setMentionTrigger(detectMentionTrigger(value, cursorPos));
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionTrigger && mentionCandidates.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMentionIndex((idx) => (idx + 1) % mentionCandidates.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMentionIndex((idx) => (idx - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const picked = mentionCandidates[mentionIndex] || mentionCandidates[0];
        if (picked) applyMentionCandidate(picked);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMentionTrigger(null);
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  const handleSend = async () => {
    const trimmed = draft.trim();
    if ((!trimmed && pendingAttachments.length === 0) || sending || uploadingCount > 0) return;
    setSending(true);
    setError(null);
    try {
      const mentions = extractUsedMentions(trimmed, trackedMentions);
      const attachmentIds = pendingAttachments.map((item) => item.attachment.id);
      const sent = await sendChatMessage(connection, projectId, {
        content: trimmed || '[图片]',
        replyToMessageId: replyTarget?.id,
        mentions: mentions.length > 0 ? mentions : undefined,
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        messageKind
      });
      setMessages((prev) => mergeChatMessages(prev, [sent]));
      setDraft('');
      setMessageKind('chat');
      setReplyTarget(null);
      setTrackedMentions([]);
      setMentionTrigger(null);
      for (const item of pendingAttachments) URL.revokeObjectURL(item.previewUrl);
      setPendingAttachments([]);
      window.requestAnimationFrame(() => {
        if (listRef.current) {
          listRef.current.scrollTop = listRef.current.scrollHeight;
        }
      });
    } catch (err) {
      setError(getApiErrorMessage(err, '发送消息失败'));
    } finally {
      setSending(false);
    }
  };

  const handleCancelTask = async (taskId: string) => {
    setCancelingTaskId(taskId);
    setError(null);
    try {
      await cancelRunnerTask(connection, projectId, taskId);
      setActiveTasks((prev) => prev.filter((item) => item.id !== taskId));
    } catch (err) {
      setError(getApiErrorMessage(err, '中止自动接力任务失败'));
    } finally {
      setCancelingTaskId(null);
    }
  };

  const openSeatModal = () => {
    setSeatDisplayName(
      mySeat?.displayName || `${connection.userName || '我'}·前端Agent`
    );
    setSeatRoleLabel(mySeat?.roleLabel || '前端');
    setSeatRunnerMode(mySeat?.runnerMode || 'builtin_readonly');
    setSeatEnabled(mySeat ? mySeat.enabled : true);
    setSeatModalOpen(true);
  };

  const handleSaveSeat = async () => {
    const name = seatDisplayName.trim();
    const role = seatRoleLabel.trim();
    if (!name || !role) {
      setError('请填写 Agent 名称和角色标签');
      return;
    }
    setSavingSeat(true);
    setError(null);
    try {
      const saved = await upsertMyAgentSeat(connection, projectId, {
        displayName: name,
        roleLabel: role,
        runnerMode: seatRunnerMode,
        enabled: seatEnabled
      });
      setSeats((prev) => {
        const exists = prev.some((s) => s.id === saved.id);
        const next = exists
          ? prev.map((s) => (s.id === saved.id ? saved : s))
          : [...prev, saved];
        onSeatsChange?.(next);
        return next;
      });
      setSeatModalOpen(false);
    } catch (err) {
      setError(getApiErrorMessage(err, '保存本机 Agent 席位失败'));
    } finally {
      setSavingSeat(false);
    }
  };

  const displayedMessages = useMemo(() => {
    if (mode === 'chat') return messages;
    return messages.filter((msg) => {
      if (decisionFilter === 'decisions') return msg.messageKind === 'decision_needed';
      if (decisionFilter === 'artifacts') return msg.messageKind === 'artifact';
      return msg.messageKind === 'decision_needed' || msg.messageKind === 'artifact';
    });
  }, [messages, mode, decisionFilter]);

  const showLegacyHint = !dismissedLegacyBanner && (!mySeat || !mySeat.enabled || !hasLocalSyncRoot);

  return (
    <div
      className={`chat-room-shell ${dragOver ? 'chat-room-drag-over' : ''}`}
      onDragOver={(e) => {
        if (mode !== 'chat') return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={mode === 'chat' ? handleDrop : undefined}
    >
      {error && <ErrorBanner message={error} onRetry={() => setError(null)} retryLabel="关闭" />}

      {/* 老用户平滑兼容：非阻塞顶部轻提示 */}
      {showLegacyHint && (
        <div className="chat-legacy-banner" role="status">
          <div className="chat-legacy-banner-text">
            {!mySeat || !mySeat.enabled
              ? `尚未为「${projectName}」启用你的本机 Agent 席位，启用后队友在群里 @你的Agent 时可自动查代码回复。`
              : `「${projectName}」尚未绑定本地代码目录，绑定后本机 Runner 才能自动读代码答疑。`}
          </div>
          <div className="chat-legacy-banner-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={openSeatModal}>
              {mySeat ? '管理我的 Agent 席位' : '启用我的 Agent 席位'}
            </button>
            {!hasLocalSyncRoot && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenSettings}>
                去设置绑定目录
              </button>
            )}
            <button
              type="button"
              className="chat-banner-dismiss"
              onClick={() => setDismissedLegacyBanner(true)}
              aria-label="暂时忽略"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {/* 自动接力中状态条 + 一键中止 */}
      {activeTasks.length > 0 && (
        <div className="chat-runner-bar" role="status">
          <div className="chat-runner-bar-title">自动接力中（{activeTasks.length}）</div>
          <div className="chat-runner-task-list">
            {activeTasks.map((task) => {
              const seat = seatsById.get(task.seatId);
              const label = seat ? seat.displayName : '项目 Agent';
              return (
                <div key={task.id} className="chat-runner-task-chip">
                  <span className="chat-online-dot online" aria-hidden="true" />
                  <span>
                    {label} · {runnerTaskStatusText(task.status)}（第 {task.round}/3 轮）
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm chat-runner-cancel-btn"
                    disabled={cancelingTaskId === task.id}
                    onClick={() => void handleCancelTask(task.id)}
                  >
                    {cancelingTaskId === task.id ? '中止中...' : '中止'}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 待我拍板 / 产出子筛选 */}
      {mode === 'decisions' && (
        <div className="chat-decisions-toolbar">
          <div className="chat-decisions-pills">
            <button
              type="button"
              className={`chat-filter-pill ${decisionFilter === 'all' ? 'active' : ''}`}
              onClick={() => setDecisionFilter('all')}
            >
              全部待办与产出
            </button>
            <button
              type="button"
              className={`chat-filter-pill ${decisionFilter === 'decisions' ? 'active' : ''}`}
              onClick={() => setDecisionFilter('decisions')}
            >
              待我拍板
            </button>
            <button
              type="button"
              className={`chat-filter-pill ${decisionFilter === 'artifacts' ? 'active' : ''}`}
              onClick={() => setDecisionFilter('artifacts')}
            >
              最新产出
            </button>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={openSeatModal}>
            我的 Agent 席位
          </button>
        </div>
      )}

      {/* 群内在线 Agent 席位概览条 */}
      {mode === 'chat' && (
        <div className="chat-seats-strip">
          <div className="chat-seats-list">
            <span className="chat-seats-label">群内 Agent：</span>
            {seats.length === 0 ? (
              <span className="chat-seats-empty">暂无已注册 Agent 席位</span>
            ) : (
              seats.map((seat) => (
                <button
                  key={seat.id}
                  type="button"
                  className="chat-seat-pill"
                  title={`点击 @${seat.displayName}（${seat.roleLabel} · ${seat.online ? '本机在线' : '离线，消息将进待处理队列'}）`}
                  onClick={() => {
                    const token = `@${seat.displayName} `;
                    setDraft((prev) => (prev ? `${prev}${prev.endsWith(' ') ? '' : ' '}${token}` : token));
                    setTrackedMentions((prev) => [
                      ...prev,
                      { kind: 'agent', id: seat.id, label: seat.displayName }
                    ]);
                    textareaRef.current?.focus();
                  }}
                >
                  <span className={`chat-online-dot ${seat.online ? 'online' : 'offline'}`} />
                  <span>{seat.displayName}</span>
                </button>
              ))
            )}
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={openSeatModal}>
            {mySeat ? '我的 Agent 席位' : '+ 加入我的 Agent'}
          </button>
        </div>
      )}

      {/* 消息流 */}
      <div className="chat-message-list" ref={listRef}>
        {loading && messages.length === 0 ? (
          <div className="chat-empty-state">正在加载项目群消息...</div>
        ) : displayedMessages.length === 0 ? (
          <div className="chat-empty-state">
            {mode === 'chat'
              ? '还没有群消息。试试直接发一句需求，或输入 @ 唤醒队友的本机 Agent 查代码。'
              : '当前没有待拍板或待验收产出。'}
          </div>
        ) : (
          <>
            {mode === 'chat' && hasMore && (
              <div className="chat-load-more">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={loadingOlder}
                  onClick={() => void loadOlder()}
                >
                  {loadingOlder ? '加载中...' : '加载更早消息'}
                </button>
              </div>
            )}

            {displayedMessages.map((msg) => {
              const badge = messageKindBadge(msg.messageKind);
              const isMine = msg.senderType === 'user' && msg.senderUserId === connection.userId;
              const isHighlighted = highlightedId === msg.id;
              return (
                <article
                  key={msg.id}
                  data-message-id={msg.id}
                  className={[
                    'chat-msg-card',
                    msg.senderType === 'agent' ? 'chat-msg-agent' : 'chat-msg-user',
                    isMine ? 'chat-msg-mine' : '',
                    msg.messageKind === 'decision_needed' ? 'chat-msg-decision' : '',
                    msg.messageKind === 'artifact' ? 'chat-msg-artifact' : '',
                    isHighlighted ? 'chat-msg-highlighted' : ''
                  ].filter(Boolean).join(' ')}
                >
                  <header className="chat-msg-header">
                    <div className="chat-msg-author">
                      <span className="chat-msg-name">{msg.senderName}</span>
                      {msg.senderType === 'agent' && (
                        <span className="chat-role-badge chat-role-agent">Agent</span>
                      )}
                      {badge && (
                        <span className={`chat-role-badge ${badge.className}`}>{badge.label}</span>
                      )}
                      {msg.round > 0 && (
                        <span className="chat-round-tag">第 {msg.round} 轮</span>
                      )}
                    </div>
                    <div className="chat-msg-meta">
                      <time className="chat-msg-time">{formatChatTime(msg.createdAt)}</time>
                      {mode === 'chat' ? (
                        <button
                          type="button"
                          className="chat-msg-action-btn"
                          onClick={() => {
                            setReplyTarget(msg);
                            textareaRef.current?.focus();
                          }}
                        >
                          引用回复
                        </button>
                      ) : (
                        <div className="chat-decision-actions">
                          <button
                            type="button"
                            className="chat-msg-action-btn"
                            onClick={() => onJumpToChatMessage?.(msg.id)}
                          >
                            定位到群聊
                          </button>
                          <button
                            type="button"
                            className="chat-msg-action-btn"
                            onClick={() => {
                              setReplyTarget(msg);
                              onJumpToChatMessage?.(msg.id);
                            }}
                          >
                            引用拍板
                          </button>
                        </div>
                      )}
                    </div>
                  </header>

                  {msg.replyTo && (
                    <button
                      type="button"
                      className="chat-reply-quote"
                      onClick={() => {
                        if (mode === 'chat') {
                          scrollToMessage(msg.replyTo!.id);
                        } else {
                          onJumpToChatMessage?.(msg.replyTo!.id);
                        }
                      }}
                      title="点击跳回原消息"
                    >
                      <span className="chat-reply-quote-author">
                        回复 {msg.replyTo.senderName}
                        {msg.replyTo.senderType === 'agent' ? '（Agent）' : ''}：
                      </span>
                      <span className="chat-reply-quote-text">
                        {msg.replyTo.excerpt || (msg.replyTo.hasAttachments ? '[图片]' : '原消息')}
                      </span>
                    </button>
                  )}

                  <div className="chat-msg-body">
                    <SimpleMarkdown>{msg.content}</SimpleMarkdown>
                  </div>

                  {msg.attachments.length > 0 && (
                    <div className="chat-msg-attachments">
                      {msg.attachments.map((att) => (
                        <ChatAttachmentThumb
                          key={att.id}
                          connection={connection}
                          projectId={projectId}
                          attachment={att}
                          onPreview={(url, filename) => setLightbox({ url, filename })}
                        />
                      ))}
                    </div>
                  )}
                </article>
              );
            })}
          </>
        )}
      </div>

      {/* 发送区（仅群聊视图） */}
      {mode === 'chat' && (
        <div className="chat-composer">
          {replyTarget && (
            <div className="chat-composer-reply">
              <span className="chat-composer-reply-text">
                引用 {replyTarget.senderName}：{replyTarget.content.slice(0, 80)}
              </span>
              <button
                type="button"
                className="chat-banner-dismiss"
                onClick={() => setReplyTarget(null)}
                aria-label="取消引用"
              >
                ×
              </button>
            </div>
          )}

          {pendingAttachments.length > 0 && (
            <div className="chat-pending-attachments">
              {pendingAttachments.map(({ attachment, previewUrl }) => (
                <div key={attachment.id} className="chat-pending-chip">
                  <img src={previewUrl} alt={attachment.filename} />
                  <button
                    type="button"
                    className="chat-pending-remove"
                    onClick={() => removePendingAttachment(attachment.id)}
                    aria-label="移除图片"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="chat-composer-input-wrap">
            {mentionTrigger && mentionCandidates.length > 0 && (
              <div className="chat-mention-popover" role="listbox" aria-label="选择要 @ 的成员或 Agent">
                {mentionCandidates.map((candidate, idx) => (
                  <button
                    key={`${candidate.kind}:${candidate.id}`}
                    type="button"
                    role="option"
                    aria-selected={idx === mentionIndex}
                    className={`chat-mention-option ${idx === mentionIndex ? 'active' : ''}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyMentionCandidate(candidate);
                    }}
                  >
                    <span className="chat-mention-main">
                      {candidate.kind === 'agent' && (
                        <span className={`chat-online-dot ${candidate.online ? 'online' : 'offline'}`} />
                      )}
                      <span>{candidate.label}</span>
                    </span>
                    <span className="chat-mention-sub">{candidate.subtitle}</span>
                  </button>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              className="chat-composer-textarea"
              rows={3}
              placeholder="输入消息，输入 @ 可唤醒队友的本机 Agent；支持直接粘贴或拖拽截图（Enter 发送，Shift+Enter 换行）"
              value={draft}
              onChange={(e) => handleDraftChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
              onKeyDown={handleComposerKeyDown}
              onPaste={handlePaste}
            />
          </div>

          <div className="chat-composer-actions">
            <div className="chat-composer-tools">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  e.target.value = '';
                  if (files.length > 0) void handleUploadFiles(files);
                }}
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploadingCount > 0}
              >
                {uploadingCount > 0 ? `上传中(${uploadingCount})...` : '粘贴 / 上传图片'}
              </button>
              <select
                className="chat-kind-select"
                value={messageKind}
                onChange={(e) => setMessageKind(e.target.value as ChatMessageKind)}
                aria-label="消息类型"
              >
                <option value="chat">普通消息</option>
                <option value="handoff">结构化交接</option>
                <option value="decision_needed">需要拍板</option>
                <option value="artifact">提交产出</option>
              </select>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={sending || uploadingCount > 0 || (!draft.trim() && pendingAttachments.length === 0)}
              onClick={() => void handleSend()}
            >
              {sending ? '发送中...' : '发送'}
            </button>
          </div>
        </div>
      )}

      {/* 图片大图预览 */}
      {lightbox && (
        <Modal title={lightbox.filename} onClose={() => setLightbox(null)}>
          <div className="chat-lightbox-wrap">
            <img src={lightbox.url} alt={lightbox.filename} className="chat-lightbox-img" />
          </div>
        </Modal>
      )}

      {/* 本机 Agent 席位快捷配置 */}
      {seatModalOpen && (
        <Modal title={`配置「${projectName}」本机 Agent 席位`} onClose={() => setSeatModalOpen(false)}>
          <div className="chat-seat-form">
            <div className="form-group">
              <label>Agent 群内名称</label>
              <input
                type="text"
                value={seatDisplayName}
                onChange={(e) => setSeatDisplayName(e.target.value)}
                placeholder="例如：张三·后端Agent"
              />
            </div>
            <div className="form-group">
              <label>职责角色标签</label>
              <input
                type="text"
                value={seatRoleLabel}
                onChange={(e) => setSeatRoleLabel(e.target.value)}
                placeholder="例如：产品 / 后端 / 前端"
              />
            </div>
            <div className="form-group">
              <label>后台执行器模式</label>
              <select
                value={seatRunnerMode}
                onChange={(e) => setSeatRunnerMode(e.target.value as RunnerMode)}
              >
                <option value="builtin_readonly">内置只读 Runner（服务端代理模型，成员零配置）</option>
                <option value="cli">本机 CLI 适配器（后续 M2 扩展）</option>
              </select>
            </div>
            <label className="chat-seat-checkbox">
              <input
                type="checkbox"
                checked={seatEnabled}
                onChange={(e) => setSeatEnabled(e.target.checked)}
              />
              <span>在项目群中启用我的 Agent 席位（允许队友 @ 唤醒）</span>
            </label>
            <div className="chat-seat-form-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setSeatModalOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={savingSeat}
                onClick={() => void handleSaveSeat()}
              >
                {savingSeat ? '保存中...' : '保存席位'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
