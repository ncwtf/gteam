import { createHash } from 'crypto';
import { Request, Response } from 'express';
import { getClient } from './db';
import { authorizeDocument, emitDocumentUpdated, loadDocumentRow } from './documentAccess';
import { isUuid } from './http';
import { isProgressLogDocument, PROGRESS_LOG_PROTECTED_MESSAGE } from './progressLog';

export async function editDocument(req: Request, res: Response) {
  const id = req.params.id;
  const userId = (req as any).user.userId;
  const { action, revision, idempotencyKey, content, oldText, projectId } = req.body ?? {};
  const patch = action === 'patch';
  if (!isUuid(id) || (!patch && action !== 'append') || !Number.isSafeInteger(revision) || revision < 1 ||
      typeof idempotencyKey !== 'string' || !/^[\w.:-]{1,128}$/.test(idempotencyKey) ||
      typeof content !== 'string' || content.includes('\0') ||
      (patch ? (typeof oldText !== 'string' || !oldText) : !content)) {
    return res.status(400).json({ success: false, error: '请提供有效的操作、revision、idempotencyKey 和正文，patch 还需非空 oldText' });
  }
  try {
    const doc = await loadDocumentRow(id);
    if (!(await authorizeDocument(userId, doc, 'write', res))) return;
    if (projectId !== undefined && projectId !== doc.project_id) {
      return res.status(404).json({ success: false, error: '项目内找不到该文档' });
    }
    if (doc.kind === 'file' || doc.author_id || typeof doc.content !== 'string') {
      return res.status(400).json({ success: false, error: '仅支持图书馆文本文档' });
    }
    if (await isProgressLogDocument(id)) {
      return res.status(403).json({ success: false, error: PROGRESS_LOG_PROTECTED_MESSAGE });
    }
    const fingerprint = createHash('sha256').update(JSON.stringify([action, revision, patch ? oldText : null, content])).digest('hex');
    const client = await getClient();
    let updated;
    try {
      await client.query('BEGIN');
      const conflict = async (error: string) => {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error });
      };
      // 先锁同一篇文档，再检查请求键。并发重试读到之前提交的结果。
      const row = (await client.query('SELECT revision FROM documents WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!row) return await conflict('文档已删除');
      const keys = [id, userId, idempotencyKey];
      const prior = (await client.query(
        'SELECT fingerprint, revision FROM document_edits WHERE document_id=$1 AND user_id=$2 AND request_key=$3', keys
      )).rows[0];
      if (prior) {
        if (prior.fingerprint !== fingerprint) return await conflict('idempotencyKey 已用于不同的修改');
        await client.query('COMMIT');
        return res.json({ success: true, data: { documentId: id, revision: prior.revision, replayed: true } });
      }
      if (revision !== row.revision || revision !== doc.revision) {
        return await conflict(`版本冲突，当前 revision=${row.revision}，请重读后重试`);
      }
      let next: string;
      if (patch) {
        const start = doc.content.indexOf(oldText);
        if (start < 0 || doc.content.indexOf(oldText, start + 1) !== -1) {
          return await conflict('oldText 必须唯一匹配一处原文，请重读后提供更精确的片段');
        }
        next = doc.content.slice(0, start) + content + doc.content.slice(start + oldText.length);
      } else {
        next = doc.content + content;
      }
      if (!next) return await conflict('不能清空整篇文档');
      updated = (await client.query(
        'UPDATE documents SET content=$2, updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING *', [id, next]
      )).rows[0];
      await client.query(
        'INSERT INTO document_edits (document_id,user_id,request_key,fingerprint,revision) VALUES ($1,$2,$3,$4,$5)',
        [...keys, fingerprint, updated.revision]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    await emitDocumentUpdated(updated, userId);
    return res.json({ success: true, data: { documentId: id, revision: updated.revision, replayed: false } });
  } catch (error) {
    console.error('增量编辑文档失败', error);
    return res.status(500).json({ success: false, error: '增量编辑文档失败' });
  }
}
