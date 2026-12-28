import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultParentForRole, resolveRoleFolder, wantsDefaultPlacement } from './roleFolder.ts';

function mockApi(opts: { role: string | null; folders?: any[]; teamId?: string }) {
  const calls: { method: string; url: string; body?: any }[] = [];
  const folders = [...(opts.folders ?? [])];
  const api: any = {
    async get(url: string) {
      calls.push({ method: 'GET', url });
      if (url.startsWith('/api/projects/p1/folders')) return { data: { success: true, data: folders } };
      if (url === '/api/projects/p1') return { data: { success: true, data: { id: 'p1', teamId: opts.teamId ?? 't1' } } };
      if (url.startsWith('/api/auth/member-role')) return { data: { success: true, data: { role: opts.role } } };
      throw new Error('unexpected ' + url);
    },
    async post(url: string, body: any) {
      calls.push({ method: 'POST', url, body });
      const folder = { id: 'new-folder', name: body.name, parentType: 'project', parentId: null };
      folders.push(folder);
      return { data: { success: true, data: folder } };
    }
  };
  return { api, calls };
}

test('没指定位置时才套用角色目录', () => {
  assert.equal(wantsDefaultPlacement({}), true);
  assert.equal(wantsDefaultPlacement({ parentType: 'project' }), false);
  assert.equal(wantsDefaultPlacement({ parentId: 'f1' }), false);
  assert.equal(wantsDefaultPlacement({ stage: '设计' }), false);
});

test('角色目录不存在时自动在项目组根目录创建，并按团队查角色', async () => {
  const { api, calls } = mockApi({ role: '前端' });
  const placement = await resolveRoleFolder(api, 'p1');
  assert.deepEqual(placement, { applied: true, role: '前端', folderId: 'new-folder', folderName: '前端', created: true });
  assert.ok(calls.some((c) => c.url === '/api/auth/member-role?teamId=t1'));
  const post = calls.find((c) => c.method === 'POST');
  assert.deepEqual(post?.body, { name: '前端', parentType: 'project' });
});

test('已有同名角色目录时复用，不重复创建', async () => {
  const { api, calls } = mockApi({ role: '后端', folders: [{ id: 'f-be', name: '后端', parentType: 'project', parentId: null }] });
  const { parent, placement } = await defaultParentForRole(api, { projectId: 'p1' });
  assert.deepEqual(parent, { parentType: 'folder', parentId: 'f-be' });
  assert.equal((placement as any).created, false);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
});

test('占位角色、显式位置、useRoleFolder=false 都不改位置', async () => {
  for (const role of ['其他', '管理员', null]) {
    const { api } = mockApi({ role });
    const { parent, placement } = await defaultParentForRole(api, { projectId: 'p1' });
    assert.deepEqual(parent, {});
    assert.equal(placement?.applied, false);
  }
  const { api, calls } = mockApi({ role: '前端' });
  assert.deepEqual((await defaultParentForRole(api, { projectId: 'p1', parentType: 'project' })).parent, {});
  assert.deepEqual((await defaultParentForRole(api, { projectId: 'p1', useRoleFolder: false })).parent, {});
  assert.equal(calls.length, 0);
});

test('要建的文件夹就是角色目录本身时放根目录', async () => {
  const { api } = mockApi({ role: '前端' });
  const { parent } = await defaultParentForRole(api, { projectId: 'p1' }, { folderName: '前端' });
  assert.deepEqual(parent, {});
});
