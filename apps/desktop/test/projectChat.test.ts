import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CHAT_MAX_IMAGE_BYTES,
  detectMentionTrigger,
  extractUsedMentions,
  filterMentionCandidates,
  insertMentionToken,
  isActiveRunnerTaskStatus,
  isChatWsEventType,
  mergeChatMessages,
  normalizeAgentSeat,
  normalizeChatMessage,
  normalizeRunnerTask,
  shouldNotifyChatMessage,
  validateChatImageFile,
  type AgentSeat,
  type ChatMessage,
  type MentionCandidate
} from '../src/lib/projectChat.ts';

test('normalizeChatMessage 正确解析 M1-0 契约字段（含引用、@、附件、round）', () => {
  const msg = normalizeChatMessage({
    id: 'msg-2',
    projectId: 'proj-1',
    senderUserId: 'u-1',
    senderType: 'agent',
    senderAgentSeatId: 'seat-1',
    senderName: '张三的 AI',
    content: '已排查完成，@李四 请拍板',
    messageKind: 'decision_needed',
    replyTo: {
      id: 'msg-1',
      senderName: '李四',
      senderType: 'user',
      excerpt: '登录接口 500 帮忙看下',
      hasAttachments: true
    },
    mentions: [{ kind: 'user', id: 'u-2', label: '李四' }],
    attachments: [
      {
        id: 'att-1',
        filename: 'error.png',
        mimeType: 'image/png',
        mediaKind: 'image',
        sizeBytes: 2048,
        url: '/api/projects/proj-1/chat/attachments/att-1',
        thumbUrl: '/api/projects/proj-1/chat/attachments/att-1?variant=thumb'
      }
    ],
    rootThreadId: 'msg-1',
    round: 2,
    createdAt: '2026-12-23T04:10:00.000Z'
  });

  assert.ok(msg);
  assert.equal(msg.id, 'msg-2');
  assert.equal(msg.senderType, 'agent');
  assert.equal(msg.messageKind, 'decision_needed');
  assert.equal(msg.replyTo?.id, 'msg-1');
  assert.equal(msg.replyTo?.hasAttachments, true);
  assert.equal(msg.mentions.length, 1);
  assert.equal(msg.attachments.length, 1);
  assert.equal(msg.attachments[0]?.thumbUrl, '/api/projects/proj-1/chat/attachments/att-1?variant=thumb');
  assert.equal(msg.rootThreadId, 'msg-1');
  assert.equal(msg.round, 2);
});

test('mergeChatMessages 去重并严格按 createdAt 升序排列', () => {
  const m1 = normalizeChatMessage({
    id: 'm1',
    projectId: 'p1',
    senderUserId: 'u1',
    senderType: 'user',
    senderName: 'A',
    content: 'older',
    createdAt: '2026-12-23T04:00:00.000Z'
  }) as ChatMessage;
  const m2 = normalizeChatMessage({
    id: 'm2',
    projectId: 'p1',
    senderUserId: 'u2',
    senderType: 'agent',
    senderName: 'B',
    content: 'newer',
    createdAt: '2026-12-23T04:05:00.000Z'
  }) as ChatMessage;
  const m2Updated = normalizeChatMessage({
    id: 'm2',
    projectId: 'p1',
    senderUserId: 'u2',
    senderType: 'agent',
    senderName: 'B',
    content: 'newer-updated',
    createdAt: '2026-12-23T04:05:00.000Z'
  }) as ChatMessage;

  const merged = mergeChatMessages([m2], [m1, m2Updated]);
  assert.deepEqual(merged.map((item) => item.id), ['m1', 'm2']);
  assert.equal(merged[1]?.content, 'newer-updated');
});

test('@ 触发检测、候选筛选（含 Agent 在线/离线态）、插入与发送提取', () => {
  assert.deepEqual(detectMentionTrigger('请 @前', 4), { query: '前', start: 2, end: 4 });
  assert.equal(detectMentionTrigger('test@example.com', 16), null);

  const seats: AgentSeat[] = [
    normalizeAgentSeat({
      id: 'seat-on',
      ownerUserId: 'u2',
      ownerName: '赵六',
      displayName: '前端AI',
      roleLabel: '前端',
      runnerMode: 'builtin_readonly',
      enabled: true,
      online: true,
      activeTaskCount: 0
    })!,
    normalizeAgentSeat({
      id: 'seat-off',
      ownerUserId: 'u1',
      ownerName: '王五',
      displayName: '后端AI',
      roleLabel: '后端',
      runnerMode: 'builtin_readonly',
      enabled: true,
      online: false,
      activeTaskCount: 0
    })!
  ];

  const options = filterMentionCandidates(
    '',
    [
      { userId: 'u1', name: '王五' },
      { userId: 'u2', name: '赵六' }
    ],
    seats
  );
  assert.equal(options[0]?.kind, 'agent');
  assert.equal(options[0]?.id, 'seat-on');
  assert.equal(options[0]?.online, true);
  assert.equal(options[1]?.kind, 'agent');
  assert.equal(options[1]?.online, false);
  assert.equal(options[2]?.kind, 'user');

  const trigger = detectMentionTrigger('帮我看下 @前', 7)!;
  const picked = options[0] as MentionCandidate;
  const applied = insertMentionToken('帮我看下 @前', trigger, picked);
  assert.equal(applied.nextText, '帮我看下 @前端AI ');

  const active = extractUsedMentions(applied.nextText, [
    applied.mention,
    { kind: 'user', id: 'u1', label: '王五' }
  ]);
  assert.deepEqual(active, [{ kind: 'agent', id: 'seat-on', label: '前端AI' }]);
});

