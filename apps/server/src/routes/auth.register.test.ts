import http from 'http';
import express from 'express';
import { query } from '../db';
import authRoutes from './auth';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;

async function call(path: string, body: unknown) {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const json = await res.json();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return { status: res.status, body: json as any };
}

describe('/api/auth/register allowPublicRegistration setting', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  test('blocks public registration by default when users already exist', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT 1 FROM users LIMIT 1')) return { rows: [{ '?column?': 1 }] } as any;
      if (sql.includes('FROM system_settings')) return { rows: [] } as any;
      return { rows: [] } as any;
    });

    const res = await call('/api/auth/register', {
      email: 'new@example.com',
      password: 'Password123!',
      name: 'New User'
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('邀请码');
  });

  test('allows public registration when allowPublicRegistration is enabled in system_settings', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT 1 FROM users LIMIT 1')) return { rows: [{ '?column?': 1 }] } as any;
      if (sql.includes('FROM system_settings')) {
        return { rows: [{ key: 'general.allow_public_registration', value: 'true' }] } as any;
      }
      if (sql.includes('SELECT id FROM users WHERE LOWER(email)')) return { rows: [] } as any;
      if (sql.includes('INSERT INTO users')) {
        return {
          rows: [{ id: '11111111-1111-4111-8111-111111111111', email: 'new@example.com', name: 'New User', created_at: new Date() }]
        } as any;
      }
      return { rows: [] } as any;
    });

    const res = await call('/api/auth/register', {
      email: 'new@example.com',
      password: 'Password123!',
      name: 'New User'
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.data.token).toBe('string');
  });

  test('rejects short password on /register', async () => {
    const res = await call('/api/auth/register', {
      email: 'new@example.com',
      password: 'short',
      name: 'New User'
    });
    expect(res.status).toBe(400);
  });
});
