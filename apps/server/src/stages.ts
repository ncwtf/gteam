import { RequirementStage } from '@gteam/shared';

export interface StageInput {
  name: string;
  role: string;
  previousName?: string;
}

export interface StageChange {
  next: RequirementStage[];
  deleted: string[];
  renames: { from: string; to: string }[];
}

/** 写入时拒绝纯字符串。阶段必须是 { name, role }。 */
export function parseStageInputs(value: unknown): { ok: true; stages: StageInput[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) {
    return { ok: false, error: '阶段必须是带名称和角色的对象数组' };
  }
  if (value.length === 0) {
    return { ok: false, error: '至少保留一个阶段' };
  }
  const stages: StageInput[] = [];
  const names = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: '阶段必须包含名称和角色' };
    }
    const record = item as { name?: unknown; role?: unknown; previousName?: unknown; previous_name?: unknown };
    if (typeof record.name !== 'string' || typeof record.role !== 'string') {
      return { ok: false, error: '阶段必须包含名称和角色' };
    }
    const name = record.name.trim();
    const role = record.role.trim();
    if (!name || !role) {
      return { ok: false, error: '阶段必须包含名称和角色' };
    }
    if (names.has(name)) {
      return { ok: false, error: '阶段名称不能重复' };
    }
    names.add(name);
    const previousRaw = record.previousName ?? record.previous_name;
    const previousName = typeof previousRaw === 'string' && previousRaw.trim() ? previousRaw.trim() : undefined;
    stages.push({ name, role, previousName });
  }
  return { ok: true, stages };
}

export function planStageChange(
  current: RequirementStage[],
  incoming: StageInput[]
): { ok: true; change: StageChange } | { ok: false; error: string } {
  const currentNames = new Set(current.map((stage) => stage.name));
  const renames: { from: string; to: string }[] = [];
  const renamedFrom = new Set<string>();

  for (const stage of incoming) {
    if (!stage.previousName || stage.previousName === stage.name) continue;
    if (!currentNames.has(stage.previousName)) {
      return { ok: false, error: `阶段「${stage.previousName}」不存在` };
    }
    if (renamedFrom.has(stage.previousName)) {
      return { ok: false, error: '同一阶段不能改名两次' };
    }
    const taken = incoming.some((item) => item.name === stage.previousName && item !== stage);
    if (taken) {
      return { ok: false, error: '阶段名称不能重复' };
    }
    renamedFrom.add(stage.previousName);
    renames.push({ from: stage.previousName, to: stage.name });
  }

  const nextNames = new Set(incoming.map((stage) => stage.name));
  const deleted = current
    .map((stage) => stage.name)
    .filter((name) => !nextNames.has(name) && !renamedFrom.has(name));

  return {
    ok: true,
    change: {
      next: incoming.map(({ name, role }) => ({ name, role })),
      deleted,
      renames
    }
  };
}
