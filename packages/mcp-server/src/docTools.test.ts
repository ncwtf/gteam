import test from 'node:test';
import assert from 'node:assert/strict';
import { listGlobalDocs, readDoc, searchDocs, writeDoc, writeDocTool, readDocTool } from './docTools.ts';

type Call = { method: string; url: string; body?: unknown; config?: unknown };

function mockApi(handler: (call: Call) => unknown | Promise<unknown>) {
  const calls: Call[] = [];
  const run = async (method: string, url: string, body?: unknown, config?: unknown) => {
    const call = { method, url, body, config };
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
      get: (url: string, config?: unknown) => run('GET', url, undefined, config),
      post: (url: string, body?: unknown) => run('POST', url, body),
      put: (url: string, body?: unknown) => run('PUT', url, body)
    } as any
  };
}

test('search_docs 默认同时搜版本文档和图书馆文档，并返回匹配文件夹', async () => {
  const { api, calls } = mockApi(async (call) => {
    if (call.url.includes('/folders')) {
      return { data: { data: [{ id: 'f1', name: '登录资料' }, { id: 'f2', name: '其他' }] } };
    }
    if (call.url.includes('/api/projects/')) {
      return { data: { data: [{ id: 'v1', title: '版本登录' }] } };
    }
    return { data: { data: [{ id: 'l1', title: '图书馆登录', partition: 'shared' }] } };
  });
  const result = await searchDocs(api, { projectId: 'p1', query: '登录' });
  assert.equal(result.source, 'all');
  assert.equal((result as any).versioned[0].id, 'v1');
  assert.equal((result as any).versioned[0].title, '版本登录');
  assert.equal((result as any).versioned[0].path, '版本登录');
  assert.equal((result as any).library[0].id, 'l1');
  assert.equal((result as any).library[0].title, '图书馆登录');
  assert.equal((result as any).library[0].partition, 'shared');
  assert.deepEqual((result as any).folders, [{ id: 'f1', name: '登录资料', path: '登录资料' }]);
  assert.equal(calls.length, 3);
  assert.equal(calls.filter((c) => c.url.includes('/docs')).length, 1);
  assert.equal(calls.filter((c) => c.url.includes('/api/documents?')).length, 1);
  assert.equal(calls.filter((c) => c.url.includes('/folders')).length, 1);
});

test('search_docs 无关键词时列出可见材料与全部文件夹', async () => {
  const { api, calls } = mockApi(async (call) => {
    if (call.url.includes('/folders')) return { data: { data: [{ id: 'f1', name: '资料' }] } };
    if (call.url.includes('/api/projects/')) return { data: { data: [{ id: 'v1' }] } };
    return { data: { data: [{ id: 'l1', parentType: 'global' }] } };
  });
  const result = await searchDocs(api, { projectId: 'p1' });
  assert.equal(result.source, 'all');
  assert.equal(result.query, null);
  assert.deepEqual((result as any).folders, [{ id: 'f1', name: '资料', path: '资料' }]);
  assert.equal(calls.length, 3);
  const docsCall = calls.find((c) => c.url.includes('/docs'));
  const libraryCall = calls.find((c) => c.url.includes('/api/documents?'));
  assert.ok(docsCall);
  assert.ok(libraryCall);
  assert.match(docsCall!.url, /scope=all/);
  assert.doesNotMatch(docsCall!.url, /[?&]q=/);
  assert.match(libraryCall!.url, /projectId=p1/);
  assert.doesNotMatch(libraryCall!.url, /[?&]q=/);
});

test('search_docs 指定 partition 时只搜图书馆并带上分区，仍返回文件夹', async () => {
  const { api, calls } = mockApi(async (call) => {
    if (call.url.includes('/folders')) return { data: { data: [{ id: 'f1', name: '笔记夹' }] } };
    return { data: { data: [{ id: 'l1', partition: 'personal' }] } };
  });
  const result = await searchDocs(api, { projectId: 'p1', query: '笔记', partition: 'personal' });
  assert.equal(result.source, 'library');
  assert.deepEqual((result as any).folders, [{ id: 'f1', name: '笔记夹', path: '笔记夹' }]);
  assert.equal(calls.length, 2);
  const libraryCall = calls.find((c) => c.url.includes('/api/documents?'));
  assert.ok(libraryCall);
  assert.match(libraryCall!.url, /partition=personal/);
  assert.equal(calls.filter((c) => c.url.includes('/docs')).length, 0);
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
    return { data: { data: { id: 'd1', partition: 'shared', content: '正文' } } };
  });
  const result = await readDoc(api, { documentId: 'd1' });
  assert.equal(result.source, 'library');
  assert.deepEqual(result.document, { id: 'd1', partition: 'shared', content: '正文' });
  assert.equal(calls.length, 2);
});

