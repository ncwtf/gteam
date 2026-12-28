import http from 'http';
import { mkdtempSync, readdirSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { setupRoutes } from './index';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  disconnectByToken: jest.fn(),
  disconnectUser: jest.fn(),
  pushToUsers: jest.fn(),
  setupWebSocket: jest.fn(),
  setRunnerHandlers: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;

const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OUTSIDER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TEAM_1 = '11111111-1111-4111-8111-111111111111';
const TEAM_2 = '22222222-2222-4222-8222-222222222222';

const tokenA = jwt.sign({ userId: USER_A, email: 'a@example.com' }, 'dev-secret-change-in-production');
const tokenB = jwt.sign({ userId: USER_B, email: 'b@example.com' }, 'dev-secret-change-in-production');
const tokenOutsider = jwt.sign(
  { userId: OUTSIDER, email: 'out@example.com' },
  'dev-secret-change-in-production'
);

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

let users: Map<string, any>;
let memberships: Array<{ team_id: string; user_id: string }>;
let server: http.Server;
let baseUrl = '';
let avatarsDir = '';

function resetState() {
  users = new Map([
    [
      USER_A,
      {
        id: USER_A,
        email: 'a@example.com',
        name: 'Alice',
        created_at: new Date('2026-01-01T00:00:00.000Z'),
        avatar_storage_key: null as string | null,
        avatar_mime_type: null as string | null,
        avatar_updated_at: null as Date | null
      }
    ],
    [
      USER_B,
      {
        id: USER_B,
        email: 'b@example.com',
        name: 'Bob',
        created_at: new Date('2026-01-01T00:00:00.000Z'),
        avatar_storage_key: null as string | null,
        avatar_mime_type: null as string | null,
        avatar_updated_at: null as Date | null
      }
    ],
    [
      OUTSIDER,
      {
        id: OUTSIDER,
        email: 'out@example.com',
        name: 'Outsider',
        created_at: new Date('2026-01-01T00:00:00.000Z'),
        avatar_storage_key: null as string | null,
        avatar_mime_type: null as string | null,
        avatar_updated_at: null as Date | null
      }
    ]
  ]);
  memberships = [
    { team_id: TEAM_1, user_id: USER_A },
    { team_id: TEAM_1, user_id: USER_B },
    { team_id: TEAM_2, user_id: OUTSIDER }
  ];
}

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (text.includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };

  if (text.startsWith('SELECT id, email, name, created_at, avatar_storage_key, avatar_updated_at FROM users WHERE id = $1')) {
    const u = users.get(params[0]);
    return { rows: u ? [u] : [] };
  }
  if (text.startsWith('SELECT id, avatar_storage_key FROM users WHERE id = $1')) {
    const u = users.get(params[0]);
    return { rows: u ? [{ id: u.id, avatar_storage_key: u.avatar_storage_key }] : [] };
  }
  if (text.startsWith('SELECT avatar_storage_key, avatar_mime_type FROM users WHERE id = $1')) {
    const u = users.get(params[0]);
    return {
      rows: u ? [{ avatar_storage_key: u.avatar_storage_key, avatar_mime_type: u.avatar_mime_type }] : []
    };
  }
  if (text.startsWith('UPDATE users SET name = $1')) {
    const u = users.get(params[1]);
    if (!u) return { rows: [] };
    u.name = params[0];
    return { rows: [u] };
  }
  if (text.startsWith('UPDATE users SET avatar_storage_key = $1')) {
    const u = users.get(params[2]);
    if (!u) return { rows: [] };
    u.avatar_storage_key = params[0];
    u.avatar_mime_type = params[1];
    u.avatar_updated_at = new Date();
    return { rows: [u] };
  }
  if (text.startsWith('UPDATE users SET avatar_storage_key = NULL')) {
    const u = users.get(params[0]);
    if (!u) return { rows: [] };
    u.avatar_storage_key = null;
    u.avatar_mime_type = null;
    u.avatar_updated_at = null;
    return { rows: [u] };
  }
  if (text.includes('FROM team_members a JOIN team_members b ON a.team_id = b.team_id')) {
    const [viewer, target] = params;
    const shared = memberships.some(
      (a) =>
        a.user_id === viewer &&
        memberships.some((b) => b.team_id === a.team_id && b.user_id === target)
    );
    return { rows: shared ? [{ '?column?': 1 }] : [] };
  }
  throw new Error(`未模拟的 SQL: ${text}`);
}

async function rawRequest(
  method: string,
  reqPath: string,
  opts: { token?: string; body?: unknown; rawBody?: Buffer; contentType?: string } = {}
) {
  const url = new URL(reqPath, baseUrl);
  const payload =
    opts.rawBody !== undefined
      ? opts.rawBody
      : opts.body !== undefined
        ? Buffer.from(JSON.stringify(opts.body), 'utf8')
        : undefined;
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; buffer: Buffer; body: any }>(
    (resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method,
          headers: {
            ...(payload
              ? {
                  'Content-Type': opts.contentType || 'application/json',
                  'Content-Length': String(payload.length)
                }
              : {}),
            ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {})
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            let parsed: any = null;
            try {
              parsed = JSON.parse(buffer.toString('utf8'));
            } catch {
              parsed = null;
            }
            resolve({
              status: res.statusCode || 0,
              headers: res.headers,
              buffer,
              body: parsed
            });
          });
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    }
  );
}

function multipartFile(fieldName: string, filename: string, mime: string, bytes: Buffer) {
  const boundary = '----GTeamAvatarTestBoundary';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    rawBody: Buffer.concat([head, bytes, tail])
  };
}

