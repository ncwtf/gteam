import { DEFAULT_REQUIREMENT_STAGES, normalizeRequirementStages } from '@gteam/shared';
import { parseStageInputs, planStageChange } from './stages';

describe('需求阶段', () => {
  it('默认四段是带角色的对象', () => {
    expect(DEFAULT_REQUIREMENT_STAGES).toEqual([
      { name: '产品原型', role: '产品' },
      { name: 'UI设计', role: 'UI' },
      { name: '后端接口', role: '后端' },
      { name: '前端开发', role: '前端' }
    ]);
    expect(normalizeRequirementStages(undefined)).toEqual(DEFAULT_REQUIREMENT_STAGES);
  });

  it('拒绝纯字符串数组', () => {
    const parsed = parseStageInputs(['产品原型', 'UI设计']);
    expect(parsed.ok).toBe(false);
  });

  it('可以改名、调序，并算出被删除的阶段', () => {
    const current = normalizeRequirementStages(undefined);
    const parsed = parseStageInputs([
      { name: '产品原型', role: '产品' },
      { name: '前端开发', role: '前端' },
      { name: '界面', role: 'UI', previousName: 'UI设计' },
      { name: '联调', role: '测试' }
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const plan = planStageChange(current, parsed.stages);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.change.renames).toEqual([{ from: 'UI设计', to: '界面' }]);
    expect(plan.change.deleted).toEqual(['后端接口']);
    expect(plan.change.next.map((stage) => stage.name)).toEqual(['产品原型', '前端开发', '界面', '联调']);
  });
});
