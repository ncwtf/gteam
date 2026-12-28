import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import {
  extractShareOrigin,
  extractShareToken,
  getSharedTaskList,
  setSharedTaskItem
} from './taskListTools.ts';

type Handler = (method: string, url: string, body?: unknown) => Promise<{ status: number; data: any }>;

function mockAxios(handler: Handler) {
  const calls: Array<{ method: string; url: string; body?: unknown; baseURL?: string }> = [];
  const original = axios.create;
  (axios as any).create = (config: any) => {
    const baseURL = config?.baseURL;
    return {
      get: async (url: string) => {
        calls.push({ method: 'GET', url, baseURL });
        return handler('GET', url);
      },
      post: async (url: string, body?: unknown) => {
        calls.push({ method: 'POST', url, body, baseURL });
        return handler('POST', url, body);
      }
    };
  };
  return {
    calls,
    restore() {
      (axios as any).create = original;
    }
  };
}

test('extractShareToken 支持裸令牌与完整 URL', () => {
  assert.equal(extractShareToken('abcTOKEN'), 'abcTOKEN');
  assert.equal(
    extractShareToken('https://team.example.com/api/task-lists/shares/tok%2Ben'),
    'tok+en'
  );
  assert.equal(extractShareOrigin('https://team.example.com/api/task-lists/shares/abc'), 'https://team.example.com');
  assert.equal(extractShareOrigin('not-a-url'), null);
});

test('get_shared_task_list 成功；完整 URL 用其 origin', async () => {
  const mock = mockAxios(async () => ({
    status: 200,
    data: { success: true, data: { markdown: '- [ ] a', expiresAt: '2026-12-08T00:00:00.000Z' } }
  }));
  try {
    const data = await getSharedTaskList({
      url: 'https://share.example.com/api/task-lists/shares/tok123'
    });
    assert.equal(data.markdown, '- [ ] a');
    assert.equal(mock.calls[0].baseURL, 'https://share.example.com');
    assert.equal(mock.calls[0].url, '/api/task-lists/shares/tok123');
  } finally {
    mock.restore();
  }
});

test('get_shared_task_list 过期返回 410', async () => {
  const mock = mockAxios(async () => ({
    status: 410,
    data: { success: false, error: '分享已过期' }
  }));
  try {
    await assert.rejects(
      () => getSharedTaskList({ token: 'tok', }, 'https://team.example.com'),
      /分享已过期/
    );
  } finally {
    mock.restore();
  }
});

test('set_shared_task_item 成功切换；非法行 400', async () => {
  const mock = mockAxios(async (method, url, body) => {
    if (method === 'POST' && (body as any)?.line === 3) {
      return { status: 400, data: { success: false, error: '该行不是任务勾选行' } };
    }
    return { status: 200, data: { success: true, data: { markdown: '- [x] a' } } };
  });
  try {
    const ok = await setSharedTaskItem(
      { token: 'tok', line: 2, checked: true },
      'https://team.example.com'
    );
    assert.equal(ok.markdown, '- [x] a');
    assert.deepEqual(mock.calls[0].body, { line: 2, checked: true });

    await assert.rejects(
      () => setSharedTaskItem({ token: 'tok', line: 3 }, 'https://team.example.com'),
      /该行不是任务勾选行/
    );
  } finally {
    mock.restore();
  }
});

test('文档级分享令牌走同一公开路径，与个人令牌相同', async () => {
  const mock = mockAxios(async (method, url, body) => {
    if (method === 'GET') {
      return {
        status: 200,
        data: { success: true, data: { markdown: '## 目录清单\n\n- [ ] 项', expiresAt: '2026-12-08T00:00:00.000Z' } }
      };
    }
    return { status: 200, data: { success: true, data: { markdown: '## 目录清单\n\n- [x] 项' } } };
  });
  try {
    const got = await getSharedTaskList(
      { token: 'doc-scoped-token' },
      'https://team.example.com'
    );
    assert.equal(got.markdown.includes('目录清单'), true);
    assert.equal(mock.calls[0].url, '/api/task-lists/shares/doc-scoped-token');

    const set = await setSharedTaskItem(
      { token: 'doc-scoped-token', line: 2, checked: true },
      'https://team.example.com'
    );
    assert.equal(set.markdown.includes('- [x] 项'), true);
    assert.equal(mock.calls[1].url, '/api/task-lists/shares/doc-scoped-token/items');
    assert.deepEqual(mock.calls[1].body, { line: 2, checked: true });
  } finally {
    mock.restore();
  }
});
