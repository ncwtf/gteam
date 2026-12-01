import { Router } from 'express';
import { isBlankPublishField, normalizeRequirementStages, publishFieldsRejected } from '@gteam/shared';
import { getClient, query } from '../db';
import { authenticateToken } from './auth';
import { asString, field, isUuid } from '../http';
import { loadProjectAccess, sendAccessError } from '../access';
import { handoffTemplate } from '../handoffTemplate';
import { currentDraft, isPublicStatus, latestCompleted, maySeeUnpublished } from '../publishStatus';
import { mapDocumentVersion, mapVersionedDocument } from '../serialize';
import { recordStageTodosOnPublish } from '../stageTodos';
import { emitPublishNotice, recordPublishMessage } from '../inbox';
import { abandonStaleDrafts } from '../drafts';

const router = Router();

router.use(authenticateToken);

function userIdOf(req: any): string {
  return req.user.userId;
}

function textField(body: any, ...keys: string[]): { set: boolean; value: string | null } {
  if (!body || typeof body !== 'object') return { set: false, value: null };
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      const raw = body[key];
      if (raw == null) return { set: true, value: null };
      return { set: true, value: String(raw) };
    }
  }
  return { set: false, value: null };
}

async function loadVersionedDocument(documentId: string) {
  const result = await query(
    'SELECT * FROM documents WHERE id = $1 AND author_id IS NOT NULL',
    [documentId]
  );
  return result.rows[0] || null;
}

async function loadVersions(
  documentId: string,
  db: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = { query }
) {
  const result = await db.query(
    'SELECT * FROM document_versions WHERE document_id = $1 ORDER BY version ASC',
    [documentId]
  );
  return result.rows;
}

router.post('/', async (req, res) => {
  try {
    await abandonStaleDrafts();
    const userId = userIdOf(req);
    const documentId = field(req.body, 'documentId', 'document_id');
    const projectIdRaw = field(req.body, 'projectId', 'project_id');
    const title = field(req.body, 'title');
    const requirementRaw = field(req.body, 'requirementId', 'requirement_id');
    const stageRaw = field(req.body, 'stage');
    const roleRaw = field(req.body, 'role');
    const summary = textField(req.body, 'summary');
    const body = textField(req.body, 'body');

    if (documentId) {
      if (!isUuid(documentId)) return res.status(400).json({ success: false, error: '文档 ID 无效' });
      const document = await loadVersionedDocument(String(documentId));
      if (!document) return res.status(404).json({ success: false, error: '文档不存在' });
      if (projectIdRaw && String(projectIdRaw) !== document.project_id) {
        return res.status(404).json({ success: false, error: '文档不存在' });
      }
      const access = await loadProjectAccess(userId, document.project_id);
      if (!access.ok) return sendAccessError(res, access);
      const versions = await loadVersions(document.id);
      if (currentDraft(versions)) {
        return res.status(409).json({ success: false, error: '该文档已有草稿' });
      }
      const maxVersion = versions.reduce((max, version) => Math.max(max, Number(version.version)), 0);
      const inserted = await query(
        `INSERT INTO document_versions (document_id, version, status, summary, body, unverified, needs_confirmation)
         VALUES ($1, $2, 'drafting', $3, $4, NULL, NULL) RETURNING *`,
        [
          document.id,
          maxVersion + 1,
          summary.set ? summary.value : null,
          body.set ? body.value : handoffTemplate()
        ]
      );
      if (title !== undefined && String(title).trim()) {
        await query(
          'UPDATE documents SET title = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
          [String(title).trim(), document.id]
        );
        document.title = String(title).trim();
      }
      return res.json({
        success: true,
        data: mapVersionedDocument(document, latestCompleted(versions), inserted.rows[0])
      });
    }

    if (!projectIdRaw || !isUuid(projectIdRaw)) {
      return res.status(400).json({ success: false, error: projectIdRaw ? '项目组 ID 无效' : '缺少必要字段' });
    }
    if (!title || !String(title).trim()) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    const access = await loadProjectAccess(userId, String(projectIdRaw));
    if (!access.ok) return sendAccessError(res, access);

    const requirementId = requirementRaw == null || requirementRaw === '' ? null : String(requirementRaw);
    const stage = stageRaw == null || stageRaw === '' ? null : String(stageRaw).trim();
    if ((requirementId && !stage) || (!requirementId && stage)) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    if (requirementId && !isUuid(requirementId)) {
      return res.status(400).json({ success: false, error: '需求 ID 无效' });
    }

    let role = roleRaw == null || roleRaw === '' ? null : String(roleRaw).trim();
    if (requirementId) {
      const requirement = await query(
        'SELECT * FROM requirements WHERE id = $1 AND project_id = $2',
        [requirementId, access.access.projectId]
      );
      if (requirement.rows.length === 0) {
        return res.status(404).json({ success: false, error: '需求不存在' });
      }
      const stages = normalizeRequirementStages(requirement.rows[0].stages);
      const matched = stages.find((item) => item.name === stage);
      if (!matched) return res.status(400).json({ success: false, error: '阶段不存在' });
      if (!role) role = matched.role;
    } else if (!role) {
      role = access.access.role;
    }

    const created = await query(
      `INSERT INTO documents (project_id, title, content, partition, owner_id, author_id, requirement_id, stage, role, metadata)
       VALUES ($1, $2, NULL, NULL, $3, $3, $4, $5, $6, '{}'::jsonb)
       RETURNING *`,
      [access.access.projectId, String(title).trim(), userId, requirementId, stage, role]
    );
    const document = created.rows[0];
    const version = await query(
      `INSERT INTO document_versions (document_id, version, status, summary, body, unverified, needs_confirmation)
       VALUES ($1, 1, 'drafting', $2, $3, NULL, NULL) RETURNING *`,
      [document.id, summary.set ? summary.value : null, body.set ? body.value : handoffTemplate()]
    );
    res.json({ success: true, data: mapVersionedDocument(document, null, version.rows[0]) });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '该文档已有草稿' });
    }
    console.error('创建草稿错误:', error);
    res.status(500).json({ success: false, error: '创建草稿失败' });
  }
});

