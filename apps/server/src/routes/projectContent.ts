import { Router } from 'express';
import { DEFAULT_REQUIREMENT_STAGES, normalizeRequirementStages } from '@gteam/shared';
import { query, getClient } from '../db';
import { authenticateToken } from './auth';
import { asString, field, isUuid } from '../http';
import { gitUrlsMatch } from '../gitUrl';
import { loadProjectAccess, sendAccessError } from '../access';
import { mapProjectRepo, mapRequirement, mapStageTodo, mapVersionedDocument, versionedDocumentsSql } from '../serialize';
import { parseStageInputs, planStageChange } from '../stages';
import { syncStageTodoLabels } from '../stageTodos';
import { abandonStaleDrafts } from '../drafts';
import { currentDraft, latestCompleted, maySeeUnpublished } from '../publishStatus';
import { computeDocumentPath, computeFolderPaths, syncFoldersForStageChange } from '../folders';
import { buildContentSummary, buildSearchSnippet } from '../docSummary';
import { buildRoleInitialPrompt, normalizeRolePromptRole } from '../rolePrompt';
import { mapSyncDocumentNode, mapSyncFolderNode } from '../syncTree';

const router = Router();

router.use(authenticateToken);

function userIdOf(req: any): string {
  return req.user.userId;
}

router.get('/:projectId/repos', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const result = await query(
      'SELECT * FROM project_repos WHERE project_id = $1 ORDER BY created_at ASC, name ASC',
      [access.access.projectId]
    );
    res.json({ success: true, data: result.rows.map(mapProjectRepo) });
  } catch (error) {
    console.error('列出 Git 项目错误:', error);
    res.status(500).json({ success: false, error: '列出 Git 项目失败' });
  }
});

router.post('/:projectId/repos', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const name = field(req.body, 'name');
    const gitUrl = field(req.body, 'gitUrl', 'git_url');
    if (!name || !String(name).trim() || gitUrl == null || !String(gitUrl).trim()) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    const existing = await query(
      'SELECT * FROM project_repos WHERE project_id = $1 ORDER BY created_at ASC, name ASC',
      [access.access.projectId]
    );
    const matched = existing.rows.find((row) => gitUrlsMatch(row.git_url, gitUrl));
    if (matched) {
      return res.json({ success: true, data: mapProjectRepo(matched), meta: { alreadyRegistered: true } });
    }
    const result = await query(
      'INSERT INTO project_repos (project_id, name, git_url) VALUES ($1, $2, $3) RETURNING *',
      [access.access.projectId, String(name).trim(), String(gitUrl).trim()]
    );
    res.json({ success: true, data: mapProjectRepo(result.rows[0]), meta: { alreadyRegistered: false } });
  } catch (error) {
    console.error('登记 Git 项目错误:', error);
    res.status(500).json({ success: false, error: '登记 Git 项目失败' });
  }
});

router.post('/:projectId/repos/verify', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const gitUrl = field(req.body, 'gitUrl', 'git_url');
    if (gitUrl == null || !String(gitUrl).trim()) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    const result = await query(
      'SELECT * FROM project_repos WHERE project_id = $1 ORDER BY created_at ASC, name ASC',
      [access.access.projectId]
    );
    const repo = result.rows.find((row) => gitUrlsMatch(row.git_url, gitUrl));
    if (!repo) {
      return res.status(404).json({ success: false, error: '不是该项目组登记的仓库' });
    }
    res.json({ success: true, data: { matched: true, repo: mapProjectRepo(repo) } });
  } catch (error) {
    console.error('核对 Git 项目错误:', error);
    res.status(500).json({ success: false, error: '核对 Git 项目失败' });
  }
});

router.get('/:projectId/requirements', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const result = await query(
      'SELECT * FROM requirements WHERE project_id = $1 ORDER BY updated_at DESC',
      [access.access.projectId]
    );
    res.json({ success: true, data: result.rows.map(mapRequirement) });
  } catch (error) {
    console.error('列出需求错误:', error);
    res.status(500).json({ success: false, error: '列出需求失败' });
  }
});

router.post('/:projectId/requirements', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const title = field(req.body, 'title');
    const description = field(req.body, 'description');
    if (!title || !String(title).trim()) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    let stages = DEFAULT_REQUIREMENT_STAGES;
    const rawStages = field(req.body, 'stages');
    if (rawStages !== undefined) {
      const parsed = parseStageInputs(rawStages);
      if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
      stages = parsed.stages.map(({ name, role }) => ({ name, role }));
    }
    const result = await query(
      `INSERT INTO requirements (project_id, title, description, stages, created_by)
       VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING *`,
      [
        access.access.projectId,
        String(title).trim(),
        description == null ? '' : String(description),
        JSON.stringify(stages),
        userIdOf(req)
      ]
    );
    res.json({ success: true, data: mapRequirement(result.rows[0]) });
  } catch (error) {
    console.error('创建需求错误:', error);
    res.status(500).json({ success: false, error: '创建需求失败' });
  }
});

