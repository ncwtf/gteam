import { isUuid } from './http';

export type MentionMember = {
  userId: string;
  name: string;
};

/** 从正文里取出 @标签（与桌面插入的 `@昵称` 一致，昵称中的空格会被去掉）。 */
export function mentionLabelsFromText(text: string): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  const source = String(text || '');
  const re = /@([^\s@]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const label = match[1].trim();
    if (!label || seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

export function mentionLabelForName(name: string, userId?: string): string {
  return String(name || '').replace(/\s+/g, '') || String(userId || '');
}

/** 把正文里的 @ 和调用方显式传入的 userId 解析成团队成员 ID，去重且保持稳定顺序。 */
export function resolveMentionedUserIds(
  members: MentionMember[],
  text: string,
  explicitIds: unknown[] = []
): string[] {
  const resolved: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    resolved.push(id);
  };

  for (const raw of explicitIds) {
    const id = String(raw || '').trim();
    if (isUuid(id) && members.some((member) => member.userId === id)) add(id);
  }

  const labels = mentionLabelsFromText(text);
  if (labels.length === 0) return resolved;

  const byLabel = new Map<string, string>();
  for (const member of members) {
    const nameLabel = mentionLabelForName(member.name, member.userId);
    if (nameLabel && !byLabel.has(nameLabel)) byLabel.set(nameLabel, member.userId);
    if (!byLabel.has(member.userId)) byLabel.set(member.userId, member.userId);
  }
  for (const label of labels) {
    const id = byLabel.get(label);
    if (id) add(id);
  }
  return resolved;
}

export function readMentionedUserIds(body: unknown): { ids: string[]; invalid: boolean } {
  if (!body || typeof body !== 'object') return { ids: [], invalid: false };
  const row = body as Record<string, unknown>;
  const raw = row.mentionedUserIds ?? row.mentioned_user_ids ?? row.mentions;
  if (raw === undefined) return { ids: [], invalid: false };
  const list = Array.isArray(raw) ? raw : [raw];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const value = item && typeof item === 'object'
      ? String((item as Record<string, unknown>).userId ?? (item as Record<string, unknown>).user_id ?? '').trim()
      : String(item ?? '').trim();
    if (!value) continue;
    if (!isUuid(value)) return { ids: [], invalid: true };
    if (seen.has(value)) continue;
    seen.add(value);
    ids.push(value);
  }
  return { ids, invalid: false };
}
