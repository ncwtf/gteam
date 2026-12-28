import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_SESSION_BYTES,
  UPLOAD_CHUNK_BYTES,
  createFolder,
  createFolderTool,
  guessUploadMimeType,
  listFolders,
  listFoldersTool,
  moveFolder,
  moveFolderTool,
  openLocalUpload,
  parentPayload,
  uploadFile,
  uploadFileTool,
  repairDocumentMimes,
  repairDocumentMimesTool,
  uploadMode
} from './fileTools.ts';

type Call = {
  method: string;
  url: string;
  body?: unknown;
  config?: { headers?: Record<string, unknown>; transformRequest?: unknown };
};

function mockApi(handler: (call: Call) => unknown | Promise<unknown>) {
  const calls: Call[] = [];
  const run = async (method: string, url: string, body?: unknown, config?: Call['config']) => {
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
      get: (url: string, body?: unknown, config?: Call['config']) => run('GET', url, body, config),
      post: (url: string, body?: unknown, config?: Call['config']) => run('POST', url, body, config),
      put: (url: string, body?: unknown, config?: Call['config']) => run('PUT', url, body, config),
      patch: (url: string, body?: unknown, config?: Call['config']) => run('PATCH', url, body, config),
      delete: (url: string, body?: unknown, config?: Call['config']) => run('DELETE', url, body, config)
    }
  };
}

function memoryFile(bytes: Buffer, fileName = 'notes.bin', mimeType?: string) {
  return {
    fileName,
    size: bytes.length,
    mimeType,
    async read(start: number, end: number) {
      return Buffer.from(bytes.subarray(start, end));
    }
  };
}

function sizedFile(size: number, fileName = 'large.bin') {
  return {
    fileName,
    size,
    async read(start: number, end: number) {
      return Buffer.alloc(Math.max(0, end - start), 7);
    }
  };
}

test('工具名和必填参数按约定暴露', () => {
  assert.equal(createFolderTool.name, 'create_folder');
  assert.deepEqual(createFolderTool.required, ['projectId', 'name']);
  assert.match(createFolderTool.description, /global/);
  assert.equal(listFoldersTool.name, 'list_folders');
  assert.deepEqual(listFoldersTool.required, ['projectId']);
  assert.equal(moveFolderTool.name, 'move_folder');
  assert.deepEqual(moveFolderTool.required, ['projectId', 'folderId', 'parentType']);
  assert.equal(uploadFileTool.name, 'upload_file');
  assert.deepEqual(uploadFileTool.required, ['projectId', 'filePath']);
  assert.equal(guessUploadMimeType('说明.md'), 'text/markdown');
  assert.equal(guessUploadMimeType('升级.SQL'), 'text/plain');
  assert.equal(guessUploadMimeType('数据.xml'), 'application/xml');
  assert.equal(guessUploadMimeType('配置.json'), 'application/json');
  assert.equal(guessUploadMimeType('说明.md', 'text/plain'), 'text/plain');
});

test('uploadMode 按 100MB / 1GB 分界选择接口', () => {
  assert.equal(uploadMode(0), 'empty');
  assert.equal(uploadMode(1), 'direct');
  assert.equal(uploadMode(MAX_UPLOAD_BYTES), 'direct');
  assert.equal(uploadMode(MAX_UPLOAD_BYTES + 1), 'session');
  assert.equal(uploadMode(MAX_UPLOAD_SESSION_BYTES), 'session');
  assert.equal(uploadMode(MAX_UPLOAD_SESSION_BYTES + 1), 'too_large');
  assert.equal(UPLOAD_CHUNK_BYTES, 5 * 1024 * 1024);
});

test('create_folder 调用现有 POST /api/projects/:projectId/folders，可指定父级文件夹', async () => {
  const folder = { id: 'folder-1', name: '资料', parentType: 'folder', parentId: 'parent-1' };
  const { api, calls } = mockApi(async (call) => {
    assert.equal(call.method, 'POST');
    assert.equal(call.url, '/api/projects/project-1/folders');
    return { data: { success: true, data: folder } };
  });

  const result = await createFolder(api as any, {
    projectId: 'project-1',
    name: '资料',
    parentType: 'folder',
    parentId: 'parent-1'
  });

  assert.deepEqual(result, { success: true, data: folder });
  assert.deepEqual(calls[0].body, { name: '资料', parentType: 'folder', parentId: 'parent-1' });
  assert.deepEqual(parentPayload({ parentType: 'project' }), { parentType: 'project' });
});

test('create_folder 把同名冲突的 409 原样抛出', async () => {
  const { api } = mockApi(async () => ({ status: 409, error: '同一位置已有同名文件夹' }));
  await assert.rejects(
    () => createFolder(api as any, { projectId: 'project-1', name: '资料' }),
    (error: any) => error.response.status === 409 && error.response.data.error === '同一位置已有同名文件夹'
  );
});

