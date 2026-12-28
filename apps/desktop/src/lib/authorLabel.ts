/**
 * 作者列显示昵称，不用邮箱或 UUID。
 * 图书馆文档列表接口目前不返回 authorName，只有 ownerId；
 * 用户文件夹只有 createdBy。需要用项目组成员表把 ID 解析成昵称。
 */

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_TEXT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isUsableDisplayName(value?: string | null): value is string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return false;
  if (UUID_TEXT.test(text)) return false;
  if (EMAIL_TEXT.test(text)) return false;
  return true;
}

export type AuthorLabelInput = {
  authorName?: string | null;
  ownerName?: string | null;
  authorEmail?: string | null;
  authorId?: string | null;
  ownerId?: string | null;
  createdBy?: string | null;
  members?: Record<string, string>;
  currentUserId?: string | null;
  currentUserName?: string | null;
};

function firstName(values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    if (isUsableDisplayName(value)) return value.trim();
  }
  return null;
}

export function authorLabel(input: AuthorLabelInput): string {
  const fromFields = firstName([input.authorName, input.ownerName]);
  if (fromFields) return fromFields;

  const ids = [input.authorId, input.ownerId, input.createdBy]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter(Boolean);

  for (const id of ids) {
    const fromMembers = firstName([input.members?.[id]]);
    if (fromMembers) return fromMembers;
    if (id === input.currentUserId) {
      const self = firstName([input.currentUserName]);
      if (self) return self;
    }
  }

  return '—';
}

export function membersByUserId(rows: Array<{ userId?: string; name?: string | null }>): Record<string, string> {
  const map: Record<string, string> = {};
  for (const row of rows) {
    const id = typeof row.userId === 'string' ? row.userId.trim() : '';
    if (!id || !isUsableDisplayName(row.name)) continue;
    map[id] = row.name.trim();
  }
  return map;
}
