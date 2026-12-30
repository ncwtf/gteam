import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { DEFAULT_REQUIREMENT_STAGES } from '@gteam/shared';
import { query, getClient } from '../db';
import { setupRoutes } from './index';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  pushToUsers: jest.fn(),
  setupWebSocket: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OUTSIDER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TEAM = '22222222-2222-4222-8222-222222222222';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const PROJECT2 = '12121212-1212-4121-8121-121212121212';
const MISSING = '99999999-9999-4999-8999-999999999999';

const token = jwt.sign({ userId: USER, email: 'owner@example.com' }, 'dev-secret-change-in-production');
const otherToken = jwt.sign({ userId: OTHER, email: 'other@example.com' }, 'dev-secret-change-in-production');
const outsiderToken = jwt.sign({ userId: OUTSIDER, email: 'out@example.com' }, 'dev-secret-change-in-production');

type Row = Record<string, any>;

const db = {
  projects: [] as Row[],
  members: [] as Row[],
  requirements: [] as Row[],
  folders: [] as Row[],
  documents: [] as Row[]
};

let clock = 0;
let failNextInsert = false;
let snapshot: string | null = null;

function same(left: unknown, right: unknown) {
  return left === right || (left == null && right == null);
}

function resetDb() {
  clock = 0;
  failNextInsert = false;
  snapshot = null;
  db.projects = [
    { id: PROJECT, team_id: TEAM, name: '苏商E家' },
    { id: PROJECT2, team_id: TEAM, name: '另一个项目组' }
  ];
  db.members = [
    { team_id: TEAM, user_id: USER, is_admin: true, role: '产品' },
    { team_id: TEAM, user_id: OTHER, is_admin: false, role: 'UI' }
  ];
  db.requirements = [];
  db.folders = [];
  db.documents = [];
}

function byListing(a: Row, b: Row) {
  const time = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
  if (time !== 0) return time;
  return String(a.name).localeCompare(String(b.name));
}

