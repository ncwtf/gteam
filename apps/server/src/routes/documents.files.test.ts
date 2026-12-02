import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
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
const previousDataDir = process.env.GTEAM_DATA_DIR;
const dataRoot = mkdtempSync(path.join(tmpdir(), 'gteam-uploads-'));
process.env.GTEAM_DATA_DIR = dataRoot;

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
let snapshot: string | null = null;

function same(left: unknown, right: unknown) {
  return left === right || (left == null && right == null);
}

function resetDb() {
  clock = 0;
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

function stamp() {
  clock += 1;
  return new Date(Date.UTC(2024, 0, 1, 0, 0, clock));
}

function byUpdated(a: Row, b: Row) {
  return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
}

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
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
      db.documents = restored.documents;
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
  if (text.includes('SELECT p.*, tm.is_admin')) {
    const project = db.projects.find((row) => row.id === params[0]);
    const member = db.members.find((row) => row.team_id === project?.team_id && row.user_id === params[1]);
    if (!project || !member) return { rows: [] };
    return { rows: [{ ...project, is_admin: member.is_admin }] };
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
    const row = db.requirements.find((item) => item.id === params[0] && (params[1] == null || item.project_id === params[1]));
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
    const removed = db.documents.filter((doc) => {
      if (doc.author_id) return false;
      if ((doc.parent_type === 'requirement' || doc.parent_type === 'stage') && doc.parent_id === requirementId) return true;
      return doc.parent_type === 'folder' && doomed.has(doc.parent_id);
    });
    db.documents = db.documents.filter((doc) => !removed.includes(doc));
    db.folders = db.folders.filter((folder) => !doomed.has(folder.id));
    return { rows: removed.map((doc) => ({ storage_path: doc.storage_path ?? null })) };
  }

  if (text.includes('JOIN folders existing')) return { rows: [] };
  if (text.startsWith('UPDATE folders') && text.includes('SET stage')) {
    const [toStage, projectId, requirementId, fromStage] = params;
    for (const folder of db.folders) {
      if (folder.project_id === projectId && folder.parent_type === 'stage' && folder.parent_id === requirementId && folder.stage === fromStage) {
        folder.stage = toStage;
      }
    }
    return { rows: [] };
  }
  if (text.includes('SELECT stage FROM folders') && text.includes('ANY')) {
    const [projectId, requirementId, stages] = params as [string, string, string[]];
    const hit = db.folders.find((folder) => (
      folder.project_id === projectId && folder.parent_type === 'stage' && folder.parent_id === requirementId && stages.includes(folder.stage)
    ));
    return { rows: hit ? [{ stage: hit.stage }] : [] };
  }
  if (text.includes('SELECT id FROM folders') && text.includes('name = $5')) {
    const [projectId, parentType, parentId, stage, name] = params;
    const hit = db.folders.find((folder) => (
      folder.project_id === projectId
      && folder.parent_type === parentType
      && same(folder.parent_id, parentId)
      && same(folder.stage, stage)
      && folder.name === name
    ));
    return { rows: hit ? [{ id: hit.id }] : [] };
  }
  if (text.includes("parent_type = 'folder'") && text.includes('SELECT id FROM folders')) {
    const hit = db.folders.find((folder) => folder.project_id === params[0] && folder.parent_type === 'folder' && folder.parent_id === params[1]);
    return { rows: hit ? [{ id: hit.id }] : [] };
  }
  if (text.startsWith('SELECT id FROM folders WHERE id')) {
    const hit = db.folders.find((folder) => folder.id === params[0] && folder.project_id === params[1]);
    return { rows: hit ? [{ id: hit.id }] : [] };
  }
  if (text.startsWith('SELECT * FROM folders')) {
    return { rows: db.folders.filter((folder) => folder.project_id === params[0]) };
  }
  if (text.startsWith('INSERT INTO folders')) {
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

  if (text.includes('stage_todos') || text.startsWith('UPDATE documents SET stage') || text.includes('SELECT DISTINCT d.stage')) {
    return { rows: [] };
  }
  if (text.includes('JOIN documents existing')) {
    const [toStage, projectId, requirementId, fromStage] = params;
    const moving = db.documents.filter((doc) => (
      doc.project_id === projectId && doc.author_id == null && doc.parent_type === 'stage' && doc.parent_id === requirementId && doc.parent_stage === fromStage
    ));
    const clash = moving.find((doc) => db.documents.some((existing) => (
      existing.id !== doc.id
      && existing.project_id === doc.project_id
      && existing.author_id == null
      && existing.parent_type === 'stage'
      && existing.parent_id === doc.parent_id
      && existing.parent_stage === toStage
      && existing.title === doc.title
    )));
    return { rows: clash ? [{ name: clash.title }] : [] };
  }
  if (text.startsWith('UPDATE documents') && text.includes('parent_stage = $1') && text.includes('parent_stage = $4')) {
    const [toStage, projectId, requirementId, fromStage] = params;
    for (const doc of db.documents) {
      if (doc.project_id === projectId && doc.author_id == null && doc.parent_type === 'stage' && doc.parent_id === requirementId && doc.parent_stage === fromStage) {
        doc.parent_stage = toStage;
        doc.updated_at = stamp();
      }
    }
    return { rows: [] };
  }
  if (text.includes('parent_stage = ANY') && text.includes('FROM documents')) {
    const [projectId, requirementId, stages] = params as [string, string, string[]];
    const hit = db.documents.find((doc) => (
      doc.project_id === projectId
      && doc.author_id == null
      && doc.parent_type === 'stage'
      && doc.parent_id === requirementId
      && stages.includes(doc.parent_stage)
    ));
    return { rows: hit ? [{ stage: hit.parent_stage }] : [] };
  }

  if (text.includes('SELECT DISTINCT d.*')) {
    const userId = params[0];
    const member = db.members.find((row) => row.user_id === userId);
    let rows = db.documents.filter((doc) => doc.author_id == null);
    if (!member) rows = [];
    let index = 1;
    if (text.includes('d.project_id = $')) {
      index += 1;
      rows = rows.filter((doc) => doc.project_id === params[index - 1]);
    }
    if (text.includes('d.partition = $')) {
      index += 1;
      rows = rows.filter((doc) => doc.partition === params[index - 1]);
    }
    if (text.includes('d.kind = $')) {
      index += 1;
      rows = rows.filter((doc) => doc.kind === params[index - 1]);
    }
    if (text.includes('d.parent_type = $')) {
      const parentType = params[index];
      const parentId = params[index + 1];
      const stage = params[index + 2];
      rows = rows.filter((doc) => doc.parent_type === parentType && same(doc.parent_id, parentId) && same(doc.parent_stage, stage));
    }
    return { rows: rows.sort(byUpdated) };
  }
  if (text.includes('FROM documents d') && text.includes('JOIN projects')) {
    const doc = db.documents.find((row) => row.id === params[0]);
    if (!doc) return { rows: [] };
    const project = db.projects.find((row) => row.id === doc.project_id);
    return { rows: [{ ...doc, team_id: project?.team_id }] };
  }
  if (text.includes('FROM team_members WHERE team_id')) {
    const member = db.members.find((row) => row.team_id === params[0] && row.user_id === params[1]);
    return { rows: member ? [member] : [] };
  }
  if (text.includes('SELECT id FROM documents') && text.includes('title = $5')) {
    const [projectId, parentType, parentId, stage, title, exceptId] = params;
    const hit = db.documents.find((doc) => (
      doc.project_id === projectId
      && doc.author_id == null
      && doc.parent_type === parentType
      && same(doc.parent_id, parentId)
      && same(doc.parent_stage, stage)
      && doc.title === title
      && doc.id !== exceptId
    ));
    return { rows: hit ? [{ id: hit.id }] : [] };
  }
  if (text.includes('SELECT id FROM documents') && text.includes("parent_type = 'folder'")) {
    const hit = db.documents.find((doc) => (
      doc.project_id === params[0] && doc.author_id == null && doc.parent_type === 'folder' && doc.parent_id === params[1]
    ));
    return { rows: hit ? [{ id: hit.id }] : [] };
  }
  if (text.includes('SELECT * FROM documents d WHERE d.id') || text.startsWith('SELECT * FROM documents WHERE id')) {
    const doc = db.documents.find((row) => row.id === params[0]);
    return { rows: doc ? [doc] : [] };
  }
  if (text.includes('INSERT INTO documents') && text.includes('file_name')) {
    const created = stamp();
    const row = {
      id: params[0],
      project_id: params[1],
      title: params[2],
      content: null,
      partition: params[3],
      owner_id: params[4],
      metadata: params[5],
      kind: 'file',
      parent_type: params[6],
      parent_id: params[7],
      parent_stage: params[8],
      file_name: params[9],
      mime_type: params[10],
      file_size: params[11],
      storage_path: params[12],
      author_id: null,
      created_at: created,
      updated_at: created
    };
    db.documents.push(row);
    return { rows: [row] };
  }
  if (text.includes('INSERT INTO documents')) {
    const created = stamp();
    const row = {
      id: randomUUID(),
      project_id: params[0],
      title: params[1],
      content: params[2],
      partition: params[3],
      owner_id: params[4],
      metadata: params[5],
      kind: 'text',
      parent_type: params[6] ?? null,
      parent_id: params[7] ?? null,
      parent_stage: params[8] ?? null,
      file_name: null,
      mime_type: null,
      file_size: null,
      storage_path: null,
      author_id: null,
      created_at: created,
      updated_at: created
    };
    db.documents.push(row);
    return { rows: [row] };
  }
  if (text.startsWith('UPDATE documents SET')) {
    const id = params[params.length - 1];
    const row = db.documents.find((doc) => doc.id === id);
    if (!row) return { rows: [] };
    const setClause = text.slice(text.indexOf('SET ') + 4, text.indexOf(' WHERE '));
    const assignments = setClause.split(',').map((part) => part.trim()).filter((part) => !part.startsWith('updated_at'));
    assignments.forEach((assignment, index) => {
      row[assignment.split('=')[0].trim()] = params[index];
    });
    row.updated_at = stamp();
    return { rows: [{ ...row }] };
  }
  if (text.startsWith('DELETE FROM documents')) {
    const index = db.documents.findIndex((doc) => doc.id === params[0] && doc.author_id == null);
    if (index < 0) return { rows: [] };
    const [row] = db.documents.splice(index, 1);
    return { rows: [{ project_id: row.project_id, storage_path: row.storage_path }] };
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

function multipartBody(fields: Record<string, string>, file?: { name: string; type: string; bytes: Buffer }) {
  const boundary = `----gteam${randomUUID().replace(/-/g, '')}`;
  const chunks: Buffer[] = [];
  for (const [key, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`));
  }
  if (file) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`
    ));
    chunks.push(file.bytes);
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(chunks) };
}

function rawCall(method: string, pathname: string, body: Buffer | undefined, headers: Record<string, string>) {
  const url = new URL(pathname, baseUrl);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          ...headers,
          ...(body ? { 'Content-Length': body.length } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks)
        }));
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function upload(fields: Record<string, string>, file: { name: string; type: string; bytes: Buffer } | undefined, auth?: string) {
  const payload = multipartBody(fields, file);
  const response = await rawCall('POST', '/api/documents/upload', payload.body, {
    'Content-Type': `multipart/form-data; boundary=${payload.boundary}`,
    ...(auth ? { Authorization: `Bearer ${auth}` } : {})
  });
  let body: any = {};
  try {
    body = response.body.length ? JSON.parse(response.body.toString('utf8')) : {};
  } catch {
    body = { raw: response.body.toString('utf8') };
  }
  return { status: response.status, body };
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
  if (previousDataDir === undefined) delete process.env.GTEAM_DATA_DIR;
  else process.env.GTEAM_DATA_DIR = previousDataDir;
  rmSync(dataRoot, { recursive: true, force: true });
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

async function createFolder(name: string, extra: Record<string, unknown> = {}, auth = token) {
  return call('POST', `/api/projects/${PROJECT}/folders`, { name, ...extra }, auth);
}

async function createText(body: Record<string, unknown>, auth = token) {
  return call('POST', '/api/documents', { projectId: PROJECT, content: '正文', partition: 'collaborative', ...body }, auth);
}

describe('文件夹里的文档', () => {
  it('未登录不能列出、创建或下载', async () => {
    const listed = await call('GET', `/api/documents?projectId=${PROJECT}`);
    expect(listed.status).toBe(401);
    expect(listed.body.error).toBe('未提供认证令牌');

    const created = await call('POST', '/api/documents', {
      projectId: PROJECT,
      title: '笔记',
      content: '正文',
      partition: 'shared',
      parentType: 'folder',
      parentId: MISSING
    });
    expect(created.status).toBe(401);

    const bad = await call('GET', `/api/documents?projectId=${PROJECT}`, undefined, 'not-a-token');
    expect(bad.status).toBe(401);
    expect(bad.body.error).toBe('令牌无效');

    const downloaded = await rawCall('GET', `/api/documents/${MISSING}/content`, undefined, {});
    expect(downloaded.status).toBe(401);
  });

  it('非成员 403，项目组不存在 404', async () => {
    const denied = await call('GET', `/api/documents?projectId=${PROJECT}`, undefined, outsiderToken);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('不是该项目组成员');

    const missing = await call('POST', '/api/documents', {
      projectId: MISSING,
      title: '笔记',
      content: '正文',
      partition: 'shared'
    }, outsiderToken);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('项目组不存在');

    const bad = await call('GET', '/api/documents?projectId=not-a-uuid', undefined, token);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('项目组 ID 无效');
  });

  it('省略父级时仍是原来的文本文档，指定父级后可以放进嵌套文件夹', async () => {
    const loose = await createText({ title: '  不挂目录  ' });
    expect(loose.status).toBe(200);
    expect(loose.body.data).toMatchObject({
      title: '不挂目录',
      content: '正文',
      kind: 'text',
      parentType: null,
      parentId: null,
      stage: null,
      fileName: null,
      mimeType: null,
      size: null,
      projectId: PROJECT,
      ownerId: USER
    });
    expect(loose.body.data.contentUrl).toBe(`/api/documents/${loose.body.data.id}/content`);
    expect(loose.body.data.parent_type).toBeUndefined();

    const again = await createText({ title: '不挂目录' });
    expect(again.status).toBe(200);

    const root = await createFolder('资料');
    const child = await createFolder('子目录', { parentType: 'folder', parentId: root.body.data.id });
    const nested = await createText({
      title: '会议记录',
      parent_type: 'folder',
      parent_id: child.body.data.id
    }, otherToken);
    expect(nested.status).toBe(200);
    expect(nested.body.data).toMatchObject({
      title: '会议记录',
      kind: 'text',
      parentType: 'folder',
      parentId: child.body.data.id,
      ownerId: OTHER,
      stage: null
    });

    const inChild = await call('GET', `/api/documents?projectId=${PROJECT}&parentType=folder&parentId=${child.body.data.id}`, undefined, otherToken);
    expect(inChild.status).toBe(200);
    expect(inChild.body.data.map((item: { id: string }) => item.id)).toEqual([nested.body.data.id]);

    const inRoot = await call('GET', `/api/documents?projectId=${PROJECT}&parent_type=folder&parent_id=${root.body.data.id}`, undefined, token);
    expect(inRoot.body.data).toEqual([]);

    const all = await call('GET', `/api/documents?projectId=${PROJECT}`, undefined, token);
    expect(all.body.data.map((item: { title: string }) => item.title).sort()).toEqual(['不挂目录', '不挂目录', '会议记录'].sort());

    const detail = await call('GET', `/api/documents/${nested.body.data.id}`, undefined, token);
    expect(detail.status).toBe(200);
    expect(detail.body.data.parentId).toBe(child.body.data.id);

    const renamed = await call('PUT', `/api/documents/${nested.body.data.id}`, { title: '  改过的记录  ' }, otherToken);
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.title).toBe('改过的记录');

    const duplicate = await createText({ title: '改过的记录', parentType: 'folder', parentId: child.body.data.id });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe('同一位置已有同名文档');

    const otherPlace = await createText({ title: '改过的记录', parentType: 'project' });
    expect(otherPlace.status).toBe(200);
    expect(otherPlace.body.data.parentType).toBe('project');
  });

  it('标题规则和文件夹一致，父级不合法时拒绝', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ content: '正文', partition: 'shared' }, '缺少必要字段'],
      [{ title: '   ', content: '正文', partition: 'shared' }, '缺少必要字段'],
      [{ title: '文'.repeat(501), content: '正文', partition: 'shared' }, '标题过长'],
      [{ title: '文'.repeat(500), content: '', partition: 'shared' }, '缺少必要字段'],
      [{ title: '..', content: '正文', partition: 'shared' }, '标题无效'],
      [{ title: 'a/b', content: '正文', partition: 'shared' }, '标题无效'],
      [{ title: 'a\\b', content: '正文', partition: 'shared' }, '标题无效'],
      [{ title: '第一行\n第二行', content: '正文', partition: 'shared' }, '标题无效'],
      [{ title: '笔记', content: '正文', partition: 'nope' }, '分区无效'],
      [{ title: '笔记', content: '正文', partition: 'shared', kind: 'file' }, '文件请使用上传接口']
    ];
    for (const [extra, error] of cases) {
      const res = await createText(extra);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
    }
    const max = await createText({ title: '文'.repeat(500) });
    expect(max.status).toBe(200);

    const root = await createFolder('资料');
    const missingFolder = await createText({ title: '笔记', parentType: 'folder', parentId: MISSING });
    expect(missingFolder.status).toBe(404);
    expect(missingFolder.body.error).toBe('文件夹不存在');

    const otherProject = await call('POST', '/api/documents', {
      projectId: PROJECT2,
      title: '笔记',
      content: '正文',
      partition: 'shared',
      parentType: 'folder',
      parentId: root.body.data.id
    }, token);
    expect(otherProject.status).toBe(404);

    const badId = await call('GET', '/api/documents/not-a-uuid', undefined, token);
    expect(badId.status).toBe(400);
    expect(badId.body.error).toBe('文档 ID 无效');
  });

  it('可以挂在项目组、全局、需求和阶段上，阶段改名跟着走，阶段下有文档时不能删阶段', async () => {
    const requirement = await call('POST', `/api/projects/${PROJECT}/requirements`, {
      title: '现代企业制度',
      description: '一次要做完的事情'
    }, token);
    const requirementId = requirement.body.data.id as string;
    expect(requirement.body.data.stages).toEqual(DEFAULT_REQUIREMENT_STAGES);

    const global = await createText({ title: '术语', parentType: 'global' }, otherToken);
    expect(global.body.data).toMatchObject({ parentType: 'global', parentId: null, stage: null });

    const onRequirement = await createText({
      title: '范围',
      parentType: 'requirement',
      parentId: requirementId
    }, otherToken);
    expect(onRequirement.body.data).toMatchObject({ parentType: 'requirement', parentId: requirementId, stage: null });

    const onStage = await createText({
      title: '原型说明',
      parentType: 'stage',
      parentId: requirementId,
      stage: '产品原型'
    }, otherToken);
    expect(onStage.body.data).toMatchObject({
      parentType: 'stage',
      parentId: requirementId,
      stage: '产品原型',
      ownerId: OTHER
    });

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
      `/api/documents?projectId=${PROJECT}&parentType=stage&parentId=${requirementId}&stage=${encodeURIComponent('产品方案')}`,
      undefined,
      token
    );
    expect(moved.body.data.map((item: { title: string }) => item.title)).toEqual(['原型说明']);

    const blocked = await call('PUT', `/api/projects/${PROJECT}/requirements/${requirementId}`, {
      stages: [
        { name: 'UI设计', role: 'UI' },
        { name: '后端接口', role: '后端' },
        { name: '前端开发', role: '前端' }
      ]
    }, token);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('阶段「产品方案」下还有文档，请先删除');
  });

  it('文件夹里还有文档时删除返回 409，删掉文档后才能删文件夹', async () => {
    const parent = await createFolder('资料', {}, otherToken);
    const child = await createFolder('子目录', { parentType: 'folder', parentId: parent.body.data.id }, otherToken);
    const doc = await createText({ title: '说明', parentType: 'folder', parentId: child.body.data.id }, otherToken);

    const blockedParent = await call('DELETE', `/api/projects/${PROJECT}/folders/${parent.body.data.id}`, undefined, otherToken);
    expect(blockedParent.status).toBe(409);
    expect(blockedParent.body.error).toBe('文件夹不为空，请先移走或删除其中的内容');

    const blockedChild = await call('DELETE', `/api/projects/${PROJECT}/folders/${child.body.data.id}`, undefined, token);
    expect(blockedChild.status).toBe(409);

    const removed = await call('DELETE', `/api/documents/${doc.body.data.id}`, undefined, token);
    expect(removed.status).toBe(200);
    expect(removed.body.message).toBe('文档已删除');

    const removedChild = await call('DELETE', `/api/projects/${PROJECT}/folders/${child.body.data.id}`, undefined, otherToken);
    expect(removedChild.status).toBe(200);
    const removedParent = await call('DELETE', `/api/projects/${PROJECT}/folders/${parent.body.data.id}`, undefined, otherToken);
    expect(removedParent.status).toBe(200);

    const missing = await call('GET', `/api/documents/${doc.body.data.id}`, undefined, token);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('文档不存在');
  });

  it('没放进目录的旧文档仍按分区限制删除，发布文档对这个接口是 404', async () => {
    const created = await createText({ title: '私有笔记', partition: 'collaborative' });
    const denied = await call('DELETE', `/api/documents/${created.body.data.id}`, undefined, otherToken);
    expect(denied.status).toBe(403);

    db.documents.push({
      id: MISSING,
      project_id: PROJECT,
      title: '已发布',
      content: null,
      partition: null,
      owner_id: USER,
      author_id: USER,
      metadata: {},
      kind: 'text',
      created_at: stamp(),
      updated_at: stamp()
    });
    const hidden = await call('GET', `/api/documents/${MISSING}`, undefined, token);
    expect(hidden.status).toBe(404);
    expect(hidden.body.error).toBe('文档不存在');
  });
});

