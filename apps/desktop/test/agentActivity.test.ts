import test from 'node:test';
import assert from 'node:assert/strict';
import { activityStatusLabel, normalizeAgentActivity } from '../src/lib/agentActivity.ts';

test('normalizeAgentActivity 映射常见字段', () => {
  const item = normalizeAgentActivity({
    session_id: 's1',
    agent_id: 'a1',
    agent_name: '助手',
    status: 'Waiting',
    current_tool: 'read_file',
    message: '等确认',
    project_id: 'p1',
    updated_at: '2026-12-07T01:00:00Z'
  });
  assert.deepEqual(item, {
    id: 's1',
    agentId: 'a1',
    agentName: '助手',
    status: 'waiting',
    summary: 'read_file',
    detail: '等确认',
    projectId: 'p1',
    projectName: null,
    updatedAt: '2026-12-07T01:00:00Z'
  });
});

test('normalizeAgentActivity 缺 id/agent 时返回 null', () => {
  assert.equal(normalizeAgentActivity({ summary: 'x' }), null);
});

test('activityStatusLabel 中文', () => {
  assert.equal(activityStatusLabel('running'), '进行中');
  assert.equal(activityStatusLabel('idle'), '空闲');
  assert.equal(activityStatusLabel('custom'), 'custom');
});