function stamp() {
  clock += 1;
  return new Date(Date.UTC(2024, 0, 1, 0, 0, clock));
}

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.startsWith('WITH RECURSIVE ancestry AS') || text.startsWith('WITH RECURSIVE protected_tree AS')) return { rows: [], rowCount: 0 };
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };
  if (/^BEGIN/i.test(text)) {
    snapshot = JSON.stringify(db);
    return { rows: [] };
  }
  if (/^COMMIT/i.test(text)) {
    snapshot = null;
    return { rows: [] };
  }
  if (/^ROLLBACK/i.test(text)) {
    if (snapshot) {
      const restored = JSON.parse(snapshot);
      db.projects = restored.projects;
      db.members = restored.members;
      db.requirements = restored.requirements;
      db.folders = restored.folders;
      db.documents = restored.documents || [];
    }
    snapshot = null;
    return { rows: [] };
  }

  if (text.includes('FROM projects p') && text.includes('LEFT JOIN team_members')) {
    const project = db.projects.find((row) => row.id === params[0]);
    if (!project) return { rows: [] };
    const member = db.members.find((row) => row.team_id === project.team_id && row.user_id === params[1]);
    return {
      rows: [{
        team_id: project.team_id,
        member_id: member?.user_id ?? null,
        is_admin: member ? member.is_admin : null,
        role: member?.role ?? null
      }]
    };
  }
  if (text.startsWith('SELECT team_id FROM projects')) {
    const project = db.projects.find((row) => row.id === params[0]);
    return { rows: project ? [{ team_id: project.team_id }] : [] };
  }

  if (text.includes('FROM requirements r') && text.includes('tm.is_admin')) {
    const requirement = db.requirements.find((row) => row.id === params[0]);
    if (!requirement) return { rows: [] };
    const project = db.projects.find((row) => row.id === requirement.project_id);
    const member = db.members.find((row) => row.team_id === project?.team_id && row.user_id === params[1]);
    if (!project || !member) return { rows: [] };
    return { rows: [{ ...requirement, team_id: project.team_id, is_admin: member.is_admin }] };
  }
  if (text.startsWith('INSERT INTO requirements')) {
    const row = {
      id: randomUUID(),
      project_id: params[0],
      title: params[1],
      description: params[2] ?? '',
      stages: typeof params[3] === 'string' ? JSON.parse(params[3]) : params[3],
      created_by: params[4],
      created_at: stamp(),
      updated_at: stamp()
    };
    db.requirements.push(row);
    return { rows: [row] };
  }
  if (text.startsWith('SELECT stages FROM requirements')) {
    const row = db.requirements.find((item) => item.id === params[0] && item.project_id === params[1]);
    return { rows: row ? [{ stages: row.stages }] : [] };
  }
  if (text.startsWith('SELECT id FROM requirements')) {
    return {
      rows: db.requirements
        .filter((row) => row.id === params[0] && row.project_id === params[1])
        .map((row) => ({ id: row.id }))
    };
  }
  if (text.startsWith('SELECT * FROM requirements WHERE id')) {
    return { rows: db.requirements.filter((row) => row.id === params[0] && row.project_id === params[1]) };
  }
  if (text.startsWith('UPDATE requirements')) {
    const row = db.requirements.find((item) => item.id === params[3] && item.project_id === params[4]);
    if (!row) return { rows: [] };
    row.title = params[0];
    row.description = params[1];
    row.stages = typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2];
    row.updated_at = stamp();
    return { rows: [row] };
  }
  if (text.startsWith('DELETE FROM requirements')) {
    const index = db.requirements.findIndex((row) => row.id === params[0]);
    if (index < 0) return { rows: [] };
    const [row] = db.requirements.splice(index, 1);
    return { rows: [{ project_id: row.project_id, title: row.title }] };
  }


  if (text.includes('WITH RECURSIVE doomed') && text.includes('id = $1 AND project_id = $2')) {
    const [folderId, projectId] = params;
    const doomed = new Set<string>();
    const root = db.folders.find((folder) => folder.id === folderId && folder.project_id === projectId);
    if (root) doomed.add(root.id);
    let grew = true;
    while (grew) {
      grew = false;
      for (const folder of db.folders) {
        if (doomed.has(folder.id) || folder.parent_type !== 'folder' || !folder.parent_id) continue;
        if (doomed.has(folder.parent_id) && folder.project_id === projectId) {
          doomed.add(folder.id);
          grew = true;
        }
      }
    }
    if (text.includes('DELETE FROM documents')) {
      const removed = db.documents.filter((doc) => (
        !doc.author_id && doc.parent_type === 'folder' && doc.parent_id && doomed.has(doc.parent_id)
      ));
      db.documents = db.documents.filter((doc) => !removed.includes(doc));
      return { rows: removed.map((doc) => ({ id: doc.id, storage_path: doc.storage_path ?? null })) };
    }
    const removedFolders = db.folders.filter((folder) => doomed.has(folder.id));
    db.folders = db.folders.filter((folder) => !doomed.has(folder.id));
    return { rows: removedFolders.map((folder) => ({ id: folder.id })) };
  }

  if (text.includes('WITH RECURSIVE doomed')) {
    const requirementId = params[0];
    const doomed = new Set<string>();
    for (const folder of db.folders) {
      if (folder.parent_id === requirementId && (folder.parent_type === 'requirement' || folder.parent_type === 'stage')) {
        doomed.add(folder.id);
      }
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const folder of db.folders) {
        if (doomed.has(folder.id) || folder.parent_type !== 'folder' || !folder.parent_id) continue;
        const parent = db.folders.find((item) => item.id === folder.parent_id);
        if (parent && doomed.has(parent.id) && parent.project_id === folder.project_id) {
          doomed.add(folder.id);
          grew = true;
        }
      }
    }
    const removedFiles = db.documents.filter((doc) => {
      if (doc.author_id) return false;
      if ((doc.parent_type === 'requirement' || doc.parent_type === 'stage') && doc.parent_id === requirementId) return true;
      return doc.parent_type === 'folder' && doc.parent_id && doomed.has(doc.parent_id);
    });
    db.documents = db.documents.filter((doc) => !removedFiles.includes(doc));
    db.folders = db.folders.filter((folder) => !doomed.has(folder.id));
    return { rows: removedFiles.map((doc) => ({ storage_path: doc.storage_path ?? null })) };
  }
  if (text.includes('JOIN folders existing')) {
    const [toStage, projectId, requirementId, fromStage] = params;
    const moving = db.folders.filter((folder) => (
      folder.project_id === projectId
      && folder.parent_type === 'stage'
      && folder.parent_id === requirementId
      && folder.stage === fromStage
    ));
    const clash = moving.find((folder) => db.folders.some((existing) => (
      existing.project_id === folder.project_id
      && existing.parent_type === 'stage'
      && existing.parent_id === folder.parent_id
      && existing.stage === toStage
      && existing.name === folder.name
    )));
    return { rows: clash ? [{ name: clash.name }] : [] };
  }
  if (text.startsWith('UPDATE folders') && text.includes('SET stage')) {
    const [toStage, projectId, requirementId, fromStage] = params;
    for (const folder of db.folders) {
      if (
        folder.project_id === projectId
        && folder.parent_type === 'stage'
        && folder.parent_id === requirementId
        && folder.stage === fromStage
      ) {
        folder.stage = toStage;
        folder.updated_at = stamp();
      }
    }
    return { rows: [] };
  }
  if (text.includes('SELECT stage FROM folders') && text.includes('ANY')) {
    const [projectId, requirementId, stages] = params as [string, string, string[]];
    const hit = db.folders.find((folder) => (
      folder.project_id === projectId
      && folder.parent_type === 'stage'
      && folder.parent_id === requirementId
      && stages.includes(folder.stage)
    ));
    return { rows: hit ? [{ stage: hit.stage }] : [] };
  }
  if (text.includes('SELECT id FROM folders') && text.includes('name = $5')) {
    const [projectId, parentType, parentId, stage, name, excludeId] = params;
    const hit = db.folders.find((folder) => (
      folder.project_id === projectId
      && folder.parent_type === parentType
      && same(folder.parent_id, parentId)
      && same(folder.stage, stage)
      && folder.name === name
      && folder.id !== excludeId
    ));
    return { rows: hit ? [{ id: hit.id }] : [] };
  }
  if (text.includes('WITH RECURSIVE descendants')) {
    const [folderId, projectId, targetId] = params;
    const doomed = new Set<string>();
    const root = db.folders.find((folder) => folder.id === folderId && folder.project_id === projectId);
    if (root) doomed.add(root.id);
    let grew = true;
    while (grew) {
      grew = false;
      for (const folder of db.folders) {
        if (doomed.has(folder.id) || folder.parent_type !== 'folder' || !folder.parent_id) continue;
        if (doomed.has(folder.parent_id) && folder.project_id === projectId) {
          doomed.add(folder.id);
          grew = true;
        }
      }
    }
    return { rows: doomed.has(targetId) ? [{ id: targetId }] : [] };
  }
  if (text.startsWith('SELECT id FROM folders') && text.includes("parent_type = 'folder'")) {
    const hit = db.folders.find((folder) => (
      folder.project_id === params[0] && folder.parent_type === 'folder' && folder.parent_id === params[1]
    ));
    return { rows: hit ? [{ id: hit.id }] : [] };
  }
  if (text.startsWith('SELECT id FROM folders WHERE id')) {
    const hit = db.folders.find((folder) => folder.id === params[0] && folder.project_id === params[1]);
    return { rows: hit ? [{ id: hit.id }] : [] };
  }
  if (text.startsWith('SELECT * FROM folders WHERE id')) {
    const hit = db.folders.find((folder) => folder.id === params[0] && folder.project_id === params[1]);
    return { rows: hit ? [hit] : [] };
  }
  if (text.startsWith('UPDATE folders') && text.includes('SET name')) {
    const [name, parentType, parentId, stage, folderId, projectId] = params;
    const row = db.folders.find((folder) => folder.id === folderId && folder.project_id === projectId);
    if (!row) return { rows: [] };
    row.name = name;
    row.parent_type = parentType;
    row.parent_id = parentId;
    row.stage = stage;
    row.updated_at = stamp();
    return { rows: [row] };
  }
    if (text.startsWith('SELECT * FROM folders') && text.includes('parent_type = $2')) {
    const [projectId, parentType, parentId, stage] = params;
    const rows = db.folders
      .filter((folder) => (
        folder.project_id === projectId
        && folder.parent_type === parentType
        && same(folder.parent_id, parentId)
        && same(folder.stage, stage)
      ))
      .sort(byListing);
    return { rows };
  }
  if (text.startsWith('SELECT * FROM folders')) {
    return { rows: db.folders.filter((folder) => folder.project_id === params[0]).sort(byListing) };
  }
  if (text.startsWith('INSERT INTO folders')) {
    if (failNextInsert) {
      failNextInsert = false;
      const error: any = new Error('duplicate');
      error.code = '23505';
      throw error;
    }
    const created = stamp();
    const row = {
      id: randomUUID(),
      project_id: params[0],
      name: params[1],
      parent_type: params[2],
      parent_id: params[3],
      stage: params[4],
      created_by: params[5],
      created_at: created,
      updated_at: created
    };
    db.folders.push(row);
    return { rows: [row] };
  }
  if (text.startsWith('DELETE FROM folders')) {
    const index = db.folders.findIndex((folder) => folder.id === params[0] && folder.project_id === params[1]);
    if (index < 0) return { rows: [] };
    const [row] = db.folders.splice(index, 1);
    return { rows: [{ id: row.id }] };
  }

  if (
    text.includes('stage_todos')
    || text.startsWith('UPDATE documents SET stage')
    || text.includes('SELECT DISTINCT d.stage')
  ) {
    return { rows: [] };
  }

  if (text.includes('JOIN documents existing') && text.includes('parent_stage')) {
    return { rows: [] };
  }
  if (text.startsWith('UPDATE documents') && text.includes('parent_stage')) {
    const [toStage, projectId, requirementId, fromStage] = params;
    for (const doc of db.documents) {
      if (
        doc.project_id === projectId
        && doc.author_id == null
        && doc.parent_type === 'stage'
        && doc.parent_id === requirementId
        && doc.parent_stage === fromStage
      ) {
        doc.parent_stage = toStage;
        doc.updated_at = stamp();
      }
    }
    return { rows: [] };
  }
  if (text.includes('parent_stage') && text.includes('FROM documents')) {
    return { rows: [] };
  }
  if (text.includes('SELECT id FROM documents') && text.includes("parent_type = 'folder'")) {
    const hit = db.documents.find((doc) => (
      doc.project_id === params[0]
      && doc.author_id == null
      && doc.parent_type === 'folder'
      && doc.parent_id === params[1]
    ));
    return { rows: hit ? [{ id: hit.id }] : [] };
  }

  if (text.startsWith("DELETE FROM item_shares")) {
    return { rows: [], rowCount: 0 } as any;
  }
  if (text.startsWith("DELETE FROM document_task_list_shares")) {
    return { rows: [], rowCount: 0 } as any;
  }
  throw new Error(`未模拟的 SQL: ${text}`);
}

