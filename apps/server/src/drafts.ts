import { query } from './db';

export const DRAFT_STALE_MS = 24 * 60 * 60 * 1000;

type Queryable = {
  query: (text: string, params?: unknown[]) => Promise<unknown>;
};

/** 24 小时没有更新的草稿改为 abandoned。只改状态，不删行。 */
export async function abandonStaleDrafts(db: Queryable = { query }, now = new Date()) {
  const cutoff = new Date(now.getTime() - DRAFT_STALE_MS).toISOString();
  await db.query(
    `UPDATE document_versions
     SET status = 'abandoned', updated_at = CURRENT_TIMESTAMP
     WHERE status = 'drafting' AND updated_at < $1`,
    [cutoff]
  );
}
