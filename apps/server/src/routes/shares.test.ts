import crypto from 'crypto';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { setupRoutes } from './index';
import { broadcastEvent } from '../websocket';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  pushToUsers: jest.fn(),
  setupWebSocket: jest.fn()
}));

jest.mock('../files', () => {
  const actual = jest.requireActual('../files');
  const { Readable } = require('stream');
  return {
    ...actual,
    saveUpload: jest.fn(async () => 'uploads/mock.bin'),
    readStoredFile: jest.fn(async () => Buffer.from('PNG')),
    removeStoredFiles: jest.fn(async () => undefined),
    statStoredFile: jest.fn(async () => ({ size: 3, absolute: '/tmp/mock.bin' })),
    openStoredRange: jest.fn(() => Readable.from([Buffer.from('PNG')]))
  };
});

const mockQuery = query as jest.MockedFunction<typeof query>;
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const TEAM = '33333333-3333-4333-8333-333333333333';
const DOC = '55555555-5555-4555-8555-555555555555';
const IMG = '77777777-7777-4777-8777-777777777777';
const FOLDER = '88888888-8888-4888-8888-888888888888';
const SECRET = 'dev-secret-change-in-production';
const token = jwt.sign({ userId: USER, email: 'a@example.com' }, SECRET);

type ShareRow = {
  id: string;
  target_type: string;
  target_id: string;
  permission: string;
  token_hash: string;
  expires_at: Date;
  created_by: string;
  view_count: number;
  last_viewed_at: Date | null;
  token?: string;
};

const shares: ShareRow[] = [];
const documents = new Map<string, any>();
const folders = new Map<string, any>();

function hashToken(value: string) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function seedDocs() {
  documents.clear();
  folders.clear();
  shares.length = 0;
  folders.set(FOLDER, {
    id: FOLDER,
    project_id: PROJECT,
    name: '反馈',
    parent_type: 'project',
    parent_id: PROJECT,
    stage: null,
    created_by: USER,
    created_at: new Date(),
    updated_at: new Date()
  });
  documents.set(DOC, {
    id: DOC,
    project_id: PROJECT,
    title: '测试反馈',
    content: `问题截图\n\n![shot](/api/documents/${IMG}/content)\n`,
    partition: 'collaborative',
    owner_id: USER,
    author_id: null,
    metadata: JSON.stringify({ testFeedback: true, status: 'pending' }),
    kind: 'text',
    parent_type: 'folder',
    parent_id: FOLDER,
    parent_stage: null,
    created_at: new Date(),
    updated_at: new Date()
  });
  documents.set(IMG, {
    id: IMG,
    project_id: PROJECT,
    title: 'shot.png',
    content: '',
    partition: 'collaborative',
    owner_id: USER,
    author_id: null,
    metadata: '{}',
    kind: 'file',
    parent_type: 'folder',
    parent_id: FOLDER,
    parent_stage: null,
    file_name: 'shot.png',
    mime_type: 'image/png',
    file_size: 3,
    storage_path: 'uploads/shot.png',
    created_at: new Date(),
    updated_at: new Date()
  });
}

