export const TEST_FEEDBACK_LABEL = '测试反馈';

/** @deprecated 状态已改为按待办行；保留常量供旧 UI/测试对照。 */
export const TEST_FEEDBACK_STATUSES = [
  { value: 'pending', label: '待处理' },
  { value: 'fixed', label: '已修复' },
  { value: 'retest_passed', label: '复测通过' },
  { value: 'retest_failed', label: '复测不通过' }
] as const;

export type TestFeedbackStatus = (typeof TEST_FEEDBACK_STATUSES)[number]['value'];

export const TEST_FEEDBACK_URGENCIES = [
  { value: '', label: '无' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'urgent', label: '紧急' }
] as const;

export type TestFeedbackUrgency = 'low' | 'medium' | 'high' | 'urgent';

export const DEFAULT_TEST_FEEDBACK_MARKDOWN = `## 问题描述

* [ ] 待办 <!--gteam-status:pending-->
`;

export type TestFeedbackMetadata = {
  taskList?: boolean;
  testFeedback?: boolean;
  /** @deprecated 整份文档级状态已废弃，改用行内 <!--gteam-status:…--> */
  status?: unknown;
  urgency?: unknown;
  tags?: unknown;
};

export function isTestFeedbackDocument(doc: { metadata?: TestFeedbackMetadata | null } | null | undefined): boolean {
  const metadata = doc?.metadata;
  return metadata?.testFeedback === true || metadata?.taskList === true;
}

export function testFeedbackUrgency(metadata: TestFeedbackMetadata | null | undefined): TestFeedbackUrgency | '' {
  const value = metadata?.urgency;
  if (value === 'low' || value === 'medium' || value === 'high' || value === 'urgent') return value;
  return '';
}

export function testFeedbackTags(metadata: TestFeedbackMetadata | null | undefined): string[] {
  if (!Array.isArray(metadata?.tags)) return [];
  return metadata.tags
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

/** 只写 urgency/tags；故意不写 status。 */
export function testFeedbackMetadataPatch(
  current: TestFeedbackMetadata | null | undefined,
  patch: {
    urgency?: TestFeedbackUrgency | '';
    tags?: string[];
  }
): Record<string, unknown> {
  const urgency = patch.urgency !== undefined ? patch.urgency : testFeedbackUrgency(current);
  const next: Record<string, unknown> = {
    ...(current || {}),
    taskList: true,
    testFeedback: true,
    tags: patch.tags ?? testFeedbackTags(current)
  };
  delete next.status;
  if (urgency) next.urgency = urgency;
  else delete next.urgency;
  return next;
}

export function documentImageMarkdown(fileName: string, documentId: string): string {
  const safeName = fileName.replace(/[[\]]/g, '') || '图片';
  return `![${safeName}](/api/documents/${documentId}/content)`;
}

export function documentIdFromImageSrc(src: string): string | null {
  const match = src.trim().match(/^\/api\/documents\/([0-9a-fA-F-]{36})\/content$/);
  return match?.[1] ?? null;
}

const IMAGE_LINE = /^!\[([^\]]*)\]\(([^)]+)\)$/;

export function parseMarkdownImageLine(line: string): { alt: string; src: string } | null {
  const match = line.trim().match(IMAGE_LINE);
  if (!match) return null;
  return { alt: match[1], src: match[2] };
}
