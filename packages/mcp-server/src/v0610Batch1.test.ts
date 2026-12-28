import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import axios from 'axios';
import { GteamMCPServer } from './index.ts';
import {
  readDoc,
  searchDocs,
  stripHtmlToPlainText,
  writeDoc
} from './docTools.ts';
import {
  buildFolderPathMap,
  resolveFolderByPath
} from './folderPath.ts';
import { listFolders } from './fileTools.ts';
import {
  BACKFILL_RULE,
  SERVER_INSTRUCTIONS,
  shouldAttachBackfillRule,
  withBackfillRule
} from './progressTools.ts';
import { EMBEDDED_TEMPLATES } from './embeddedTemplates.ts';
import { runGteamDoctor } from './doctorTools.ts';

type MockReq = { method: string; url: string; body: any; headers: http.IncomingHttpHeaders };

async function startHttpMock(
  handler: (req: MockReq) => { status?: number; body?: unknown; contentType?: string }
) {
  const seen: MockReq[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body: any = undefined;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const entry: MockReq = {
        method: req.method || 'GET',
        url: req.url || '',
        body,
        headers: req.headers
      };
      seen.push(entry);
      const out = handler(entry);
      const status = out.status ?? 200;
      const contentType = out.contentType ?? 'application/json';
      res.writeHead(status, { 'Content-Type': contentType });
      res.end(contentType === 'application/json' ? JSON.stringify(out.body ?? { success: true, data: {} }) : String(out.body ?? ''));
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

/** 直接调用 MCP Server 内部已注册的工具处理器（不经 stdio） */
async function callMcpTool(server: GteamMCPServer, name: string, args: Record<string, unknown> = {}) {
  const handlers: Map<string, (req: any) => Promise<any>> = (server as any).server._requestHandlers;
  const callHandler = handlers.get('tools/call');
  assert.ok(callHandler, 'tools/call handler missing');
  return callHandler({ method: 'tools/call', params: { name, arguments: args } });
}

async function listMcpTools(server: GteamMCPServer) {
  const handlers: Map<string, (req: any) => Promise<any>> = (server as any).server._requestHandlers;
  const listHandler = handlers.get('tools/list');
  assert.ok(listHandler, 'tools/list handler missing');
  return listHandler({ method: 'tools/list', params: {} });
}

// ===== Item A: Lightweight context & search + on-demand read_doc =====

test('Item A: search_docs 与 get_project_context 默认不返回全文，仅返回元数据、路径和摘要/片段', async () => {
  const hugeBody = '前缀说明 ' + '很长的正文内容'.repeat(2000) + ' 关键命中词Cursor整改 尾段内容';
  const mock = await startHttpMock((req) => {
    if (req.url.startsWith('/api/projects/p1/folders')) {
      return {
        body: {
          success: true,
          data: [
            { id: 'f-fe', name: '前端', parentType: 'project', parentId: null },
            { id: 'f-fe-day', name: '2026-12-28', parentType: 'folder', parentId: 'f-fe' },
            { id: 'f-be', name: '后端', parentType: 'project', parentId: null },
            { id: 'f-be-day', name: '2026-12-28', parentType: 'folder', parentId: 'f-be' }
          ]
        }
      };
    }
    if (req.url.startsWith('/api/projects/p1/docs')) {
      return {
        body: {
          success: true,
          data: [
            {
              id: 'v1',
              title: '版本架构.md',
              updatedAt: '2026-12-28T10:00:00Z',
              version: { version: 2, summary: '架构摘要', body: hugeBody }
            }
          ]
        }
      };
    }
    if (req.url.startsWith('/api/documents?')) {
      return {
        body: {
          success: true,
          data: [
            {
              id: 'l1',
              title: '后端整改.md',
              kind: 'text',
              mimeType: 'text/markdown',
              parentType: 'folder',
              parentId: 'f-be-day',
              partition: 'shared',
              content: hugeBody,
              updatedAt: '2026-12-28T12:00:00Z'
            }
          ]
        }
      };
    }
    if (req.url === '/api/projects/p1') {
      return { body: { success: true, data: { id: 'p1', name: '测试项目' } } };
    }
    if (req.url === '/api/projects/p1/requirements') {
      return { body: { success: true, data: [] } };
    }
    return { body: { success: true, data: [] } };
  });

  try {
    const searchRes = await searchDocs(mock.api, { projectId: 'p1', query: 'Cursor整改' });
    assert.equal(searchRes.source, 'all');
    const libDoc = (searchRes as any).library[0];
    assert.equal(libDoc.id, 'l1');
    assert.equal(libDoc.path, '后端/2026-12-28/后端整改.md');
    assert.equal(libDoc.folderPath, '后端/2026-12-28');
    assert.equal(libDoc.folderId, 'f-be-day');
    assert.equal(libDoc.content, undefined, '默认 search_docs 不应返回全文 content');
    assert.ok(String(libDoc.snippet).includes('Cursor整改'), '应返回包含命中词的上下文片段');
    assert.ok(libDoc.charCount > 10000);

    // 显式 includeContent=true 时仍做长度上限保护
    const withBody = await searchDocs(mock.api, { projectId: 'p1', query: 'Cursor整改', includeContent: true });
    assert.equal((withBody as any).library[0].contentTruncated, true);
    assert.ok((withBody as any).library[0].content.length <= 12_000);

    // get_project_context 默认轻量化
    const server = new GteamMCPServer({
      teams: [{ serverUrl: mock.url, token: 'secret-tok', teamName: '苏商E家' }],
      defaultTeam: mock.url
    });
    const ctxResp = await callMcpTool(server, 'get_project_context', { projectId: 'p1' });
    const ctx = JSON.parse(ctxResp.content[0].text);
    assert.equal(ctx.includeContent, false);
    assert.equal(ctx.libraryDocuments[0].content, undefined);
    assert.equal(ctx.libraryDocuments[0].path, '后端/2026-12-28/后端整改.md');
    assert.equal(ctx.documents[0].content, undefined);
    assert.ok(Array.isArray(ctx.folders) && ctx.folders.some((f: any) => f.path === '前端/2026-12-28'));
  } finally {
    await mock.close();
  }
});

test('Item A: read_doc 支持分页(offset/limit)、行范围(startLine/endLine)、章节(section)与 HTML 纯文本提取', async () => {
  const mdDoc = [
    '# 总览',
    '第一段介绍',
    '## 接口清单',
    'GET /api/projects',
    'POST /api/documents',
    '## 验收记录',
    '全部通过'
  ].join('\n');

  const htmlDoc = `<!DOCTYPE html>
<html>
<head>
  <title>原型页面</title>
  <style>body { color: red; .huge { width: 100px; } }</style>
  <script>const hugeNoise = "不应该出现在纯文本里"; console.log(123);</script>
</head>
<body>
  <h1>一企一策原型</h1>
  <p>核心字段：企业名称 &amp; 统一社会信用代码</p>
</body>
</html>`;

  const mock = await startHttpMock((req) => {
    if (req.url === '/api/docs/md-1' || req.url === '/api/docs/html-1') {
      return { status: 404, body: { success: false, error: 'not found' } };
    }
    if (req.url === '/api/documents/md-1') {
      return { body: { success: true, data: { id: 'md-1', title: 'guide.md', kind: 'text', content: mdDoc } } };
    }
    if (req.url === '/api/documents/html-1') {
      return { body: { success: true, data: { id: 'html-1', title: 'prototype.html', kind: 'text', mimeType: 'text/html', content: htmlDoc } } };
    }
    return { status: 404, body: { success: false, error: 'not found' } };
  });

  try {
    // section 读取
    const sec = await readDoc(mock.api, { documentId: 'md-1', section: '接口清单' });
    assert.equal((sec as any).pagination.matchedSection, '接口清单');
    assert.ok((sec.document as any).content.includes('GET /api/projects'));
    assert.ok(!(sec.document as any).content.includes('全部通过'));

    // startLine / endLine
    const lines = await readDoc(mock.api, { documentId: 'md-1', startLine: 3, endLine: 5 });
    assert.equal((lines as any).pagination.startLine, 3);
    assert.equal((lines as any).pagination.endLine, 5);
    assert.equal((lines.document as any).content, '## 接口清单\nGET /api/projects\nPOST /api/documents');

    // offset / limit 分页
    const p1 = await readDoc(mock.api, { documentId: 'md-1', offset: 0, limit: 10 });
    assert.equal((p1 as any).pagination.truncated, true);
    assert.equal((p1 as any).pagination.nextOffset, 10);
    const p2 = await readDoc(mock.api, { documentId: 'md-1', offset: 10, limit: 200 });
    assert.equal((p2 as any).pagination.truncated, false);
    assert.equal((p2 as any).pagination.nextOffset, null);

    // HTML 默认纯文本提取（去除 script/style）
    const htmlText = await readDoc(mock.api, { documentId: 'html-1' });
    assert.equal((htmlText as any).htmlMode, 'text');
    assert.ok((htmlText.document as any).content.includes('一企一策原型'));
    assert.ok((htmlText.document as any).content.includes('企业名称 & 统一社会信用代码'));
    assert.ok(!(htmlText.document as any).content.includes('hugeNoise'));
    assert.ok(!(htmlText.document as any).content.includes('color: red'));

    // HTML raw=true 返回源码
    const htmlRaw = await readDoc(mock.api, { documentId: 'html-1', raw: true });
    assert.equal((htmlRaw as any).htmlMode, 'raw');
    assert.ok((htmlRaw.document as any).content.includes('<script>'));

    // stripHtmlToPlainText 直接单测
    assert.equal(stripHtmlToPlainText('<p>Hello</p><script>bad()</script><div>World</div>'), 'Hello\nWorld');
  } finally {
    await mock.close();
  }
});

// ===== Item B: Full path on folders & documents + path resolution =====

test('Item B: 同名子目录返回完整 path，支持 folderPath 定位写入并拒绝歧义路径', async () => {
  const folders = [
    { id: 'f-fe', name: '前端', parentType: 'project', parentId: null },
    { id: 'f-fe-day', name: '2026-12-28', parentType: 'folder', parentId: 'f-fe' },
    { id: 'f-be', name: '后端', parentType: 'project', parentId: null },
    { id: 'f-be-day', name: '2026-12-28', parentType: 'folder', parentId: 'f-be' }
  ];
  const map = buildFolderPathMap(folders);
  assert.equal(map.get('f-fe-day'), '前端/2026-12-28');
  assert.equal(map.get('f-be-day'), '后端/2026-12-28');

  const mock = await startHttpMock((req) => {
    if (req.url.startsWith('/api/projects/p1/folders')) {
      return { body: { success: true, data: folders } };
    }
    if (req.method === 'POST' && req.url === '/api/documents') {
      return { body: { success: true, data: { id: 'new-doc', ...req.body } } };
    }
    return { body: { success: true, data: [] } };
  });

  try {
    const listed = await listFolders(mock.api, { projectId: 'p1' });
    assert.deepEqual(
      listed.data.map((f: any) => f.path),
      ['前端', '前端/2026-12-28', '后端', '后端/2026-12-28']
    );

    // 精确完整路径定位后端目录
    const resolvedBe = await resolveFolderByPath(mock.api, 'p1', '后端 / 2026-12-28');
    assert.equal(resolvedBe.id, 'f-be-day');

    // 歧义叶目录名应报错并提示全部完整路径
    await assert.rejects(
      () => resolveFolderByPath(mock.api, 'p1', '2026-12-28'),
      /歧义.*前端\/2026-12-28.*后端\/2026-12-28/
    );

    // writeDoc 支持 folderPath
    const written = await writeDoc(mock.api, {
      projectId: 'p1',
      title: '后端接口.md',
      content: '# ok',
      partition: 'shared',
      folderPath: '后端/2026-12-28'
    });
    assert.equal((written.document as any).parentType, 'folder');
    assert.equal((written.document as any).parentId, 'f-be-day');
  } finally {
    await mock.close();
  }
});

// ===== Item C: Separate read-only from task claim + remove tool reminder noise =====

test('Item C: read_doc / get_requirement 不触发 /api/progress/watch 且不附带待回填提示；只读工具描述不含回填噪音', async () => {
  const mock = await startHttpMock((req) => {
    if (req.url === '/api/docs/d1') {
      return { body: { success: true, data: { id: 'd1', title: '参考手册.md', version: { version: 1, body: '内容' } } } };
    }
    if (req.url === '/api/requirements/r1') {
      return { body: { success: true, data: { id: 'r1', title: '需求一' } } };
    }
    return { body: { success: true, data: {} } };
  });

  const prevProfile = process.env.GTEAM_MCP_PROFILE;
  try {
    process.env.GTEAM_MCP_PROFILE = 'full';
    const server = new GteamMCPServer({
      teams: [{ serverUrl: mock.url, token: 'tok', teamName: '测试团队' }],
      defaultTeam: mock.url
    });

    const readResp = await callMcpTool(server, 'read_doc', { documentId: 'd1' });
    assert.equal(readResp.content.length, 1, 'read_doc 不应附加第二段回填提示文本');
    assert.ok(!readResp.content[0].text.includes('待回填'));

    const reqResp = await callMcpTool(server, 'get_requirement', { requirementId: 'r1' });
    assert.equal(reqResp.content.length, 1, 'get_requirement 不应附加第二段回填提示文本');

    // 确认从未调用 /api/progress/watch
    assert.equal(mock.seen.some((r) => r.url.includes('/api/progress/watch')), false);

    // ListTools 检查：只读工具不带 BACKFILL_RULE，回填工具保留
    const listed = await listMcpTools(server);
    const byName = new Map<string, any>(listed.tools.map((t: any) => [t.name, t]));
    for (const ro of ['list_teams', 'list_projects', 'list_folders', 'read_doc', 'search_docs', 'get_project_context', 'gteam_context', 'gteam_docs_search', 'gteam_docs_read', 'gteam_doctor']) {
      const tool = byName.get(ro);
      assert.ok(tool, `missing tool ${ro}`);
      assert.ok(!String(tool.description).includes(BACKFILL_RULE), `只读工具 ${ro} 不应包含回填噪音`);
    }
    assert.ok(String(byName.get('report_progress').description).includes(BACKFILL_RULE));
    assert.ok(String(byName.get('gteam_tasks').description).includes(BACKFILL_RULE));
    assert.equal(shouldAttachBackfillRule('read_doc'), false);
    assert.equal(shouldAttachBackfillRule('report_progress'), true);
    assert.ok(withBackfillRule('提交进度').includes(BACKFILL_RULE));
  } finally {
    if (prevProfile === undefined) delete process.env.GTEAM_MCP_PROFILE;
    else process.env.GTEAM_MCP_PROFILE = prevProfile;
    await mock.close();
  }
});

// ===== Item D: Unified rules + gteam_doctor / doctor =====

test('Item D: 统一收工规则 + gteam_doctor(别名 doctor) 诊断多团队且绝不泄露 Token', async () => {
  // 规则统一检查
  assert.ok(EMBEDDED_TEMPLATES['AGENTS.md'].includes('report_progress'));
  assert.ok(EMBEDDED_TEMPLATES['AGENTS.md'].includes('gteam_doctor'));
  assert.ok(EMBEDDED_TEMPLATES['AGENTS.md'].includes('只读参考资料不会触发'));
  assert.ok(SERVER_INSTRUCTIONS.includes('gteam_doctor'));
  assert.ok(SERVER_INSTRUCTIONS.includes('只读不计入领取'));

  const secretA = 'SUPER_SECRET_TOKEN_ALPHA_999';
  const secretB = 'SUPER_SECRET_TOKEN_BETA_888';

  const healthyMock = await startHttpMock((req) => {
    if (req.url === '/api/auth/me') {
      return { body: { success: true, data: { id: 'u1', name: 'Hunter', email: 'akuma@ncwtf.com' } } };
    }
    return { body: { success: true, data: [] } };
  });
  const expiredMock = await startHttpMock((req) => {
    if (req.url === '/api/auth/me') {
      return { status: 401, body: { success: false, error: 'Unauthorized' } };
    }
    return { status: 401, body: { success: false, error: 'Unauthorized' } };
  });

  try {
    const server = new GteamMCPServer({
      teams: [
        { serverUrl: healthyMock.url, token: secretA, teamName: '苏商E家' },
        { serverUrl: expiredMock.url, token: secretB, teamName: 'Mi_team' }
      ],
      defaultTeam: healthyMock.url
    });

    // 通过 MCP 工具调用 gteam_doctor 和旧别名 doctor
    const docResp = await callMcpTool(server, 'gteam_doctor', {});
    const rawText = docResp.content[0].text;
    assert.ok(!rawText.includes(secretA), 'doctor 输出绝不能包含 Token A');
    assert.ok(!rawText.includes(secretB), 'doctor 输出绝不能包含 Token B');
    const report = JSON.parse(rawText);
    assert.equal(report.ok, false);
    assert.equal(report.anyHealthy, true);
    assert.equal(report.healthyTeams, 1);
    assert.equal(report.unhealthyTeams, 1);
    const okTeam = report.teams.find((t: any) => t.teamName === '苏商E家');
    const badTeam = report.teams.find((t: any) => t.teamName === 'Mi_team');
    assert.equal(okTeam.code, 'OK');
    assert.equal(okTeam.user.email, 'akuma@ncwtf.com');
    assert.equal(badTeam.code, 'AUTH_EXPIRED');
    assert.ok(String(badTeam.hint).includes('Mi_team'));

    const aliasResp = await callMcpTool(server, 'doctor', { team: '苏商E家' });
    const aliasReport = JSON.parse(aliasResp.content[0].text);
    assert.equal(aliasReport.ok, true);
    assert.equal(aliasReport.teams.length, 1);
    assert.equal(aliasReport.teams[0].teamName, '苏商E家');

    // 直接调用 runGteamDoctor 检查 TOKEN_MISSING
    const missingReport = await runGteamDoctor({
      teams: [{ serverUrl: healthyMock.url, token: '', teamName: '无令牌团队' }],
      getApiClient: () => ({ api: healthyMock.api, teamConfig: { serverUrl: healthyMock.url, token: '' } }),
      mcpVersion: '0.6.10',
      profile: 'compact',
      toolCount: 11,
      compactToolNames: ['gteam_doctor']
    });
    assert.equal(missingReport.teams[0].code, 'TOKEN_MISSING');
  } finally {
    await Promise.all([healthyMock.close(), expiredMock.close()]);
  }
});

test('空待办保留原数组并附角色提示，兼容精简入口、跨团队和旧服务端', async () => {
  const docs = [{ documentId: 'd1', title: '后端清单', path: '后端/后端清单' }];
  const mock = await startHttpMock(req => {
    if (req.url === '/api/projects') return { body: { data: [{ id: 'p1', name: '项目一' }] } };
    if (req.url === '/api/projects/p1/todos?includeRoleHints=1') {
      return { body: { data: [], meta: { role: '后端', roleDocuments: docs } } };
    }
    return { body: { data: [] } };
  });
  try {
    const server = new GteamMCPServer({
      teams: [{ serverUrl: mock.url, token: 'tok', teamName: '团队一' }], defaultTeam: mock.url
    });
    const result = await callMcpTool(server, 'list_my_todos', { projectId: 'p1' });
    assert.deepEqual(JSON.parse(result.content[0].text), []);
    assert.deepEqual(JSON.parse(result.content[1].text).roleDocuments, docs);
    const compact = await callMcpTool(server, 'gteam_tasks', { action: 'todos', projectId: 'p1' });
    assert.deepEqual(compact.content, result.content);
    const multi = await callMcpTool(server, 'list_my_todos', { allTeams: true });
    const data = JSON.parse(multi.content[0].text);
    assert.deepEqual(data.todos, []);
    assert.equal(data.roleHints[0].projectId, 'p1');
    assert.equal(data.roleHints[0].teamName, '团队一');
    const old = await callMcpTool(server, 'list_my_todos', { projectId: 'old' });
    assert.equal(old.content.length, 1);
    assert.deepEqual(JSON.parse(old.content[0].text), []);
    assert.ok(mock.seen.every(req => req.method === 'GET'));
  } finally {
    await mock.close();
  }
});

test('增量编辑通过专用接口传递版本和幂等键，冲突时不退回整篇覆盖', async () => {
  const mock = await startHttpMock(req => {
    if (req.url !== '/api/documents/d1/edits') return { status: 404 };
    if (req.body.revision !== 3) return { status: 409, body: { error: '版本冲突，请重读' } };
    return { body: { data: { revision: 4 } } };
  });
  try {
    const server = new GteamMCPServer({
      teams: [{ serverUrl: mock.url, token: 'tok', teamName: '团队' }], defaultTeam: mock.url
    });
    const args = { documentId: 'd1', revision: 3, idempotencyKey: 'k1', content: '新增' };
    const result = await callMcpTool(server, 'append_doc', args);
    assert.equal(JSON.parse(result.content[0].text).revision, 4);
    assert.equal(mock.seen[0].body.action, 'append');
    assert.equal(mock.seen[0].body.idempotencyKey, 'k1');
    for (const tool of ['patch_doc', 'gteam_docs_write']) {
      const conflict = await callMcpTool(server, tool, {
        ...args, projectId: 'p1', revision: 2, action: 'patch', oldText: '原文'
      });
      assert.equal(conflict.isError, true);
      assert.match(conflict.content[0].text, /版本冲突/);
    }
    assert.equal(mock.seen.length, 3);
    assert.ok(mock.seen.every(req => req.method === 'POST' && req.url.endsWith('/edits')));
  } finally {
    await mock.close();
  }
});

// ===== Item E: Multi-team expired-token structured errors =====

test('Item E: 多团队查询时单个团队 401 返回结构化 teamErrors，不中断其他健康团队；单团队 401 明确指出团队名', async () => {
  const healthyMock = await startHttpMock((req) => {
    if (req.url === '/api/projects') {
      return { body: { success: true, data: [{ id: 'p-ok', name: '现代企业制度(江苏)' }] } };
    }
    if (req.url === '/api/projects/p-ok/todos?includeRoleHints=1') {
      return { body: { success: true, data: [{ id: 't1', title: '后端整改' }] } };
    }
    if (req.url === '/api/auth/me') {
      return { body: { success: true, data: { id: 'u1', name: 'Hunter' } } };
    }
    return { body: { success: true, data: [] } };
  });
  const expiredMock = await startHttpMock(() => ({
    status: 401,
    body: { success: false, error: 'Invalid token' }
  }));

  try {
    const server = new GteamMCPServer({
      teams: [
        { serverUrl: healthyMock.url, token: 'good-tok', teamName: '苏商E家' },
        { serverUrl: expiredMock.url, token: 'bad-tok', teamName: 'Mi_team' }
      ],
      defaultTeam: healthyMock.url
    });

    // 1. list_projects 不指定 team：返回健康团队项目 + Mi_team 的结构化 AUTH_EXPIRED 错误
    const projResp = await callMcpTool(server, 'list_projects', {});
    assert.notEqual(projResp.isError, true);
    const projData = JSON.parse(projResp.content[0].text);
    assert.equal(projData.projects.length, 1);
    assert.equal(projData.projects[0].name, '现代企业制度(江苏)');
    assert.equal(projData.teamErrors.length, 1);
    assert.equal(projData.teamErrors[0].teamName, 'Mi_team');
    assert.equal(projData.teamErrors[0].serverUrl, expiredMock.url);
    assert.equal(projData.teamErrors[0].code, 'AUTH_EXPIRED');
    assert.ok(projData.teamErrors[0].otherTeams.includes('苏商E家'));

    // 2. gteam_context 不指定 projectId/team：同样返回健康项目与 teamErrors
    const ctxResp = await callMcpTool(server, 'gteam_context', {});
    assert.notEqual(ctxResp.isError, true);
    const ctxData = JSON.parse(ctxResp.content[0].text);
    assert.equal(ctxData.projects.length, 1);
    assert.equal(ctxData.teamErrors[0].teamName, 'Mi_team');
    assert.equal(ctxData.teamErrors[0].code, 'AUTH_EXPIRED');

    // 3. list_teams(checkAuth=true)
    const teamsResp = await callMcpTool(server, 'list_teams', { checkAuth: true });
    const teamsData = JSON.parse(teamsResp.content[0].text);
    assert.equal(teamsData.teams.length, 2);
    assert.equal(teamsData.teamErrors.length, 1);
    assert.equal(teamsData.teamErrors[0].teamName, 'Mi_team');

    // 4. list_my_todos(allTeams=true)
    const todosResp = await callMcpTool(server, 'list_my_todos', { allTeams: true });
    const todosData = JSON.parse(todosResp.content[0].text);
    assert.equal(todosData.todos.length, 1);
    assert.equal(todosData.teamErrors[0].teamName, 'Mi_team');

    // 5. 指定 team=Mi_team 时返回结构化 401 错误，明确写明 Mi_team 和其他可用团队苏商E家
    const singleErrResp = await callMcpTool(server, 'list_projects', { team: 'Mi_team' });
    assert.equal(singleErrResp.isError, true);
    const errPayload = JSON.parse(singleErrResp.content[0].text);
    assert.equal(errPayload.ok, false);
    assert.equal(errPayload.error.code, 'AUTH_EXPIRED');
    assert.equal(errPayload.error.teamName, 'Mi_team');
    assert.equal(errPayload.error.serverUrl, expiredMock.url);
    assert.ok(errPayload.error.otherTeams.includes('苏商E家'));
  } finally {
    await Promise.all([healthyMock.close(), expiredMock.close()]);
  }
});