router.put('/:projectId/requirements/:requirementId', async (req, res) => {
  const client = await getClient();
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const requirementId = req.params.requirementId;
    if (!isUuid(requirementId)) {
      return res.status(400).json({ success: false, error: '需求 ID 无效' });
    }
    const found = await query(
      'SELECT * FROM requirements WHERE id = $1 AND project_id = $2',
      [requirementId, access.access.projectId]
    );
    if (found.rows.length === 0) {
      return res.status(404).json({ success: false, error: '需求不存在' });
    }
    const current = found.rows[0];
    const title = field(req.body, 'title');
    const description = field(req.body, 'description');
    const rawStages = field(req.body, 'stages');
    if (title !== undefined && !String(title).trim()) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }

    let nextStages = normalizeRequirementStages(current.stages);
    let renames: { from: string; to: string }[] = [];
    let deleted: string[] = [];
    if (rawStages !== undefined) {
      const parsed = parseStageInputs(rawStages);
      if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
      const plan = planStageChange(nextStages, parsed.stages);
      if (!plan.ok) return res.status(400).json({ success: false, error: plan.error });
      if (plan.change.deleted.length > 0) {
        const published = await query(
          `SELECT DISTINCT d.stage AS stage
           FROM documents d
           JOIN document_versions v ON v.document_id = d.id
           WHERE d.requirement_id = $1
             AND d.stage = ANY($2::text[])
             AND v.status IN ('completed', 'superseded')`,
          [requirementId, plan.change.deleted]
        );
        if (published.rows.length > 0) {
          const name = published.rows[0].stage;
          return res.status(409).json({ success: false, error: `阶段「${name}」已有已完成文档，不能删除` });
        }
        const blockingFolder = await query(
          `SELECT stage FROM folders
           WHERE project_id = $1 AND parent_type = 'stage' AND parent_id = $2 AND stage = ANY($3::text[])
           LIMIT 1`,
          [access.access.projectId, requirementId, plan.change.deleted]
        );
        if (blockingFolder.rows.length > 0) {
          const name = blockingFolder.rows[0].stage;
          return res.status(409).json({ success: false, error: `阶段「${name}」下还有文件夹，请先删除` });
        }
        const blockingDocument = await query(
          `SELECT parent_stage AS stage FROM documents
           WHERE project_id = $1
             AND author_id IS NULL
             AND parent_type = 'stage'
             AND parent_id = $2
             AND parent_stage = ANY($3::text[])
           LIMIT 1`,
          [access.access.projectId, requirementId, plan.change.deleted]
        );
        if (blockingDocument.rows.length > 0) {
          const name = blockingDocument.rows[0].stage;
          return res.status(409).json({ success: false, error: `阶段「${name}」下还有文档，请先删除` });
        }
      }
      nextStages = plan.change.next;
      renames = plan.change.renames;
      deleted = plan.change.deleted;
    }

    await client.query('BEGIN');
    for (const rename of renames) {
      await client.query(
        'UPDATE documents SET stage = $1, updated_at = CURRENT_TIMESTAMP WHERE requirement_id = $2 AND stage = $3',
        [rename.to, requirementId, rename.from]
      );
    }
    if (rawStages !== undefined) {
      await syncStageTodoLabels(client, requirementId, renames, nextStages, deleted);
    }
    if (renames.length > 0) {
      const folderSync = await syncFoldersForStageChange(
        client,
        access.access.projectId,
        requirementId,
        renames
      );
      if (!folderSync.ok) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error: folderSync.error });
      }
    }
    const updated = await client.query(
      `UPDATE requirements
       SET title = $1, description = $2, stages = $3::jsonb, updated_at = CURRENT_TIMESTAMP
       WHERE id = $4 AND project_id = $5
       RETURNING *`,
      [
        title === undefined ? current.title : String(title).trim(),
        description === undefined ? current.description : String(description),
        JSON.stringify(nextStages),
        requirementId,
        access.access.projectId
      ]
    );
    await client.query('COMMIT');
    res.json({ success: true, data: mapRequirement(updated.rows[0]) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('更新需求阶段错误:', error);
    res.status(500).json({ success: false, error: '更新需求失败' });
  } finally {
    client.release();
  }
});

