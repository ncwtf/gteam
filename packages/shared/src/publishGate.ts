const PLACEHOLDERS = new Set(['无', 'todo', '待填写']);

/** 空，或去掉标点后只剩「无」「TODO」「待填写」，都算没填。 */
export function isBlankPublishField(value: unknown): boolean {
  if (value == null) return true;
  const parts = String(value).trim().split(/[\s,，、;；。.!！]+/).filter(Boolean);
  if (parts.length === 0) return true;
  return parts.every((part) => PLACEHOLDERS.has(part.toLowerCase()));
}

/** 两项都要有实际内容。有一项为空或只写占位时拒绝发布。 */
export function publishFieldsRejected(unverified: unknown, needsConfirmation: unknown): boolean {
  return isBlankPublishField(unverified) || isBlankPublishField(needsConfirmation);
}
