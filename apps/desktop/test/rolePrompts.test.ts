import assert from 'node:assert/strict';
import test from 'node:test';
import { MemberRole } from '@gteam/shared';
import { buildRoleInitialPrompt, extractRolePromptText, fetchRoleInitialPrompt, ROLE_PROMPT_ROLES } from '../src/lib/rolePrompts.ts';

test('每个默认角色都能生成可复制的初始提示词', () => {
  assert.ok(ROLE_PROMPT_ROLES.includes(MemberRole.Frontend));
  const text = buildRoleInitialPrompt(MemberRole.Frontend, { teamName: '编程小队', projectName: '桌面端' });
  assert.match(text, /前端/);
  assert.match(text, /团队「编程小队」/);
  assert.match(text, /项目组「桌面端」/);
  assert.match(text, /MCP/);
  assert.match(text, /创建文档/);
  assert.match(text, /创建目录/);
  assert.match(text, /上传/);
  assert.match(text, /AGENTS\.md/);
  assert.match(text, /\.gitignore/);
  assert.match(text, /软链接/);
});

test('没有团队或项目组时仍给出通用约定', () => {
  const text = buildRoleInitialPrompt('产品');
  assert.match(text, /产品/);
  assert.match(text, /gteam 项目组/);
  assert.doesNotMatch(text, /团队「/);
});

test('能从服务端几种常见返回结构里取出提示词', () => {
  assert.equal(extractRolePromptText({ success: true, data: { prompt: '服务端提示' } }), '服务端提示');
  assert.equal(extractRolePromptText({ success: true, data: '直接文本' }), '直接文本');
  assert.equal(extractRolePromptText({ success: false, data: { prompt: 'x' } }), null);
});

test('角色提示词接口不可用时回退到本地模板', async () => {
  const missing = await fetchRoleInitialPrompt(async () => { throw new Error('404'); }, 'p1', '前端');
  assert.equal(missing.source, 'local');
  assert.match(missing.text, /前端/);
  const ok = await fetchRoleInitialPrompt(async () => ({ data: { success: true, data: { text: '定制提示' } } }), 'p1', '前端');
  assert.equal(ok.source, 'server');
  assert.equal(ok.text, '定制提示');
});
