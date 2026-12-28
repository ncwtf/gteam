import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatSyncRunErrors, walkLocal, type RuntimeFs } from '../src/lib/localSyncRuntime.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

function memoryFs(files: Record<string, 'dir' | Uint8Array>, failing: Record<string, Error> = {}): RuntimeFs {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return {
    async exists(p) {
      return norm(p) in files;
    },
    async mkdir() {},
    async readDir(p) {
      const key = norm(p);
      if (failing[key]) throw failing[key];
      if (!(key in files) || files[key] !== 'dir') throw new Error(`not allowed on the configured scope: ${p}`);
      const prefix = key + '/';
      const names = new Map<string, boolean>();
      for (const entry of Object.keys(files)) {
        if (!entry.startsWith(prefix)) continue;
        const rest = entry.slice(prefix.length);
        const name = rest.split('/')[0];
        if (!name) continue;
        const child = prefix + name;
        names.set(name, files[child] === 'dir');
      }
      return [...names.entries()].map(([name, isDirectory]) => ({ name, isDirectory }));
    },
    async readFile(p) {
      const key = norm(p);
      if (failing[key]) throw failing[key];
      const value = files[key];
      if (!(value instanceof Uint8Array)) throw new Error(`path not allowed on the configured scope: ${p}`);
      return value;
    },
    async writeFile() {},
    async remove() {}
  };
}

test('walkLocal 能列出子目录里的文件', async () => {
  const root = '/tmp/sync';
  const fs = memoryFs({
    [root]: 'dir',
    [`${root}/桌面端`]: 'dir',
    [`${root}/桌面端/说明.md`]: new TextEncoder().encode('hello')
  });
  const nodes = await walkLocal(fs, root, '桌面端');
  assert.equal(nodes.some((node) => node.kind === 'file' && node.name === '说明.md'), true);
});

test('walkLocal 读目录失败时抛错，不当成空目录', async () => {
  const root = '/tmp/sync';
  const fs = memoryFs(
    { [root]: 'dir', [`${root}/桌面端`]: 'dir' },
    { [`${root}/桌面端`]: new Error('path not allowed on the configured scope') },
  );
  await assert.rejects(
    () => walkLocal(fs, root, '桌面端'),
    /没有权限读取/,
  );
});

test('walkLocal 读子目录失败也不会假装该目录是空的', async () => {
  const root = '/tmp/sync';
  const fs = memoryFs(
    {
      [root]: 'dir',
      [`${root}/桌面端`]: 'dir',
      [`${root}/桌面端/全局文档`]: 'dir',
      [`${root}/桌面端/全局文档/截图`]: 'dir',
      [`${root}/桌面端/全局文档/截图/a.png`]: new Uint8Array([1, 2, 3])
    },
    { [`${root}/桌面端/全局文档/截图`]: new Error('forbidden') },
  );
  await assert.rejects(
    () => walkLocal(fs, root, '桌面端'),
    /没有权限读取/,
  );
});

test('walkLocal 读文件失败时抛错', async () => {
  const root = '/tmp/sync';
  const fs = memoryFs(
    {
      [root]: 'dir',
      [`${root}/桌面端`]: 'dir',
      [`${root}/桌面端/说明.md`]: new TextEncoder().encode('hello')
    },
    { [`${root}/桌面端/说明.md`]: new Error('os error 5') },
  );
  await assert.rejects(
    () => walkLocal(fs, root, '桌面端'),
    /没有权限读取/,
  );
});

test('formatSyncRunErrors 把同步错误展示出来，没有错误时为 null', () => {
  assert.equal(formatSyncRunErrors([]), null);
  assert.equal(formatSyncRunErrors(['', '  ']), null);
  assert.equal(
    formatSyncRunErrors(['桌面端/说明.md: 上传失败', '没有权限读取「D\\\\DATA\\\\gteam」']),
    '同步失败：桌面端/说明.md: 上传失败；没有权限读取「D\\\\DATA\\\\gteam」',
  );
});

test('FileManagerApp 会展示 startProjectSync 的 result.errors', () => {
  const src = readFileSync(path.join(here, '../src/components/FileManagerApp.tsx'), 'utf8');
  assert.match(src, /formatSyncRunErrors\(result\.errors\)/);
  assert.match(src, /if \(syncError\) setError\(syncError\)/);
});