// 图书馆清单只是查找线索，不创建阶段待办，也不登记领取。
async function roleChecklistHints(projectId: string, teamId: string, role: string) {
  const folders = await query(
    'SELECT id, name, parent_type, parent_id, stage FROM folders WHERE project_id = $1',
    [projectId]
  );
  const paths = computeFolderPaths(folders.rows);
  const roleFolders = [...paths].filter(([, path]) => path.split('/').includes(role)).map(([id]) => id);
  const docs = await query(
    `SELECT d.id, d.title, d.parent_id, d.parent_type, d.parent_stage
     FROM documents d
     WHERE d.project_id = $1 AND d.author_id IS NULL AND d.partition IN ('shared', 'collaborative')
       AND (strpos(lower(d.title), lower($2)) > 0 OR (d.parent_type = 'folder' AND d.parent_id = ANY($3::uuid[])))
       AND (d.title ~* '待办|清单|整改|任务|todo|checklist' OR d.content LIKE '%- [ ]%')
       AND COALESCE((
         SELECT ip.status FROM item_progress ip
         JOIN team_members tm ON tm.user_id = ip.author_id AND tm.team_id = $4
         WHERE ip.item_type = 'document' AND ip.item_id = d.id AND trim(tm.role) = $2
           AND ip.status <> 'reference' AND ip.line IS NULL
         ORDER BY ip.created_at DESC, ip.id DESC LIMIT 1
       ), '') NOT IN ('done', 'blocked')
     ORDER BY d.updated_at DESC, d.id LIMIT 10`,
    [projectId, role, roleFolders, teamId]
  );
  return docs.rows.map(doc => ({
    documentId: doc.id, title: doc.title, path: computeDocumentPath(doc, paths).path
  }));
}

router.get('/:projectId/todos', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const role = access.access.role?.trim();
    if (!role) {
      return res.json({ success: true, data: [] });
    }
    const result = await query(
      `SELECT t.id, t.requirement_id, t.stage, t.role, t.source_version_id, t.status,
              r.title AS requirement_title,
              v.version AS source_version_number,
              v.summary AS source_summary,
              v.status AS source_status,
              v.document_id AS source_document_id,
              d.title AS source_document_title
       FROM stage_todos t
       JOIN requirements r ON r.id = t.requirement_id
       JOIN document_versions v ON v.id = t.source_version_id
       JOIN documents d ON d.id = v.document_id
       WHERE r.project_id = $1 AND t.status = 'open' AND t.role = $2
       ORDER BY t.created_at ASC, t.id ASC`,
      [access.access.projectId, role]
    );
    if (!result.rows.length && req.query.includeRoleHints === '1' && !['其他', '管理员'].includes(role)) {
      const docs = await roleChecklistHints(access.access.projectId, access.access.teamId, role);
      if (docs.length) return res.json({ success: true, data: [], meta: { role, roleDocuments: docs } });
    }
    res.json({ success: true, data: result.rows.map(mapStageTodo) });
  } catch (error) {
    console.error('列出阶段待办错误:', error);
    res.status(500).json({ success: false, error: '列出阶段待办失败' });
  }
});

