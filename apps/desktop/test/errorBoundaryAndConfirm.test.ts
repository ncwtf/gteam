import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ErrorBoundary, formatBoundaryError } from '../src/components/ErrorBoundary';
import {
  confirmAction,
  getActiveConfirmRequest,
  resetConfirmDialogState,
  resolveActiveConfirm,
  subscribeConfirmDialog
} from '../src/lib/confirmDialog';
import * as testFeedback from '../src/lib/testFeedback';

const here = path.dirname(fileURLToPath(import.meta.url));

function collectSourceFiles(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      result.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry)) {
      result.push(full);
    }
  }
  return result;
}

test('ErrorBoundary 格式化错误信息与 getDerivedStateFromError 行为', () => {
  assert.equal(formatBoundaryError(new Error('文档解析失败')), '文档解析失败');
  assert.equal(formatBoundaryError('渲染异常'), '渲染异常');
  assert.equal(formatBoundaryError(null), '发生了未预期的渲染错误');
  assert.equal(formatBoundaryError(new Error('x'.repeat(400))).length, 300);

  const err = new Error('boom');
  assert.deepEqual(ErrorBoundary.getDerivedStateFromError(err), { error: err });
});

test('统一应用内确认弹窗状态流：单次确认、取消、队列顺序与重置', async () => {
  resetConfirmDialogState();
  const seen: Array<string | null> = [];
  const unsubscribe = subscribeConfirmDialog((req) => seen.push(req ? req.message : null));

  const p1 = confirmAction({ title: '删除角色', message: '确认删除 A？', confirmText: '删除', danger: true });
  const p2 = confirmAction({ title: '退出团队', message: '确认退出 B？', confirmText: '退出' });

  assert.equal(getActiveConfirmRequest()?.title, '删除角色');
  assert.equal(getActiveConfirmRequest()?.danger, true);
  assert.equal(getActiveConfirmRequest()?.message, '确认删除 A？');

  resolveActiveConfirm(true);
  assert.equal(await p1, true);

  assert.equal(getActiveConfirmRequest()?.title, '退出团队');
  assert.equal(getActiveConfirmRequest()?.message, '确认退出 B？');

  resolveActiveConfirm(false);
  assert.equal(await p2, false);
  assert.equal(getActiveConfirmRequest(), null);

  // resetConfirmDialogState 会把待决弹窗按取消结束
  const p3 = confirmAction('待重置');
  resetConfirmDialogState();
  assert.equal(await p3, false);

  unsubscribe();
  assert.ok(seen.includes('确认删除 A？'));
  assert.ok(seen.includes('确认退出 B？'));
});

test('src 目录下已完全清除原生 window.confirm / confirm() 调用', () => {
  const srcRoot = path.join(here, '../src');
  const files = collectSourceFiles(srcRoot);
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    assert.doesNotMatch(content, /window\.confirm/, `不应残留 window.confirm: ${file}`);
    assert.doesNotMatch(content, /\bconfirm\(/, `不应残留原生 confirm(): ${file}`);
  }
});

test('已废弃的 McpBootstrapConsent 文件和 testFeedback 旧文档级 status 导出已清理', () => {
  assert.equal(existsSync(path.join(here, '../src/components/McpBootstrapConsentModal.tsx')), false);
  assert.equal(existsSync(path.join(here, '../src/lib/mcpBootstrapConsent.ts')), false);
  assert.equal('TEST_FEEDBACK_STATUSES' in testFeedback, false);
});
