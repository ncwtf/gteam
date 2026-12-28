// 真实 PostgreSQL 上的回填测试：并发/死锁、日志文档防劫持、幂等键冲突、用户名注入。
// 只在 DATABASE_URL 指向库名以 _test 结尾的数据库时运行（CI 的 gteam_test、本地 gteam_xx_test），否则整组跳过，
// 避免误写开发库。每次运行用随机后缀建自己的团队/项目，结束时清理。
import http from 'http';
import { randomUUID } from 'crypto';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';

jest.mock('./websocket', () => ({ broadcastEvent: jest.fn(), pushToUsers: jest.fn(), setupWebSocket: jest.fn() }));

const dbUrl = process.env.DATABASE_URL || '';
const dbName = (() => {
  try {
    return new URL(dbUrl).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const enabled = /_test$/.test(dbName);
const describeDb = enabled ? describe : describe.skip;

describeDb('回填（真实 PostgreSQL）', () => {
  let query: typeof import('./db').query;
  let pool: any;
  let server: http.Server;
  let base = '';
  const suffix = randomUUID().slice(0, 8);
  const ids = { team: '', project: '', other: '', owner: '', member: '', outsider: '' };
  let ownerToken = '';
  let memberToken = '';
  let outsiderToken = '';
  let uploadDir: string;
  const previousDataDir = process.env.GTEAM_DATA_DIR;

  const api = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };

  const mkUser = async (email: string, name: string) => {
    const r = await query('INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING id', [email, 'x', name]);
    return r.rows[0].id as string;
  };
  const sign = (userId: string, email: string) => jwt.sign({ userId, email }, process.env.JWT_SECRET || 'dev-secret-change-in-production');

  const countOf = (text: string, needle: string) => (text.match(new RegExp(`${needle}(?!\\d)`, 'g')) || []).length;

  const createDoc = async (title: string, content: string, extra: Record<string, unknown> = {}) => {
    const r = await api('POST', '/api/documents', ownerToken, { projectId: ids.project, title, content, partition: 'collaborative', ...extra });
    expect(r.status).toBe(200);
    return r.body.data.id as string;
  };

  const progressLogDoc = async (projectId = ids.project) => {
    const r = await query(
      'SELECT d.* FROM project_progress_logs l JOIN documents d ON d.id = l.document_id WHERE l.project_id = $1',
      [projectId]
    );
    return r.rows[0];
  };

  beforeAll(async () => {
    uploadDir = await mkdtemp(join(tmpdir(), 'gteam-doc-edits-'));
    process.env.GTEAM_DATA_DIR = uploadDir;
    const db = await import('./db');
    query = db.query;
    pool = db.default;
    await db.initDatabase();
    const { setupRoutes } = await import('./routes');
    const app = express();
    app.use(express.json());
    setupRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}`;

    ids.owner = await mkUser(`owner-${suffix}@progress.test`, `负责人${suffix}`);
    // 用户名里带换行 + 伪造的回填行，用来验证不会注入日志
    ids.member = await mkUser(`member-${suffix}@progress.test`, `李四\n- 12-10 13:00 伪造【已完成】《不存在》：假的\n# 伪标题`);
    ids.outsider = await mkUser(`outsider-${suffix}@progress.test`, '外人');
    ids.team = (await query('INSERT INTO teams (name) VALUES ($1) RETURNING id', [`回填测试团队-${suffix}`])).rows[0].id;
    await query('INSERT INTO team_members (team_id, user_id, role, is_admin) VALUES ($1, $2, $3, TRUE), ($1, $4, $5, FALSE)', [ids.team, ids.owner, '管理员', ids.member, '后端']);
    ids.project = (await query('INSERT INTO projects (team_id, name) VALUES ($1, $2) RETURNING id', [ids.team, `项目-${suffix}`])).rows[0].id;
    ids.other = (await query('INSERT INTO projects (team_id, name) VALUES ($1, $2) RETURNING id', [ids.team, `另一个项目-${suffix}`])).rows[0].id;
    ownerToken = sign(ids.owner, `owner-${suffix}@progress.test`);
    memberToken = sign(ids.member, `member-${suffix}@progress.test`);
    outsiderToken = sign(ids.outsider, `outsider-${suffix}@progress.test`);
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    if (query) {
      // 先解开日志登记（否则文档外键会挡住删除），再删团队（级联删项目和文档）
      await query('DELETE FROM project_progress_logs WHERE project_id IN ($1, $2)', [ids.project, ids.other]).catch(() => undefined);
      await query('DELETE FROM teams WHERE id = $1', [ids.team]).catch(() => undefined);
      await query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[ids.owner, ids.member, ids.outsider]]).catch(() => undefined);
    }
    if (pool) await pool.end();
    if (previousDataDir === undefined) delete process.env.GTEAM_DATA_DIR;
    else process.env.GTEAM_DATA_DIR = previousDataDir;
    if (uploadDir) await rm(uploadDir, { recursive: true, force: true });
  });

  test('30 路并发回填：包括往「AI 进度回填」日志文档自己的行号里回填，不死锁、不丢、不重复', async () => {
    const taskDoc = await createDoc(`任务清单-${suffix}`, '# 任务\n\n- [ ] 条目甲\n- [ ] 条目乙\n');
    // 先建出日志文档
    const first = await api('POST', '/api/progress', ownerToken, { itemId: taskDoc, status: 'claimed', note: '先建日志', clientKey: `warmup-${suffix}`, line: 2, lineText: '条目甲' });
    expect(first.status).toBe(200);
    const log = await progressLogDoc();
    expect(log).toBeTruthy();

    const calls = Array.from({ length: 30 }, (_, i) => {
      const toLog = i % 2 === 0; // 一半的请求把「日志文档本身」当条目、带行号回填
      return api('POST', '/api/progress', i % 3 === 0 ? ownerToken : memberToken, {
        itemId: toLog ? log.id : taskDoc,
        status: 'in_progress',
        note: `并发-${suffix}-${i}`,
        clientKey: `conc-${suffix}-${String(i).padStart(2, '0')}`,
        line: toLog ? 0 : 2,
        lineText: toLog ? 'AI 进度回填' : '条目甲'
      });
    });
    const results = await Promise.all(calls);
    expect(results.map((r) => r.status)).toEqual(Array(30).fill(200));

    const logAfter = (await progressLogDoc()).content as string;
    const taskAfter = (await query('SELECT content FROM documents WHERE id = $1', [taskDoc])).rows[0].content as string;
    for (let i = 0; i < 30; i += 1) {
      const needle = `并发-${suffix}-${i}`;
      expect(countOf(logAfter, needle)).toBe(1);
    }
    // 回填到任务清单行下面的，也各出现一次
    for (let i = 0; i < 30; i += 1) {
      if (i % 2 === 1) expect(countOf(taskAfter, `并发-${suffix}-${i}`)).toBe(1);
    }
    expect(taskAfter).toContain('- [ ] 条目乙');
    // 同一个 clientKey 重放不重复写
    const replay = await api('POST', '/api/progress', ownerToken, { itemId: taskDoc, status: 'in_progress', note: `并发-${suffix}-3`, clientKey: `conc-${suffix}-03`, line: 2, lineText: '条目甲' });
    expect(replay.status).toBe(200);
    expect(replay.body.data.created).toBe(false);
    const logReplay = (await progressLogDoc()).content as string;
    expect(countOf(logReplay, `并发-${suffix}-3`)).toBe(1);
  }, 60000);

  test('两个项目组同时回填互不影响（锁按项目组，不串）', async () => {
    const docA = await createDoc(`甲-${suffix}`, '- [ ] a\n');
    const rd = await api('POST', '/api/documents', ownerToken, { projectId: ids.other, title: `乙-${suffix}`, content: '- [ ] b\n', partition: 'collaborative' });
    const docB = rd.body.data.id as string;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => api('POST', '/api/progress', ownerToken, { itemId: i % 2 ? docA : docB, status: 'in_progress', note: `双项目-${suffix}-${i}`, clientKey: `two-${suffix}-${i}-xxxx` }))
    );
    expect(results.map((r) => r.status)).toEqual(Array(12).fill(200));
    const logA = (await progressLogDoc(ids.project)).content as string;
    const logB = (await progressLogDoc(ids.other)).content as string;
    expect(logA).toContain(`双项目-${suffix}-1`);
    expect(logA).not.toContain(`双项目-${suffix}-0`);
    expect(logB).toContain(`双项目-${suffix}-0`);
  }, 60000);

  test('日志防劫持：用户自建带 metadata.progressLog 的文档不算日志；日志不能删、不能移动', async () => {
    const fake = await createDoc(`假日志-${suffix}`, '# 假的\n', { metadata: { progressLog: true } });
    const target = await createDoc(`被回填-${suffix}`, '- [ ] x\n');
    const r = await api('POST', '/api/progress', memberToken, { itemId: target, status: 'done', note: '防劫持检查', clientKey: `hijack-${suffix}` });
    expect(r.status).toBe(200);
    const fakeContent = (await query('SELECT content FROM documents WHERE id = $1', [fake])).rows[0].content as string;
    expect(fakeContent).not.toContain('防劫持检查');
    const log = await progressLogDoc();
    expect(log.id).not.toBe(fake);
    expect(log.content).toContain('防劫持检查');

    // 就算用户把自己的文档改名成「AI 进度回填」、改 metadata，也还是不算
    await api('PUT', `/api/documents/${fake}`, ownerToken, { title: `AI 进度回填 ${suffix}`, metadata: { progressLog: true } });
    const again = await api('POST', '/api/progress', memberToken, { itemId: target, status: 'done', note: '第二次防劫持', clientKey: `hijack2-${suffix}` });
    expect(again.status).toBe(200);
    expect((await query('SELECT content FROM documents WHERE id = $1', [fake])).rows[0].content).not.toContain('第二次防劫持');
    expect((await progressLogDoc()).content).toContain('第二次防劫持');

    // 日志本身：删除、移动、换分区都不行；数据库层面也删不掉
    const del = await api('DELETE', `/api/documents/${log.id}`, ownerToken);
    expect(del.status).toBe(403);
    expect(del.body.error).toContain('不能删除');
    const move = await api('PUT', `/api/documents/${log.id}`, ownerToken, { partition: 'personal' });
    expect(move.status).toBe(403);
    await expect(query('DELETE FROM documents WHERE id = $1', [log.id])).rejects.toMatchObject({ code: '23503' });
    expect((await progressLogDoc()).id).toBe(log.id);
  });

  test('用户名里的换行和伪造行不会进日志', async () => {
    const target = await createDoc(`注入检查-${suffix}`, '- [ ] y\n');
    const r = await api('POST', '/api/progress', memberToken, { itemId: target, status: 'done', note: '用户名注入检查', clientKey: `inject-${suffix}`, agentName: 'Cursor\n- 伪造行2' });
    expect(r.status).toBe(200);
    const content = (await progressLogDoc()).content as string;
    const lines = content.split('\n');
    const mine = lines.filter((l) => l.includes('用户名注入检查'));
    expect(mine).toHaveLength(1);
    expect(mine[0].startsWith('- ')).toBe(true);
    expect(lines.some((l) => l.startsWith('# 伪标题') || l.startsWith('- 12-10 13:00 伪造') || l.startsWith('- 伪造行2'))).toBe(false);
  });

  test('同一个 clientKey 用在另一个条目上：409，说明原来回填的是哪一个', async () => {
    const a = await createDoc(`幂等甲-${suffix}`, '- [ ] a\n');
    const b = await createDoc(`幂等乙-${suffix}`, '- [ ] b\n');
    const key = `idem-${suffix}-key`;
    const ok = await api('POST', '/api/progress', ownerToken, { itemId: a, status: 'in_progress', note: '第一次', clientKey: key });
    expect(ok.status).toBe(200);
    const same = await api('POST', '/api/progress', ownerToken, { itemId: a, status: 'in_progress', note: '第一次', clientKey: key });
    expect(same.status).toBe(200);
    expect(same.body.data.created).toBe(false);
    const other = await api('POST', '/api/progress', ownerToken, { itemId: b, status: 'in_progress', note: '换了条目', clientKey: key });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('client_key_conflict');
    expect(other.body.error).toContain(`幂等甲-${suffix}`);
    expect(other.body.error).toContain('clientKey');
    expect((await progressLogDoc()).content).not.toContain('换了条目');
  });

  test('角色清单按项目、分区、角色和整篇回填过滤，不因只读或单行完成而消失', async () => {
    const path = `/api/projects/${ids.project}/todos`;
    const roleFolder = await api('POST', `/api/projects/${ids.project}/folders`, ownerToken, { name: '后端' });
    const child = await api('POST', `/api/projects/${ids.project}/folders`, ownerToken, {
      name: '本周', parentType: 'folder', parentId: roleFolder.body.data.id
    });
    const nested = await createDoc('执行清单', '- [ ] 第一项\n- [ ] 第二项', {
      parentType: 'folder', parentId: child.body.data.id
    });
    const direct = await createDoc('后端整改任务', '不能返回的正文', { partition: 'shared' });
    await createDoc('后端私有清单', '个人', { partition: 'personal' });
    await createDoc('前端整改清单', '其他角色');
    await createDoc('后端任务', '其他项目', { projectId: ids.other });
    await createDoc('后端接口说明', '参考文档');
    const hints = () => api('GET', path + '?includeRoleHints=1', memberToken);
    expect((await api('GET', path, memberToken)).body).toEqual({ success: true, data: [] });
    expect((await api('GET', path + '?includeRoleHints=1', outsiderToken)).status).toBe(403);
    const report = async (itemId: string, status: string, extra = {}, token = memberToken) => {
      const r = await api('POST', '/api/progress', token, { itemId, status, clientKey: randomUUID(), note: '测试', ...extra });
      expect(r.status).toBe(200);
    };
    await report(direct, 'done', {}, ownerToken);
    await report(direct, 'reference');
    await report(nested, 'done', { line: 0, lineText: '第一项' });
    const result = await hints();
    expect(result.body.data).toEqual([]);
    expect(result.body.meta.role).toBe('后端');
    expect(result.body.meta.roleDocuments).toHaveLength(2);
    expect(result.body.meta.roleDocuments).toEqual(expect.arrayContaining([
      { documentId: nested, title: '执行清单', path: '后端/本周/执行清单' },
      { documentId: direct, title: '后端整改任务', path: '后端整改任务' }
    ]));
    await report(nested, 'done');
    await report(direct, 'blocked');
    expect((await hints()).body).toEqual({ success: true, data: [] });
    await report(direct, 'in_progress');
    expect((await hints()).body.meta.roleDocuments.map((doc: any) => doc.documentId)).toEqual([direct]);
  });

  test('文件夹 ID 只向有权限的成员提示如何改用文档 ID', async () => {
    const folder = await api('POST', `/api/projects/${ids.project}/folders`, ownerToken, { name: '问题反馈' });
    const body = { itemId: folder.body.data.id, itemType: 'document', status: 'claimed', clientKey: randomUUID() };
    const r = await api('POST', '/api/progress', memberToken, body);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('folder_not_progress_item');
    expect(r.body.error).toMatch(/文件夹 ID.*gteam_docs_search.*文档 ID/);
    const hidden = await api('POST', '/api/progress', outsiderToken, body);
    const missing = await api('POST', '/api/progress', memberToken, { ...body, itemId: randomUUID() });
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(missing.body);
    expect((await query('SELECT id FROM item_progress WHERE item_id = $1', [body.itemId])).rows).toHaveLength(0);
  });

  test('增量编辑串行校验版本，重试去重，旧客户端和行回填也使原版本失效', async () => {
    const id = await createDoc('增量修改', '- [ ] 任务\n');
    const path = '/api/documents/' + id;
    const read = async () => (await api('GET', path, ownerToken)).body.data;
    const edit = (body: object, token = ownerToken) => api('POST', path + '/edits', token, body);
    const first = { action: 'append', revision: (await read()).revision, idempotencyKey: randomUUID(), content: '文字' };
    expect((await edit(first, outsiderToken)).status).toBe(403);
    const results = await Promise.all([edit(first), edit(first)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect(results.map(r => r.body.data.replayed).sort()).toEqual([false, true]);
    expect((await read()).content).toBe('- [ ] 任务\n文字');
    expect((await edit({ ...first, content: '冲突' })).status).toBe(409);
    const patch = { action: 'patch', revision: (await read()).revision, oldText: '文字', content: '$&新文字' };
    const concurrent = await Promise.all([1, 2].map(() => edit({ ...patch, idempotencyKey: randomUUID() })));
    expect(concurrent.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await read()).content).toBe('- [ ] 任务\n$&新文字');
    const stale = { ...first, idempotencyKey: randomUUID(), revision: (await read()).revision };
    expect((await api('PUT', path, ownerToken, { content: '- [ ] 任务\n重复重复' })).status).toBe(200);
    expect((await edit(stale)).status).toBe(409);
    const revision = (await read()).revision;
    expect((await edit({ ...patch, revision, oldText: '重复', idempotencyKey: randomUUID() })).status).toBe(409);
    const report = await api('POST', '/api/progress', ownerToken, {
      itemId: id, line: 0, lineText: '任务', status: 'done', note: '完成', clientKey: randomUUID()
    });
    expect(report.status).toBe(200);
    expect((await edit({ ...stale, revision })).status).toBe(409);
    expect((await read()).content).toContain('回填号');
    expect((await edit(first)).body.data.replayed).toBe(true);
  });

  test('普通及分片替代上传保留旧链接，拒绝错误目标和并发重复替换', async () => {
    const fileName = 'report.sql';
    const upload = async (value: string, replaceDocumentId?: string, token = ownerToken) => {
      const form = new FormData();
      form.append('file', new Blob([value]), fileName);
      form.append('projectId', ids.project);
      form.append('parentType', 'project');
      if (replaceDocumentId) form.append('replaceDocumentId', replaceDocumentId);
      const response = await fetch(base + '/api/documents/upload', {
        method: 'POST', body: form, headers: { authorization: 'Bearer ' + token }
      });
      return { status: response.status, data: ((await response.json()) as any).data };
    };
    const first = await upload('SELECT 1');
    expect(first.status).toBe(200);
    expect(first.data.mimeType).toBe('text/plain');
    expect((await upload('SELECT 2')).status).toBe(409);
    expect((await upload('SELECT 2', first.data.id, memberToken)).status).toBe(409);
    const attempts = await Promise.all([upload('SELECT 2', first.data.id), upload('SELECT 2', first.data.id)]);
    expect(attempts.map(r => r.status).sort()).toEqual([200, 409]);
    const second = attempts.find(r => r.status === 200)!.data;
    const root = '/api/documents/upload-sessions';
    const session = await api('POST', root, ownerToken, {
      projectId: ids.project, parentType: 'project', fileName, size: 8, replaceDocumentId: second.id
    });
    expect(session.status).toBe(200);
    const path = root + '/' + session.body.data.sessionId;
    const chunk = await fetch(base + path + '/chunks/0', {
      method: 'PUT', body: 'SELECT 3', headers: { 'content-type': 'application/octet-stream', authorization: 'Bearer ' + ownerToken }
    });
    expect(chunk.status).toBe(200);
    const third = await api('POST', path + '/complete', ownerToken);
    expect(third.status).toBe(200);
    expect(third.body.data.title).toBe(fileName);
    for (const [index, doc] of [first.data, second, third.body.data].entries()) {
      const bytes = await fetch(base + doc.contentUrl, { headers: { authorization: 'Bearer ' + ownerToken } });
      expect(await bytes.text()).toBe('SELECT ' + (index + 1));
    }
    const old = await api('GET', '/api/documents/' + first.data.id, ownerToken);
    expect(old.body.data.metadata.supersededBy).toBe(second.id);
    const found = await api('GET', '/api/documents?projectId=' + ids.project + '&q=SELECT%203', ownerToken);
    expect(found.body.data.map((doc: any) => doc.id)).toContain(third.body.data.id);
  });

  test('非项目成员不能往别人项目回填', async () => {
    const doc = await createDoc(`权限-${suffix}`, '- [ ] z\n');
    const r = await api('POST', '/api/progress', outsiderToken, { itemId: doc, status: 'done', note: '外人', clientKey: `out-${suffix}-key1` });
    expect([403, 404]).toContain(r.status);
  });
});
