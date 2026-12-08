export const TEST_FEEDBACK_STATUSES = [
  'pending',
  'fixed',
  'retest_passed',
  'retest_failed'
] as const;

export const TEST_FEEDBACK_URGENCIES = ['low', 'medium', 'high', 'urgent'] as const;

export type TestFeedbackStatus = (typeof TEST_FEEDBACK_STATUSES)[number];
export type TestFeedbackUrgency = (typeof TEST_FEEDBACK_URGENCIES)[number];

const STATUS_SET = new Set<string>(TEST_FEEDBACK_STATUSES);
const URGENCY_SET = new Set<string>(TEST_FEEDBACK_URGENCIES);
const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 40;

export function normalizeTags(
  raw: unknown
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: '标签必须是字符串数组' };
  }
  const seen = new Set<string>();
  const value: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: '标签必须是字符串数组' };
    }
    const tag = item.trim();
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH) {
      return { ok: false, error: `单个标签不能超过 ${MAX_TAG_LENGTH} 个字符` };
    }
    if (seen.has(tag)) continue;
    seen.add(tag);
    value.push(tag);
  }
  if (value.length > MAX_TAGS) {
    return { ok: false, error: `标签不能超过 ${MAX_TAGS} 个` };
  }
  return { ok: true, value };
}

/**
 * 普通文档的 metadata 原样保存。
 * 只有标记了 testFeedback 的文档才校验状态、紧急程度和标签。
 */
export function normalizeDocumentMetadata(
  raw: unknown
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: {} };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '元数据无效' };
  }
  const meta: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  const flagged = meta.testFeedback === true || meta.test_feedback === true || meta.taskList === true;
  if (!flagged) {
    return { ok: true, value: meta };
  }

  meta.testFeedback = true;
  if (meta.taskList === true) meta.taskList = true;
  delete meta.test_feedback;

  const status = meta.status === undefined || meta.status === null || meta.status === ''
    ? 'pending'
    : meta.status;
  if (typeof status !== 'string' || !STATUS_SET.has(status)) {
    return { ok: false, error: '测试反馈状态无效' };
  }
  meta.status = status;

  if (meta.urgency === undefined || meta.urgency === null || meta.urgency === '') {
    if (meta.urgency === '') meta.urgency = null;
  } else if (typeof meta.urgency !== 'string' || !URGENCY_SET.has(meta.urgency)) {
    return { ok: false, error: '紧急程度无效' };
  }

  if (meta.tags !== undefined) {
    const tags = normalizeTags(meta.tags);
    if (!tags.ok) return tags;
    meta.tags = tags.value;
  }

  return { ok: true, value: meta };
}

export const PASTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp'
]);

export function isPastedImageMime(mime: string): boolean {
  const normalized = mime === 'image/jpg' ? 'image/jpeg' : mime;
  return PASTED_IMAGE_MIMES.has(mime) || PASTED_IMAGE_MIMES.has(normalized);
}
