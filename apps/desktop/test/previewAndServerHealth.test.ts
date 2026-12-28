import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePreviewWindowIssue } from '../src/lib/previewWindowState';
import {
  linkContextFromDoc,
  linkContextFromVersionedDoc
} from '../src/lib/markdownLinkResolve';
import { previewSiblingsFromFolderItems } from '../src/lib/previewNav';
import {
  isServerVersionLagging,
  parseServerHealthPayload,
  serverCompatibilityNotice
} from '../src/lib/serverHealth';
import {
  SHORTCUTS_ENABLED_KEY,
  isInAppShortcutsEnabled,
  setInAppShortcutsEnabled
} from '../src/lib/shortcuts';
import { buildAIPromptForFile, extractPlainTextForFile } from '../src/components/file-manager/copyDocumentHelpers';
import { canCreateTaskList, isTaskListDocument } from '../src/lib/taskListDocument';
import { shouldAutoOpenRoleOnboarding } from '../src/lib/memberRole';

test('独立预览窗缺失参数/连接/令牌时给出明确中文提示与重试能力', () => {
  const noPayload = resolvePreviewWindowIssue({
    payload: null,
    hydrated: true,
    hasConnection: false,
    hasToken: false,
    tokenMissing: false
  });
  assert.equal(noPayload?.kind, 'missing-payload');
  assert.equal(noPayload?.canRetry, false);

  const noConnId = resolvePreviewWindowIssue({
    payload: { title: 'a.md', kind: 'markdown', documentId: 'd1' },
    hydrated: true,
    hasConnection: false,
    hasToken: false,
    tokenMissing: false
  });
  assert.equal(noConnId?.kind, 'missing-connection');

  const missingToken = resolvePreviewWindowIssue({
    payload: { title: 'a.md', kind: 'markdown', documentId: 'd1', connectionId: 'c1' },
    hydrated: true,
    hasConnection: true,
    hasToken: false,
    tokenMissing: true
  });
  assert.equal(missingToken?.kind, 'missing-token');
  assert.equal(missingToken?.canRetry, true);

  const missingDocBody = resolvePreviewWindowIssue({
    payload: { title: '空目标', kind: 'markdown' },
    hydrated: true,
    hasConnection: true,
    hasToken: true,
    tokenMissing: false
  });
  assert.equal(missingDocBody?.kind, 'missing-document');

  const ok = resolvePreviewWindowIssue({
    payload: { title: '正文', kind: 'markdown', text: '# hello' },
    hydrated: true,
    hasConnection: true,
    hasToken: true,
    tokenMissing: false
  });
  assert.equal(ok, null);
});

test('草稿与完成态文档新窗口预览补齐 linkContext（全局/需求/阶段）', () => {
  assert.deepEqual(
    linkContextFromVersionedDoc({ projectId: 'p1', requirementId: null, stage: null }),
    { projectId: 'p1', location: { type: 'global', projectId: 'p1' } }
  );
  assert.deepEqual(
    linkContextFromVersionedDoc({ projectId: 'p1', requirementId: 'r1', stage: null }),
    { projectId: 'p1', location: { type: 'requirement', projectId: 'p1', requirementId: 'r1' } }
  );
  assert.deepEqual(
    linkContextFromVersionedDoc({ projectId: 'p1', requirementId: 'r1', stage: '设计' }),
    { projectId: 'p1', location: { type: 'stage', projectId: 'p1', requirementId: 'r1', stageName: '设计' } }
  );
  assert.deepEqual(
    linkContextFromDoc({ projectId: 'p1', requirementId: 'r2', stage: '开发' }),
    { projectId: 'p1', location: { type: 'stage', projectId: 'p1', requirementId: 'r2', stageName: '开发' } }
  );

  const siblings = previewSiblingsFromFolderItems(
    [
      {
        id: 'draft-1',
        itemType: 'draft',
        name: '方案.md',
        data: { id: 'v1', title: '方案.md', projectId: 'p1', requirementId: 'r1', stage: '设计', draft: { body: '# 草稿' } }
      },
      {
        id: 'doc-2',
        itemType: 'completed',
        name: '规范.md',
        data: { id: 'v2', title: '规范.md', projectId: 'p1', requirementId: null, stage: null, version: { body: '# 完成' } }
      }
    ],
    'conn-1'
  );
  assert.equal(siblings.length, 2);
  assert.deepEqual(siblings[0].linkContext, {
    projectId: 'p1',
    location: { type: 'stage', projectId: 'p1', requirementId: 'r1', stageName: '设计' }
  });
  assert.deepEqual(siblings[1].linkContext, {
    projectId: 'p1',
    location: { type: 'global', projectId: 'p1' }
  });
});