test('validateChatImageFile 仅放行 PNG/JPEG/WEBP/GIF ≤10MB，拦截 SVG/HTML 和超限文件', () => {
  assert.equal(validateChatImageFile({ name: 'shot.png', type: 'image/png', size: 1024 }), null);
  assert.equal(validateChatImageFile({ name: 'pic.webp', type: 'image/webp', size: 2048 }), null);
  assert.ok(validateChatImageFile({ name: 'evil.svg', type: 'image/svg+xml', size: 512 }));
  assert.ok(validateChatImageFile({ name: 'evil.html', type: 'text/html', size: 512 }));
  assert.ok(validateChatImageFile({ name: 'huge.png', type: 'image/png', size: CHAT_MAX_IMAGE_BYTES + 1 })?.includes('10MB'));
});

test('shouldNotifyChatMessage 静默普通闲聊，仅提醒 @我、待我拍板和产出', () => {
  const base = normalizeChatMessage({
    id: 'm10',
    projectId: 'p1',
    senderUserId: 'u-other',
    senderType: 'user',
    senderName: '同事',
    content: '收到',
    messageKind: 'chat',
    createdAt: '2026-12-23T04:10:00.000Z'
  }) as ChatMessage;

  assert.equal(shouldNotifyChatMessage(base, 'u-me').notify, false);
  assert.equal(shouldNotifyChatMessage({ ...base, senderUserId: 'u-me', messageKind: 'decision_needed' }, 'u-me').notify, false);
  assert.equal(shouldNotifyChatMessage({ ...base, messageKind: 'decision_needed' }, 'u-me').notify, true);
  assert.equal(shouldNotifyChatMessage({ ...base, messageKind: 'artifact' }, 'u-me').notify, true);
  assert.equal(
    shouldNotifyChatMessage({ ...base, mentions: [{ kind: 'user', id: 'u-me', label: '我' }] }, 'u-me').notify,
    true
  );
});

test('normalizeRunnerTask 与 WS 事件类型判断符合 M1-0 契约', () => {
  const task = normalizeRunnerTask({
    id: 'task-1',
    projectId: 'p1',
    seatId: 'seat-1',
    seatDisplayName: '前端AI',
    status: 'running',
    round: 2,
    maxRounds: 3
  });
  assert.ok(task);
  assert.equal(task.status, 'running');
  assert.equal(task.round, 2);
  assert.equal(task.seatId, 'seat-1');
  assert.equal(isActiveRunnerTaskStatus(task.status), true);
  assert.equal(isActiveRunnerTaskStatus('completed'), false);

  assert.equal(isChatWsEventType('chat:message_created'), true);
  assert.equal(isChatWsEventType('agent_seat:presence'), true);
  assert.equal(isChatWsEventType('runner:task_updated'), true);
  assert.equal(isChatWsEventType('document:updated'), false);
});

test('M1-5 /admin AI 模型配置页面与脚本满足 M1-0 契约与 CSP 安全约束', () => {
  const adminHtmlPath = path.resolve(process.cwd(), '../server/public/admin/index.html');
  const adminJsPath = path.resolve(process.cwd(), '../server/public/admin/app.js');
  const html = fs.readFileSync(adminHtmlPath, 'utf8');
  const js = fs.readFileSync(adminJsPath, 'utf8');

  assert.match(html, /id="ai-base-url"/);
  assert.match(html, /id="ai-model"/);
  assert.match(html, /id="ai-max-tokens"/);
  assert.match(html, /id="ai-api-key"/);
  assert.match(html, /id="ai-clear-key"/);
  assert.match(html, /id="ai-test-form"/);
  assert.match(html, /id="ai-source-badge"/);

  assert.match(js, /\/api\/admin\/settings\/ai\/test/);
  assert.match(js, /clearApiKey/);
  assert.doesNotMatch(js, /innerHTML\s*=/);
  assert.doesNotMatch(html, /onclick=|onload=|javascript:/i);
});