router.get('/:documentId', async (req, res) => {
  try {
    await abandonStaleDrafts();
    const userId = userIdOf(req);
    const documentId = req.params.documentId;
    if (!isUuid(documentId)) return res.status(400).json({ success: false, error: '文档 ID 无效' });
    const document = await loadVersionedDocument(documentId);
    if (!document) return res.status(404).json({ success: false, error: '文档不存在' });
    const access = await loadProjectAccess(userId, document.project_id);
    if (!access.ok) return sendAccessError(res, access);

    const versions = await loadVersions(document.id);
    const includeDrafts = asString(req.query.includeDrafts) === '1';
    const showUnpublished = maySeeUnpublished(includeDrafts, access.access.isAdmin, document.author_id, userId);
    const requested = asString(req.query.version);
    if (requested !== undefined) {
      if (!/^[1-9]\d*$/.test(requested)) {
        return res.status(400).json({ success: false, error: '版本号无效' });
      }
      const match = versions.find((version) => Number(version.version) === Number(requested));
      if (!match || (!isPublicStatus(match.status) && !showUnpublished)) {
        return res.status(404).json({ success: false, error: '版本不存在' });
      }
      const draft = showUnpublished ? currentDraft(versions) : undefined;
      return res.json({
        success: true,
        data: {
          ...mapVersionedDocument(document, latestCompleted(versions), draft),
          version: mapDocumentVersion(match)
        }
      });
    }

    const completed = latestCompleted(versions);
    const draft = showUnpublished ? currentDraft(versions) : null;
    if (!completed && !draft) {
      return res.status(404).json({ success: false, error: '没有已完成的版本' });
    }
    res.json({
      success: true,
      data: mapVersionedDocument(document, completed, showUnpublished ? draft : undefined)
    });
  } catch (error) {
    console.error('读取文档错误:', error);
    res.status(500).json({ success: false, error: '读取文档失败' });
  }
});

router.patch('/:documentId', async (req, res) => {
  try {
    const userId = userIdOf(req);
    const documentId = req.params.documentId;
    if (!isUuid(documentId)) return res.status(400).json({ success: false, error: '文档 ID 无效' });
    const document = await loadVersionedDocument(documentId);
    if (!document) return res.status(404).json({ success: false, error: '文档不存在' });
    const access = await loadProjectAccess(userId, document.project_id);
    if (!access.ok) return sendAccessError(res, access);
    if (!maySeeUnpublished(true, access.access.isAdmin, document.author_id, userId)) {
      return res.status(403).json({ success: false, error: '只有作者或项目组管理员可以编辑草稿' });
    }
    const versions = await loadVersions(document.id);
    const draft = currentDraft(versions);
    if (!draft) return res.status(404).json({ success: false, error: '没有可编辑的草稿' });

    const summary = textField(req.body, 'summary');
    const body = textField(req.body, 'body');
    const unverified = textField(req.body, 'unverified');
    const needsConfirmation = textField(req.body, 'needsConfirmation', 'needs_confirmation');
    const title = field(req.body, 'title');
    if (title !== undefined && !String(title).trim()) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }

    const updated = await query(
      `UPDATE document_versions
       SET summary = $1, body = $2, unverified = $3, needs_confirmation = $4, updated_at = CURRENT_TIMESTAMP
       WHERE id = $5 AND status = 'drafting'
       RETURNING *`,
      [
        summary.set ? summary.value : draft.summary,
        body.set ? body.value : draft.body,
        unverified.set ? unverified.value : draft.unverified,
        needsConfirmation.set ? needsConfirmation.value : draft.needs_confirmation,
        draft.id
      ]
    );
    if (title !== undefined) {
      await query(
        'UPDATE documents SET title = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [String(title).trim(), document.id]
      );
      document.title = String(title).trim();
    }
    res.json({
      success: true,
      data: mapVersionedDocument(document, latestCompleted(versions), updated.rows[0])
    });
  } catch (error) {
    console.error('更新草稿错误:', error);
    res.status(500).json({ success: false, error: '更新草稿失败' });
  }
});