router.get('/:projectId/docs', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    await abandonStaleDrafts();
    const scope = asString(req.query.scope);
    const requirementId = asString(req.query.requirementId);
    const stage = asString(req.query.stage);
    const includeDrafts = asString(req.query.includeDrafts) === '1';
    const q = asString(req.query.q)?.trim() ?? '';
    const includeContentRaw = (asString(req.query.includeContent) ?? asString(req.query.include_content) ?? '').trim().toLowerCase();
    const includeContent = !['false', '0', 'no'].includes(includeContentRaw);
    if (scope !== 'global' && scope !== 'requirement' && scope !== 'all') {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    if (scope === 'requirement' && !requirementId) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    if (scope === 'requirement' && !isUuid(requirementId)) {
      return res.status(400).json({ success: false, error: '需求 ID 无效' });
    }
    if (scope === 'requirement') {
      const requirement = await query(
        'SELECT id FROM requirements WHERE id = $1 AND project_id = $2',
        [requirementId, access.access.projectId]
      );
      if (requirement.rows.length === 0) {
        return res.status(404).json({ success: false, error: '需求不存在' });
      }
    }

    const docs = scope === 'global'
      ? await query(
        versionedDocumentsSql(
          `WHERE d.project_id = $1 AND d.author_id IS NOT NULL AND d.requirement_id IS NULL AND d.stage IS NULL
           ORDER BY d.updated_at DESC`
        ),
        [access.access.projectId]
      )
      : scope === 'all'
        ? await query(
          versionedDocumentsSql(
            `WHERE d.project_id = $1 AND d.author_id IS NOT NULL
             ORDER BY d.updated_at DESC`
          ),
          [access.access.projectId]
        )
        : await query(
          versionedDocumentsSql(
            `WHERE d.project_id = $1 AND d.author_id IS NOT NULL AND d.requirement_id = $2
               AND ($3::text IS NULL OR d.stage = $3)
             ORDER BY d.updated_at DESC`
          ),
          [access.access.projectId, requirementId, stage ?? null]
        );

    const ids = docs.rows.map((row) => row.id);
    const versions = ids.length === 0
      ? { rows: [] as any[] }
      : await query(
        'SELECT * FROM document_versions WHERE document_id = ANY($1::uuid[]) ORDER BY version ASC',
        [ids]
      );
    const byDocument = new Map<string, any[]>();
    for (const version of versions.rows) {
      const list = byDocument.get(version.document_id) || [];
      list.push(version);
      byDocument.set(version.document_id, list);
    }

    const userId = userIdOf(req);
    const data = [];
    for (const row of docs.rows) {
      const list = byDocument.get(row.id) || [];
      const completed = latestCompleted(list);
      const draft = currentDraft(list);
      const showDraft = maySeeUnpublished(includeDrafts, access.access.isAdmin, row.author_id, userId) && draft;
      if (!completed && !showDraft) continue;
      if (q) {
        const needle = q.toLowerCase();
        const title = String(row.title ?? '').toLowerCase();
        const haystacks = [title];
        for (const version of [completed, showDraft ? draft : null]) {
          if (!version) continue;
          haystacks.push(String(version.summary ?? '').toLowerCase());
          haystacks.push(String(version.body ?? '').toLowerCase());
        }
        if (!haystacks.some((text) => text.includes(needle))) continue;
      }
      const mappedDoc: any = mapVersionedDocument(row, completed, showDraft ? draft : undefined);
      const docPath = row.requirement_id
        ? `${row.stage ? String(row.stage).trim() : '需求'}/${row.title}`
        : `全局/${row.title}`;
      const activeVersion = completed ?? (showDraft ? draft : null);
      const rawBody = String(activeVersion?.body ?? '');
      const summaryText = q
        ? buildSearchSnippet(rawBody || String(activeVersion?.summary ?? ''), q)
        : (activeVersion?.summary ? String(activeVersion.summary) : buildContentSummary(rawBody));
      if (!includeContent) {
        if (mappedDoc.version) mappedDoc.version = { ...mappedDoc.version, body: null };
        if (mappedDoc.draft) mappedDoc.draft = { ...mappedDoc.draft, body: null };
      }
      data.push({
        ...mappedDoc,
        path: docPath,
        charCount: rawBody.length,
        summary: summaryText,
        ...(q ? { snippet: summaryText } : {})
      });
    }
    res.json({ success: true, data });
  } catch (error) {
    console.error('列出文档错误:', error);
    res.status(500).json({ success: false, error: '列出文档失败' });
  }
});


router.get('/:projectId/role-prompt', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);

    const role = normalizeRolePromptRole(asString(req.query.role));
    const names = await query(
      `SELECT p.name AS project_name, t.name AS team_name
       FROM projects p
       JOIN teams t ON t.id = p.team_id
       WHERE p.id = $1`,
      [access.access.projectId]
    );
    const row = names.rows[0];
    const prompt = buildRoleInitialPrompt(role, {
      teamName: row?.team_name ?? null,
      projectName: row?.project_name ?? null
    });
    res.json({ success: true, data: { prompt } });
  } catch (error) {
    console.error('获取角色提示词错误:', error);
    res.status(500).json({ success: false, error: '获取角色提示词失败' });
  }
});

// 图书馆文档和文件夹的扁平树，供桌面端双向同步使用。
// 文档不存 checksum，这里也不现场计算，避免每次同步读全部文件。
router.get('/:projectId/sync-tree', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);

    const folders = await query(
      `SELECT id, name, parent_type, parent_id, stage, updated_at, created_at
       FROM folders
       WHERE project_id = $1
       ORDER BY created_at ASC, name ASC`,
      [access.access.projectId]
    );
    const documents = await query(
      `SELECT id, title, kind, file_name, parent_type, parent_id, parent_stage, file_size, updated_at
       FROM documents
       WHERE project_id = $1
         AND author_id IS NULL
       ORDER BY updated_at DESC`,
      [access.access.projectId]
    );

    const data = [
      ...folders.rows.map(mapSyncFolderNode),
      ...documents.rows.map(mapSyncDocumentNode)
    ];
    res.json({ success: true, data });
  } catch (error) {
    console.error('获取同步目录树错误:', error);
    res.status(500).json({ success: false, error: '获取同步目录树失败' });
  }
});

export default router;
