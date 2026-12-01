import { DEFAULT_REQUIREMENT_STAGES, RequirementStage } from './types.js';

const ROLE_BY_NAME = new Map(DEFAULT_REQUIREMENT_STAGES.map((stage) => [stage.name, stage.role]));

function copyDefaults(): RequirementStage[] {
  return DEFAULT_REQUIREMENT_STAGES.map((stage) => ({ ...stage }));
}

/** 读出阶段。缺省或空值用默认四段；历史字符串数组转成带角色的对象。 */
export function normalizeRequirementStages(value: unknown): RequirementStage[] {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return copyDefaults();
    }
  }
  if (!Array.isArray(raw) || raw.length === 0) return copyDefaults();

  const stages: RequirementStage[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const name = item.trim();
      if (!name) continue;
      stages.push({ name, role: ROLE_BY_NAME.get(name) || '其他' });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const record = item as { name?: unknown; role?: unknown };
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (!name) continue;
    const role = typeof record.role === 'string' ? record.role.trim() : '';
    stages.push({ name, role: role || ROLE_BY_NAME.get(name) || '其他' });
  }
  return stages.length > 0 ? stages : copyDefaults();
}