router.post('/:documentId/publish', async (req, res) => {
  const client = await getClient();
  try {
    const userId = userIdOf(req);
    const documentId = req.params.documentId;
    if (!isUuid(documentId)) return res.status(400).json({ success: false, error: '文档 ID 无效' });
    const document = await loadVersionedDocument(documentId);
    if (!document) return res.status(404).json({ success: false, error: '文档不存在' });
    const access = await loadProjectAccess(userId, document.project_id);
    if (!access.ok) return sendAccessError(res, access);
    if (document.author_id !== userId && !access.access.isAdmin) {
      return res.status(403).json({ success: false, error: '只有作者或项目组管理员可以发布' });
    }

    const summary = textField(req.body, 'summary');
    const body = textField(req.body, 'body');
    const unverified = textField(req.body, 'unverified');
    const needsConfirmation = textField(req.body, 'needsConfirmation', 'needs_confirmation');
    // 请求里已经有空字段或占位时，先拒绝。此时还没开始事务，不会写已完成版本。
    if ((unverified.set && isBlankPublishField(unverified.value))
      || (needsConfirmation.set && isBlankPublishField(needsConfirmation.value))) {
      return res.status(400).json({ success: false, error: '没验证什么和需要确认的点需要填写' });
    }

    await client.query('BEGIN');
    await abandonStaleDrafts(client);
    await client.query(
      'SELECT id FROM documents WHERE id = $1 AND author_id IS NOT NULL FOR UPDATE',
      [document.id]
    );
    const versions = await loadVersions(document.id, client);
    const draft = currentDraft(versions);
    if (!draft) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, error: '没有可发布的草稿' });
    }

    const resolvedUnverified = unverified.set ? unverified.value : draft.unverified;
    const resolvedNeeds = needsConfirmation.set ? needsConfirmation.value : draft.needs_confirmation;
    if (publishFieldsRejected(resolvedUnverified, resolvedNeeds)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, error: '没验证什么和需要确认的点需要填写' });
    }
    const maxVersion = versions.reduce((max, version) => Math.max(max, Number(version.version)), 0);

    // 只在显式发布时新建已完成版本。草稿行保持 drafting，不把未发布记录改成 completed。
    await client.query(
      `UPDATE document_versions
       SET status = 'superseded', updated_at = CURRENT_TIMESTAMP
       WHERE document_id = $1 AND status = 'completed'`,
      [document.id]
    );
    const inserted = await client.query(
      `INSERT INTO document_versions (document_id, version, status, summary, body, unverified, needs_confirmation)
       VALUES ($1, $2, 'completed', $3, $4, $5, $6) RETURNING *`,
      [
        document.id,
        maxVersion + 1,
        summary.set ? summary.value : draft.summary,
        body.set ? body.value : draft.body,
        resolvedUnverified,
        resolvedNeeds
      ]
    );
    await client.query('UPDATE documents SET updated_at = CURRENT_TIMESTAMP WHERE id = $1', [document.id]);
    await recordStageTodosOnPublish(client, {
      requirementId: document.requirement_id ?? null,
      stage: document.stage ?? null,
      sourceVersionId: inserted.rows[0].id
    });
    const notice = await recordPublishMessage(client, {
      projectId: document.project_id,
      authorId: document.author_id,
      requirementId: document.requirement_id ?? null,
      stage: document.stage ?? null,
      documentId: document.id,
      documentVersionId: inserted.rows[0].id,
      versionNumber: Number(inserted.rows[0].version),
      versionSummary: inserted.rows[0].summary ?? null,
      documentTitle: document.title
    });
    await client.query('COMMIT');
    if (notice) emitPublishNotice(notice, 'publish');

    res.json({ success: true, data: mapVersionedDocument(document, inserted.rows[0]) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('发布文档错误:', error);
    res.status(500).json({ success: false, error: '发布文档失败' });
  } finally {
    client.release();
  }
});

export default router;
