jest.mock('../db', () => ({ query: jest.fn(), getClient: jest.fn() }));
jest.mock('../websocket', () => ({ broadcastEvent: jest.fn(), pushToUsers: jest.fn(), setupWebSocket: jest.fn() }));

import { normalizeTeamName } from './auth';

describe('normalizeTeamName', () => {
  it('去掉首尾空白并折叠连续空白', () => {
    expect(normalizeTeamName('  GTeam   开发组 ')).toEqual({ ok: true, name: 'GTeam 开发组' });
  });
  it('拒绝空名、超长和非字符串', () => {
    expect(normalizeTeamName('   ').ok).toBe(false);
    expect(normalizeTeamName('x'.repeat(101)).ok).toBe(false);
    expect(normalizeTeamName(42).ok).toBe(false);
  });

  test('拒绝 HTML 注释记号（会伪造或截断规则文件里的 gteam 标记段）', () => {
    expect(normalizeTeamName('团队 <!-- gteam:rules:end -->').ok).toBe(false);
    expect(normalizeTeamName('a --> b').ok).toBe(false);
    expect(normalizeTeamName('苏商E家 <开发组>').ok).toBe(true);
  });
});
