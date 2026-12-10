import { insertChildLine, formatProgressTime, backfillRemindMinutes } from './progress';
import { normalizeProgressNote, DEFAULT_BACKFILL_REMIND_MINUTES } from '@gteam/shared';

jest.mock('./db', () => ({ query: jest.fn(), getClient: jest.fn() }));

const DOC = [
  '# 01_app开发任务',
  '',
  '- [ ] 是否需要接入企业内部知识库',
  '- [x] ai不会回填信息到mcp <!--gteam-status:fixed-->',
  '  * [ ] 子任务一',
  '  * [ ] 子任务二',
  '- [ ] 下一条'
].join('\n');

describe('insertChildLine：只在条目下插子行，不改别的行', () => {
  test('插在已有子行之后，沿用子行缩进和符号', () => {
    const r = insertChildLine(DOC, 4, 'ai不会回填信息到mcp', '[AI 回填] 已完成：xx');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const lines = r.content.split('\n');
    expect(lines[6]).toBe('  * [AI 回填] 已完成：xx');
    expect(lines[7]).toBe('- [ ] 下一条');
    expect(r.insertedLine).toBe(7);
    // 其余行一字不差
    expect(lines.filter((_, i) => i !== 6)).toEqual(DOC.split('\n'));
  });

  test('没有子行时用父行缩进 + 2 空格和父行符号', () => {
    const r = insertChildLine(DOC, 3, '是否需要接入企业内部知识库', 'x');
    expect(r.ok && r.content.split('\n')[3]).toBe('  - x');
  });

  test('别人在上面插了行导致行号偏移：按文字找到唯一匹配', () => {
    const shifted = DOC.replace('# 01_app开发任务', '# 01_app开发任务\n\n新加的一段\n');
    const r = insertChildLine(shifted, 4, 'ai不会回填信息到mcp', 'y');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.matchedLine).toBe(7);
  });

  test('文字对不上、或有多处同样文字：拒绝，不乱插', () => {
    expect(insertChildLine(DOC, 4, '完全不存在的条目', 'z').ok).toBe(false);
    const dup = `${DOC}\n- [ ] 下一条`;
    expect(insertChildLine(dup, 2, '下一条', 'z').ok).toBe(false);
  });

  test('不带核对文字时，行号越界或空行拒绝', () => {
    expect(insertChildLine(DOC, 99, undefined, 'z').ok).toBe(false);
    expect(insertChildLine(DOC, 2, undefined, 'z').ok).toBe(false);
  });

  test('CRLF 文档保持 CRLF', () => {
    const crlf = DOC.replace(/\n/g, '\r\n');
    const r = insertChildLine(crlf, 3, undefined, 'w');
    expect(r.ok && r.content.includes('\r\n  - w\r\n')).toBe(true);
  });
});

test('回填时间按 Asia/Shanghai 显示（不差 8 小时）', () => {
  expect(formatProgressTime(new Date('2026-12-10T05:07:00Z'), 'Asia/Shanghai')).toBe('12-10 13:07');
});

test('提醒时长：默认 120 分钟，env 可改，非法值回落默认', () => {
  expect(backfillRemindMinutes({} as any)).toBe(DEFAULT_BACKFILL_REMIND_MINUTES);
  expect(DEFAULT_BACKFILL_REMIND_MINUTES).toBe(120);
  expect(backfillRemindMinutes({ GTEAM_BACKFILL_REMIND_MINUTES: '30' } as any)).toBe(30);
  expect(backfillRemindMinutes({ GTEAM_BACKFILL_REMIND_MINUTES: 'abc' } as any)).toBe(120);
  expect(backfillRemindMinutes({ GTEAM_BACKFILL_REMIND_MINUTES: '0' } as any)).toBe(120);
});

test('note 变成单行、去掉 HTML 注释符号、限长', () => {
  expect(normalizeProgressNote('a\nb <!-- x --> c')).toBe('a / b x c');
  expect(normalizeProgressNote('x'.repeat(600)).length).toBe(500);
});