test('不超过 100MB 的 upload_file 走 POST /api/documents/upload，并带上 parentType/parentId', async () => {
  const document = { id: 'doc-1', title: '说明.pdf', parentType: 'folder', parentId: 'folder-1' };
  const payload = Buffer.from('hello file');
  const { api, calls } = mockApi(async (call) => {
    assert.equal(call.method, 'POST');
    assert.equal(call.url, '/api/documents/upload');
    assert.equal(call.config?.headers?.['Content-Type'], undefined);
    const body = call.body as FormData;
    assert.equal(body instanceof FormData, true);
    assert.equal(body.get('projectId'), 'project-1');
    assert.equal(body.get('parentType'), 'folder');
    assert.equal(body.get('parentId'), 'folder-1');
    assert.equal(body.get('fileName'), '说明.pdf');
    const file = body.get('file') as File;
    assert.equal(file.name, '说明.pdf');
    assert.equal(Buffer.from(await file.arrayBuffer()).toString(), 'hello file');
    return { data: { success: true, data: document } };
  });

  const result = await uploadFile(api as any, {
    projectId: 'project-1',
    parentType: 'folder',
    parentId: 'folder-1',
    fileName: '说明.pdf'
  }, { file: memoryFile(payload, '说明.pdf') });

  assert.deepEqual(result, { success: true, data: document });
  assert.equal(calls.length, 1);
});

test('空文件走普通上传，不再本地拦截', async () => {
  const document = { id: 'doc-empty', title: 'empty.txt', size: 0 };
  const { api, calls } = mockApi(async (call) => {
    assert.equal(call.url, '/api/documents/upload');
    const file = (call.body as FormData).get('file') as File;
    assert.equal(file.size, 0);
    return { data: { success: true, data: document } };
  });

  const result = await uploadFile(api as any, { projectId: 'project-1' }, { file: memoryFile(Buffer.alloc(0), 'empty.txt') });
  assert.deepEqual(result, { success: true, data: document });
  assert.equal(calls.length, 1);
});

test('超过 1GB 时创建分片会话以带出接口的 413，不上传分片', async () => {
  const size = MAX_UPLOAD_SESSION_BYTES + 1;
  const { api, calls } = mockApi(async (call) => {
    assert.equal(call.url, '/api/documents/upload-sessions');
    assert.equal((call.body as { size: number }).size, size);
    return { status: 413, error: '文件超过大小限制（最大 1024MB）' };
  });

  await assert.rejects(
    () => uploadFile(api as any, { projectId: 'project-1', parentType: 'folder', parentId: 'folder-1' }, { file: sizedFile(size) }),
    (error: any) => error.response.status === 413 && error.response.data.error === '文件超过大小限制（最大 1024MB）'
  );
  assert.equal(calls.length, 1);
  assert.equal(calls.some((call) => String(call.url).includes('/chunks/')), false);
});

test('大于 100MB 且不超过 1GB 走分片会话：创建会话、按 5MB 上传原始字节、再 complete', async () => {
  const size = MAX_UPLOAD_BYTES + 12;
  const chunkCount = Math.ceil(size / UPLOAD_CHUNK_BYTES);
  const lastSize = size - (chunkCount - 1) * UPLOAD_CHUNK_BYTES;
  const document = { id: 'doc-2', title: 'large.bin' };
  const received: number[] = [];
  const { api, calls } = mockApi(async (call) => {
    if (call.method === 'POST' && call.url === '/api/documents/upload-sessions') {
      assert.deepEqual(call.body, {
        projectId: 'project-1',
        fileName: 'large.bin',
        replaceDocumentId: 'old-file',
        size,
        parentType: 'folder',
        parentId: 'folder-1'
      });
      return {
        data: {
          success: true,
          data: {
            sessionId: 'session-1',
            chunkSize: UPLOAD_CHUNK_BYTES,
            chunkCount,
            receivedIndexes: []
          }
        }
      };
    }
    const chunk = call.url.match(/\/upload-sessions\/session-1\/chunks\/(\d+)$/);
    if (call.method === 'PUT' && chunk) {
      const index = Number(chunk[1]);
      assert.equal(call.config?.headers?.['Content-Type'], 'application/octet-stream');
      assert.equal(Buffer.isBuffer(call.body), true);
      const expected = index === chunkCount - 1 ? lastSize : UPLOAD_CHUNK_BYTES;
      assert.equal((call.body as Buffer).length, expected);
      received.push(index);
      return { data: { success: true, data: { sessionId: 'session-1', chunkSize: UPLOAD_CHUNK_BYTES, chunkCount, receivedIndexes: [...received] } } };
    }
    if (call.method === 'POST' && call.url === '/api/documents/upload-sessions/session-1/complete') {
      return { data: { success: true, data: document } };
    }
    throw new Error(`未预期的请求 ${call.method} ${call.url}`);
  });

  const result = await uploadFile(api as any, {
    projectId: 'project-1',
    replaceDocumentId: 'old-file',
    parentType: 'folder',
    parentId: 'folder-1'
  }, { file: sizedFile(size) });

  assert.deepEqual(result, { success: true, data: document });
  assert.equal(received.length, chunkCount);
  assert.deepEqual(received, Array.from({ length: chunkCount }, (_, index) => index));
  assert.equal(calls.at(-1)?.url, '/api/documents/upload-sessions/session-1/complete');
  if (chunkCount > 1) {
    assert.equal(UPLOAD_CHUNK_BYTES, 5 * 1024 * 1024);
    assert.notEqual(lastSize, UPLOAD_CHUNK_BYTES);
  }
});