async function call(method: string, path: string, body?: unknown, auth?: string) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const url = new URL(path, baseUrl);
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(auth ? { Authorization: `Bearer ${auth}` } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: any = {};
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          resolve({ status: res.statusCode || 0, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

let baseUrl = '';
let server: http.Server;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  setupRoutes(app);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器没有端口');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (!server) return;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

beforeEach(() => {
  resetDb();
  mockQuery.mockImplementation(interpret as any);
  (getClient as jest.Mock).mockImplementation(async () => ({
    query: interpret,
    release() {}
  }));
});

function foldersPath(projectId = PROJECT, queryString = '') {
  return `/api/projects/${projectId}/folders${queryString}`;
}

async function createRequirement() {
  return call('POST', `/api/projects/${PROJECT}/requirements`, {
    title: '现代企业制度',
    description: '一次要做完的事情'
  }, token);
}

describe('用户文件夹', () => {
  it('无效令牌不能列出文件夹', async () => {
    const missing = await call('GET', foldersPath());
    expect(missing.status).toBe(401);
    expect(missing.body.error).toBe('未提供认证令牌');

    const invalid = await call('GET', foldersPath(), undefined, 'not-a-token');
    expect(invalid.status).toBe(401);
    expect(invalid.body.error).toBe('令牌无效');
  });

  it('非成员 403，项目组不存在 404，项目组 ID 无效 400', async () => {
    const denied = await call('GET', foldersPath(), undefined, outsiderToken);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('不是该项目组成员');

    const missing = await call('GET', foldersPath(MISSING), undefined, token);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('项目组不存在');

    const bad = await call('GET', foldersPath('not-a-uuid'), undefined, token);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('项目组 ID 无效');
  });

  it('成员可以在项目组根目录新建文件夹，名称允许中文、空格、数字、点和下划线', async () => {
    const created = await call('POST', foldersPath(), { name: '  需求 1.2_说明  ' }, otherToken);
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({
      projectId: PROJECT,
      name: '需求 1.2_说明',
      parentType: 'project',
      parentId: null,
      stage: null,
      createdBy: OTHER
    });
    expect(created.body.data.parent_type).toBeUndefined();
    expect(created.body.data.createdAt).toEqual(expect.any(String));

    const hyphen = await call('POST', foldersPath(), { name: '接口-草稿' }, otherToken);
    expect(hyphen.status).toBe(200);
    const paren = await call('POST', foldersPath(), { name: '说明（一）' }, otherToken);
    expect(paren.status).toBe(200);

    const listed = await call('GET', foldersPath(PROJECT, '?parentType=project'), undefined, otherToken);
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((item: { name: string }) => item.name)).toEqual([
      '需求 1.2_说明',
      '接口-草稿',
      '说明（一）'
    ]);
  });

  it('拒绝空名、过长、路径分隔符以及 . 和 ..', async () => {
    const cases: Array<[unknown, string]> = [
      [{}, '缺少必要字段'],
      [{ name: '   ' }, '缺少必要字段'],
      [{ name: '文'.repeat(256) }, '文件夹名称过长'],
      [{ name: '.' }, '文件夹名称无效'],
      [{ name: '..' }, '文件夹名称无效'],
      [{ name: 'a/b' }, '文件夹名称无效'],
      [{ name: 'a\\b' }, '文件夹名称无效'],
      [{ name: '第一行\n第二行' }, '文件夹名称无效']
    ];
    for (const [body, error] of cases) {
      const res = await call('POST', foldersPath(), body, token);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
    }

    const max = await call('POST', foldersPath(), { name: '文'.repeat(255) }, token);
    expect(max.status).toBe(200);
    expect(max.body.data.name).toHaveLength(255);
  });

  it('同一父级不能重名，不同父级可以同名', async () => {
    const first = await call('POST', foldersPath(), { name: '笔记' }, token);
    expect(first.status).toBe(200);
    const again = await call('POST', foldersPath(), { name: ' 笔记 ' }, token);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('同一位置已有同名文件夹');

    const global = await call('POST', foldersPath(), { name: '笔记', parentType: 'global' }, token);
    expect(global.status).toBe(200);
    expect(global.body.data.parentType).toBe('global');

    const all = await call('GET', foldersPath(), undefined, token);
    expect(all.body.data).toHaveLength(2);
    const onlyGlobal = await call('GET', foldersPath(PROJECT, '?parentType=global'), undefined, token);
    expect(onlyGlobal.body.data).toHaveLength(1);
    expect(onlyGlobal.body.data[0].id).toBe(global.body.data.id);
  });

  it('可以挂在需求、阶段下，并在文件夹里继续嵌套', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;
    expect(requirement.body.data.stages).toEqual(DEFAULT_REQUIREMENT_STAGES);

    const underRequirement = await call('POST', foldersPath(), {
      name: '需求资料',
      parentType: 'requirement',
      parentId: requirementId
    }, token);
    expect(underRequirement.status).toBe(200);
    expect(underRequirement.body.data).toMatchObject({
      parentType: 'requirement',
      parentId: requirementId,
      stage: null
    });

    const underStage = await call('POST', foldersPath(), {
      name: '原型附件',
      parentType: 'stage',
      parentId: requirementId,
      stage: '产品原型'
    }, token);
    expect(underStage.status).toBe(200);

    const child = await call('POST', foldersPath(), {
      name: '子目录',
      parentType: 'folder',
      parentId: underStage.body.data.id
    }, token);
    expect(child.status).toBe(200);
    const grandchild = await call('POST', foldersPath(), {
      name: '更深一层',
      parent_type: 'folder',
      parent_id: child.body.data.id
    }, token);
    expect(grandchild.status).toBe(200);
    expect(grandchild.body.data.parentId).toBe(child.body.data.id);

    const stageList = await call(
      'GET',
      foldersPath(PROJECT, `?parentType=stage&parentId=${requirementId}&stage=${encodeURIComponent('产品原型')}`),
      undefined,
      token
    );
    expect(stageList.body.data.map((item: { name: string }) => item.name)).toEqual(['原型附件']);

    const childList = await call(
      'GET',
      foldersPath(PROJECT, `?parentType=folder&parentId=${underStage.body.data.id}`),
      undefined,
      token
    );
    expect(childList.body.data.map((item: { id: string }) => item.id)).toEqual([child.body.data.id]);
  });

  it('父级不合法时拒绝', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;

    const badType = await call('POST', foldersPath(), { name: '笔记', parentType: 'user' }, token);
    expect(badType.status).toBe(400);
    expect(badType.body.error).toBe('父级类型无效');

    const missingParent = await call('POST', foldersPath(), { name: '笔记', parentId: requirementId }, token);
    expect(missingParent.status).toBe(400);
    expect(missingParent.body.error).toBe('缺少必要字段');

    const requirementWithStage = await call('POST', foldersPath(), {
      name: '笔记',
      parentType: 'requirement',
      parentId: requirementId,
      stage: '产品原型'
    }, token);
    expect(requirementWithStage.status).toBe(400);

    const stageWithoutName = await call('POST', foldersPath(), {
      name: '笔记',
      parentType: 'stage',
      parentId: requirementId
    }, token);
    expect(stageWithoutName.status).toBe(400);
    expect(stageWithoutName.body.error).toBe('缺少必要字段');

    const unknownStage = await call('POST', foldersPath(), {
      name: '笔记',
      parentType: 'stage',
      parentId: requirementId,
      stage: '不存在的阶段'
    }, token);
    expect(unknownStage.status).toBe(400);
    expect(unknownStage.body.error).toBe('阶段不存在');

    const missingRequirement = await call('POST', foldersPath(), {
      name: '笔记',
      parentType: 'requirement',
      parentId: MISSING
    }, token);
    expect(missingRequirement.status).toBe(404);
    expect(missingRequirement.body.error).toBe('需求不存在');

    const otherProject = await call('POST', foldersPath(PROJECT2), {
      name: '笔记',
      parentType: 'requirement',
      parentId: requirementId
    }, token);
    expect(otherProject.status).toBe(404);

    const root = await call('POST', foldersPath(), { name: '根' }, token);
    const foreignParent = await call('POST', foldersPath(PROJECT2), {
      name: '不该挂过来',
      parentType: 'folder',
      parentId: root.body.data.id
    }, token);
    expect(foreignParent.status).toBe(404);
    expect(foreignParent.body.error).toBe('文件夹不存在');

    const badFolderId = await call('POST', foldersPath(), {
      name: '笔记',
      parentType: 'folder',
      parentId: 'not-a-uuid'
    }, token);
    expect(badFolderId.status).toBe(400);
    expect(badFolderId.body.error).toBe('文件夹 ID 无效');
  });

  it('删除非空文件夹时级联删掉子文件夹，并返回删除的 ID', async () => {
    const parent = await call('POST', foldersPath(), { name: '资料' }, otherToken);
    const child = await call('POST', foldersPath(), {
      name: '子目录',
      parentType: 'folder',
      parentId: parent.body.data.id
    }, otherToken);
    const grandchild = await call('POST', foldersPath(), {
      name: '更深',
      parentType: 'folder',
      parentId: child.body.data.id
    }, token);
    const sibling = await call('POST', foldersPath(), { name: '旁边' }, token);

    const removed = await call('DELETE', `${foldersPath()}/${parent.body.data.id}`, undefined, otherToken);
    expect(removed.status).toBe(200);
    expect(removed.body.success).toBe(true);
    expect(removed.body.data.folderIds.sort()).toEqual([
      parent.body.data.id,
      child.body.data.id,
      grandchild.body.data.id
    ].sort());
    expect(removed.body.data.documentIds).toEqual([]);
    expect(db.folders.map((folder) => folder.id)).toEqual([sibling.body.data.id]);

    const alreadyGone = await call('DELETE', `${foldersPath()}/${child.body.data.id}`, undefined, token);
    expect(alreadyGone.status).toBe(404);
    expect(alreadyGone.body.error).toBe('文件夹不存在');

    const missing = await call('DELETE', `${foldersPath()}/${MISSING}`, undefined, token);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('文件夹不存在');

    const badId = await call('DELETE', `${foldersPath()}/not-a-uuid`, undefined, token);
    expect(badId.status).toBe(400);
    expect(badId.body.error).toBe('文件夹 ID 无效');
  });

  it('可以移动文件夹到 global，并拒绝移到子孙下', async () => {
    const parent = await call('POST', foldersPath(), { name: '父', parentType: 'project' }, token);
    const child = await call('POST', foldersPath(), {
      name: '子',
      parentType: 'folder',
      parentId: parent.body.data.id
    }, token);
    expect(child.status).toBe(200);
    const nested = await call('POST', foldersPath(), {
      name: '孙',
      parentType: 'folder',
      parentId: child.body.data.id
    }, token);
    expect(nested.status).toBe(200);

    const blocked = await call(
      'PATCH',
      `${foldersPath()}/${parent.body.data.id}`,
      { parentType: 'folder', parentId: nested.body.data.id },
      token
    );
    expect(blocked.status).toBe(400);
    expect(blocked.body.error).toBe('不能把文件夹移动到其子孙文件夹下');

    const moved = await call(
      'PATCH',
      `${foldersPath()}/${child.body.data.id}`,
      { parentType: 'global' },
      token
    );
    expect(moved.status).toBe(200);
    expect(moved.body.data).toMatchObject({
      id: child.body.data.id,
      name: '子',
      parentType: 'global',
      parentId: null
    });
  });

  it('唯一约束冲突时返回 409', async () => {
    failNextInsert = true;
    const raced = await call('POST', foldersPath(), { name: '并发' }, token);
    expect(raced.status).toBe(409);
    expect(raced.body.error).toBe('同一位置已有同名文件夹');
    expect(db.folders).toHaveLength(0);
  });

  it('阶段改名时文件夹跟着走，阶段下还有文件夹时不能删除该阶段', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;
    const created = await call('POST', foldersPath(), {
      name: '笔记',
      parentType: 'stage',
      parentId: requirementId,
      stage: '产品原型'
    }, token);
    expect(created.status).toBe(200);

    const renamed = await call('PUT', `/api/projects/${PROJECT}/requirements/${requirementId}`, {
      stages: [
        { name: '产品方案', role: '产品', previousName: '产品原型' },
        { name: 'UI设计', role: 'UI' },
        { name: '后端接口', role: '后端' },
        { name: '前端开发', role: '前端' }
      ]
    }, token);
    expect(renamed.status).toBe(200);

    const moved = await call(
      'GET',
      foldersPath(PROJECT, `?parentType=stage&parentId=${requirementId}&stage=${encodeURIComponent('产品方案')}`),
      undefined,
      token
    );
    expect(moved.body.data).toHaveLength(1);
    expect(moved.body.data[0].name).toBe('笔记');
    const old = await call(
      'GET',
      foldersPath(PROJECT, `?parentType=stage&parentId=${requirementId}&stage=${encodeURIComponent('产品原型')}`),
      undefined,
      token
    );
    expect(old.status).toBe(400);
    expect(old.body.error).toBe('阶段不存在');

    const blocked = await call('PUT', `/api/projects/${PROJECT}/requirements/${requirementId}`, {
      stages: [
        { name: 'UI设计', role: 'UI' },
        { name: '后端接口', role: '后端' },
        { name: '前端开发', role: '前端' }
      ]
    }, token);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('阶段「产品方案」下还有文件夹，请先删除');
    expect(db.requirements[0].stages[0].name).toBe('产品方案');
    expect(db.folders).toHaveLength(1);
  });

  it('阶段改名后若目标位置已有同名文件夹则拒绝', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;
    await call('POST', foldersPath(), {
      name: '笔记',
      parentType: 'stage',
      parentId: requirementId,
      stage: '产品原型'
    }, token);
    db.folders.push({
      id: randomUUID(),
      project_id: PROJECT,
      name: '笔记',
      parent_type: 'stage',
      parent_id: requirementId,
      stage: '产品方案',
      created_by: USER,
      created_at: stamp(),
      updated_at: stamp()
    });

    const renamed = await call('PUT', `/api/projects/${PROJECT}/requirements/${requirementId}`, {
      stages: [
        { name: '产品方案', role: '产品', previousName: '产品原型' },
        { name: 'UI设计', role: 'UI' },
        { name: '后端接口', role: '后端' },
        { name: '前端开发', role: '前端' }
      ]
    }, token);
    expect(renamed.status).toBe(409);
    expect(renamed.body.error).toBe('阶段改名后，文件夹「笔记」与现有文件夹重名');
    expect(db.folders.find((folder) => folder.stage === '产品原型')?.name).toBe('笔记');
    expect(db.requirements[0].stages[0].name).toBe('产品原型');
  });

  it('删除需求时清掉挂在需求和阶段上的文件夹，以及里面嵌套的文件夹', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;
    const other = await createRequirement();
    const kept = await call('POST', foldersPath(), { name: '项目组根目录' }, token);
    const onRequirement = await call('POST', foldersPath(), {
      name: '需求层',
      parentType: 'requirement',
      parentId: requirementId
    }, token);
    const onStage = await call('POST', foldersPath(), {
      name: '阶段层',
      parentType: 'stage',
      parentId: requirementId,
      stage: 'UI设计'
    }, token);
    await call('POST', foldersPath(), {
      name: '阶段里的子目录',
      parentType: 'folder',
      parentId: onStage.body.data.id
    }, token);
    const otherFolder = await call('POST', foldersPath(), {
      name: '另一个需求',
      parentType: 'requirement',
      parentId: other.body.data.id
    }, token);
    await call('POST', foldersPath(), {
      name: '留在需求层下面',
      parentType: 'folder',
      parentId: onRequirement.body.data.id
    }, token);

    const removed = await call('DELETE', `/api/requirements/${requirementId}`, undefined, token);
    expect(removed.status).toBe(200);

    const left = db.folders.map((folder) => folder.id).sort();
    expect(left).toEqual([kept.body.data.id, otherFolder.body.data.id].sort());
  });
});
