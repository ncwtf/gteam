import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';
import type { Project, TeamConnection } from '@gteam/shared';
import {
  migrateErrorMessage,
  migrationTargets,
  projectsForSpace,
  sameServer
} from '../src/lib/projectMigration.ts';

function connection(partial: Partial<TeamConnection> & Pick<TeamConnection, 'id' | 'serverUrl' | 'teamName'>): TeamConnection {
  return {
    token: 'token',
    userId: 'u',
    userName: 'n',
    isActive: false,
    joinedAt: new Date(),
    ...partial
  };
}

test('同一服务器上的其他已添加空间可以作为迁移目标', () => {
  const current = connection({ id: 'a', serverUrl: 'http://qkk.local:3000/', teamName: 'A', teamId: 'team-a' });
  const targets = migrationTargets([
    current,
    connection({ id: 'b', serverUrl: 'http://qkk.local:3000', teamName: 'B', teamId: 'team-b' }),
    connection({ id: 'c', serverUrl: 'http://other:3000', teamName: 'C', teamId: 'team-c' }),
    connection({ id: 'd', serverUrl: 'http://qkk.local:3000', teamName: 'A 副本', teamId: 'team-a' })
  ], current, 'team-a');
  assert.deepEqual(targets.map((item) => item.teamId), ['team-b']);
  assert.equal(sameServer('HTTP://QKK.LOCAL:3000/', 'http://qkk.local:3000'), true);
});

test('有空间 ID 时项目列表只保留该空间的项目组', () => {
  const projects = [
    { id: '1', teamId: 'team-a', name: '甲' },
    { id: '2', teamId: 'team-b', name: '乙' },
    { id: '3', teamId: '', name: '未知' }
  ] as Project[];
  assert.deepEqual(projectsForSpace(projects, 'team-a').map((item) => item.id), ['1', '3']);
  assert.deepEqual(projectsForSpace(projects, null).map((item) => item.id), ['1', '2', '3']);
});

test('迁移失败时保留服务端给出的中文原因', () => {
  const err = new axios.AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 409,
    data: { success: false, error: '目标空间已有同名项目组' },
    statusText: 'Conflict',
    headers: {},
    config: {} as any
  });
  assert.equal(migrateErrorMessage(err), '目标空间已有同名项目组');
});
