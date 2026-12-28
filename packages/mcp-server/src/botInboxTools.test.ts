import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import {
  BOT_TASKS_RESOURCE_URI,
  BotTaskChannelBridge,
  buildWsUrl,
  formatClaudeChannelNotification,
  gteamBotInbox,
  gteamPollBotEvents,
  isChannelModeEnabled
} from './botInboxTools.js';

function createMockApi() {
  const calls: Array<{ method: string; url: string; payload?: any }> = [];
  const api: any = {
    async get(url: string, opts?: any) {
      calls.push({ method: 'GET', url, payload: opts?.params });
      if (url === '/api/me/bot-tasks') {
        return {
          data: {
            success: true,
            data: [{ id: 'task-1', projectId: 'proj-1', decisionStatus: 'pending_claim', summary: '测试任务' }]
          }
        };
      }
      return { data: { success: true, data: { messages: [{ id: 'msg-1', content: '@Bob_bot 帮忙看看' }] } } };
    },
    async post(url: string, body?: any) {
      calls.push({ method: 'POST', url, payload: body });
      return { data: { success: true, data: { id: 'task-1', ok: true, ...body } } };
    }
  };
  return { api, calls };
}

test('gteam_bot_inbox supports list / claim / complete / context', async () => {
  const { api, calls } = createMockApi();

  const listed = await gteamBotInbox(api, { action: 'list', status: 'open' });
  assert.equal(listed.length, 1);
  assert.equal(calls[0].url, '/api/me/bot-tasks');

  const claimed = await gteamBotInbox(api, {
    action: 'claim',
    projectId: 'proj-1',
    taskId: 'task-1',
    claimedBy: 'claude-code'
  });
  assert.equal(claimed.claimedBy, 'claude-code');
  assert.equal(calls[1].url, '/api/projects/proj-1/runner-tasks/task-1/claim');

  const completed = await gteamBotInbox(api, {
    action: 'complete',
    projectId: 'proj-1',
    taskId: 'task-1',
    resultMarkdown: '## 结论\n已完成'
  });
  assert.equal(completed.resultMarkdown, '## 结论\n已完成');
  assert.equal(calls[2].url, '/api/projects/proj-1/runner-tasks/task-1/complete');

  const ctx = await gteamBotInbox(api, {
    action: 'context',
    projectId: 'proj-1',
    taskId: 'task-1'
  });
  assert.equal(ctx.task.id, 'task-1');
  assert.equal(ctx.recentMessages.length, 1);
});

test('channel mode detection, WS url conversion, and claude/channel notification format', () => {
  assert.equal(isChannelModeEnabled(['node', 'cli.js', '--channel'], {}), true);
  assert.equal(isChannelModeEnabled(['node', 'cli.js'], { GTEAM_MCP_CHANNEL: '1' }), true);
  assert.equal(isChannelModeEnabled(['node', 'cli.js'], {}), false);
  assert.equal(buildWsUrl('https://s5.qikangkang.com:18443/'), 'wss://s5.qikangkang.com:18443/ws');
  assert.equal(buildWsUrl('http://127.0.0.1:3001'), 'ws://127.0.0.1:3001/ws');
  assert.equal(BOT_TASKS_RESOURCE_URI, 'gteam://me/bot-tasks');

  const note = formatClaudeChannelNotification({
    taskId: 'task-42',
    projectId: 'proj-9',
    seatHandle: 'Hunter_bot',
    triggerMessageId: 'msg-7',
    content: '@Hunter_bot 整理发版清单',
    topics: ['发版清单']
  });
  assert.equal(note.method, 'notifications/claude/channel');
  assert.equal(note.params.meta.task_id, 'task-42');
  assert.equal(note.params.meta.topics, '发版清单');
  assert.ok(note.params.content.includes('gteam_bot_inbox'));
});

