import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { GteamMCPServer } from './index.ts';
import {
  ALLOWED_RULE_TARGETS,
  COMPACT_TOOL_NAMES,
  GTEAM_BLOCK_BEGIN,
  GTEAM_BLOCK_END,
  buildToolsForProfile,
  compactTools,
  detectSecretLikeContent,
  gteamChatRead,
  gteamChatSend,
  gteamBotAvatar,
  taskCheckpoint,
  gteamSetReplyingStatus,
  gteamContext,
  gteamRulesSync,
  resolveMcpProfile,
  syncAgentRules
} from './compactTools.ts';

type SeenRequest = {
  method: string;
  url: string;
  body: any;
};

async function startMock(handler?: (req: SeenRequest) => unknown) {
  const seen: SeenRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const entry: SeenRequest = {
        method: req.method || 'GET',
        url: req.url || '',
        body: req.headers['content-type']?.startsWith('multipart/form-data') ? raw : raw ? JSON.parse(raw) : undefined
      };
      seen.push(entry);
      const payload = handler
        ? handler(entry)
        : { success: true, data: { ok: true } };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  return {
    seen,
    url,
    api: axios.create({ baseURL: url }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function makeServer(serverUrl: string) {
  return new GteamMCPServer({
    teams: [{ serverUrl, token: 'test-token', teamName: 'demo' }],
    defaultTeam: serverUrl
  });
}

function makeTempRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-repo-'));
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  return repo;
}

test('任务检查点保留版本、接手参数，缺少版本时拒绝发请求', async () => {
  const mock = await startMock();
  const projectId = 'demo';
  const checkpointId = 'abc';
  try {
    await taskCheckpoint(mock.api, { action: 'checkpoints', projectId, checkpointId, history: true });
    assert.equal(mock.seen[0].url, '/api/projects/demo/checkpoints?checkpointId=abc&history=true');
    const snapshot = { title: '验收', next: '复查' };
    await taskCheckpoint(mock.api, { action: 'checkpoint', projectId, snapshot, checkpointStatus: 'handoff' }, 'Agent A');
    assert.deepEqual(mock.seen[1].body, { snapshot, status: 'handoff', agentName: 'Agent A', claim: false });
    await taskCheckpoint(mock.api, { action: 'resume', projectId, checkpointId, revision: 3 }, 'Agent B');
    assert.deepEqual(mock.seen[2].body, { checkpointId, revision: 3, agentName: 'Agent B', claim: true });
    await assert.rejects(taskCheckpoint(mock.api, { action: 'resume', projectId, checkpointId }), /revision/);
    assert.equal(mock.seen.length, 3);
  } finally {
    await mock.close();
  }
});

const SAMPLE_MARKDOWN = '# GTeam 协作规则\n\n请使用 gteam_* 工具。\n';

test('profile: 默认 compact 只暴露 8 个 gteam_* 工具', () => {
  assert.equal(resolveMcpProfile({}), 'compact');
  assert.equal(resolveMcpProfile({ GTEAM_MCP_PROFILE: 'compact' }), 'compact');
  assert.equal(resolveMcpProfile({ GTEAM_MCP_PROFILE: 'anything' }), 'compact');
  assert.equal(resolveMcpProfile({ GTEAM_MCP_PROFILE: 'full' }), 'full');

  const tools = compactTools.map((tool) => tool.name);
  assert.deepEqual(tools, [...COMPACT_TOOL_NAMES]);
  assert.equal(tools.length, 13);
  assert.ok(tools.every((name) => name.startsWith('gteam_')));

  const server = makeServer('http://127.0.0.1:1');
  const previous = process.env.GTEAM_MCP_PROFILE;
  try {
    delete process.env.GTEAM_MCP_PROFILE;
    const listed = server.toolsForProfile();
    assert.deepEqual(listed.map((tool) => tool.name), [...COMPACT_TOOL_NAMES]);
  } finally {
    if (previous === undefined) delete process.env.GTEAM_MCP_PROFILE;
    else process.env.GTEAM_MCP_PROFILE = previous;
  }
});

test('profile: full 同时包含 8 个 compact 工具和 legacy 工具', () => {
  const server = makeServer('http://127.0.0.1:1');
  const full = server.toolsForProfile('full');
  const names = full.map((tool) => tool.name);
  for (const name of COMPACT_TOOL_NAMES) {
    assert.ok(names.includes(name), `缺少 compact 工具 ${name}`);
  }
  for (const legacy of ['list_teams', 'list_projects', 'get_project_context', 'search_docs', 'read_doc', 'write_doc', 'apply_repo_rules', 'report_progress']) {
    assert.ok(names.includes(legacy), `缺少 legacy 工具 ${legacy}`);
  }
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.length > 10);

  const built = buildToolsForProfile(
    [{ name: 'legacy_tool', description: 'x', inputSchema: { type: 'object', properties: {} } }],
    'full'
  );
  assert.ok(built.some((tool) => tool.name === 'legacy_tool'));
  assert.equal(built.filter((tool) => tool.name.startsWith('gteam_')).length, COMPACT_TOOL_NAMES.length);
});

test('gteam_context: 无 projectId 列出 teams/projects；有 projectId 拉取上下文/角色/席位/规则摘要', async () => {
  const mock = await startMock((req) => {
    if (req.url === '/api/teams') return { success: true, data: [{ id: 't1' }] };
    if (req.url === '/api/projects') return { success: true, data: [{ id: 'p1' }] };
    if (req.url === '/api/projects/p1') return { success: true, data: { id: 'p1', name: '项目一' } };
    if (req.url === '/api/auth/member-role') return { success: true, data: { role: '后端' } };
    if (req.url === '/api/projects/p1/agent-seats') return { success: true, data: [{ id: 's1' }] };
    if (req.url === '/api/projects/p1/agent-rules') {
      return {
        success: true,
        data: {
          version: 'v0.6-m2',
          targets: [...ALLOWED_RULE_TARGETS],
          markdown: SAMPLE_MARKDOWN
        }
      };
    }
    return { success: true, data: null };
  });
  try {
    const configuredTeams = [{ serverUrl: "http://127.0.0.1:3000", teamName: "Demo", isDefault: true }];
    const summary = await gteamContext(mock.api, {}, configuredTeams);
    assert.deepEqual(summary.teams, configuredTeams);
    assert.deepEqual(summary.projects, [{ id: 'p1' }]);
    assert.deepEqual(mock.seen.map((r) => r.url), ['/api/projects']);

    mock.seen.length = 0;
    const detail = await gteamContext(mock.api, { projectId: 'p1' });
    assert.equal(detail.projectId, 'p1');
    assert.deepEqual(detail.project, { id: 'p1', name: '项目一' });
    assert.deepEqual(detail.role, { role: '后端' });
    assert.deepEqual(detail.agentSeats, [{ id: 's1' }]);
    assert.equal(detail.rules.version, 'v0.6-m2');
    assert.deepEqual(detail.rules.targets, [...ALLOWED_RULE_TARGETS]);
    assert.ok(detail.rules.markdownPreview.includes('GTeam 协作规则'));
    assert.deepEqual(
      mock.seen.map((r) => r.url).sort(),
      [
        '/api/auth/member-role',
        '/api/projects/p1',
        '/api/projects/p1/agent-rules',
        '/api/projects/p1/agent-seats'
      ]
    );
  } finally {
    await mock.close();
  }
});

test('gteam_chat_read: 调用 GET /api/projects/:projectId/chat/messages 并带 filter/limit/before 参数', async () => {
  const mock = await startMock(() => ({
    success: true,
    data: { messages: [{ id: 'm1', content: 'hello' }], hasMore: false }
  }));
  try {
    const result = await gteamChatRead(mock.api, {
      projectId: 'p1',
      filter: 'decisions',
      limit: 20,
      before: '2026-01-01T00:00:00.000Z'
    });
    assert.deepEqual(result.messages, [{ id: 'm1', content: 'hello' }]);
    assert.equal(mock.seen.length, 1);
    const req = mock.seen[0];
    assert.equal(req.method, 'GET');
    const parsed = new URL(req.url, 'http://localhost');
    assert.equal(parsed.pathname, '/api/projects/p1/chat/messages');
    assert.equal(parsed.searchParams.get('filter'), 'decisions');
    assert.equal(parsed.searchParams.get('limit'), '20');
    assert.equal(parsed.searchParams.get('before'), '2026-01-01T00:00:00.000Z');

    mock.seen.length = 0;
    await gteamChatRead(mock.api, { projectId: 'p1' });
    assert.equal(mock.seen[0].url, '/api/projects/p1/chat/messages');
  } finally {
    await mock.close();
  }
});

test('贴图走图片附件上传，可以单独发送，Bot 换头像不触发发言', async () => {
  const mock = await startMock(() => ({ success: true, data: { id: 'uploaded' } }));
  mock.api.defaults.headers.common['Content-Type'] = 'application/json';
  try {
    await gteamChatSend(mock.api, { projectId: 'demo', sticker: 'yay' });
    assert.equal(mock.seen[0].url, '/api/projects/demo/chat/attachments');
    assert.match(mock.seen[0].body, /filename="gteam-sticker-yay.png"/);
    assert.match(mock.seen[0].body, /Content-Type: image\/png/i);
    assert.deepEqual(mock.seen[1].body, { content: '', asBot: true, attachmentIds: ['uploaded'] });
    await gteamBotAvatar(mock.api, { projectId: 'demo', preset: 'idea' });
    assert.equal(mock.seen[3].method, 'PUT');
    assert.equal(mock.seen[3].url, '/api/projects/demo/agent-seats/me/avatar');
    assert.deepEqual(mock.seen[3].body, { attachmentId: 'uploaded' });
    await gteamBotAvatar(mock.api, { projectId: 'demo', reset: true });
    assert.deepEqual(mock.seen[4].body, { attachmentId: null });
    await assert.rejects(gteamBotAvatar(mock.api, { projectId: 'demo', preset: 'love', reset: true }));
    await assert.rejects(gteamChatSend(mock.api, { projectId: 'demo', sticker: 'like', stickerPath: 'image.jpg' }));
    await assert.rejects(gteamChatSend(mock.api, { projectId: 'demo', sticker: 'constructor' as any }));
    assert.equal(mock.seen.length, 5);
  } finally {
    await mock.close();
  }
});

test('gteam_chat_send: 调用 POST /api/projects/:projectId/chat/messages 并传完整 body', async () => {
  const mock = await startMock((req) => ({
    success: true,
    data: { id: 'm2', content: req.body?.content }
  }));
  try {
    const result = await gteamChatSend(mock.api, {
      projectId: 'p1',
      content: '进展同步',
      replyToMessageId: 'm1',
      mentions: [{ type: 'user', id: 'u1' }],
      attachmentIds: ['a1'],
      messageKind: 'handoff',
      asAgentSeatId: 's1',
      runnerTaskId: 't1'
    });
    assert.equal(result.id, 'm2');
    assert.equal(mock.seen.length, 1);
    const req = mock.seen[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/projects/p1/chat/messages');
    assert.deepEqual(req.body, {
      content: '进展同步',
      replyToMessageId: 'm1',
      mentions: [{ type: 'user', id: 'u1' }],
      attachmentIds: ['a1'],
      messageKind: 'handoff',
      asAgentSeatId: 's1',
      runnerTaskId: 't1'
    });

    mock.seen.length = 0;
    await assert.rejects(() => gteamChatSend(mock.api, { projectId: 'p1', content: '   ' }), /不能为空/);
    // 附件消息允许空正文
    await gteamChatSend(mock.api, { projectId: 'p1', content: '', attachmentIds: ['a1'] });
    assert.equal(mock.seen.length, 1);
  } finally {
    await mock.close();
  }
});

test('gteam_rules_sync: 创建三个目标、包裹标记、幂等更新 .git/info/exclude', async () => {
  const repo = makeTempRepo();
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'node_modules\n');
  const mock = await startMock(() => ({
    success: true,
    data: {
      projectId: 'p1',
      projectName: '项目一',
      version: 'v0.6-m2',
      targets: [...ALLOWED_RULE_TARGETS],
      markdown: SAMPLE_MARKDOWN
    }
  }));
  try {
    const result = await gteamRulesSync(mock.api, { projectId: 'p1', repoPath: repo });
    assert.equal(result.version, 'v0.6-m2');
    assert.deepEqual([...result.targets].sort(), [...ALLOWED_RULE_TARGETS].sort());
    assert.deepEqual([...result.written].sort(), [...ALLOWED_RULE_TARGETS].sort());
    assert.equal(mock.seen[0].url, '/api/projects/p1/agent-rules');

    for (const target of ALLOWED_RULE_TARGETS) {
      const content = fs.readFileSync(path.join(repo, target), 'utf8');
      assert.ok(content.includes(GTEAM_BLOCK_BEGIN));
      assert.ok(content.includes(GTEAM_BLOCK_END));
      assert.ok(content.includes('# GTeam 协作规则'));
      assert.ok(content.indexOf(GTEAM_BLOCK_BEGIN) < content.indexOf(GTEAM_BLOCK_END));
    }

    const excludePath = path.join(repo, '.git', 'info', 'exclude');
    const excludeFirst = fs.readFileSync(excludePath, 'utf8');
    assert.ok(excludeFirst.startsWith('node_modules\n'));
    for (const target of ALLOWED_RULE_TARGETS) {
      assert.equal(excludeFirst.split('\n').filter((line) => line === target).length, 1);
    }

    // 再次同步：内容不变、exclude 不重复追加
    const second = syncAgentRules({ repoPath: repo, markdown: SAMPLE_MARKDOWN });
    assert.deepEqual(second.written, []);
    assert.equal(second.unchanged.length, 3);
    assert.deepEqual(second.gitExclude?.added, []);
    const excludeSecond = fs.readFileSync(excludePath, 'utf8');
    assert.equal(excludeSecond, excludeFirst);
  } finally {
    await mock.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('gteam_rules_sync: 重新同步只替换标记之间，100% 保留标记外用户内容', () => {
  const repo = makeTempRepo();
  try {
    const agentsPath = path.join(repo, 'AGENTS.md');
    const userPrefix = '# 用户自己的规则\n\n不要删除我。\n\n';
    const userSuffix = '\n# 尾部用户内容\n保留这段。\n';
    fs.writeFileSync(
      agentsPath,
      `${userPrefix}${GTEAM_BLOCK_BEGIN}\n旧内容\n${GTEAM_BLOCK_END}${userSuffix}`
    );
    const result = syncAgentRules({
      repoPath: repo,
      markdown: SAMPLE_MARKDOWN,
      targets: ['AGENTS.md'],
      addGitExclude: false
    });
    assert.deepEqual(result.written, ['AGENTS.md']);
    const updated = fs.readFileSync(agentsPath, 'utf8');
    assert.ok(updated.startsWith(userPrefix));
    assert.ok(updated.endsWith(userSuffix));
    assert.ok(updated.includes(SAMPLE_MARKDOWN.trim()));
    assert.ok(!updated.includes('旧内容'));

    // 没有标记的已有文件：追加而不覆盖
    const claudePath = path.join(repo, 'CLAUDE.md');
    const existing = '# 我的 Claude 配置\n\nkeep me\n';
    fs.writeFileSync(claudePath, existing);
    syncAgentRules({
      repoPath: repo,
      markdown: SAMPLE_MARKDOWN,
      targets: ['CLAUDE.md'],
      addGitExclude: false
    });
    const appended = fs.readFileSync(claudePath, 'utf8');
    assert.ok(appended.startsWith(existing));
    assert.ok(appended.includes(`${GTEAM_BLOCK_BEGIN}\n${SAMPLE_MARKDOWN.trim()}\n${GTEAM_BLOCK_END}`));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('gteam_rules_sync: 拒绝符号链接目标文件，且不修改仓库外文件', () => {
  const repo = makeTempRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-outside-'));
  try {
    const outsideFile = path.join(outside, 'AGENTS.md');
    fs.writeFileSync(outsideFile, 'outside original\n');
    fs.symlinkSync(outsideFile, path.join(repo, 'AGENTS.md'));
    assert.throws(
      () => syncAgentRules({ repoPath: repo, markdown: SAMPLE_MARKDOWN, targets: ['AGENTS.md'] }),
      /符号链接/
    );
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'outside original\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('gteam_rules_sync: 拒绝符号链接父目录（.cursor 指向仓库外）', () => {
  const repo = makeTempRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-outside-dir-'));
  try {
    fs.symlinkSync(outside, path.join(repo, '.cursor'));
    assert.throws(
      () =>
        syncAgentRules({
          repoPath: repo,
          markdown: SAMPLE_MARKDOWN,
          targets: ['.cursor/rules/gteam.mdc']
        }),
      /符号链接/
    );
    assert.equal(fs.existsSync(path.join(outside, 'rules', 'gteam.mdc')), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('gteam_rules_sync: 拒绝路径穿越、绝对路径与非白名单目标', () => {
  const repo = makeTempRepo();
  try {
    for (const bad of ['../escape.md', '/etc/passwd', 'package.json', '.cursor/../../x.md', 'AGENTS.md/../x', 'sub\\AGENTS.md']) {
      assert.throws(
        () => syncAgentRules({ repoPath: repo, markdown: SAMPLE_MARKDOWN, targets: [bad] }),
        `应拒绝目标: ${bad}`
      );
    }
    // repoPath 不是目录也应拒绝
    const file = path.join(repo, 'not-a-dir.txt');
    fs.writeFileSync(file, 'x');
    assert.throws(() => syncAgentRules({ repoPath: file, markdown: SAMPLE_MARKDOWN }), /不是目录/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('gteam_rules_sync: 拒绝包含疑似令牌/密钥的规则内容', () => {
  const repo = makeTempRepo();
  try {
    const leaked = [
      'Authorization: Bearer abcdefghijklmnop',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop',
      'key sk-abcdefgh12345678',
      'github ghp_abcdefgh12345678',
      'enc:v1:Zm9vYmFy'
    ];
    for (const text of leaked) {
      assert.ok(detectSecretLikeContent(`rule\n${text}\n`) !== null, `应识别敏感内容: ${text}`);
      assert.throws(
        () =>
          syncAgentRules({
            repoPath: repo,
            markdown: `# rules\n${text}\n`,
            targets: ['AGENTS.md'],
            addGitExclude: false
          }),
        /敏感凭据/
      );
      assert.equal(fs.existsSync(path.join(repo, 'AGENTS.md')), false);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('gteam_rules_sync: 非 git 仓库不创建 exclude，不跟随 .git 符号链接', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-plain-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-git-outside-'));
  fs.mkdirSync(path.join(outside, 'info'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'info', 'exclude'), 'keep\n');
  try {
    const result = syncAgentRules({
      repoPath: repo,
      markdown: SAMPLE_MARKDOWN,
      targets: ['AGENTS.md']
    });
    assert.equal(result.gitExclude, null);
    assert.equal(fs.readFileSync(path.join(outside, 'info', 'exclude'), 'utf8'), 'keep\n');

    fs.symlinkSync(outside, path.join(repo, '.git'));
    const withSymlink = syncAgentRules({
      repoPath: repo,
      markdown: SAMPLE_MARKDOWN,
      targets: ['CLAUDE.md']
    });
    assert.equal(withSymlink.gitExclude, null);
    assert.equal(fs.readFileSync(path.join(outside, 'info', 'exclude'), 'utf8'), 'keep\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('gteam_chat_send: 支持传递 asBot / botId / botHandle / taskId 以 Bot 身份发送', async () => {
  const mock = await startMock(() => ({
    success: true,
    data: { id: 'msg-bot-1', senderType: 'agent', senderName: 'Bob_bot' }
  }));
  try {
    const res = await gteamChatSend(mock.api, {
      projectId: 'p1',
      content: '已处理完毕',
      replyToMessageId: 'm0',
      asBot: true,
      botId: 'seat-1',
      botHandle: 'Bob_bot',
      taskId: 'task-1'
    });
    assert.equal(res.senderType, 'agent');
    assert.equal(mock.seen.length, 1);
    assert.equal(mock.seen[0].url, '/api/projects/p1/chat/messages');
    assert.equal(mock.seen[0].body.asBot, true);
    assert.equal(mock.seen[0].body.botId, 'seat-1');
    assert.equal(mock.seen[0].body.botHandle, 'Bob_bot');
    assert.equal(mock.seen[0].body.taskId, 'task-1');
  } finally {
    await mock.close();
  }
});

test('gteam_set_replying_status: 调用 POST /api/projects/:projectId/chat/typing 并默认带 isAgent=true', async () => {
  const mock = await startMock((req) => ({
    success: true,
    data: { projectId: 'p1', active: req.body?.active, actors: [] }
  }));
  try {
    const startRes = await gteamSetReplyingStatus(mock.api, {
      projectId: 'p1',
      statusText: '正在思考回复...',
      ttlSeconds: 60,
      botId: 'seat-1',
      replyToMessageId: 'msg-1'
    });
    assert.equal(startRes.active, true);
    assert.equal(mock.seen[0].method, 'POST');
    assert.equal(mock.seen[0].url, '/api/projects/p1/chat/typing');
    assert.deepEqual(mock.seen[0].body, {
      active: true,
      isAgent: true,
      statusText: '正在思考回复...',
      ttlSeconds: 60,
      botId: 'seat-1',
      replyToMessageId: 'msg-1'
    });

    const stopRes = await gteamSetReplyingStatus(mock.api, {
      projectId: 'p1',
      active: false,
      botId: 'seat-1'
    });
    assert.equal(stopRes.active, false);
    assert.deepEqual(mock.seen[1].body, {
      active: false,
      isAgent: true,
      botId: 'seat-1'
    });
  } finally {
    await mock.close();
  }
});