test('read_doc 图书馆空 content + contentUrl 时自动拉正文', async () => {
  const { api, calls } = mockApi(async (call) => {
    if (call.url.startsWith('/api/docs/')) return { status: 404, error: '文档不存在' };
    if (call.url === '/api/documents/d1') {
      return {
        data: {
          data: {
            id: 'd1',
            kind: 'file',
            mimeType: 'text/markdown',
            fileName: '说明.md',
            content: '',
            contentUrl: '/api/documents/d1/content'
          }
        }
      };
    }
    if (call.url === '/api/documents/d1/content') {
      return { data: Buffer.from('# 功能说明\n', 'utf8') };
    }
    return { status: 500, error: `意外请求 ${call.url}` };
  });
  const result = await readDoc(api, { documentId: 'd1' });
  assert.equal(result.source, 'library');
  assert.equal((result.document as any).content, '# 功能说明\n');
  assert.equal(calls.length, 3);
});

test('read_doc 文件夹 ID 给出明确错误', async () => {
  const { api } = mockApi(async (call) => {
    if (call.url.startsWith('/api/docs/') || call.url.startsWith('/api/documents/')) {
      return { status: 404, error: '文档不存在' };
    }
    if (call.url.includes('/folders')) {
      return { data: { data: [{ id: 'f1', name: '资料' }] } };
    }
    return { status: 500, error: '意外' };
  });
  await assert.rejects(
    () => readDoc(api, { documentId: 'f1', projectId: 'p1' }),
    /是文件夹/
  );
});

test('list_global_docs 同时返回版本全局文档和图书馆 global 材料', async () => {
  const { api, calls } = mockApi(async (call) => {
    if (call.url.includes('/docs?')) return { data: { data: [{ id: 'v1' }] } };
    return { data: { data: [{ id: 'l1', parentType: 'global', title: '功能说明' }] } };
  });
  const result = await listGlobalDocs(api, { projectId: 'p1' });
  assert.equal((result.versioned[0] as any).id, 'v1');
  assert.equal((result.library[0] as any).id, 'l1');
  assert.equal((result.library[0] as any).parentType, 'global');
  assert.equal((result.library[0] as any).title, '功能说明');
  assert.equal((result.library[0] as any).path, '全局/功能说明');
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /parentType=global/);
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
    partition: 'collaborative',
    parentType: 'folder',
    parentId: 'folder-1'
  });
  assert.equal(created.source, 'library');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, '/api/documents');
  assert.deepEqual(calls[0].body, {
    projectId: 'p1',
    title: '协作笔记',
    content: '正文',
    partition: 'collaborative',
    metadata: undefined,
    parentType: 'folder',
    parentId: 'folder-1'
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

test('read_doc 图书馆无 content/contentUrl 时尝试拉正文，失败则给出明确提示', async () => {
  const { api, calls } = mockApi(async (call) => {
    if (call.url.startsWith('/api/docs/')) return { status: 404, error: '文档不存在' };
    if (call.url === '/api/documents/d1') {
      return {
        data: {
          data: {
            id: 'd1',
            kind: 'text',
            title: '空正文',
            content: ''
          }
        }
      };
    }
    if (call.url === '/api/documents/d1/content') {
      return { status: 404, error: '正文不存在' };
    }
    return { status: 500, error: `意外请求 ${call.url}` };
  });
  const result = await readDoc(api, { documentId: 'd1' });
  assert.equal(result.source, 'library');
  assert.match(String((result as any).contentError || (result as any).hint || ''), /正文|contentUrl|content/);
  assert.equal(calls.some((c) => c.url === '/api/documents/d1/content'), true);
});

test('read_doc 图书馆无 content/contentUrl 但 /content 有正文时补齐', async () => {
  const { api } = mockApi(async (call) => {
    if (call.url.startsWith('/api/docs/')) return { status: 404, error: '文档不存在' };
    if (call.url === '/api/documents/d2') {
      return {
        data: {
          data: {
            id: 'd2',
            kind: 'text',
            title: '可补齐',
            mimeType: 'text/markdown',
            content: ''
          }
        }
      };
    }
    if (call.url === '/api/documents/d2/content') {
      return { data: Buffer.from('# 补齐正文\n', 'utf8') };
    }
    return { status: 500, error: `意外请求 ${call.url}` };
  });
  const result = await readDoc(api, { documentId: 'd2' });
  assert.equal(result.source, 'library');
  assert.equal((result.document as any).content, '# 补齐正文\n');
  assert.equal((result as any).warning, undefined);
});

test('write_doc 工具说明区分 upload_file MIME', () => {
  assert.match(writeDocTool.description, /upload_file/);
  assert.match(writeDocTool.description, /text\/markdown|MIME|mimeType/);
  assert.match(readDocTool.description, /warning|hint|元数据/);
});