test('服务端 /health 版本与能力探测：完全兼容老服务端，并对缺能力或落后版本给出温和提示', () => {
  // 老服务端仅返回 { status: 'ok' } -> 不报错、不提示
  const legacy = parseServerHealthPayload({ status: 'ok', timestamp: '2026-12-21T00:00:00Z' }, 1000);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.version, null);
  assert.equal(legacy.capabilities, null);
  assert.equal(serverCompatibilityNotice(legacy, '0.3.4'), null);

  // 新服务端缺失 progress 能力 -> 温和告警
  const noProgress = parseServerHealthPayload({
    status: 'ok',
    version: '0.3.0',
    db: { ok: true },
    capabilities: { progress: false, shares: true }
  });
  const capNotice = serverCompatibilityNotice(noProgress, '0.3.4');
  assert.equal(capNotice?.level, 'warn');
  assert.match(capNotice?.message || '', /进度同步/);

  // 服务端数据库异常 -> 告警
  const dbDown = parseServerHealthPayload({ status: 'ok', db: false });
  assert.equal(serverCompatibilityNotice(dbDown, '0.3.4')?.level, 'warn');

  // 服务端版本明显落后 -> info 提示
  assert.equal(isServerVersionLagging('0.1.0', '0.3.4'), true);
  assert.equal(isServerVersionLagging('0.3.2', '0.3.4'), false);
  const lagNotice = serverCompatibilityNotice(
    parseServerHealthPayload({ status: 'ok', version: '0.1.0', capabilities: { progress: true } }),
    '0.3.4'
  );
  assert.equal(lagNotice?.level, 'info');
  assert.match(lagNotice?.message || '', /0\.1\.0/);
});

test('应用内快捷键开关持久化', () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); }
  };
  assert.equal(isInAppShortcutsEnabled(storage), true);
  setInAppShortcutsEnabled(false, storage);
  assert.equal(map.get(SHORTCUTS_ENABLED_KEY), 'false');
  assert.equal(isInAppShortcutsEnabled(storage), false);
  setInAppShortcutsEnabled(true, storage);
  assert.equal(isInAppShortcutsEnabled(storage), true);
});

test('高频模块核心逻辑：复制 AI 提示词、任务清单判定、角色引导自动弹窗', () => {
  const draftItem = {
    id: 'draft-1',
    name: '设计.md',
    kind: '草稿',
    modified: '刚刚',
    author: 'Hunter',
    itemType: 'draft' as const,
    data: { title: '设计.md', role: '后端', stage: '设计', draft: { version: 2, summary: '初稿', body: '# 内容' } }
  };
  const prompt = buildAIPromptForFile({ type: 'global', projectId: 'p1', projectName: 'GTeam' }, draftItem);
  assert.ok(prompt.includes('GTeam / 全局文档 / 设计.md'));
  assert.match(prompt, /草稿（未发布）/);
  assert.equal(extractPlainTextForFile(draftItem), '# 内容');

  assert.equal(canCreateTaskList({ type: 'global' }), true);
  assert.equal(canCreateTaskList({ type: 'messages' }), false);
  assert.equal(isTaskListDocument({ metadata: { taskList: true } }), true);
  assert.equal(isTaskListDocument({ metadata: {} }), false);

  assert.equal(shouldAutoOpenRoleOnboarding(false, null), true);
  assert.equal(shouldAutoOpenRoleOnboarding(false, '前端'), false);
  assert.equal(shouldAutoOpenRoleOnboarding(true, null), false);
});
