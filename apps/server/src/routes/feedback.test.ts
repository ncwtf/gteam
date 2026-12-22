import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { setupRoutes } from './index';
import { FEEDBACK_LABEL } from './feedback';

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
const token = jwt.sign({ userId: USER, email: 'owner@example.com' }, 'dev-secret-change-in-production');

const originalToken = process.env.GTEAM_FEEDBACK_GITHUB_TOKEN;
const originalRepo = process.env.GTEAM_FEEDBACK_REPO;
const originalFetch = global.fetch;

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };
  if (text.startsWith('SELECT email, name FROM users WHERE id')) {
    if (params[0] !== USER) return { rows: [] };
    return { rows: [{ email: 'owner@example.com', name: '范宏涛' }] };
  }
  throw new Error(`未模拟的 SQL: ${text}`);
}

async function call(body: unknown, auth?: string) {
  const payload = JSON.stringify(body);
  const url = new URL('/api/feedback', baseUrl);
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...(auth ? { Authorization: `Bearer ${auth}` } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode || 0, body: text ? JSON.parse(text) : {} });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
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
  mockQuery.mockImplementation(interpret as any);
  process.env.GTEAM_FEEDBACK_GITHUB_TOKEN = 'test-feedback-token';
  process.env.GTEAM_FEEDBACK_REPO = 'ncwtf/gteam-feedback';
  global.fetch = jest.fn() as any;
});

afterEach(() => {
  if (originalToken === undefined) delete process.env.GTEAM_FEEDBACK_GITHUB_TOKEN;
  else process.env.GTEAM_FEEDBACK_GITHUB_TOKEN = originalToken;
  if (originalRepo === undefined) delete process.env.GTEAM_FEEDBACK_REPO;
  else process.env.GTEAM_FEEDBACK_REPO = originalRepo;
  global.fetch = originalFetch;
});

function mockGithub(replies: Array<{ status: number; body: unknown }>) {
  const fetchMock = global.fetch as jest.Mock;
  for (const reply of replies) {
    fetchMock.mockResolvedValueOnce({
      status: reply.status,
      text: async () => JSON.stringify(reply.body)
    });
  }
}

describe('POST /api/feedback', () => {
  it('未登录不能提交', async () => {
    const res = await call({ title: '建议', body: '内容' });
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('标题或内容为空时返回 400', async () => {
    const noTitle = await call({ title: '  ', body: '内容' }, token);
    expect(noTitle.status).toBe(400);
    expect(noTitle.body.error).toBe('请填写标题');

    const noBody = await call({ title: '建议', content: '' }, token);
    expect(noBody.status).toBe(400);
    expect(noBody.body.error).toBe('请填写建议内容');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('未配置令牌时返回 503，且不调用 GitHub', async () => {
    delete process.env.GTEAM_FEEDBACK_GITHUB_TOKEN;
    const res = await call({ title: '建议', body: '内容' }, token);
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('意见反馈暂不可用');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('未配置仓库时返回 503，且不调用 GitHub', async () => {
    delete process.env.GTEAM_FEEDBACK_REPO;
    const res = await call({ title: '建议', body: '内容' }, token);
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('意见反馈暂不可用');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('目标仓库是公开的则拒绝开 Issue', async () => {
    process.env.GTEAM_FEEDBACK_REPO = 'ncwtf/gteam';
    mockGithub([{ status: 200, body: { private: false, visibility: 'public' } }]);
    const res = await call({ title: '建议', body: '内容' }, token);
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('意见反馈暂不可用');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('https://api.github.com/repos/ncwtf/gteam');
  });

  it('登录后在私有仓库创建带 user-feedback 标签的 issue', async () => {
    mockGithub([
      { status: 200, body: { private: true, visibility: 'private' } },
      { status: 201, body: { name: FEEDBACK_LABEL } },
      {
        status: 201,
        body: { number: 88, html_url: 'https://github.com/ncwtf/gteam-feedback/issues/88' }
      }
    ]);

    const res = await call({ title: '左侧树没法展开', body: '装完 0.2.8 后点不开。' }, token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: {
        issueNumber: 88,
        issueUrl: 'https://github.com/ncwtf/gteam-feedback/issues/88'
      }
    });

    expect(global.fetch).toHaveBeenCalledTimes(3);
    const [repoUrl, repoInit] = (global.fetch as jest.Mock).mock.calls[0];
    expect(repoUrl).toBe('https://api.github.com/repos/ncwtf/gteam-feedback');
    expect(repoInit.method).toBe('GET');
    expect(repoInit.headers.Authorization).toBe('Bearer test-feedback-token');

    const [labelUrl, labelInit] = (global.fetch as jest.Mock).mock.calls[1];
    expect(labelUrl).toBe('https://api.github.com/repos/ncwtf/gteam-feedback/labels');
    expect(labelInit.method).toBe('POST');
    expect(JSON.parse(labelInit.body)).toMatchObject({ name: FEEDBACK_LABEL });

    const [issueUrl, issueInit] = (global.fetch as jest.Mock).mock.calls[2];
    expect(issueUrl).toBe('https://api.github.com/repos/ncwtf/gteam-feedback/issues');
    const issueBody = JSON.parse(issueInit.body);
    expect(issueBody.title).toBe('左侧树没法展开');
    expect(issueBody.labels).toEqual([FEEDBACK_LABEL]);
    expect(issueBody.body).toContain('装完 0.2.8 后点不开。');
    expect(issueBody.body).toContain('范宏涛 · owner@example.com');
    expect(issueBody.body).toContain(USER);
  });

  it('标签已存在时仍可创建 issue', async () => {
    mockGithub([
      { status: 200, body: { private: true, visibility: 'private' } },
      { status: 422, body: { message: 'Validation Failed' } },
      {
        status: 201,
        body: { number: 89, html_url: 'https://github.com/ncwtf/gteam-feedback/issues/89' }
      }
    ]);

    const res = await call({ title: '建议', content: '用 content 字段也可以' }, token);
    expect(res.status).toBe(200);
    expect(res.body.data.issueNumber).toBe(89);
  });

  it('GitHub 创建失败时不把上游细节返回给客户端', async () => {
    mockGithub([
      { status: 200, body: { private: true, visibility: 'private' } },
      { status: 201, body: { name: FEEDBACK_LABEL } },
      { status: 401, body: { message: 'Bad credentials' } }
    ]);

    const res = await call({ title: '建议', body: '内容' }, token);
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('提交反馈失败，请稍后再试');
    expect(JSON.stringify(res.body)).not.toMatch(/Bad credentials|test-feedback-token/);
  });
});
