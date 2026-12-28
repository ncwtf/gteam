import {
  AGENT_TOKEN_SCOPES,
  AGENT_TOKEN_TYPE,
  agentTokenAllows,
  isAgentScopedToken,
  signAgentToken
} from './auth';
import jwt from 'jsonwebtoken';

const SECRET = 'dev-secret-change-in-production';

describe('AI MCP 令牌允许名单', () => {
  const agentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const adminId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const docId = '11111111-1111-4111-8111-111111111111';
  const projectId = '22222222-2222-4222-8222-222222222222';

  it('签发带 tokenType 与 scopes，不是普通用户 JWT', () => {
    const token = signAgentToken(
      { id: agentId, email: 'agent@agents.gteam.invalid' },
      { issuedBy: adminId }
    );
    const payload = jwt.verify(token, SECRET) as any;
    expect(payload.userId).toBe(agentId);
    expect(payload.tokenType).toBe(AGENT_TOKEN_TYPE);
    expect(payload.scopes).toEqual([...AGENT_TOKEN_SCOPES]);
    expect(payload.issuedBy).toBe(adminId);
    expect(payload.kind).toBe('agent');
    expect(isAgentScopedToken(payload)).toBe(true);
    expect(isAgentScopedToken({ userId: adminId, email: 'a@b.c' })).toBe(false);
  });

  it('允许文档搜读写与上报动态', () => {
    const scopes = [...AGENT_TOKEN_SCOPES];
    expect(agentTokenAllows('GET', `/api/projects/${projectId}/docs?q=登录`, scopes)).toBe(true);
    expect(agentTokenAllows('GET', `/api/docs/${docId}`, scopes)).toBe(true);
    expect(agentTokenAllows('POST', '/api/docs', scopes)).toBe(true);
    expect(agentTokenAllows('PATCH', `/api/docs/${docId}`, scopes)).toBe(true);
    expect(agentTokenAllows('GET', `/api/documents?projectId=${projectId}&q=x`, scopes)).toBe(true);
    expect(agentTokenAllows('POST', '/api/documents', scopes)).toBe(true);
    expect(agentTokenAllows('PUT', `/api/documents/${docId}`, scopes)).toBe(true);
    expect(agentTokenAllows('GET', `/api/documents/${docId}/content`, scopes)).toBe(true);
    expect(agentTokenAllows('POST', '/api/agents/activity', scopes)).toBe(true);
  });

  it('名单外接口一律拒绝（不靠拒绝名单枚举）', () => {
    const scopes = [...AGENT_TOKEN_SCOPES];
    const denied = [
      ['POST', '/api/agents/token'],
      ['POST', '/api/agents'],
      ['GET', '/api/agents'],
      ['GET', '/api/agents/activity'],
      ['PUT', '/api/auth/member-role'],
      ['POST', '/api/auth/create-invite'],
      ['GET', '/api/issues'],
      ['POST', '/api/issues'],
      ['GET', `/api/projects/${projectId}/requirements`],
      ['POST', `/api/projects/${projectId}/folders`],
      ['DELETE', `/api/documents/${docId}`],
      ['POST', `/api/docs/${docId}/publish`],
      ['POST', '/api/feedback'],
      ['GET', '/api/notifications']
    ] as const;
    for (const [method, url] of denied) {
      expect(agentTokenAllows(method, url, scopes)).toBe(false);
    }
  });

  it('缺少对应 scope 时即使路径匹配也不放行', () => {
    expect(agentTokenAllows('POST', '/api/agents/activity', ['docs'])).toBe(false);
    expect(agentTokenAllows('GET', `/api/docs/${docId}`, ['activity'])).toBe(false);
    expect(agentTokenAllows('GET', `/api/docs/${docId}`, [])).toBe(false);
  });
});
