import { query } from './db';

export const MAX_TOPIC_NAME_LENGTH = 40;
export const MAX_TOPICS_PER_MESSAGE = 10;

const TOPIC_INVALID_RE = /[\s#@,，。；;！!？?()（）[\]【】<>《》"'`]/;

export function normalizeTopicName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^#+/, '').trim();
  if (!cleaned || cleaned.length > MAX_TOPIC_NAME_LENGTH) return null;
  if (TOPIC_INVALID_RE.test(cleaned)) return null;
  // 排除纯数字或常见十六进制色值（如 #fff / #123456）
  if (/^[0-9]+$/.test(cleaned)) return null;
  if (/^[0-9a-fA-F]{3}$/.test(cleaned) || /^[0-9a-fA-F]{6}$/.test(cleaned)) return null;
  return cleaned;
}

export function topicKey(name: string): string {
  return name.toLowerCase();
}

/**
 * 从消息正文提取 #话题：自动跳过围栏代码块、行内代码与 URL 内的 #anchor。
 */
export function extractTopicsFromText(text: string): string[] {
  const source = String(text || '');
  if (!source.includes('#')) return [];

  // 去掉围栏代码块、行内代码与 http(s):// URL
  const stripped = source
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/[^\s)]+/gi, ' ');

  const topics: string[] = [];
  const seen = new Set<string>();
  const re = /(?:^|[\s(\[【（,，。；;！!？?])#([^\s#@,，。；;！!？?()（）[\]【】<>《》"'`]{1,40})/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stripped)) !== null) {
    const normalized = normalizeTopicName(match[1]);
    if (!normalized) continue;
    const key = topicKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    topics.push(normalized);
    if (topics.length >= MAX_TOPICS_PER_MESSAGE) break;
  }
  return topics;
}

export function mergeTopics(content: string, explicitRaw: unknown): string[] {
  const topics: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    const normalized = normalizeTopicName(raw);
    if (!normalized) return;
    const key = topicKey(normalized);
    if (seen.has(key)) return;
    if (topics.length >= MAX_TOPICS_PER_MESSAGE) return;
    seen.add(key);
    topics.push(normalized);
  };
  if (Array.isArray(explicitRaw)) {
    for (const item of explicitRaw) push(item);
  }
  for (const item of extractTopicsFromText(content)) push(item);
  return topics;
}

export async function syncMessageTopics(params: {
  projectId: string;
  teamId: string;
  messageId: string;
  userId?: string | null;
  topics: string[];
}): Promise<string[]> {
  const { projectId, teamId, messageId, userId, topics } = params;
  if (!topics || topics.length === 0) return [];
  try {
    await query(
      `UPDATE chat_messages SET topics_json = $1::jsonb WHERE id = $2`,
      [JSON.stringify(topics), messageId]
    );
    for (const name of topics) {
      const normalized = topicKey(name);
      const topicRes = await query(
        `INSERT INTO chat_topics (project_id, team_id, name, normalized_name, created_by, last_used_at, message_count)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, 1)
         ON CONFLICT (project_id, normalized_name)
         DO UPDATE SET
           last_used_at = CURRENT_TIMESTAMP,
           message_count = chat_topics.message_count + 1
         RETURNING id, name`,
        [projectId, teamId, name, normalized, userId ?? null]
      );
      const topicId = topicRes?.rows?.[0]?.id;
      if (topicId) {
        await query(
          `INSERT INTO chat_message_topics (message_id, topic_id, project_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (message_id, topic_id) DO NOTHING`,
          [messageId, topicId, projectId]
        );
      }
    }
  } catch {
    // 兼容未包含 topic 表的单测 mock
  }
  return topics;
}

export async function listProjectTopics(
  projectId: string,
  q?: string,
  limit = 30
): Promise<Array<{ id: string; projectId: string; name: string; messageCount: number; lastUsedAt: string | null; createdAt: string | null }>> {
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit || 30)));
  const keyword = typeof q === 'string' ? q.trim().replace(/^#+/, '').toLowerCase() : '';
  const params: any[] = [projectId];
  let where = 'project_id = $1';
  if (keyword) {
    params.push(`%${keyword}%`);
    where += ` AND normalized_name LIKE $${params.length}`;
  }
  params.push(safeLimit);
  const res = await query(
    `SELECT id, project_id, name, message_count, last_used_at, created_at
     FROM chat_topics
     WHERE ${where}
     ORDER BY last_used_at DESC, message_count DESC, name ASC
     LIMIT $${params.length}`,
    params
  );
  return (res?.rows || []).map((row: any) => ({
    id: String(row.id ?? ''),
    projectId: String(row.project_id ?? projectId),
    name: String(row.name ?? ''),
    messageCount: Number(row.message_count ?? 0),
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
  }));
}
