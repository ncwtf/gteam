import test from 'node:test';
import assert from 'node:assert/strict';
import { WORK_ROLES } from '../src/lib/memberRole.ts';
import { MemberRole } from '@gteam/shared';

test('工作角色列表覆盖产品到其他', () => {
  assert.ok(WORK_ROLES.includes(MemberRole.Product));
  assert.ok(WORK_ROLES.includes(MemberRole.Frontend));
  assert.ok(WORK_ROLES.includes(MemberRole.Other));
});
