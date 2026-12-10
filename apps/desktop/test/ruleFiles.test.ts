import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENTS_BLOCK_END, AGENTS_BLOCK_START, buildAgentsMdBlock, buildCursorRule, buildRuleFilesPrompt, canWriteCursorRule, mergeAgentsMd } from '../src/lib/ruleFiles.ts';
import { groupPendingByItem, pendingBackfillTitle } from '../src/lib/backfill.ts';

test('规则文件含收尾清单：开工读上下文、收尾 report_progress 回填', () => {
  const block = buildAgentsMdBlock('后端', { teamName: '编程小队' });
  for (const s of ['开工时', '收尾时', 'get_project_context', 'report_progress', '领了任务、做完必须回填', '「AI 进度回填」', '后端', '编程小队']) assert.ok(block.includes(s), s);
  const mdc = buildCursorRule('后端');
  assert.match(mdc, /^---\ndescription: .+\nalwaysApply: true\n---\n/);
  assert.ok(mdc.includes('report_progress'));
  const prompt = buildRuleFilesPrompt('后端');
  assert.ok(prompt.includes('AGENTS.md') && prompt.includes('.cursor/rules/gteam.mdc'));
});

test('合并 AGENTS.md：已有内容不动，只替换 gteam 标记之间；没有标记就追加', () => {
  const block1 = buildAgentsMdBlock('前端');
  const mine = '# 我的规则\n\n不要删我。\n';
  const merged = mergeAgentsMd(mine, block1);
  assert.ok(merged.startsWith(mine.trimEnd()));
  assert.ok(merged.includes(AGENTS_BLOCK_START) && merged.includes(AGENTS_BLOCK_END));
  const again = mergeAgentsMd(merged + '\n尾部也是我的\n', buildAgentsMdBlock('产品'));
  assert.equal(again.split(AGENTS_BLOCK_START).length, 2, '只有一段 gteam 内容');
  assert.ok(again.includes('产品') && !again.includes('「前端」角色'));
  assert.ok(again.includes('不要删我。') && again.includes('尾部也是我的'));
  assert.ok(mergeAgentsMd(null, block1).startsWith('# AGENTS.md'));
});

test('.cursor/rules/gteam.mdc：别人写的同名文件不覆盖', () => {
  assert.equal(canWriteCursorRule(null), true);
  assert.equal(canWriteCursorRule(buildCursorRule('UI')), true);
  assert.equal(canWriteCursorRule('---\nalwaysApply: true\n---\n别人的规则'), false);
});

test('待回填标记：按条目分组，提示里说明谁的 AI 什么时候读的、多久提醒', () => {
  const items = [
    { id: 'w1', itemType: 'document' as const, itemId: 'd1', itemTitle: 'A', readerId: 'u1', readerName: '张三', agentName: 'Cursor', firstReadAt: '2026-12-10T05:26:00Z', remindedAt: null },
    { id: 'w2', itemType: 'document' as const, itemId: 'd1', itemTitle: 'A', readerId: 'u2', readerName: '李四', agentName: null, firstReadAt: '2026-12-10T05:27:00Z', remindedAt: '2026-12-10T07:30:00Z' }
  ];
  const grouped = groupPendingByItem(items);
  assert.equal(grouped.d1.length, 2);
  const title = pendingBackfillTitle(grouped.d1, 120);
  assert.ok(title.includes('张三 的 AI（Cursor）') && title.includes('李四 的 AI') && title.includes('已提醒') && title.includes('2 小时'));
});

test('Markdown 预览：标识符里的下划线不当斜体，词边界的 _斜体_ 照常', async () => {
  const { renderSimpleMarkdown } = await import('../src/lib/simpleMarkdown.ts') as any;
  if (typeof renderSimpleMarkdown !== 'function') return;
  const html = renderSimpleMarkdown('《01_app开发任务》：实现 report_progress 和 a_b_c');
  assert.ok(!html.includes('<em>'), html);
  assert.ok(renderSimpleMarkdown('这是 _强调_ 文字').includes('<em>强调</em>'));
});

test('任务清单：不带复选框的子项当备注（去列表符号、保留缩进）', async () => {
  const { parseNoteLine } = await import('../src/lib/taskListMarkdown.ts');
  assert.deepEqual(parseNoteLine('  * AI 回填 12-10 某某【已完成】xx · 回填号 #abc'), { indentLevel: 1, text: 'AI 回填 12-10 某某【已完成】xx · 回填号 #abc' });
  assert.equal(parseNoteLine('  * [ ] 真的任务'), null);
  assert.equal(parseNoteLine('普通文字'), null);
});