test('BotTaskChannelBridge real WS handshake, payload dispatch, cross-user filter & dedup', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/ws' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address() as { port: number };
  const serverUrl = `http://127.0.0.1:${addr.port}`;

  const channelNotes: any[] = [];
  const resourceUpdates: string[] = [];

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'auth' && msg.token === 'tok-b') {
        ws.send(JSON.stringify({ type: 'auth_success', userId: 'user-b' }));
        // 1) 跨用户团队广播必须被忽略
        ws.send(JSON.stringify({
          type: 'runner:task_updated',
          payload: { id: 'task-other', projectId: 'proj-1', ownerUserId: 'user-a', status: 'queued', decisionStatus: 'pending_claim' }
        }));
        // 2) 定向 runner:task_dispatch（真实服务端 payload 结构）必须触发通知
        ws.send(JSON.stringify({
          type: 'runner:task_dispatch',
          projectId: 'proj-1',
          payload: {
            taskId: 'task-b-1',
            id: 'task-b-1',
            projectId: 'proj-1',
            ownerUserId: 'user-b',
            seatHandle: 'Bob_bot',
            triggerMessageId: 'msg-99',
            content: '@Bob_bot 核对 #发版',
            topics: ['发版'],
            status: 'queued',
            decisionStatus: 'pending_claim'
          }
        }));
        // 3) 同一 taskId 紧随的 runner:task_updated 必须去重，不重复推送
        ws.send(JSON.stringify({
          type: 'runner:task_updated',
          payload: { id: 'task-b-1', projectId: 'proj-1', ownerUserId: 'user-b', status: 'queued', decisionStatus: 'pending_claim' }
        }));
      }
    });
  });

  const bridge = new BotTaskChannelBridge({
    serverUrl,
    getToken: () => 'tok-b',
    enableClaudeChannel: true,
    onChannelNotification: (note) => channelNotes.push(note),
    onResourceUpdated: (uri) => resourceUpdates.push(uri)
  });
  bridge.setResourceSubscribed(true);
  bridge.start();

  const deadline = Date.now() + 2000;
  while (channelNotes.length < 1 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 80));

  bridge.stop();
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));

  assert.equal(channelNotes.length, 1);
  assert.equal(channelNotes[0].method, 'notifications/claude/channel');
  assert.equal(channelNotes[0].params.meta.task_id, 'task-b-1');
  assert.equal(channelNotes[0].params.meta.topics, '发版');
  assert.deepEqual(resourceUpdates, [BOT_TASKS_RESOURCE_URI]);
});

test('gteam_poll_bot_events 支持游标、过滤参数、waitSeconds 转 waitMs 及长超时设置', async () => {
  const calls: Array<{ url: string; params: any; timeout: number }> = [];
  const api: any = {
    async get(url: string, opts?: any) {
      calls.push({ url, params: opts?.params, timeout: opts?.timeout });
      return {
        data: {
          success: true,
          data: {
            events: [
              { id: 12, cursor: '12', eventType: 'chat.reply', botHandle: 'Bob_bot', content: '继续追问' }
            ],
            nextCursor: '12',
            hasMore: false
          }
        }
      };
    }
  };

  const res = await gteamPollBotEvents(api, {
    cursor: '10',
    botHandle: 'Bob_bot',
    projectId: 'proj-1',
    limit: 50,
    waitSeconds: 20
  });
  assert.equal(res.nextCursor, '12');
  assert.equal(res.events.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/bots/events');
  assert.deepEqual(calls[0].params, {
    since: '10',
    botHandle: 'Bob_bot',
    projectId: 'proj-1',
    limit: 50,
    waitMs: 20000
  });
  assert.ok(calls[0].timeout >= 30000);

  // waitMs 上限收敛到 25000
  await gteamPollBotEvents(api, { since: '12', waitMs: 99999 });
  assert.equal(calls[1].params.waitMs, 25000);
  assert.ok(calls[1].timeout >= 35000);
});

test('gteam_bot_inbox complete 支持 publishToChat 透传', async () => {
  const { api, calls } = createMockApi();
  await gteamBotInbox(api, {
    action: 'complete',
    projectId: 'proj-1',
    taskId: 'task-1',
    resultMarkdown: '产出正文',
    publishToChat: true
  });
  assert.equal(calls[0].url, '/api/projects/proj-1/runner-tasks/task-1/complete');
  assert.equal(calls[0].payload.publishToChat, true);
});
