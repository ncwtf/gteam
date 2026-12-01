import { normalizeRequirementStages } from '@gteam/shared';

interface Queryable {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
}

/**
 * 发布已完成版本时写入阶段待办。
 * 全局文档不产生待办。上一阶段没有已完成版本时，不为下一阶段新建待办。
 * 本阶段自己发布后，把它名下仍开放的待办标成 done。
 */
export async function recordStageTodosOnPublish(
  db: Queryable,
  input: { requirementId: string | null; stage: string | null; sourceVersionId: string }
) {
  if (!input.requirementId || !input.stage) return;

  await db.query(
    `UPDATE stage_todos
     SET status = 'done', updated_at = CURRENT_TIMESTAMP
     WHERE requirement_id = $1 AND stage = $2 AND status = 'open'`,
    [input.requirementId, input.stage]
  );

  const requirement = await db.query(
    'SELECT stages FROM requirements WHERE id = $1',
    [input.requirementId]
  );
  if (requirement.rows.length === 0) return;
  const stages = normalizeRequirementStages(requirement.rows[0].stages);
  const index = stages.findIndex((stage) => stage.name === input.stage);
  if (index < 0 || index >= stages.length - 1) return;

  const previous = stages[index];
  const next = stages[index + 1];
  const completed = await db.query(
    `SELECT v.id
     FROM documents d
     JOIN document_versions v ON v.document_id = d.id
     WHERE d.requirement_id = $1 AND d.stage = $2 AND v.status = 'completed'
     LIMIT 1`,
    [input.requirementId, previous.name]
  );
  if (completed.rows.length === 0) return;

  await db.query(
    `INSERT INTO stage_todos (requirement_id, stage, role, source_version_id, status)
     VALUES ($1, $2, $3, $4, 'open')`,
    [input.requirementId, next.name, next.role, input.sourceVersionId]
  );
}

/** 阶段改名或改角色后，待办跟着阶段对象走，不按写死的下标猜角色。 */
export async function syncStageTodoLabels(
  db: Queryable,
  requirementId: string,
  renames: { from: string; to: string }[],
  stages: { name: string; role: string }[],
  deleted: string[]
) {
  for (const rename of renames) {
    const role = stages.find((stage) => stage.name === rename.to)?.role;
    if (!role) continue;
    await db.query(
      `UPDATE stage_todos
       SET stage = $1, role = $2, updated_at = CURRENT_TIMESTAMP
       WHERE requirement_id = $3 AND stage = $4`,
      [rename.to, role, requirementId, rename.from]
    );
  }
  for (const stage of stages) {
    await db.query(
      `UPDATE stage_todos
       SET role = $1, updated_at = CURRENT_TIMESTAMP
       WHERE requirement_id = $2 AND stage = $3`,
      [stage.role, requirementId, stage.name]
    );
  }
  for (const name of deleted) {
    await db.query(
      `DELETE FROM stage_todos
       WHERE requirement_id = $1 AND stage = $2 AND status = 'open'`,
      [requirementId, name]
    );
  }
}