async function call(
  method: string,
  path: string,
  opts: { auth?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const app = express();
  app.use(express.json());
  setupRoutes(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.auth) headers.authorization = `Bearer ${opts.auth}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const raw = await res.text();
  let body: any = {};
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw;
  }
  // Node 18 的 fetch 会保持 keep-alive，server.close 要等空闲连接超时（约 5s）才回调，CI 上因此超时
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return { status: res.status, body, raw };
}

beforeEach(() => {
  seedDocs();
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.startsWith('WITH RECURSIVE ancestry AS') || text.startsWith('WITH RECURSIVE protected_tree AS')) {
      return { rows: [], rowCount: 0 } as any;
    }
    if (text.includes('revoked_tokens')) return { rows: [] } as any;
    if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] } as any;
    if (text.includes('d.id = ANY') || text.includes('WHERE d.id = ANY')) {
      const ids = (params?.[0] || []).map((id: string) => String(id).toLowerCase());
      return {
        rows: [...documents.values()].filter((row) => ids.includes(String(row.id).toLowerCase()))
      } as any;
    }
    if (text.includes('FROM documents d WHERE d.id') || text.startsWith('SELECT * FROM documents d WHERE d.id')) {
      const row = documents.get(String(params?.[0]));
      return { rows: row ? [row] : [] } as any;
    }
    if (text.startsWith('SELECT * FROM documents WHERE id')) {
      const row = documents.get(String(params?.[0]));
      return { rows: row ? [row] : [] } as any;
    }
    if (text.includes('SELECT * FROM folders WHERE id')) {
      const row = folders.get(String(params?.[0]));
      return { rows: row ? [row] : [] } as any;
    }
    if (text.includes('FROM projects p') && text.includes('LEFT JOIN team_members')) {
      return { rows: [{ team_id: TEAM, member_id: USER, is_admin: true, role: '管理员' }] } as any;
    }
    if (text.includes('INSERT INTO item_shares')) {
      expect(text).not.toMatch(/token_hash,\s*token,/);
      expect(text).not.toContain(', token,');
      const row: ShareRow = {
        id: crypto.randomUUID(),
        target_type: String(params?.[0]),
        target_id: String(params?.[1]),
        permission: String(params?.[2]),
        token_hash: String(params?.[3]),
        expires_at: new Date(String(params?.[5])),
        created_by: String(params?.[6]),
        view_count: 0,
        last_viewed_at: null
      };
      // 证明 INSERT 参数里没有把明文 token 落库：hash 之后只有 6 位前缀，再是 expires、created_by
      expect(params?.[3]).toBe(row.token_hash);
      expect(String(params?.[4])).toHaveLength(6);
      expect(String(params?.[3])).not.toEqual(String(params?.[5]));
      shares.push(row);
      return { rows: [row] } as any;
    }
    if (text.includes('FROM item_shares s') && text.includes('created_by')) {
      return {
        rows: shares
          .filter((item) => item.created_by === String(params?.[0]))
          .map((item) => ({
            id: item.id,
            target_type: item.target_type,
            target_id: item.target_id,
            permission: item.permission,
            expires_at: item.expires_at,
            view_count: item.view_count,
            last_viewed_at: item.last_viewed_at,
            target_name: item.target_type === 'folder' ? '反馈' : '测试反馈'
          }))
      } as any;
    }
    if (text.includes('FROM item_shares WHERE id')) {
      const row = shares.find((item) => item.id === String(params?.[0]));
      return { rows: row ? [row] : [] } as any;
    }
    if (text.includes('FROM item_shares') && text.includes('token_hash')) {
      const row = shares.find((item) => item.token_hash === String(params?.[0]));
      return { rows: row ? [row] : [] } as any;
    }
    if (text.includes('WITH RECURSIVE tree')) {
      return { rows: [{ id: FOLDER }] } as any;
    }
    if (text.includes('SELECT id FROM folders WHERE id')) {
      return { rows: folders.has(String(params?.[0])) ? [{ id: params?.[0] }] : [] } as any;
    }
    if (text.includes('SELECT * FROM folders WHERE project_id')) {
      return { rows: [...folders.values()] } as any;
    }
    if (text.includes('FROM documents') && text.includes('parent_type = \'folder\'')) {
      return { rows: [...documents.values()].filter((row) => row.parent_type === 'folder') } as any;
    }
    if (text.includes('SELECT team_id FROM projects')) {
      return { rows: [{ team_id: TEAM }] } as any;
    }
    if (text.includes('UPDATE documents SET')) {
      const id = String(params?.[params.length - 1]);
      const row = documents.get(id);
      if (!row) return { rows: [] } as any;
      // best-effort: content is often first patch param when only content updates
      if (text.includes('content =')) row.content = String(params?.[0]);
      if (text.includes('metadata =')) {
        const metaParam = text.includes('content =') ? params?.[1] : params?.[0];
        row.metadata = String(metaParam);
      }
      row.updated_at = new Date();
      return { rows: [row] } as any;
    }
    if (text.includes('UPDATE item_shares SET expires_at')) {
      const row = shares.find((item) => item.id === String(params?.[1]));
      if (!row) return { rows: [] } as any;
      row.expires_at = new Date(String(params?.[0]));
      return {
        rows: [{
          id: row.id,
          expires_at: row.expires_at,
          permission: row.permission,
          target_type: row.target_type,
          target_id: row.target_id
        }]
      } as any;
    }
    if (text.includes('UPDATE item_shares') && text.includes('view_count')) {
      const row = shares.find((item) => item.id === String(params?.[0]));
      if (!row) return { rows: [] } as any;
      row.view_count = (row.view_count || 0) + 1;
      row.last_viewed_at = new Date();
      return { rows: [{ id: row.id }] } as any;
    }
    throw new Error(`未模拟的 SQL: ${text}`);
  });
});

describe('通用分享 /api/shares', () => {
  it('创建文档分享，免登录读取，并能读正文引用图片', async () => {
    const created = await call('POST', '/api/shares', {
      auth: token,
      body: {
        targetType: 'document',
        targetId: DOC,
        permission: 'read',
        expiresInSeconds: 3600
      },
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'team.example.com' }
    });
    expect(created.status).toBe(200);
    expect(created.body.success).toBe(true);
    const shareToken = created.body.data.token;
    expect(created.body.data.url).toBe(`https://team.example.com/api/shares/${shareToken}`);
    expect(created.raw).not.toContain(hashToken(shareToken));

    const opened = await call('GET', `/api/shares/${shareToken}`);
    expect(opened.status).toBe(200);
    expect(opened.body.data.document.id).toBe(DOC);
    expect(opened.body.data.document.referencedFiles[0].id).toBe(IMG);
    expect(opened.body.data.api.get.path).toContain(`/api/shares/${shareToken}`);
    expect(opened.body.data.api.renew.method).toBe('PATCH');

    const image = await call('GET', `/api/shares/${shareToken}/documents/${IMG}/content`);
    expect(image.status).toBe(200);

    const viaQuery = await call('GET', `/api/documents/${IMG}/content?shareToken=${encodeURIComponent(shareToken)}`);
    expect(viaQuery.status).toBe(200);
  });

  it('分享内容响应：svg/html 文件强制 attachment + CSP sandbox，png 仍 inline', async () => {
    const created = await call('POST', '/api/shares', {
      auth: token,
      body: { targetType: 'document', targetId: DOC, permission: 'read', expiresInSeconds: 3600 }
    });
    expect(created.status).toBe(200);
    const shareToken = created.body.data.token;
    const img = documents.get(IMG)!;

    const headersOf = async (url: string) => {
      const app = express();
      app.use(express.json());
      setupRoutes(app);
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, resolve));
      const addr = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${addr.port}${url}`);
      await res.arrayBuffer();
      // Node 18 的 fetch 会保持 keep-alive，server.close 要等空闲连接超时（约 5s）才回调，CI 上因此超时
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      return { status: res.status, headers: res.headers };
    };

    const png = await headersOf(`/api/shares/${shareToken}/documents/${IMG}/content`);
    expect(png.status).toBe(200);
    expect(png.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(png.headers.get('content-security-policy')).toBeNull();

    for (const legacy of [
      { file_name: 'evil.svg', mime_type: 'image/svg+xml' },
      { file_name: 'evil.svg', mime_type: 'application/octet-stream' },
      { file_name: 'evil.html', mime_type: 'text/html' },
      // SVG 以 xml MIME 落库，文件名/标题都不以 svg 结尾
      { file_name: 'payload.xml', mime_type: 'application/xml' },
      { file_name: 'payload.xml', mime_type: 'text/xml' },
      { file_name: 'payload', mime_type: 'application/xml' },
      { file_name: 'payload', mime_type: 'text/xml' },
      // text/xsl：Chrome 会当 HTML 解析并执行脚本
      { file_name: 'payload.xsl', mime_type: 'text/xsl' },
      { file_name: 'payload', mime_type: 'text/xsl' },
      { file_name: 'payload.txt', mime_type: 'text/xsl' },
      // 扩展名 .xsl，MIME 不是 text/xsl
      { file_name: 'payload.xsl', mime_type: 'application/octet-stream' },
      { file_name: 'payload.xsl', mime_type: 'text/plain' }
    ]) {
      img.file_name = legacy.file_name;
      img.title = legacy.file_name;
      img.mime_type = legacy.mime_type;
      for (const url of [
        `/api/shares/${shareToken}/documents/${IMG}/content`,
        `/api/documents/${IMG}/content?shareToken=${encodeURIComponent(shareToken)}&disposition=inline`
      ]) {
        const res = await headersOf(url);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
        expect(res.headers.get('content-security-policy')).toBe('sandbox');
        expect(res.headers.get('content-type')).toBe(legacy.mime_type);
      }
    }
  });

  it('write 分享可以更新正文 metadata', async () => {
    const created = await call('POST', '/api/shares', {
      auth: token,
      body: {
        targetType: 'document',
        targetId: DOC,
        permission: 'write',
        expiresInSeconds: 3600
      }
    });
    const shareToken = created.body.data.token;
    const updated = await call('PUT', `/api/shares/${shareToken}`, {
      body: {
        content: '* [x] 已修复 <!--gteam-status:fixed-->\n',
        metadata: { testFeedback: true, status: 'fixed', urgency: 'medium', tags: ['ui'] }
      }
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.content).toContain('<!--gteam-status:fixed-->');
    expect(updated.body.data.metadata.status).toBeUndefined();
    expect(updated.body.data.metadata.urgency).toBe('medium');
  });

  it('PATCH /:token/expiry 延长过期且 token/url 不变', async () => {
    const created = await call('POST', '/api/shares', {
      auth: token,
      body: {
        targetType: 'document',
        targetId: DOC,
        permission: 'read',
        expiresInSeconds: 3600
      },
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'team.example.com' }
    });
    const shareToken = created.body.data.token;
    const renewed = await call('PATCH', `/api/shares/${shareToken}/expiry`, {
      auth: token,
      body: { expiresInSeconds: 7200 },
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'team.example.com' }
    });
    expect(renewed.status).toBe(200);
    expect(renewed.body.data.token).toBe(shareToken);
    expect(renewed.body.data.url).toBe(`https://team.example.com/api/shares/${shareToken}`);
    expect(new Date(renewed.body.data.expiresAt).getTime()).toBeGreaterThan(Date.now() + 7000 * 1000);
  });

  it('GET /api/shares 列出我创建的分享（无明文 token/url）', async () => {
    const created = await call('POST', '/api/shares', {
      auth: token,
      body: {
        targetType: 'document',
        targetId: DOC,
        permission: 'write',
        expiresInSeconds: 3600
      },
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'team.example.com' }
    });
    expect(created.status).toBe(200);
    expect(created.body.data.id).toBeTruthy();
    expect(created.body.data.token).toBeTruthy();
    const listed = await call('GET', '/api/shares', { auth: token });
    expect(listed.status).toBe(200);
    expect(listed.body.success).toBe(true);
    expect(listed.body.data[0].id).toBe(created.body.data.id);
    expect(listed.body.data[0].permission).toBe('write');
    expect(listed.body.data[0].viewCount).toBe(0);
    expect(listed.body.data[0].lastViewedAt).toBeNull();
    expect(listed.body.data[0].token).toBeUndefined();
    expect(listed.body.data[0].url).toBeUndefined();
    expect(JSON.stringify(listed.body)).not.toContain(created.body.data.token);

    const opened = await call('GET', `/api/shares/${created.body.data.token}`);
    expect(opened.status).toBe(200);
    const listedAfter = await call('GET', '/api/shares', { auth: token });
    expect(listedAfter.body.data[0].viewCount).toBe(1);
    expect(listedAfter.body.data[0].lastViewedAt).toBeTruthy();
  });

  it('PATCH /id/:shareId/expiry 按记录 id 续期且不回发明文 token', async () => {
    const created = await call('POST', '/api/shares', {
      auth: token,
      body: {
        targetType: 'document',
        targetId: DOC,
        permission: 'read',
        expiresInSeconds: 3600
      }
    });
    const shareId = created.body.data.id;
    const renewed = await call('PATCH', `/api/shares/id/${shareId}/expiry`, {
      auth: token,
      body: { expiresInSeconds: 7200 }
    });
    expect(renewed.status).toBe(200);
    expect(renewed.body.data.id).toBe(shareId);
    expect(renewed.body.data.token).toBeUndefined();
    expect(renewed.body.data.url).toBeUndefined();
    expect(new Date(renewed.body.data.expiresAt).getTime()).toBeGreaterThan(Date.now() + 7000 * 1000);
    // 旧的按 token 续期路径仍可用
    const byToken = await call('PATCH', `/api/shares/${created.body.data.token}/expiry`, {
      auth: token,
      body: { expiresInSeconds: 3600 }
    });
    expect(byToken.status).toBe(200);
    expect(byToken.body.data.token).toBe(created.body.data.token);
  });
});

