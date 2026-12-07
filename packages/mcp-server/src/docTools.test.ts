import test from 'node:test';
import assert from 'node:assert/strict';
import { readDoc, searchDocs, writeDoc } from './docTools.ts';

type Call = { method: string; url: string; body?: unknown };

function mockApi(handler: (call: Call) => unknown | Promise<unknown>) {
  const calls: Call[] = [];
  const run = async (method: string, url: string, body?: unknown) => {
    const call = { method, url, body };
    calls.push(call);
    const result = await handler(call);
    if (result && typeof result === 'object' && 'status' in (result as object) && 'error' in (result as object)) {
      const failure = result as { status: number; error: string };
      const error = new Error(failure.error) as Error & { response: { status: number; data: { error: string } } };
      error.response = { status: failure.status, data: { error: failure.error } };
      throw error;
    }
    return result;
  };
  return {
    calls,
    api: {
      get: (url: string) => run('GET', url),
      post: (url: string, body?: unknown) => run('POST', url, body),
      put: (url: string, body?: unknown) => run('PUT', url, body)
    } as any
  };
}

test('search_docs 默认同时搜版本文档和图书馆文档', async () => {
  const { api, calls } = mockApi(async (call) => {
    if (call.url.includes('/api/projects/')) {
      return { data: { data: [{ id: 'v1', title: '版本登录' }] } };
    }
    return { data: { data: [{ id: 'l1', title: '图书馆登录', partition: 'shared' }] } };
  });
  const result = await searchDocs(api, { projectId: 'p1', query: '登录' });
  assert.equal(result.source, 'all');
  assert.deepEqual((result as any).versioned, [{ id: 'v1', title: '版本登录' }]);
  assert.deepEqual((result as any).library, [{ id: 'l1', title: '图书馆登录', partition: 'shared' }]);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/api\/projects\/p1\/docs\?.*q=%E7%99%BB%E5%BD%95/);
  assert.match(calls[1].url, /\/api\/documents\?.*projectId=p1.*q=%E7%99%BB%E5%BD%95/);
});

test('search_docs 指定 partition 时只搜图书馆并带上分区', async () => {
  const { api, calls } = mockApi(async () => ({ data: { data: [{ id: 'l1', partition: 'personal' }] } }));
  const result = await searchDocs(api, { projectId: 'p1', query: '笔记', partition: 'personal' });
  assert.equal(result.source, 'library');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /partition=personal/);
  assert.doesNotMatch(calls[0].url, /\/api\/projects\//);
});

test('search_docs 非成员 403 原样抛出', async () => {
  const { api } = mockApi(async () => ({ status: 403, error: '不是该项目组成员' }));
  await assert.rejects(() => searchDocs(api, { projectId: 'p1', query: 'x', partition: 'shared' }), /不是该项目组成员/);
});

test('read_doc 版本文档命中时不再读图书馆', async () => {
  const { api, calls } = mockApi(async (call) => {
    if (call.url.startsWith('/api/docs/')) return { data: { data: { id: 'd1', title: '版本' } } };
    return { status: 500, error: '不应请求图书馆' };
  });
  const result = await readDoc(api, { documentId: 'd1' });
  assert.equal(result.source, 'versioned');
  assert.equal(calls.length, 1);
});

test('read_doc 版本 404 时回退图书馆权限接口', async () => {
  const { api, calls } = mockApi(async (call) => {
    if (call.url.startsWith('/api/docs/')) return { status: 404, error: '文档不存在' };
    return { data: { data: { id: 'd1', partition: 'shared' } } };
  });
  const result = await readDoc(api, { documentId: 'd1' });
  assert.equal(result.source, 'library');
  assert.deepEqual(result.document, { id: 'd1', partition: 'shared' });
  assert.equal(calls.length, 2);
});

test('write_doc 带 partition 创建走图书馆，更新走 PUT', async () => {
  const { api, calls } = mockApi(async (call) => {
    if (call.method === 'POST') return { data: { data: { id: 'n1', partition: 'collaborative' } } };
    return { data: { data: { id: 'n1', title: '已改', partition: 'shared' } } };
  });
  const created = await writeDoc(api, {
    projectId: 'p1',
    title: '协作笔记',
    content: '正文',
    partition: 'collaborative'
  });
  assert.equal(created.source, 'library');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, '/api/documents');
  assert.deepEqual(calls[0].body, {
    projectId: 'p1',
    title: '协作笔记',
    content: '正文',
    partition: 'collaborative',
    metadata: undefined
  });

  const updated = await writeDoc(api, {
    projectId: 'p1',
    title: '已改',
    content: '新正文',
    partition: 'shared',
    documentId: 'n1'
  });
  assert.equal(updated.source, 'library');
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].url, '/api/documents/n1');
});

test('write_doc 无 partition 走版本草稿接口', async () => {
  const { api, calls } = mockApi(async () => ({ data: { data: { id: 'v1' } } }));
  const result = await writeDoc(api, {
    projectId: 'p1',
    title: '交接',
    content: '摘要正文',
    requirementId: 'r1',
    stage: '产品原型'
  });
  assert.equal(result.source, 'versioned');
  assert.equal(calls[0].url, '/api/docs');
  assert.deepEqual(calls[0].body, {
    projectId: 'p1',
    title: '交接',
    body: '摘要正文',
    summary: undefined,
    requirementId: 'r1',
    stage: '产品原型',
    documentId: undefined
  });
});

test('write_doc 图书馆写权限不足时抛出服务端错误', async () => {
  const { api } = mockApi(async () => ({ status: 403, error: '共享文档只有所有者可以编辑' }));
  await assert.rejects(
    () => writeDoc(api, { projectId: 'p1', title: 'x', content: 'y', partition: 'shared', documentId: 'd1' }),
    /共享文档只有所有者可以编辑/
  );
});
