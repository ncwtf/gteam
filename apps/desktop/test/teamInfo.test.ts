import assert from 'node:assert/strict';
import test from 'node:test';
import { teamInfoUpdates } from '../src/lib/teamData.ts';

test('服务端改了团队名后，本地连接用服务端名称（Mi_team → 新名）', () => {
  assert.deepEqual(
    teamInfoUpdates({ teamName: 'Mi_team', teamId: 't1', isAdmin: true }, { id: 't1', name: 'GTeam 开发组', isAdmin: true }),
    { teamName: 'GTeam 开发组' }
  );
  assert.equal(teamInfoUpdates({ teamName: 'A', teamId: 't1', isAdmin: false }, { id: 't1', name: 'A', isAdmin: false }), null);
  assert.deepEqual(teamInfoUpdates({ teamName: 'A', isAdmin: undefined }, { id: 't9', name: 'A', isAdmin: true }), { teamId: 't9', isAdmin: true });
  assert.equal(teamInfoUpdates({ teamName: 'A' }, { name: '  ' }), null);
});
