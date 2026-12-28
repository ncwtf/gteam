import assert from 'node:assert/strict';
import test from 'node:test';
import {
  loadMcpAgentChoices,
  normalizeMcpAgentChoice,
  saveMcpAgentChoice,
  MCP_AGENT_CHOICE_STORAGE_KEY,
} from '../src/lib/mcpAgentChoice.ts';

function memoryStorage(initial?: Record<string, string>) {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    data,
  };
}

test('normalizeMcpAgentChoice 丢掉空值，并认下划线字段', () => {
  assert.equal(normalizeMcpAgentChoice(null), null);
  assert.equal(normalizeMcpAgentChoice({}), null);
  assert.deepEqual(normalizeMcpAgentChoice({ agent_id: ' a1 ', agent_name: ' 助手 ' }), {
    agentId: 'a1',
    agentName: '助手',
  });
});

test('saveMcpAgentChoice 只写 agentId/agentName，清除时删掉该项', () => {
  const storage = memoryStorage();
  saveMcpAgentChoice('c1', { agentId: 'a1', agentName: 'Cursor' }, storage);
  const loaded = loadMcpAgentChoices(storage);
  assert.deepEqual(loaded.c1, { agentId: 'a1', agentName: 'Cursor' });
  const raw = JSON.parse(storage.getItem(MCP_AGENT_CHOICE_STORAGE_KEY) || '{}');
  assert.deepEqual(Object.keys(raw.c1).sort(), ['agentId', 'agentName']);
  assert.equal(JSON.stringify(raw).includes('token'), false);

  saveMcpAgentChoice('c1', null, storage);
  assert.deepEqual(loadMcpAgentChoices(storage), {});
});

test('损坏的存储内容按空选择处理', () => {
  const storage = memoryStorage({ [MCP_AGENT_CHOICE_STORAGE_KEY]: '{not json' });
  assert.deepEqual(loadMcpAgentChoices(storage), {});
});
