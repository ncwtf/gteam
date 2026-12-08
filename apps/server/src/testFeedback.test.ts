import { normalizeDocumentMetadata } from './testFeedback';
import { applyItemStatus, parseItemStatus, toggleTaskAtLine } from './taskListMarkdown';

describe('normalizeDocumentMetadata', () => {
  it('普通文档原样保存', () => {
    const result = normalizeDocumentMetadata({ foo: 1 });
    expect(result).toEqual({ ok: true, value: { foo: 1 } });
  });

  it('testFeedback 丢弃整份文档 status，保留 urgency/tags', () => {
    const a = normalizeDocumentMetadata({ testFeedback: true, status: 'fixed' });
    expect(a.ok).toBe(true);
    if (a.ok) {
      expect(a.value.testFeedback).toBe(true);
      expect(a.value.status).toBeUndefined();
    }

    const b = normalizeDocumentMetadata({ taskList: true, status: 'fixed', urgency: 'high', tags: ['a', ' a ', ''] });
    expect(b.ok).toBe(true);
    if (b.ok) {
      expect(b.value.testFeedback).toBe(true);
      expect(b.value.taskList).toBe(true);
      expect(b.value.status).toBeUndefined();
      expect(b.value.urgency).toBe('high');
      expect(b.value.tags).toEqual(['a']);
    }
  });

  it('拒绝非法 urgency / tags', () => {
    expect(normalizeDocumentMetadata({ testFeedback: true, urgency: 'critical' }).ok).toBe(false);
    expect(normalizeDocumentMetadata({ testFeedback: true, tags: [1] as any }).ok).toBe(false);
  });
});

describe('taskListMarkdown item status', () => {
  it('按行写入/读取状态注解，勾选可带 status', () => {
    const md = '## A\n\n* [ ] 待办\n';
    const withStatus = toggleTaskAtLine(md, 2, true, 'fixed');
    expect(withStatus.ok).toBe(true);
    if (withStatus.ok) {
      expect(withStatus.markdown).toContain('[x]');
      expect(withStatus.markdown).toContain('<!--gteam-status:fixed-->');
      expect(parseItemStatus('待办 <!--gteam-status:fixed-->')).toBe('fixed');
      expect(applyItemStatus('待办', 'pending')).toContain('<!--gteam-status:pending-->');
    }
  });
});
