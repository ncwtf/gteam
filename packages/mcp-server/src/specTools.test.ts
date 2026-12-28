import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  CREATE_DRAFT_REQUIREMENT_PAIR,
  PUBLISH_FIELDS_REQUIRED,
  TOKEN_EXPIRED,
  applyRepoBootstrap,
  assertPublishFields,
  bootstrapRepoRules,
  buildCreateDraftApiPayload,
  buildHandoffBody,
  draftSummary,
  ensureRepoRules,
  injectRulesIntoRepo,
  inspectRepoBootstrap,
  previewRepoBootstrap,
  restErrorMessage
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

test('applyRepoBootstrap 写到 Git 仓库根而不是调用时的子目录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-cwd-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-cfg-cwd-'));
  initRepo(root);
  const nested = path.join(root, 'apps', 'server');
  fs.mkdirSync(nested, { recursive: true });
  const written = applyRepoBootstrap(nested, configDir).written;
  assert.equal(written.includes(path.join('.gteam', 'AGENTS.md')), true);
  assert.equal(fs.existsSync(path.join(root, '.gteam', 'AGENTS.md')), true);
  assert.equal(fs.existsSync(path.join(nested, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(nested, '.gteam')), false);
});

test('不是 Git 仓库时不写入规则文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-nongit-'));
  const written = applyRepoBootstrap(root).written;
  assert.deepEqual(written, []);
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(root, '.gteam')), false);
});

test('previewRepoBootstrap 只预览不写盘，也不写 pending', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-preview-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-cfg-preview-'));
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

  const preview = previewRepoBootstrap(root, configDir);
  assert.deepEqual(preview.written, []);
  assert.equal(preview.inspection.needed, true);
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(root, '.gteam')), false);
  assert.equal(fs.existsSync(path.join(configDir, 'mcp-bootstrap.json')), false);
  assert.deepEqual(new Set(fs.readdirSync(root)), before);

  // injectRulesIntoRepo 也不再自动写
  assert.deepEqual(injectRulesIntoRepo(root, configDir), []);
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
});

test('applyRepoBootstrap 在确认后写入软链接和 gitignore', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-apply-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-cfg-apply-'));
  initRepo(root);
  const preview = previewRepoBootstrap(root, configDir);
  assert.deepEqual(preview.written, []);
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
  const applied = applyRepoBootstrap(root, configDir);
  assert.equal(applied.written.includes(path.join('.gteam', 'AGENTS.md')), true);
  assert.equal(applied.written.includes('AGENTS.md'), true);
  assert.equal(fs.lstatSync(path.join(root, 'AGENTS.md')).isSymbolicLink(), true);
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /\.gteam\//);
});

test('applyRepoBootstrap 已有普通 AGENTS.md 时追加后 written 仍含根 AGENTS.md', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rules-agents-file-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-cfg-agents-file-'));
  initRepo(root);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# 已有\n');
  const applied = applyRepoBootstrap(root, configDir);
  assert.equal(applied.written.includes('AGENTS.md'), true);
  assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /gteam-rules/);
});

test('create_draft 可同时省略 requirementId 与 stage 写项目组级草稿', () => {
  const payload = buildCreateDraftApiPayload({
    projectId: 'p1',
    title: '无需求底稿',
    summary: '01_标签管理交接',
    body: '# 交接\n'
  });
  assert.deepEqual(payload, {
    projectId: 'p1',
    title: '无需求底稿',
    summary: '01_标签管理交接',
    body: '# 交接\n'
  });
  assert.equal('requirementId' in payload, false);
  assert.equal('stage' in payload, false);
});

test('create_draft 同时提供 requirementId 与 stage 时写入载荷', () => {
  const payload = buildCreateDraftApiPayload({
    projectId: 'p1',
    requirementId: 'r1',
    stage: '产品原型',
    title: '有需求草稿',
    summary: '改了登录',
    body: '# 交接\n'
  });
  assert.equal(payload.requirementId, 'r1');
  assert.equal(payload.stage, '产品原型');
});

test('create_draft 只给 requirementId 或只给 stage 时拒绝', () => {
  assert.throws(
    () => buildCreateDraftApiPayload({
      projectId: 'p1',
      requirementId: 'r1',
      title: 'x',
      summary: 'y',
      body: 'z'
    }),
    new RegExp(CREATE_DRAFT_REQUIREMENT_PAIR)
  );
  assert.throws(
    () => buildCreateDraftApiPayload({
      projectId: 'p1',
      stage: '产品原型',
      title: 'x',
      summary: 'y',
      body: 'z'
    }),
    new RegExp(CREATE_DRAFT_REQUIREMENT_PAIR)
  );
});

test('restErrorMessage 对超时、连接失败和旧服务端 404 给出清晰中文提示', () => {
  assert.match(
    restErrorMessage({ code: 'ECONNABORTED', message: 'timeout of 15000ms exceeded' }),
    /超时.*GTEAM_API_TIMEOUT_MS/
  );
  assert.match(
    restErrorMessage({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' }),
    /超时/
  );
  assert.match(
    restErrorMessage({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:3000' }),
    /无法连接到 GTeam 服务端/
  );
  assert.match(
    restErrorMessage({
      response: { status: 404, data: 'Cannot POST /api/progress' },
      config: { url: '/api/progress' }
    }),
    /404.*\/api\/progress.*升级/
  );
  assert.match(
    restErrorMessage({
      response: { status: 404, data: {} },
      config: { url: '/api/some-new-endpoint' }
    }),
    /服务端接口不存在（404）.*升级/
  );
  // 服务端返回明确业务 404 错误时保留原错误文案
  assert.equal(
    restErrorMessage({
      response: { status: 404, data: { error: '文档不存在' } },
      config: { url: '/api/documents/123' }
    }),
    '文档不存在'
  );
});

test('resolveApiTimeoutMs 支持默认 15s 与 GTEAM_API_TIMEOUT_MS 覆盖', async () => {
  const { DEFAULT_API_TIMEOUT_MS, resolveApiTimeoutMs } = await import('./index.js');
  assert.equal(DEFAULT_API_TIMEOUT_MS, 15000);
  assert.equal(resolveApiTimeoutMs({}), 15000);
  assert.equal(resolveApiTimeoutMs({ GTEAM_API_TIMEOUT_MS: '30000' }), 30000);
  assert.equal(resolveApiTimeoutMs({ GTEAM_API_TIMEOUT_MS: '0' }), 15000);
  assert.equal(resolveApiTimeoutMs({ GTEAM_API_TIMEOUT_MS: 'invalid' }), 15000);
});
