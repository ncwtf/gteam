import test from 'node:test';
import assert from 'node:assert/strict';
import { BACKFILL_RULE, SERVER_INSTRUCTIONS, buildBackfillHint, openTaskLines, reportProgress, withBackfillRule } from './progressTools.js';

const MD = ['# 清单', '- [x] 做完的', '- [ ] ai不会回填信息到mcp <!--gteam-status:pending-->', '  * [ ] 子项'].join('\n');

test('未完成任务行：行号从 0 开始，去掉行内注解', () => {
  assert.deepEqual(openTaskLines(MD), [
    { line: 2, text: 'ai不会回填信息到mcp' },
    { line: 3, text: '子项' }
  ]);
});

test('回填提示：itemId/itemType/team/行号/行文字都已预填', () => {
  const hint = buildBackfillHint({ itemType: 'document', itemId: 'doc-1', title: '01_app开发任务', team: '回填测试团队A', markdown: MD });
  assert.ok(hint.includes(BACKFILL_RULE));
  assert.ok(hint.includes('report_progress {"itemId":"doc-1","itemType":"document","team":"回填测试团队A","status":"done"'));
  assert.ok(hint.includes('"line":2,"lineText":"ai不会回填信息到mcp"'));
  assert.ok(hint.includes('「AI 进度回填」'));
  assert.ok(!buildBackfillHint({ itemType: 'requirement', itemId: 'r1' }).includes('"line"'));
  assert.ok(buildBackfillHint({ itemType: 'document', itemId: 'd', shareOnly: true }).includes('set_shared_task_item'));
});

test('每个工具描述都带回填规则，重复调用不叠加', () => {
  const once = withBackfillRule('读取文档');
  assert.equal(once, `读取文档。${BACKFILL_RULE}`);
  assert.equal(withBackfillRule(once), once);
  assert.ok(SERVER_INSTRUCTIONS.includes('领了任务、做完必须回填'));
  assert.ok(SERVER_INSTRUCTIONS.includes('report_progress'));
});

function fakeApi(script: { post: Array<() => any>; get: Array<() => any> }) {
  const calls: Array<{ method: string; url: string; body?: any; params?: any }> = [];
  const api = {
    async post(url: string, body: any) {
      calls.push({ method: 'POST', url, body });
      const next = script.post.shift();
      if (!next) throw new Error('unexpected post');
      return next();
    },
    async get(url: string, config: any) {
      calls.push({ method: 'GET', url, params: config?.params });
      const next = script.get.shift();
      if (!next) throw new Error('unexpected get');
      return next();
    }
  };
  return { api: api as any, calls };
}

const okPost = () => ({ data: { data: { progress: { id: 'p1' }, itemTitle: 'T', inline: { written: true, line: 4 } } } });
const okGet = () => ({ data: { data: { verify: { recorded: true, logContains: true, inlineContains: true } } } });
const netErr = () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };

test('report_progress：成功后读回校验通过', async () => {
  const { api, calls } = fakeApi({ post: [okPost], get: [okGet] });
  const result = await reportProgress(api, { itemId: 'd1', status: 'done', note: '完成了', line: 2, lineText: 'x' }, { agentName: 'Cursor', backoffMs: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 1);
  assert.equal(calls[0].body.line, 2);
  assert.equal(calls[0].body.agentName, 'Cursor');
  assert.equal(calls[1].params.clientKey, calls[0].body.clientKey);
  assert.ok(String(result.writtenTo).includes('第 4 行'));
});

test('report_progress：网络错误/读回没找到 → 用同一个 clientKey 重试（服务端幂等，不会写重复行）', async () => {
  const missing = () => ({ data: { data: { verify: { recorded: false, logContains: null, inlineContains: null } } } });
  const { api, calls } = fakeApi({ post: [netErr, okPost, okPost], get: [missing, okGet] });
  const result = await reportProgress(api, { itemId: 'd1', status: 'in_progress' }, { backoffMs: 1 });
  assert.equal(result.attempts, 3);
  const keys = new Set(calls.filter((c) => c.method === 'POST').map((c) => c.body.clientKey));
  assert.equal(keys.size, 1);
});

test('report_progress：4xx 直接报错不重试；done 没写 note 本地就拒绝', async () => {
  const forbidden = () => { throw Object.assign(new Error('403'), { response: { status: 403, data: { error: '不是该项目组成员' } } }); };
  const { api, calls } = fakeApi({ post: [forbidden], get: [] });
  await assert.rejects(reportProgress(api, { itemId: 'd1', status: 'claimed' }, { backoffMs: 1 }), /不是该项目组成员/);
  assert.equal(calls.length, 1);
  await assert.rejects(reportProgress(api, { itemId: 'd1', status: 'done' } as any), /note/);
});

test('report_progress：重试用尽后报错', async () => {
  const { api } = fakeApi({ post: [netErr, netErr], get: [] });
  await assert.rejects(reportProgress(api, { itemId: 'd1', status: 'claimed' }, { attempts: 2, backoffMs: 1 }), /已重试 2 次/);
});