beforeAll(async () => {
  avatarsDir = mkdtempSync(path.join(os.tmpdir(), 'gteam-avatars-test-'));
  process.env.GTEAM_AVATARS_DIR = avatarsDir;
  const app = express();
  app.use(express.json());
  setupRoutes(app);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.GTEAM_AVATARS_DIR;
  rmSync(avatarsDir, { recursive: true, force: true });
});

beforeEach(() => {
  resetState();
  mockQuery.mockReset();
  mockQuery.mockImplementation(interpret as any);
  for (const name of readdirSync(avatarsDir)) {
    rmSync(path.join(avatarsDir, name), { force: true });
  }
});

describe('#22 个人资料：修改昵称与上传/读取/删除头像', () => {
  it('GET/PUT/PATCH /api/auth/me 支持读取与修改昵称并校验非法输入', async () => {
    const initial = await rawRequest('GET', '/api/auth/me', { token: tokenA });
    expect(initial.status).toBe(200);
    expect(initial.body.data).toMatchObject({
      id: USER_A,
      name: 'Alice',
      avatarUrl: null
    });

    const updated = await rawRequest('PUT', '/api/auth/me', {
      token: tokenA,
      body: { name: '  范宏涛  Hunter  ' }
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.name).toBe('范宏涛 Hunter');

    const patched = await rawRequest('PATCH', '/api/auth/me', {
      token: tokenA,
      body: { name: 'Hunter' }
    });
    expect(patched.status).toBe(200);
    expect(patched.body.data.name).toBe('Hunter');

    const empty = await rawRequest('PUT', '/api/auth/me', {
      token: tokenA,
      body: { name: '   ' }
    });
    expect(empty.status).toBe(400);

    const tooLong = await rawRequest('PUT', '/api/auth/me', {
      token: tokenA,
      body: { name: 'a'.repeat(61) }
    });
    expect(tooLong.status).toBe(400);

    const htmlComment = await rawRequest('PUT', '/api/auth/me', {
      token: tokenA,
      body: { name: 'bad<!--name' }
    });
    expect(htmlComment.status).toBe(400);
  });

  it('POST/GET/DELETE /api/auth/me/avatar 与 /api/auth/users/:userId/avatar 完整流程及跨团队鉴权', async () => {
    // 未设置头像时返回 404
    const missing = await rawRequest('GET', `/api/auth/users/${USER_A}/avatar`, { token: tokenA });
    expect(missing.status).toBe(404);

    // 拒绝非图片 SVG/HTML
    const svgForm = multipartFile('avatar', 'bad.png', 'image/png', Buffer.from('<svg></svg>'));
    const badUpload = await rawRequest('POST', '/api/auth/me/avatar', {
      token: tokenA,
      ...svgForm
    });
    expect(badUpload.status).toBe(400);
    expect(badUpload.body.code).toBe('UNSUPPORTED_AVATAR_TYPE');

    // 上传 PNG（字段名 avatar）
    const pngForm = multipartFile('avatar', 'me.png', 'image/png', PNG_BYTES);
    const uploaded = await rawRequest('POST', '/api/auth/me/avatar', {
      token: tokenA,
      ...pngForm
    });
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.data.avatarUrl).toMatch(
      new RegExp(`^/api/auth/users/${USER_A}/avatar\\?v=\\d+$`)
    );
    expect(readdirSync(avatarsDir)).toHaveLength(1);

    // 本人可读，带安全响应头
    const selfGet = await rawRequest('GET', uploaded.body.data.avatarUrl, { token: tokenA });
    expect(selfGet.status).toBe(200);
    expect(selfGet.headers['content-type']).toBe('image/png');
    expect(selfGet.headers['x-content-type-options']).toBe('nosniff');
    expect(selfGet.headers['content-security-policy']).toBe('sandbox');
    expect(selfGet.buffer.equals(PNG_BYTES)).toBe(true);

    // 同团队成员可读
    const teammateGet = await rawRequest('GET', uploaded.body.data.avatarUrl, { token: tokenB });
    expect(teammateGet.status).toBe(200);
    expect(teammateGet.buffer.equals(PNG_BYTES)).toBe(true);

    // 跨团队陌生人 403
    const outsiderGet = await rawRequest('GET', uploaded.body.data.avatarUrl, {
      token: tokenOutsider
    });
    expect(outsiderGet.status).toBe(403);

    // 替换头像（字段名 file，JPEG），旧文件自动清理
    const jpegForm = multipartFile('file', 'new.jpg', 'image/jpeg', JPEG_BYTES);
    const replaced = await rawRequest('POST', '/api/auth/me/avatar', {
      token: tokenA,
      ...jpegForm
    });
    expect(replaced.status).toBe(200);
    expect(readdirSync(avatarsDir)).toHaveLength(1);
    const getJpeg = await rawRequest('GET', replaced.body.data.avatarUrl, { token: tokenA });
    expect(getJpeg.status).toBe(200);
    expect(getJpeg.headers['content-type']).toBe('image/jpeg');
    expect(getJpeg.buffer.equals(JPEG_BYTES)).toBe(true);

    // 清除头像
    const deleted = await rawRequest('DELETE', '/api/auth/me/avatar', { token: tokenA });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.avatarUrl).toBeNull();
    expect(readdirSync(avatarsDir)).toHaveLength(0);

    const afterDelete = await rawRequest('GET', `/api/auth/users/${USER_A}/avatar`, {
      token: tokenA
    });
    expect(afterDelete.status).toBe(404);
  });
});