describe('文件上传和下载', () => {
  it('非成员和未登录不能上传或读取字节', async () => {
    const anon = await upload({ projectId: PROJECT }, { name: 'a.png', type: 'image/png', bytes: Buffer.from('png') });
    expect(anon.status).toBe(401);
    expect(anon.body.error).toBe('未提供认证令牌');

    const denied = await upload(
      { projectId: PROJECT },
      { name: 'a.png', type: 'image/png', bytes: Buffer.from('png') },
      outsiderToken
    );
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('不是该项目组成员');
    expect(existsSync(path.join(dataRoot, 'uploads'))).toBe(false);
  });

  it('成员可以把文件上传到嵌套文件夹，并用正确的类型下载', async () => {
    const root = await createFolder('附件');
    const child = await createFolder('图片', { parentType: 'folder', parentId: root.body.data.id });
    const bytes = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]);
    const created = await upload({
      projectId: PROJECT,
      parentType: 'folder',
      parentId: child.body.data.id,
      filename: '界面图.png',
      title: '首页'
    }, { name: 'blob', type: 'image/png', bytes }, otherToken);

    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({
      kind: 'file',
      title: '首页',
      content: '',
      fileName: '界面图.png',
      mimeType: 'image/png',
      size: bytes.length,
      parentType: 'folder',
      parentId: child.body.data.id,
      ownerId: OTHER,
      partition: 'collaborative',
      projectId: PROJECT
    });
    expect(created.body.data.contentUrl).toBe(`/api/documents/${created.body.data.id}/content`);
    const stored = path.join(dataRoot, 'uploads', PROJECT, created.body.data.id);
    expect(existsSync(stored)).toBe(true);

    const outsider = await rawCall('GET', `/api/documents/${created.body.data.id}/content`, undefined, {
      Authorization: `Bearer ${outsiderToken}`
    });
    expect(outsider.status).toBe(403);

    const response = await rawCall('GET', `/api/documents/${created.body.data.id}/content`, undefined, {
      Authorization: `Bearer ${token}`
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('image/png');
    expect(String(response.headers['content-disposition'])).toContain('inline;');
    expect(String(response.headers['content-disposition'])).toContain(encodeURIComponent('界面图.png'));
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.body.equals(bytes)).toBe(true);

    const attachment = await rawCall(
      'GET',
      `/api/documents/${created.body.data.id}/content?disposition=attachment`,
      undefined,
      { Authorization: `Bearer ${otherToken}` }
    );
    expect(String(attachment.headers['content-disposition'])).toContain('attachment;');

    const changed = await call('PUT', `/api/documents/${created.body.data.id}`, { content: '不能改字节' }, token);
    expect(changed.status).toBe(400);
    expect(changed.body.error).toBe('文件内容不能通过此接口修改');

    const retitled = await call('PUT', `/api/documents/${created.body.data.id}`, { title: '首页定稿' }, token);
    expect(retitled.status).toBe(200);
    expect(retitled.body.data.kind).toBe('file');
    expect(retitled.body.data.fileName).toBe('界面图.png');

    const removed = await call('DELETE', `/api/documents/${created.body.data.id}`, undefined, otherToken);
    expect(removed.status).toBe(200);
    expect(existsSync(stored)).toBe(false);
    const gone = await rawCall('GET', `/api/documents/${created.body.data.id}/content`, undefined, {
      Authorization: `Bearer ${token}`
    });
    expect(gone.status).toBe(404);
  });

  it('粘贴的弱文件名会按 MIME 生成名字，超限和空文件会被拒绝', async () => {
    const pasted = await upload(
      { projectId: PROJECT, mimeType: 'image/png' },
      { name: 'blob', type: 'application/octet-stream', bytes: Buffer.from('png-bytes') },
      token
    );
    expect(pasted.status).toBe(200);
    expect(pasted.body.data.fileName).toMatch(/^粘贴-\d{8}-\d{6}-[0-9a-f]{4}\.png$/);
    expect(pasted.body.data.title).toBe(pasted.body.data.fileName);
    expect(pasted.body.data.mimeType).toBe('image/png');
    expect(pasted.body.data.parentType).toBeNull();
    expect(pasted.body.data.kind).toBe('file');

    const imageName = await upload(
      { projectId: PROJECT },
      { name: 'image.png', type: 'image/png', bytes: Buffer.from('another') },
      token
    );
    expect(imageName.status).toBe(200);
    expect(imageName.body.data.fileName).toMatch(/^粘贴-.*\.png$/);
    expect(imageName.body.data.fileName).not.toBe('image.png');

    const kept = await upload(
      { projectId: PROJECT, parentType: 'project' },
      { name: '规格说明.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: Buffer.from('docx') },
      otherToken
    );
    expect(kept.status).toBe(200);
    expect(kept.body.data).toMatchObject({
      fileName: '规格说明.docx',
      title: '规格说明.docx',
      parentType: 'project',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ownerId: OTHER
    });

    const empty = await upload(
      { projectId: PROJECT },
      { name: 'empty.txt', type: 'text/plain', bytes: Buffer.alloc(0) },
      token
    );
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe('文件内容为空');

    const previous = process.env.GTEAM_UPLOAD_MAX_BYTES;
    process.env.GTEAM_UPLOAD_MAX_BYTES = '1024';
    const oversize = await upload(
      { projectId: PROJECT },
      { name: 'big.bin', type: 'application/octet-stream', bytes: Buffer.alloc(1025, 1) },
      token
    );
    if (previous === undefined) delete process.env.GTEAM_UPLOAD_MAX_BYTES;
    else process.env.GTEAM_UPLOAD_MAX_BYTES = previous;
    expect(oversize.status).toBe(413);
    expect(oversize.body.error).toBe('文件超过大小限制（最大 1KB）');

    const missingFile = await call('POST', '/api/documents/upload', { projectId: PROJECT }, token);
    expect(missingFile.status).toBe(400);

    const text = await createText({ title: '纯文本', content: '你好' });
    const raw = await rawCall('GET', `/api/documents/${text.body.data.id}/content`, undefined, {
      Authorization: `Bearer ${token}`
    });
    expect(raw.status).toBe(200);
    expect(String(raw.headers['content-type'])).toContain('text/plain');
    expect(raw.body.toString('utf8')).toBe('你好');
  });

  it('同一文件夹里文件标题不能重复，删除需求时清掉里面的文件', async () => {
    const folder = await createFolder('交付');
    const first = await upload({
      projectId: PROJECT,
      parentType: 'folder',
      parentId: folder.body.data.id,
      title: '合同'
    }, { name: '合同.pdf', type: 'application/pdf', bytes: Buffer.from('pdf') }, token);
    expect(first.status).toBe(200);
    const second = await upload({
      projectId: PROJECT,
      parentType: 'folder',
      parentId: folder.body.data.id,
      title: '合同'
    }, { name: '另一份.pdf', type: 'application/pdf', bytes: Buffer.from('pdf2') }, otherToken);
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('同一位置已有同名文档');

    const text = await createText({ title: '合同', parentType: 'folder', parentId: folder.body.data.id });
    expect(text.status).toBe(409);

    const requirement = await call('POST', `/api/projects/${PROJECT}/requirements`, { title: '需求' }, token);
    const bucket = await createFolder('需求附件', { parentType: 'requirement', parentId: requirement.body.data.id });
    const uploaded = await upload({
      projectId: PROJECT,
      parentType: 'folder',
      parentId: bucket.body.data.id
    }, { name: '附件.png', type: 'image/png', bytes: Buffer.from('img') }, token);
    const stored = path.join(dataRoot, 'uploads', PROJECT, uploaded.body.data.id);
    expect(existsSync(stored)).toBe(true);

    const removed = await call('DELETE', `/api/requirements/${requirement.body.data.id}`, undefined, token);
    expect(removed.status).toBe(200);
    expect(db.documents.find((doc) => doc.id === uploaded.body.data.id)).toBeUndefined();
    expect(db.folders.find((item) => item.id === bucket.body.data.id)).toBeUndefined();
    expect(existsSync(stored)).toBe(false);
    expect(db.folders.find((item) => item.id === folder.body.data.id)).toBeTruthy();
  });
});
