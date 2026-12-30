import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { deflateRawSync } from 'zlib';
import { tmpdir } from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { DEFAULT_REQUIREMENT_STAGES } from '@gteam/shared';
import { query, getClient } from '../db';
import { MAX_UPLOAD_SESSION_BYTES, UPLOAD_CHUNK_BYTES, uploadByteLimit, uploadSessionByteLimit } from '../files';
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
  if (text.startsWith('SELECT * FROM folders WHERE id')) {
    const hit = db.folders.find((folder) => folder.id === params[0] && folder.project_id === params[1]);
    return { rows: hit ? [hit] : [] };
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

  if (
    text.includes("kind = 'file'")
    && text.includes('FROM documents')
    && text.includes('project_id = $1')
    && text.includes('author_id IS NULL')
    && !text.includes('SELECT DISTINCT')
    && !text.includes('INSERT INTO')
    && !text.includes('UPDATE')
  ) {
    const rows = db.documents.filter((doc) => (
      doc.project_id === params[0]
      && doc.author_id == null
      && doc.kind === 'file'
    ));
    return { rows };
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
      index += 3;
    }
    if (text.includes('d.title ILIKE')) {
      const needle = String(params[index] ?? '').replace(/^%/, '').replace(/%$/, '').toLowerCase();
      rows = rows.filter((doc) => (
        String(doc.title ?? '').toLowerCase().includes(needle)
        || String(doc.content ?? '').toLowerCase().includes(needle)
        || String(doc.file_name ?? '').toLowerCase().includes(needle)
      ));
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
  if (text.startsWith('DELETE FROM documents WHERE id = ANY')) {
    const ids = new Set(params[0] as string[]);
    const removed = db.documents.filter((doc) => ids.has(doc.id) && doc.author_id == null);
    db.documents = db.documents.filter((doc) => !removed.includes(doc));
    return { rows: removed.map((doc) => ({ id: doc.id, storage_path: doc.storage_path })) };
  }
  if (text.startsWith('DELETE FROM folders WHERE id = ANY')) {
    const ids = new Set(params[0] as string[]);
    const removed = db.folders.filter((folder) => ids.has(folder.id));
    db.folders = db.folders.filter((folder) => !removed.includes(folder));
    return { rows: removed.map((folder) => ({ id: folder.id })) };
  }
  if (text.startsWith('DELETE FROM documents')) {
    const index = db.documents.findIndex((doc) => doc.id === params[0] && doc.author_id == null);
    if (index < 0) return { rows: [] };
    const [row] = db.documents.splice(index, 1);
    return { rows: [{ project_id: row.project_id, storage_path: row.storage_path }] };
  }

    if (text.startsWith('DELETE FROM item_shares') || text.includes('DELETE FROM item_shares')) {
    return { rows: [], rowCount: 0 } as any;
  }
  if (text.startsWith('DELETE FROM document_task_list_shares') || text.includes('DELETE FROM document_task_list_shares')) {
    return { rows: [], rowCount: 0 } as any;
  }
  if (text.includes('project_progress_logs')) return { rows: [] };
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


function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries: Array<{ name: string; data?: Buffer; method?: 'store' | 'deflate' }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.data ?? Buffer.alloc(0);
    const compressed = entry.method === 'deflate' ? deflateRawSync(data) : data;
    const method = entry.method === 'deflate' ? 8 : 0;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const localFull = Buffer.concat([local, name, compressed]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(localFull);
    centrals.push(Buffer.concat([central, name]));
    offset += localFull.length;
  }
  const localBuf = Buffer.concat(locals);
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  return Buffer.concat([localBuf, centralBuf, eocd]);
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

  it('按权限列出时可按关键词检索标题和正文', async () => {
    await createText({ title: '登录流程', content: '密码重置步骤', partition: 'shared' });
    await createText({ title: '别的笔记', content: '无关内容', partition: 'collaborative' });
    const byTitle = await call('GET', `/api/documents?projectId=${PROJECT}&q=${encodeURIComponent('登录')}`, undefined, token);
    expect(byTitle.status).toBe(200);
    expect(byTitle.body.data.map((row: { title: string }) => row.title)).toEqual(['登录流程']);
    const byBody = await call('GET', `/api/documents?projectId=${PROJECT}&partition=shared&q=${encodeURIComponent('密码重置')}`, undefined, otherToken);
    expect(byBody.status).toBe(200);
    expect(byBody.body.data).toHaveLength(1);
    expect(byBody.body.data[0].title).toBe('登录流程');
    const outsider = await call('GET', `/api/documents?projectId=${PROJECT}&q=登录`, undefined, outsiderToken);
    expect(outsider.status).toBe(403);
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

  it('删除非空文件夹时级联删掉里面的子文件夹和文档', async () => {
    const parent = await createFolder('资料', {}, otherToken);
    const child = await createFolder('子目录', { parentType: 'folder', parentId: parent.body.data.id }, otherToken);
    const doc = await createText({ title: '说明', parentType: 'folder', parentId: child.body.data.id }, otherToken);
    const kept = await createText({ title: '根上的笔记' });

    const removed = await call('DELETE', `/api/projects/${PROJECT}/folders/${parent.body.data.id}`, undefined, otherToken);
    expect(removed.status).toBe(200);
    expect(removed.body.success).toBe(true);
    expect(removed.body.data.folderIds.sort()).toEqual([parent.body.data.id, child.body.data.id].sort());
    expect(removed.body.data.documentIds).toEqual([doc.body.data.id]);
    expect(db.folders).toHaveLength(0);
    expect(db.documents.some((item) => item.id === doc.body.data.id)).toBe(false);
    expect(db.documents.some((item) => item.id === kept.body.data.id)).toBe(true);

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

  it('关键词可命中图书馆文件正文与文件名', async () => {
    const uploaded = await upload(
      { projectId: PROJECT, partition: 'shared', parentType: 'global' },
      {
        name: '功能说明.md',
        type: 'text/markdown',
        bytes: Buffer.from('# 功能说明\n支持标签筛选与导出\n', 'utf8')
      },
      token
    );
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.data.kind).toBe('file');
    expect(uploaded.body.data.content == null || uploaded.body.data.content === '').toBe(true);

    const byBody = await call(
      'GET',
      `/api/documents?projectId=${PROJECT}&q=${encodeURIComponent('标签')}`,
      undefined,
      token
    );
    expect(byBody.status).toBe(200);
    expect(byBody.body.data.map((row: { title: string }) => row.title)).toEqual(['功能说明.md']);

    const byFileName = await call(
      'GET',
      `/api/documents?projectId=${PROJECT}&q=${encodeURIComponent('功能说明')}`,
      undefined,
      token
    );
    expect(byFileName.status).toBe(200);
    expect(byFileName.body.data).toHaveLength(1);
    expect(byFileName.body.data[0].fileName).toBe('功能说明.md');
  });

  it('上传 .md 时客户端 octet-stream 会落成 text/markdown', async () => {
    const uploaded = await upload(
      { projectId: PROJECT, partition: 'collaborative' },
      {
        name: '补看材料.md',
        type: 'application/octet-stream',
        bytes: Buffer.from('正文里有标签\n', 'utf8')
      },
      token
    );
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.data).toMatchObject({
      fileName: '补看材料.md',
      mimeType: 'text/markdown',
      kind: 'file'
    });
  });

  it('repair-mimes 把旧 octet-stream 的 md 校正为 text/markdown', async () => {
    const uploaded = await upload(
      {
        projectId: PROJECT,
        partition: 'shared',
        mimeType: 'application/octet-stream',
        filename: 'MCP使用问题.bin'
      },
      {
        name: 'MCP使用问题.bin',
        type: 'application/octet-stream',
        bytes: Buffer.from('旧问题\n', 'utf8')
      },
      token
    );
    expect(uploaded.status).toBe(200);
    // 模拟历史脏数据：文件名已是 .md，但 mime 仍是 octet-stream
    const row = db.documents.find((doc) => doc.id === uploaded.body.data.id);
    expect(row).toBeTruthy();
    row!.file_name = 'MCP使用问题.md';
    row!.title = 'MCP使用问题.md';
    row!.mime_type = 'application/octet-stream';

    const denied = await call('POST', '/api/documents/repair-mimes', { projectId: PROJECT }, outsiderToken);
    expect(denied.status).toBe(403);

    const repaired = await call('POST', '/api/documents/repair-mimes', { projectId: PROJECT }, token);
    expect(repaired.status).toBe(200);
    expect(repaired.body.data.repaired).toBeGreaterThanOrEqual(1);
    expect(repaired.body.data.documents.some((doc: { id: string; mimeType: string }) => (
      doc.id === uploaded.body.data.id && doc.mimeType === 'text/markdown'
    ))).toBe(true);
    expect(db.documents.find((doc) => doc.id === uploaded.body.data.id)?.mime_type).toBe('text/markdown');
  });

  describe('svg/html 不能在浏览器里当页面内联执行', () => {
    const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    const HTML = Buffer.from('<html><body><script>alert(1)</script></body></html>', 'utf8');
    const ACTIVE_MIMES = ['image/svg+xml', 'text/html', 'application/xhtml+xml'];

    function expectNotInlineExecutable(response: { status: number; headers: http.IncomingHttpHeaders }) {
      expect(response.status).toBe(200);
      expect(String(response.headers['content-disposition'])).toMatch(/^attachment;/);
      expect(response.headers['content-security-policy']).toBe('sandbox');
    }

    async function getContent(id: string, query = '') {
      return rawCall('GET', `/api/documents/${id}/content${query}`, undefined, {
        Authorization: `Bearer ${token}`
      });
    }

    for (const sample of [
      { name: '图标.svg', bytes: SVG },
      { name: '页面.html', bytes: HTML },
      { name: '页面.htm', bytes: HTML },
      { name: '页面.xhtml', bytes: HTML }
    ]) {
      it(`上传客户端 octet-stream 的 ${sample.name} 仍存 octet-stream，内容响应强制 attachment + sandbox`, async () => {
        const uploaded = await upload(
          { projectId: PROJECT, partition: 'collaborative' },
          { name: sample.name, type: 'application/octet-stream', bytes: sample.bytes },
          token
        );
        expect(uploaded.status).toBe(200);
        expect(uploaded.body.data.mimeType).toBe('application/octet-stream');
        expect(ACTIVE_MIMES).not.toContain(db.documents.find((doc) => doc.id === uploaded.body.data.id)?.mime_type);

        expectNotInlineExecutable(await getContent(uploaded.body.data.id));
        expectNotInlineExecutable(await getContent(uploaded.body.data.id, '?disposition=inline'));
      });
    }

    it('显式传 image/svg+xml / text/html（如 MCP）落库仍是该类型，但内容响应强制 attachment + sandbox', async () => {
      for (const sample of [
        { name: '显式.svg', type: 'image/svg+xml', bytes: SVG },
        { name: '显式.html', type: 'text/html', bytes: HTML }
      ]) {
        const uploaded = await upload(
          { projectId: PROJECT, partition: 'collaborative', mimeType: sample.type },
          { name: sample.name, type: sample.type, bytes: sample.bytes },
          token
        );
        expect(uploaded.status).toBe(200);
        expect(uploaded.body.data.mimeType).toBe(sample.type);
        const response = await getContent(uploaded.body.data.id, '?disposition=inline');
        expectNotInlineExecutable(response);
        // 不改 Content-Type，桌面端 blob 预览仍能识别类型
        expect(response.headers['content-type']).toBe(sample.type);
        expect(response.body.equals(sample.bytes)).toBe(true);
      }
    });

    it('repair-mimes 不把旧 octet-stream 的 svg/html 校正成可内联类型，md 仍校正', async () => {
      const ids: Record<string, string> = {};
      for (const name of ['旧图标.bin', '旧页面.bin', '旧说明.bin']) {
        const uploaded = await upload(
          { projectId: PROJECT, partition: 'collaborative', mimeType: 'application/octet-stream', filename: name },
          { name, type: 'application/octet-stream', bytes: Buffer.from('x', 'utf8') },
          token
        );
        expect(uploaded.status).toBe(200);
        ids[name] = uploaded.body.data.id;
      }
      const setLegacy = (id: string, fileName: string) => {
        const row = db.documents.find((doc) => doc.id === id)!;
        row.file_name = fileName;
        row.title = fileName;
        row.mime_type = 'application/octet-stream';
      };
      setLegacy(ids['旧图标.bin'], '旧图标.svg');
      setLegacy(ids['旧页面.bin'], '旧页面.html');
      setLegacy(ids['旧说明.bin'], '旧说明.md');

      const repaired = await call('POST', '/api/documents/repair-mimes', { projectId: PROJECT }, token);
      expect(repaired.status).toBe(200);
      const mimeOf = (id: string) => db.documents.find((doc) => doc.id === id)?.mime_type;
      expect(mimeOf(ids['旧图标.bin'])).toBe('application/octet-stream');
      expect(mimeOf(ids['旧页面.bin'])).toBe('application/octet-stream');
      expect(mimeOf(ids['旧说明.bin'])).toBe('text/markdown');
      expect(repaired.body.data.documents.map((doc: { id: string }) => doc.id)).not.toContain(ids['旧图标.bin']);
      expect(repaired.body.data.documents.map((doc: { id: string }) => doc.id)).not.toContain(ids['旧页面.bin']);

      expectNotInlineExecutable(await getContent(ids['旧图标.bin'], '?disposition=inline'));
      expectNotInlineExecutable(await getContent(ids['旧页面.bin'], '?disposition=inline'));

      const md = await getContent(ids['旧说明.bin']);
      expect(md.status).toBe(200);
      expect(md.headers['content-type']).toBe('text/markdown');
      expect(String(md.headers['content-disposition'])).toMatch(/^inline;/);
      expect(md.headers['content-security-policy']).toBeUndefined();
    });

    it('分片上传会话：octet-stream 的 .svg 完成后仍是 octet-stream，内容响应 attachment + sandbox', async () => {
      const session = await createSession({
        projectId: PROJECT,
        fileName: '分片.svg',
        mimeType: 'application/octet-stream',
        size: SVG.length
      }, token);
      expect(session.status).toBe(200);
      const chunk = await putChunk(session.body.data.sessionId, 0, SVG, token);
      expect(chunk.status).toBe(200);
      const done = await call('POST', `/api/documents/upload-sessions/${session.body.data.sessionId}/complete`, undefined, token);
      expect(done.status).toBe(200);
      expect(done.body.data.mimeType).toBe('application/octet-stream');
      expectNotInlineExecutable(await getContent(done.body.data.id, '?disposition=inline'));
    });

    it('以 application/xml / text/xml 落库的 SVG（文件名/标题不以 svg 结尾）内容响应 attachment + sandbox', async () => {
      for (const sample of [
        { name: 'payload.xml', type: 'application/xml' },
        { name: 'payload.xml', type: 'text/xml' },
        { name: 'payload', type: 'application/xml' },
        { name: 'payload', type: 'text/xml' },
        { name: 'payload.xht', type: 'application/octet-stream' }
      ]) {
        const uploaded = await upload(
          { projectId: PROJECT, partition: 'collaborative', mimeType: sample.type, filename: sample.name },
          { name: sample.name, type: sample.type, bytes: SVG },
          token
        );
        expect(uploaded.status).toBe(200);
        expect(uploaded.body.data.mimeType).toBe(sample.type);
        for (const query of ['', '?disposition=inline']) {
          const response = await getContent(uploaded.body.data.id, query);
          expectNotInlineExecutable(response);
          // 不改 Content-Type
          expect(response.headers['content-type']).toBe(sample.type);
          expect(response.body.equals(SVG)).toBe(true);
        }
      }
    });

    it('以 text/xsl 落库（含文件名/标题不以 xsl 结尾）或以 .xsl 扩展名落库的文件，内容响应 attachment + sandbox', async () => {
      const XSL = Buffer.from(
        '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>',
        'utf8'
      );
      for (const sample of [
        { name: 'payload.xsl', type: 'text/xsl' },
        // 仅 MIME 为 text/xsl，文件名/标题不以 xsl 结尾
        { name: 'payload', type: 'text/xsl' },
        { name: 'payload.txt', type: 'text/xsl' },
        // 扩展名 .xsl，但 MIME 不是 text/xsl
        { name: 'payload.xsl', type: 'application/octet-stream' },
        { name: 'payload.xsl', type: 'text/plain' }
      ]) {
        const uploaded = await upload(
          { projectId: PROJECT, partition: 'collaborative', mimeType: sample.type, filename: sample.name },
          { name: sample.name, type: sample.type, bytes: XSL },
          token
        );
        expect(uploaded.status).toBe(200);
        // octet-stream 的 .xsl 不被校正成别的类型
        expect(uploaded.body.data.mimeType).toBe(sample.type);
        for (const query of ['', '?disposition=inline']) {
          const response = await getContent(uploaded.body.data.id, query);
          expectNotInlineExecutable(response);
          // 不改 Content-Type
          expect(response.headers['content-type']).toBe(sample.type);
          expect(response.body.equals(XSL)).toBe(true);
        }
      }
    });

    it('普通 .xml 数据文件和 xml MIME 不影响 md：octet-stream 的 .md 仍校正，md 内容响应仍 inline', async () => {
      const uploaded = await upload(
        { projectId: PROJECT, partition: 'collaborative' },
        { name: '回归说明.md', type: 'application/octet-stream', bytes: Buffer.from('# md\n', 'utf8') },
        token
      );
      expect(uploaded.body.data.mimeType).toBe('text/markdown');
      const md = await getContent(uploaded.body.data.id);
      expect(String(md.headers['content-disposition'])).toMatch(/^inline;/);
      expect(md.headers['content-security-policy']).toBeUndefined();

      const txt = await upload(
        { projectId: PROJECT, partition: 'collaborative' },
        { name: '普通.txt', type: 'text/plain', bytes: Buffer.from('hi\n', 'utf8') },
        token
      );
      const plain = await getContent(txt.body.data.id);
      expect(String(plain.headers['content-disposition'])).toMatch(/^inline;/);
      expect(plain.headers['content-security-policy']).toBeUndefined();
    });

    it('上传的 .md 仍校正为 text/markdown，内容响应仍可 inline', async () => {
      const uploaded = await upload(
        { projectId: PROJECT, partition: 'collaborative' },
        { name: '说明文档.md', type: 'application/octet-stream', bytes: Buffer.from('# md\n', 'utf8') },
        token
      );
      expect(uploaded.status).toBe(200);
      expect(uploaded.body.data.mimeType).toBe('text/markdown');
      const response = await getContent(uploaded.body.data.id);
      expect(response.status).toBe(200);
      expect(String(response.headers['content-disposition'])).toMatch(/^inline;/);
      expect(response.headers['content-security-policy']).toBeUndefined();
    });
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

  it('粘贴的弱文件名会按 MIME 生成名字，超限会被拒绝，空文件可以上传', async () => {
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
    expect(empty.status).toBe(200);
    expect(empty.body.data).toMatchObject({
      fileName: 'empty.txt',
      title: 'empty.txt',
      size: 0
    });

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

function jsonOf(response: { status: number; headers: http.IncomingHttpHeaders; body: Buffer }) {
  let body: any = {};
  try {
    body = response.body.length ? JSON.parse(response.body.toString('utf8')) : {};
  } catch {
    body = { raw: response.body.toString('utf8') };
  }
  return { status: response.status, headers: response.headers, body };
}

function createSession(body: Record<string, unknown>, auth = token) {
  return call('POST', '/api/documents/upload-sessions', body, auth);
}

function putChunk(
  id: string,
  index: number | string,
  bytes: Buffer,
  auth = token,
  headers: Record<string, string> = {}
) {
  return rawCall('PUT', `/api/documents/upload-sessions/${id}/chunks/${index}`, bytes, {
    Authorization: `Bearer ${auth}`,
    'Content-Type': 'application/octet-stream',
    ...headers
  }).then(jsonOf);
}

function withEnv(name: string, value: string | undefined, run: () => Promise<void>) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return run().finally(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

describe('分片上传会话', () => {
  it('创建时拒绝空大小、非法大小、超限和同名，且不抬高两个上限', async () => {
    const anon = await createSession({ projectId: PROJECT, fileName: 'a.bin', size: 4 }, '');
    expect(anon.status).toBe(401);
    expect(anon.body.error).toBe('未提供认证令牌');

    const outsider = await createSession({ projectId: PROJECT, fileName: 'a.bin', size: 4 }, outsiderToken);
    expect(outsider.status).toBe(403);
    expect(outsider.body.error).toBe('不是该项目组成员');

    const missingProject = await createSession({ fileName: 'a.bin', size: 4 }, token);
    expect(missingProject.status).toBe(400);
    expect(missingProject.body.error).toBe('缺少必要字段');

    for (const size of [undefined, null, -1, 1.5, 'nope']) {
      const rejected = await createSession({ projectId: PROJECT, fileName: 'a.bin', size }, token);
      expect(rejected.status).toBe(400);
      expect(rejected.body.error).toBe('文件大小无效');
    }
    const zero = await createSession({ projectId: PROJECT, fileName: 'a.bin', size: 0 }, token);
    expect(zero.status).toBe(400);
    expect(zero.body.error).toBe('文件内容为空');

    const over = await createSession({
      projectId: PROJECT,
      fileName: 'big.bin',
      size: MAX_UPLOAD_SESSION_BYTES + 1
    }, token);
    expect(over.status).toBe(413);
    expect(over.body.error).toBe('文件超过大小限制（最大 1024MB）');

    await withEnv('GTEAM_UPLOAD_SESSION_MAX_BYTES', String(MAX_UPLOAD_SESSION_BYTES * 2), async () => {
      expect(uploadSessionByteLimit()).toBe(MAX_UPLOAD_SESSION_BYTES);
      const stillOver = await createSession({
        projectId: PROJECT,
        fileName: 'big.bin',
        size: MAX_UPLOAD_SESSION_BYTES + 1
      }, token);
      expect(stillOver.status).toBe(413);
    });

    await withEnv('GTEAM_UPLOAD_MAX_BYTES', String(MAX_UPLOAD_SESSION_BYTES * 2), async () => {
      expect(uploadByteLimit()).toBe(100 * 1024 * 1024);
      const session = await createSession({ projectId: PROJECT, fileName: 'over-whole.bin', size: 2048 }, token);
      expect(session.status).toBe(200);
      expect(session.body.data.totalBytes).toBe(2048);
    });

    await withEnv('GTEAM_UPLOAD_SESSION_MAX_BYTES', '1024', async () => {
      const capped = await createSession({ projectId: PROJECT, fileName: 'cap.bin', size: 1025 }, token);
      expect(capped.status).toBe(413);
      expect(capped.body.error).toBe('文件超过大小限制（最大 1KB）');
      const allowed = await createSession({ projectId: PROJECT, fileName: 'cap.bin', size: 1024 }, otherToken);
      expect(allowed.status).toBe(200);
      const whole = await upload(
        { projectId: PROJECT },
        { name: 'still-small.bin', type: 'application/octet-stream', bytes: Buffer.alloc(32, 2) },
        token
      );
      expect(whole.status).toBe(200);
    });

    const folder = await createFolder('分片目录');
    const existing = await createText({
      title: '合同.pdf',
      parentType: 'folder',
      parentId: folder.body.data.id
    });
    expect(existing.status).toBe(200);
    const duplicate = await createSession({
      project_id: PROJECT,
      parent_type: 'folder',
      parent_id: folder.body.data.id,
      file_name: '合同.pdf',
      mime_type: 'application/pdf',
      size: 12
    }, otherToken);
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe('同一位置已有同名文档');

    const atCap = await createSession({
      projectId: PROJECT,
      fileName: 'upper.bin',
      mimeType: 'application/octet-stream',
      size: MAX_UPLOAD_SESSION_BYTES
    }, token);
    expect(atCap.status).toBe(200);
    expect(atCap.body.data.chunkSize).toBe(UPLOAD_CHUNK_BYTES);
    expect(atCap.body.data.chunkCount).toBe(Math.ceil(MAX_UPLOAD_SESSION_BYTES / UPLOAD_CHUNK_BYTES));

    const aboveWholeFile = await createSession({
      projectId: PROJECT,
      fileName: 'larger-than-whole.bin',
      size: 100 * 1024 * 1024 + 1
    }, token);
    expect(aboveWholeFile.status).toBe(200);
    expect(aboveWholeFile.body.data.chunkCount).toBe(21);
    expect(aboveWholeFile.body.data.totalBytes).toBe(100 * 1024 * 1024 + 1);
  });

  it('按分片序号和长度接收，允许重传，完成后得到和整文件上传一样的文档', async () => {
    const folder = await createFolder('续传');
    const tiny = await createSession({
      projectId: PROJECT,
      parentType: 'folder',
      parentId: folder.body.data.id,
      fileName: 'blob',
      mimeType: 'image/png',
      size: 4
    }, token);
    expect(tiny.status).toBe(200);
    expect(tiny.body.data.fileName).toMatch(/^粘贴-\d{8}-\d{6}-[0-9a-f]{4}\.png$/);
    expect(tiny.body.data.title).toBe(tiny.body.data.fileName);
    expect(tiny.body.data).toMatchObject({
      status: 'open',
      chunkSize: 5242880,
      chunkCount: 1,
      receivedIndexes: [],
      receivedBytes: 0,
      totalBytes: 4,
      projectId: PROJECT,
      parentType: 'folder',
      parentId: folder.body.data.id,
      mimeType: 'image/png',
      documentId: null
    });
    const expiresIn = Date.parse(tiny.body.data.expiresAt) - Date.now();
    expect(expiresIn).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(expiresIn).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 5000);

    const missing = await call('GET', `/api/documents/upload-sessions/${MISSING}`, undefined, token);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('上传会话不存在');
    const badId = await call('GET', '/api/documents/upload-sessions/not-a-uuid', undefined, token);
    expect(badId.status).toBe(404);

    const denied = await putChunk(tiny.body.data.sessionId, 0, Buffer.from('abcd'), outsiderToken);
    expect(denied.status).toBe(403);
    const wrongType = await putChunk(tiny.body.data.sessionId, 0, Buffer.from('abcd'), token, {
      'Content-Type': 'text/plain'
    });
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.error).toBe('上传内容无效');
    const badIndex = await putChunk(tiny.body.data.sessionId, 1, Buffer.from('abcd'), token);
    expect(badIndex.status).toBe(400);
    expect(badIndex.body.error).toBe('分片序号无效');
    const short = await putChunk(tiny.body.data.sessionId, 0, Buffer.from('abc'), otherToken);
    expect(short.status).toBe(400);
    expect(short.body.error).toBe('分片长度无效');

    const first = await putChunk(tiny.body.data.sessionId, 0, Buffer.from('aaaa'), otherToken);
    expect(first.status).toBe(200);
    expect(first.body.data.receivedIndexes).toEqual([0]);
    expect(first.body.data.receivedBytes).toBe(4);
    const again = await putChunk(tiny.body.data.sessionId, 0, Buffer.from('bbbb'), token);
    expect(again.status).toBe(200);
    expect(again.body.data.receivedIndexes).toEqual([0]);
    const shrunk = await putChunk(tiny.body.data.sessionId, 0, Buffer.from('ccc'), token);
    expect(shrunk.status).toBe(400);

    const viewed = await call('GET', `/api/documents/upload-sessions/${tiny.body.data.sessionId}`, undefined, token);
    expect(viewed.status).toBe(200);
    expect(viewed.body.data.receivedIndexes).toEqual([0]);
    expect(viewed.body.data.receivedBytes).toBe(4);
    expect(viewed.body.data.totalBytes).toBe(4);

    const unfinished = await createSession({
      projectId: PROJECT,
      fileName: 'half.bin',
      size: 4
    }, token);
    const notReady = await call('POST', `/api/documents/upload-sessions/${unfinished.body.data.sessionId}/complete`, undefined, token);
    expect(notReady.status).toBe(400);
    expect(notReady.body.error).toBe('分片不完整');

    const done = await call('POST', `/api/documents/upload-sessions/${tiny.body.data.sessionId}/complete`, undefined, otherToken);
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({
      kind: 'file',
      title: tiny.body.data.fileName,
      content: '',
      fileName: tiny.body.data.fileName,
      mimeType: 'image/png',
      size: 4,
      parentType: 'folder',
      parentId: folder.body.data.id,
      ownerId: USER,
      partition: 'collaborative',
      projectId: PROJECT
    });
    expect(done.body.data.contentUrl).toBe(`/api/documents/${done.body.data.id}/content`);
    expect(existsSync(path.join(dataRoot, 'uploads', PROJECT, done.body.data.id))).toBe(true);
    expect(existsSync(path.join(dataRoot, 'sessions', tiny.body.data.sessionId, 'chunks'))).toBe(false);

    const repeated = await call('POST', `/api/documents/upload-sessions/${tiny.body.data.sessionId}/complete`, undefined, token);
    expect(repeated.status).toBe(200);
    expect(repeated.body.data.id).toBe(done.body.data.id);
    expect(db.documents.filter((doc) => doc.id === done.body.data.id)).toHaveLength(1);

    const lateChunk = await putChunk(tiny.body.data.sessionId, 0, Buffer.from('bbbb'), token);
    expect(lateChunk.status).toBe(409);
    expect(lateChunk.body.error).toBe('上传已完成');
    const lateDelete = await call('DELETE', `/api/documents/upload-sessions/${tiny.body.data.sessionId}`, undefined, token);
    expect(lateDelete.status).toBe(409);
    expect(lateDelete.body.error).toBe('上传已完成');

    const downloaded = await rawCall('GET', done.body.data.contentUrl, undefined, { Authorization: `Bearer ${token}` });
    expect(downloaded.status).toBe(200);
    expect(downloaded.body.toString('utf8')).toBe('bbbb');

    const settled = await call('GET', `/api/documents/upload-sessions/${tiny.body.data.sessionId}`, undefined, otherToken);
    expect(settled.body.data).toMatchObject({
      status: 'completed',
      documentId: done.body.data.id,
      receivedIndexes: [0],
      receivedBytes: 4,
      totalBytes: 4
    });
  });

  it('跨片上传可乱序续传，最后一片是余数，整除时最后一片也必须写满', async () => {
    const exact = await createSession({
      projectId: PROJECT,
      fileName: 'exact.bin',
      mimeType: 'application/octet-stream',
      size: UPLOAD_CHUNK_BYTES
    }, token);
    expect(exact.body.data.chunkCount).toBe(1);
    const shortExact = await putChunk(exact.body.data.sessionId, 0, Buffer.alloc(8, 1), token);
    expect(shortExact.status).toBe(400);
    expect(shortExact.body.error).toBe('分片长度无效');
    const full = Buffer.alloc(UPLOAD_CHUNK_BYTES, 7);
    const exactPut = await putChunk(exact.body.data.sessionId, 0, full, token);
    expect(exactPut.status).toBe(200);
    const extraIndex = await putChunk(exact.body.data.sessionId, 1, Buffer.from('x'), token);
    expect(extraIndex.status).toBe(400);

    const remainder = Buffer.from([1, 2, 3]);
    const split = await createSession({
      projectId: PROJECT,
      parentType: 'project',
      fileName: 'split.bin',
      size: UPLOAD_CHUNK_BYTES + remainder.length
    }, token);
    expect(split.status).toBe(200);
    expect(split.body.data.chunkCount).toBe(2);
    const tailFirst = await putChunk(split.body.data.sessionId, 1, remainder, token);
    expect(tailFirst.status).toBe(200);
    expect(tailFirst.body.data.receivedIndexes).toEqual([1]);
    expect(tailFirst.body.data.receivedBytes).toBe(remainder.length);
    const tailTooBig = await putChunk(split.body.data.sessionId, 1, Buffer.alloc(4, 9), token);
    expect(tailTooBig.status).toBe(400);
    const headTooSmall = await putChunk(split.body.data.sessionId, 0, Buffer.from('nope'), token);
    expect(headTooSmall.status).toBe(400);
    const head = Buffer.alloc(UPLOAD_CHUNK_BYTES, 4);
    const headPut = await putChunk(split.body.data.sessionId, 0, head, otherToken);
    expect(headPut.status).toBe(200);
    expect(headPut.body.data.receivedIndexes).toEqual([0, 1]);
    expect(headPut.body.data.receivedBytes).toBe(UPLOAD_CHUNK_BYTES + remainder.length);

    const created = await call('POST', `/api/documents/upload-sessions/${split.body.data.sessionId}/complete`, undefined, token);
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({
      kind: 'file',
      fileName: 'split.bin',
      title: 'split.bin',
      size: UPLOAD_CHUNK_BYTES + remainder.length,
      parentType: 'project',
      parentId: null,
      stage: null
    });
    const body = await rawCall('GET', created.body.data.contentUrl, undefined, { Authorization: `Bearer ${otherToken}` });
    expect(body.status).toBe(200);
    expect(body.body.equals(Buffer.concat([head, remainder]))).toBe(true);
  });

  it('完成时核对校验和与同名，取消会删掉分片但不会删已完成文档', async () => {
    const folder = await createFolder('核对');
    const bytes = Buffer.from('checksum-ok');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const bad = await createSession({
      projectId: PROJECT,
      parentType: 'folder',
      parentId: folder.body.data.id,
      fileName: '校验.bin',
      size: bytes.length,
      checksum: 'ab',
      checksumAlgorithm: 'sha256'
    }, token);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('校验和无效');
    const md5 = await createSession({
      projectId: PROJECT,
      fileName: '校验.bin',
      size: bytes.length,
      checksum: hash,
      checksumAlgorithm: 'md5'
    }, token);
    expect(md5.status).toBe(400);
    expect(md5.body.error).toBe('不支持的校验算法');

    const mismatch = await createSession({
      projectId: PROJECT,
      parentType: 'folder',
      parentId: folder.body.data.id,
      fileName: '校验.bin',
      mimeType: 'application/octet-stream',
      size: bytes.length,
      checksum: hash.replace(/^./, hash.startsWith('a') ? 'b' : 'a')
    }, token);
    expect(mismatch.status).toBe(200);
    expect(mismatch.body.data.checksumAlgorithm).toBe('sha256');
    expect((await putChunk(mismatch.body.data.sessionId, 0, bytes, token)).status).toBe(200);
    const rejected = await call('POST', `/api/documents/upload-sessions/${mismatch.body.data.sessionId}/complete`, undefined, token);
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe('校验和不匹配');
    expect(db.documents.find((doc) => doc.title === '校验.bin')).toBeUndefined();
    const stillOpen = await call('GET', `/api/documents/upload-sessions/${mismatch.body.data.sessionId}`, undefined, token);
    expect(stillOpen.body.data.status).toBe('open');

    const matched = await createSession({
      projectId: PROJECT,
      parentType: 'folder',
      parentId: folder.body.data.id,
      fileName: '校验.bin',
      size: bytes.length,
      checksum: hash.toUpperCase()
    }, token);
    expect((await putChunk(matched.body.data.sessionId, 0, bytes, token)).status).toBe(200);
    const created = await call('POST', `/api/documents/upload-sessions/${matched.body.data.sessionId}/complete`, undefined, token);
    expect(created.status).toBe(200);
    expect(created.body.data.title).toBe('校验.bin');

    const raced = await createSession({
      projectId: PROJECT,
      parentType: 'folder',
      parentId: folder.body.data.id,
      fileName: '后来者.txt',
      mimeType: 'text/plain',
      size: 3
    }, token);
    expect((await putChunk(raced.body.data.sessionId, 0, Buffer.from('xyz'), token)).status).toBe(200);
    const occupier = await upload({
      projectId: PROJECT,
      parentType: 'folder',
      parentId: folder.body.data.id,
      title: '后来者.txt'
    }, { name: '后来者.txt', type: 'text/plain', bytes: Buffer.from('taken') }, otherToken);
    expect(occupier.status).toBe(200);
    const conflict = await call('POST', `/api/documents/upload-sessions/${raced.body.data.sessionId}/complete`, undefined, token);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe('同一位置已有同名文档');
    expect((await call('GET', `/api/documents/upload-sessions/${raced.body.data.sessionId}`, undefined, token)).body.data.status).toBe('open');

    const chunkFile = path.join(dataRoot, 'sessions', raced.body.data.sessionId, 'chunks', '0');
    writeFileSync(chunkFile, Buffer.from('x'));
    const sizeMismatch = await call('POST', `/api/documents/upload-sessions/${raced.body.data.sessionId}/complete`, undefined, token);
    expect(sizeMismatch.status).toBe(400);
    expect(sizeMismatch.body.error).toBe('文件大小与分片不一致');

    const pending = await createSession({
      projectId: PROJECT,
      fileName: '待取消.bin',
      size: 2
    }, token);
    expect((await putChunk(pending.body.data.sessionId, 0, Buffer.from('go'), token)).status).toBe(200);
    const removed = await call('DELETE', `/api/documents/upload-sessions/${pending.body.data.sessionId}`, undefined, otherToken);
    expect(removed.status).toBe(200);
    expect(removed.body.message).toBe('上传已取消');
    expect(existsSync(path.join(dataRoot, 'sessions', pending.body.data.sessionId))).toBe(false);
    const gone = await call('GET', `/api/documents/upload-sessions/${pending.body.data.sessionId}`, undefined, token);
    expect(gone.status).toBe(404);
    const goneDelete = await call('DELETE', `/api/documents/upload-sessions/${pending.body.data.sessionId}`, undefined, token);
    expect(goneDelete.status).toBe(404);

    const metaPath = path.join(dataRoot, 'sessions', matched.body.data.sessionId, 'meta.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    meta.expiresAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(metaPath, JSON.stringify(meta));
    const expired = await call('GET', `/api/documents/upload-sessions/${matched.body.data.sessionId}`, undefined, token);
    expect(expired.status).toBe(404);
    expect(expired.body.error).toBe('上传会话不存在');
    expect(existsSync(path.dirname(metaPath))).toBe(false);
    const stillThere = await rawCall('GET', created.body.data.contentUrl, undefined, { Authorization: `Bearer ${token}` });
    expect(stillThere.status).toBe(200);
    expect(stillThere.body.equals(bytes)).toBe(true);
  });
});

describe('断点下载', () => {
  it('文件和文本都返回 Accept-Ranges，并处理 206 与 416', async () => {
    const bytes = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const created = await upload(
      { projectId: PROJECT, filename: '范围.bin', mimeType: 'application/octet-stream' },
      { name: '范围.bin', type: 'application/octet-stream', bytes },
      token
    );
    expect(created.status).toBe(200);
    const url = created.body.data.contentUrl as string;

    const full = await rawCall('GET', url, undefined, { Authorization: `Bearer ${token}` });
    expect(full.status).toBe(200);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['content-range']).toBeUndefined();
    expect(full.headers['content-length']).toBe(String(bytes.length));
    expect(full.body.equals(bytes)).toBe(true);

    const middle = await rawCall('GET', url, undefined, {
      Authorization: `Bearer ${otherToken}`,
      Range: 'bytes=2-5'
    });
    expect(middle.status).toBe(206);
    expect(middle.headers['content-range']).toBe('bytes 2-5/10');
    expect(middle.headers['content-length']).toBe('4');
    expect(middle.headers['accept-ranges']).toBe('bytes');
    expect(middle.body.equals(Buffer.from([2, 3, 4, 5]))).toBe(true);

    const openEnded = await rawCall('GET', url, undefined, {
      Authorization: `Bearer ${token}`,
      Range: 'bytes=8-'
    });
    expect(openEnded.status).toBe(206);
    expect(openEnded.headers['content-range']).toBe('bytes 8-9/10');
    expect(openEnded.body.equals(Buffer.from([8, 9]))).toBe(true);

    const suffix = await rawCall('GET', url, undefined, {
      Authorization: `Bearer ${token}`,
      Range: 'bytes=-3'
    });
    expect(suffix.status).toBe(206);
    expect(suffix.headers['content-range']).toBe('bytes 7-9/10');
    expect(suffix.body.equals(Buffer.from([7, 8, 9]))).toBe(true);

    const clamped = await rawCall('GET', `${url}?disposition=attachment`, undefined, {
      Authorization: `Bearer ${token}`,
      Range: 'bytes=0-100'
    });
    expect(clamped.status).toBe(206);
    expect(clamped.headers['content-range']).toBe('bytes 0-9/10');
    expect(String(clamped.headers['content-disposition'])).toContain('attachment;');
    expect(clamped.body.equals(bytes)).toBe(true);

    const beyond = await rawCall('GET', url, undefined, {
      Authorization: `Bearer ${token}`,
      Range: 'bytes=10-10'
    });
    expect(beyond.status).toBe(416);
    expect(beyond.headers['content-range']).toBe('bytes */10');
    expect(jsonOf(beyond).body).toEqual({ success: false, error: '请求范围无效' });

    const backwards = await rawCall('GET', url, undefined, {
      Authorization: `Bearer ${token}`,
      Range: 'bytes=5-3'
    });
    expect(backwards.status).toBe(416);

    const text = await createText({ title: '范围文本', content: 'hello' });
    const partialText = await rawCall('GET', text.body.data.contentUrl, undefined, {
      Authorization: `Bearer ${token}`,
      Range: 'bytes=1-3'
    });
    expect(partialText.status).toBe(206);
    expect(partialText.headers['content-range']).toBe('bytes 1-3/5');
    expect(String(partialText.headers['content-type'])).toContain('text/plain');
    expect(partialText.body.toString('utf8')).toBe('ell');
    const wholeText = await rawCall('GET', text.body.data.contentUrl, undefined, {
      Authorization: `Bearer ${token}`
    });
    expect(wholeText.status).toBe(200);
    expect(wholeText.headers['accept-ranges']).toBe('bytes');
    expect(wholeText.body.toString('utf8')).toBe('hello');
  });

  it('能把 zip 解压到指定目录，并拒绝非压缩包和路径穿越', async () => {
    const folder = await createFolder('解压到这');
    expect(folder.status).toBe(200);
    const packed = buildZip([
      { name: 'readme.txt', data: Buffer.from('hello zip', 'utf8') },
      { name: 'docs/', directory: true } as any,
      { name: 'docs/note.md', data: Buffer.from('# 说明', 'utf8'), method: 'deflate' }
    ]);
    const uploaded = await upload(
      { projectId: PROJECT, parentType: 'project', title: '材料.zip' },
      { name: '材料.zip', type: 'application/zip', bytes: packed },
      token
    );
    expect(uploaded.status).toBe(200);

    const extracted = await call('POST', `/api/documents/${uploaded.body.data.id}/extract`, {
      parentType: 'folder',
      parentId: folder.body.data.id
    }, token);
    expect(extracted.status).toBe(200);
    expect(extracted.body.data.documentIds).toHaveLength(2);
    expect(extracted.body.data.folderIds).toHaveLength(1);
    const note = db.documents.find((doc) => doc.title === 'note.md');
    expect(note).toBeDefined();
    expect(note?.parent_type).toBe('folder');
    const stored = readFileSync(path.join(dataRoot, String(note?.storage_path)));
    expect(stored.toString('utf8')).toBe('# 说明');

    const empty = await upload(
      { projectId: PROJECT, parentType: 'project', title: '空包.zip' },
      { name: 'empty.zip', type: 'application/zip', bytes: buildZip([]) },
      token
    );
    const emptyExtract = await call('POST', `/api/documents/${empty.body.data.id}/extract`, {
      parentType: 'project'
    }, token);
    expect(emptyExtract.status).toBe(200);
    expect(emptyExtract.body.data).toEqual({ folderIds: [], documentIds: [] });

    const textDoc = await createText({ title: '不是压缩包', parentType: 'project' });
    const notZip = await call('POST', `/api/documents/${textDoc.body.data.id}/extract`, { parentType: 'project' }, token);
    expect(notZip.status).toBe(400);
    expect(notZip.body.error).toBe('不是可解压的压缩包');

    const missing = await call('POST', `/api/documents/${MISSING}/extract`, { parentType: 'project' }, token);
    expect(missing.status).toBe(404);

    const slip = buildZip([{ name: '../escape.txt', data: Buffer.from('nope', 'utf8') }]);
    const slipped = await upload(
      { projectId: PROJECT, parentType: 'project', title: 'slip.zip' },
      { name: 'slip.zip', type: 'application/zip', bytes: slip },
      token
    );
    const rejected = await call('POST', `/api/documents/${slipped.body.data.id}/extract`, { parentType: 'project' }, token);
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe('压缩包包含非法路径');
    expect(existsSync(path.join(dataRoot, 'escape.txt'))).toBe(false);

    const outsider = await call('POST', `/api/documents/${uploaded.body.data.id}/extract`, { parentType: 'project' }, outsiderToken);
    expect(outsider.status).toBe(403);
  });
});