test('分片完成时的同名冲突返回现有 409', async () => {
  const size = MAX_UPLOAD_BYTES + 1;
  const { api } = mockApi(async (call) => {
    if (call.url === '/api/documents/upload-sessions') {
      return {
        data: {
          success: true,
          data: { sessionId: 'session-2', chunkSize: UPLOAD_CHUNK_BYTES, chunkCount: 21, receivedIndexes: [] }
        }
      };
    }
    if (call.url.includes('/chunks/')) {
      return { data: { success: true, data: { sessionId: 'session-2', chunkSize: UPLOAD_CHUNK_BYTES, chunkCount: 21, receivedIndexes: [0] } } };
    }
    if (call.url.endsWith('/complete')) {
      return { status: 409, error: '同一位置已有同名文档' };
    }
    if (call.method === 'DELETE') return { data: { success: true } };
    throw new Error(`未预期的请求 ${call.method} ${call.url}`);
  });

  await assert.rejects(
    () => uploadFile(api as any, { projectId: 'project-1' }, { file: sizedFile(size, 'dup.bin') }),
    (error: any) => error.response.status === 409 && error.response.data.error === '同一位置已有同名文档'
  );
});

test('openLocalUpload 能按路径读文件，缺失路径报文件不存在', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-mcp-upload-'));
  const filePath = path.join(root, 'hello.txt');
  fs.writeFileSync(filePath, 'abc');
  const file = await openLocalUpload({ projectId: 'project-1', filePath });
  try {
    assert.equal(file.fileName, 'hello.txt');
    assert.equal(file.size, 3);
    assert.equal((await file.read(0, 3)).toString(), 'abc');
  } finally {
    await file.close?.();
  }
  await assert.rejects(() => openLocalUpload({ projectId: 'project-1', filePath: path.join(root, 'missing.txt') }), /文件不存在/);
});


test('list_folders 调用 GET /api/projects/:projectId/folders', async () => {
  const { api, calls } = mockApi(async (call) => {
    assert.equal(call.method, 'GET');
    assert.equal(call.url, '/api/projects/project-1/folders');
    return { data: { success: true, data: [{ id: 'f1', name: '资料' }] } };
  });
  const result = await listFolders(api as any, { projectId: 'project-1' });
  assert.deepEqual(result, { success: true, data: [{ id: 'f1', name: '资料', path: '资料' }] });
  assert.equal(calls.length, 1);
});

test('move_folder 调用 PATCH /api/projects/:projectId/folders/:folderId', async () => {
  const folder = { id: 'folder-1', name: '资料', parentType: 'global', parentId: null };
  const { api, calls } = mockApi(async (call) => {
    assert.equal(call.method, 'PATCH');
    assert.equal(call.url, '/api/projects/project-1/folders/folder-1');
    return { data: { success: true, data: folder } };
  });
  const result = await moveFolder(api as any, {
    projectId: 'project-1',
    folderId: 'folder-1',
    parentType: 'global'
  });
  assert.deepEqual(result, { success: true, data: folder });
  assert.deepEqual(calls[0].body, { parentType: 'global' });
});


test('upload_file 工具说明标明 .md → text/markdown 归属本工具', () => {
  assert.match(uploadFileTool.description, /text\/markdown/);
  assert.match(uploadFileTool.description, /octet-stream|MIME/);
  assert.match(String(uploadFileTool.inputProperties.mimeType.description), /text\/markdown/);
});

test('upload_file 对 .md 自动带 text/markdown', async () => {
  const { api, calls } = mockApi(async (call) => {
    assert.equal(call.method, 'POST');
    assert.equal(call.url, '/api/documents/upload');
    const body = call.body as FormData;
    assert.equal(body.get('mimeType'), 'text/markdown');
    assert.equal(body.get('replaceDocumentId'), 'old-md');
    return { data: { success: true, data: { id: 'doc-1', mimeType: 'text/markdown' } } };
  });
  await uploadFile(
    api as any,
    { projectId: 'project-1', fileName: '说明.md', replaceDocumentId: 'old-md' },
    { file: memoryFile(Buffer.from('# hi\n'), '说明.md') }
  );
  assert.equal(calls.length, 1);
});

test('repair_document_mimes 调用 POST /api/documents/repair-mimes', async () => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const api = {
    post: async (url: string, body?: unknown) => {
      calls.push({ method: 'POST', url, body });
      return { data: { success: true, data: { repaired: 1, documents: [{ id: 'd1', mimeType: 'text/markdown' }] } } };
    }
  } as any;
  const result = await repairDocumentMimes(api, { projectId: 'project-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/documents/repair-mimes');
  assert.deepEqual(calls[0].body, { projectId: 'project-1' });
  assert.equal(result.data.repaired, 1);
  assert.equal(repairDocumentMimesTool.name, 'repair_document_mimes');
  assert.match(repairDocumentMimesTool.description, /text\/markdown|octet-stream/);
});

