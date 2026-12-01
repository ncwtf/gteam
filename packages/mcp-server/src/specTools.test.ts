import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PUBLISH_FIELDS_REQUIRED,
  TOKEN_EXPIRED,
  assertPublishFields,
  buildHandoffBody,
  draftSummary,
  ensureRepoRules,
  readTemplate,
  restErrorMessage,
  templatePaths
} from './specTools.ts';

test('401 使用规定的令牌失效文案', () => {
  assert.equal(restErrorMessage({ response: { status: 401, data: { error: '令牌无效' } } }), TOKEN_EXPIRED);
  assert.equal(restErrorMessage({ response: { status: 400, data: { error: PUBLISH_FIELDS_REQUIRED } } }), PUBLISH_FIELDS_REQUIRED);
});

test('两项都要有实际内容', () => {
  assert.throws(() => assertPublishFields('无', 'TODO'), /需要填写/);
  assert.throws(() => assertPublishFields('看过主路径', '待填写'), /需要填写/);
  assert.throws(() => assertPublishFields('', ''), /需要填写/);
  assert.doesNotThrow(() => assertPublishFields('没有跑端到端', '请确认接口字段'));
});

test('草稿只带路径和摘要，正文用交接模板', () => {
  const template = [
    '# 交接',
    '',
    '## 做了什么',
    '',
    '由 git diff 和会话摘要生成。',
    '',
    '## 对下游的影响',
    '',
    '由改动文件推断。推断不了就留空，发布前由人看过。',
    ''
  ].join('\n');
  const body = buildHandoffBody(template, '改了登录', ['apps/server/src/routes/auth.ts']);
  assert.match(body, /改了登录/);
  assert.match(body, /apps\/server\/src\/routes\/auth\.ts/);
  assert.equal(body.includes('export const token'), false);
  assert.equal(draftSummary('改了登录', ['apps/server/src/routes/auth.ts']), '改了登录\napps/server/src/routes/auth.ts');
});

test('模板文件缺失时仍使用仓库里的交接和规则正文', () => {
  const agentsPath = templatePaths('AGENTS.md', import.meta.url)[0];
  const handoffPath = templatePaths('handoff.md', import.meta.url)[0];
  const agents = fs.readFileSync(agentsPath, 'utf8');
  const handoff = fs.readFileSync(handoffPath, 'utf8');
  assert.equal(readTemplate('AGENTS.md'), agents);
  assert.equal(readTemplate('handoff.md'), handoff);
  assert.deepEqual(templatePaths('AGENTS.md', undefined), []);
  assert.deepEqual(templatePaths('handoff.md', '::bad'), []);
  assert.equal(readTemplate('AGENTS.md', []), agents);
  assert.equal(readTemplate('handoff.md', []), handoff);
  assert.match(readTemplate('AGENTS.md', []), /<!-- gteam-rules -->/);
  assert.match(readTemplate('AGENTS.md', []), /<!-- \/gteam-rules -->/);
  const custom = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-template-')), 'handoff.md');
  fs.writeFileSync(custom, '自定义模板\n');
  assert.equal(readTemplate('handoff.md', [custom, '/missing']), '自定义模板\n');
  assert.throws(() => readTemplate('missing.md', []), /找不到模板/);
});

test('规则标记只追加一次，不覆盖原文', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-'));
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# 已有说明\n');
  const template = '<!-- gteam-rules -->\n规则\n<!-- /gteam-rules -->\n';
  const first = ensureRepoRules(root, template);
  assert.deepEqual(first.sort(), ['.cursorrules', 'AGENTS.md', 'CLAUDE.md']);
  assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /^# 已有说明\n/);
  assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /gteam-rules/);
  const second = ensureRepoRules(root, template);
  assert.deepEqual(second, []);
  const text = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.equal(text.split('<!-- gteam-rules -->').length, 2);
});
