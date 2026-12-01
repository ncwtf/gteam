const PLACEHOLDERS = new Set(['无', 'todo', '待填写']);

/** 标点、引号、Markdown 标记和空白都不算填写内容。 */
const SEPARATORS =
  /[\s,，、;；。．.!！?？:：、·…—–\-*+_=~#>`'"“”‘’「」『』【】\[\]()（）<>《》\\/|]+/u;

const ZERO_WIDTH = /[\u200B-\u200D\uFEFF\u2060]/g;

function contentTokens(value: string): string[] {
  const parts = value
    .split(SEPARATORS)
    .map((part) => part.trim())
    .filter(Boolean);
  const withoutListNumbers = parts.filter((part) => !/^\d{1,2}$/.test(part));
  // 只剩序号时保留原词，避免把「3」误当成占位。
  return withoutListNumbers.length > 0 ? withoutListNumbers : parts;
}

/** 空，或去掉标点和序号后只剩「无」「TODO」「待填写」，都算没填。 */
export function isBlankPublishField(value: unknown): boolean {
  if (value == null) return true;
  const normalized = String(value).replace(ZERO_WIDTH, '').normalize('NFKC').trim();
  if (!normalized) return true;
  const parts = contentTokens(normalized);
  if (parts.length === 0) return true;
  return parts.every((part) => PLACEHOLDERS.has(part.toLowerCase()));
}

/** 两项都要有实际内容。有一项为空或只写占位时拒绝发布。 */
export function publishFieldsRejected(unverified: unknown, needsConfirmation: unknown): boolean {
  return isBlankPublishField(unverified) || isBlankPublishField(needsConfirmation);
}
