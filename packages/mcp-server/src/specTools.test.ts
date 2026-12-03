import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  PUBLISH_FIELDS_REQUIRED,
  TOKEN_EXPIRED,
  applyRepoBootstrapIfGranted,
  assertPublishFields,
  bootstrapRepoRules,
  buildHandoffBody,
  draftSummary,
  ensureRepoRules,
  injectRulesIntoRepo,
  inspectRepoBootstrap,
  listPendingBootstraps,
  requestRepoBootstrap,
  restErrorMessage,
  setBootstrapConsent
} from './specTools.ts';

function initRepo(root: string) {
  execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'dev'], { cwd: root, stdio: 'ignore' });
}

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

test('首次写入创建 AGENTS.md 软链接、规则副本和 gitignore 排除', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-link-'));
  initRepo(root);
  const template = '<!-- gteam-rules -->\n规则\n<!-- /gteam-rules -->\n';
  const first = bootstrapRepoRules(root, template);
  assert.equal(first.includes(path.join('.gteam', 'AGENTS.md')), true);
  assert.equal(first.includes('CLAUDE.md'), true);
  assert.equal(first.includes('.cursorrules'), true);
  assert.equal(first.includes('.gitignore'), true);
  const agents = path.join(root, 'AGENTS.md');
  assert.equal(fs.lstatSync(agents).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(agents), path.join('.gteam', 'AGENTS.md'));
  assert.match(fs.readFileSync(path.join(root, '.gteam', 'AGENTS.md'), 'utf8'), /gteam-rules/);
  assert.match(fs.readFileSync(agents, 'utf8'), /gteam-rules/);
  const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  assert.match(ignore, /gteam-ignore/);
  assert.match(ignore, /\.gteam\//);
  assert.match(ignore, /\/AGENTS\.md/);
  const second = bootstrapRepoRules(root, template);
  assert.deepEqual(second, []);
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('<!-- gteam-ignore -->').length, 2);
});

test('已有普通 AGENTS.md 时不改成软链接，只追加规则', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-keep-'));
  initRepo(root);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# 已有说明\n');
  const template = '<!-- gteam-rules -->\n规则\n<!-- /gteam-rules -->\n';
  bootstrapRepoRules(root, template);
  assert.equal(fs.lstatSync(path.join(root, 'AGENTS.md')).isSymbolicLink(), false);
  const text = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.match(text, /^# 已有说明\n/);
  assert.match(text, /gteam-rules/);
  const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  assert.match(ignore, /\.gteam\//);
  assert.equal(/\/AGENTS\.md/.test(ignore), false);
});

test('injectRulesIntoRepo 在同意后写到 Git 仓库根而不是调用时的子目录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-cwd-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-cfg-cwd-'));
  initRepo(root);
  const nested = path.join(root, 'apps', 'server');
  fs.mkdirSync(nested, { recursive: true });
  setBootstrapConsent(root, 'granted', configDir);
  const written = injectRulesIntoRepo(nested, configDir);
  assert.equal(written.includes(path.join('.gteam', 'AGENTS.md')), true);
  assert.equal(fs.existsSync(path.join(root, '.gteam', 'AGENTS.md')), true);
  assert.equal(fs.existsSync(path.join(nested, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(nested, '.gteam')), false);
});

test('不是 Git 仓库时不写入规则文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-nongit-'));
  const written = injectRulesIntoRepo(root);
  assert.deepEqual(written, []);
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(root, '.gteam')), false);
});

test('检查需要写入时不会改仓库，未同意或拒绝都不写', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-consent-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-cfg-consent-'));
  initRepo(root);
  fs.writeFileSync(path.join(root, 'README.md'), 'keep\n');
  const before = new Set(fs.readdirSync(root));
  const inspection = inspectRepoBootstrap(root, undefined, configDir);
  assert.equal(inspection.needed, true);
  assert.equal(inspection.root, root);
  assert.ok(inspection.changes.some((item) => item.path === 'AGENTS.md'));
  assert.ok(inspection.changes.some((item) => item.path === '.gitignore'));
  assert.deepEqual(new Set(fs.readdirSync(root)), before);
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(root, '.gteam')), false);

  const pending = requestRepoBootstrap(root, configDir);
  assert.deepEqual(pending.written, []);
  assert.equal(pending.inspection.consent, 'pending');
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(root, '.gteam')), false);
  assert.equal(listPendingBootstraps(configDir).some((item) => item.root === root), true);

  const again = injectRulesIntoRepo(root, configDir);
  assert.deepEqual(again, []);
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);

  setBootstrapConsent(root, 'denied', configDir);
  const denied = requestRepoBootstrap(root, configDir);
  assert.deepEqual(denied.written, []);
  assert.equal(denied.inspection.consent, 'denied');
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(root, '.gitignore')), false);
  assert.equal(fs.existsSync(path.join(root, '.gteam')), false);
  assert.deepEqual(new Set(fs.readdirSync(root)), before);
});

test('明确同意后才写入软链接和 gitignore', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-grant-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-cfg-grant-'));
  initRepo(root);
  const pending = requestRepoBootstrap(root, configDir);
  assert.deepEqual(pending.written, []);
  setBootstrapConsent(root, 'granted', configDir);
  const applied = applyRepoBootstrapIfGranted(root, configDir);
  assert.equal(applied.written.includes(path.join('.gteam', 'AGENTS.md')), true);
  assert.equal(fs.lstatSync(path.join(root, 'AGENTS.md')).isSymbolicLink(), true);
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /\.gteam\//);
});
