import { normalizeDocumentMetadata } from './testFeedback';

describe('normalizeDocumentMetadata', () => {
  it('普通文档原样保存', () => {
    const result = normalizeDocumentMetadata({ foo: 1 });
    expect(result).toEqual({ ok: true, value: { foo: 1 } });
  });

  it('testFeedback 默认 status=pending，并兼容 taskList', () => {
    const a = normalizeDocumentMetadata({ testFeedback: true });
    expect(a.ok).toBe(true);
    if (a.ok) {
      expect(a.value.testFeedback).toBe(true);
      expect(a.value.status).toBe('pending');
    }

    const b = normalizeDocumentMetadata({ taskList: true, status: 'fixed', urgency: 'high', tags: ['a', ' a ', ''] });
    expect(b.ok).toBe(true);
    if (b.ok) {
      expect(b.value.testFeedback).toBe(true);
      expect(b.value.taskList).toBe(true);
      expect(b.value.status).toBe('fixed');
      expect(b.value.urgency).toBe('high');
      expect(b.value.tags).toEqual(['a']);
    }
  });

  it('拒绝非法 status / urgency / tags', () => {
    expect(normalizeDocumentMetadata({ testFeedback: true, status: 'done' }).ok).toBe(false);
    expect(normalizeDocumentMetadata({ testFeedback: true, urgency: 'critical' }).ok).toBe(false);
    expect(normalizeDocumentMetadata({ testFeedback: true, tags: [1] as any }).ok).toBe(false);
  });
});
