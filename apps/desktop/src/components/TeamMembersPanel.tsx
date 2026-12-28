import { useEffect, useMemo, useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { MemberRole } from '@gteam/shared';
import { useStore } from '../store';
import {
  canRegisterTeamAgent,
  fetchConnectedAgents,
  fetchProjectMembers,
  mentionToken,
  mergeMembersWithAgents,
  registerAgentMember,
  type TeamMemberInfo
} from '../lib/teamMembers';
import { WORK_ROLES } from '../lib/memberRole';
import { getApiErrorMessage } from '../lib/apiError';
import ErrorBanner from './ErrorBanner';
import Modal from './Modal';
import { refreshTeamInfo, renameTeam } from '../lib/teamData';
import {
  adminToggleFor,
  canResetMemberPassword,
  fetchTeamMembers,
  resetMemberPassword,
  setMemberAdmin
} from '../lib/memberAdmin';

function TeamMembersPanel({ connection }: { connection: TeamConnection }) {
  const teamData = useStore((state) => state.teamData);
  const projects = teamData[connection.id]?.projects || [];
  const [projectId, setProjectId] = useState(projects[0]?.id || '');
  const [members, setMembers] = useState<TeamMemberInfo[]>([]);
  const [gap, setGap] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState('');
  const [agentName, setAgentName] = useState('');
  const [agentRole, setAgentRole] = useState<string>(MemberRole.Other);
  const [registering, setRegistering] = useState(false);
  const [teamNameDraft, setTeamNameDraft] = useState(connection.teamName || '');
  const [teamNameNotice, setTeamNameNotice] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [adminBusy, setAdminBusy] = useState('');
  const [adminNotice, setAdminNotice] = useState('');
  const [resetTarget, setResetTarget] = useState<TeamMemberInfo | null>(null);
  const [resetCustomPassword, setResetCustomPassword] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState('');
  const [generatedPassword, setGeneratedPassword] = useState('');
  const [copiedTempPassword, setCopiedTempPassword] = useState(false);
  const membersEvent = useStore((state) => state.teamData[connection.id]?.lastMembersEvent);

  useEffect(() => {
    setTeamNameDraft(connection.teamName || '');
  }, [connection.id, connection.teamName]);

  useEffect(() => {
    void refreshTeamInfo(connection);
  }, [connection.id, connection.token]);

  const saveTeamName = async (event: React.FormEvent) => {
    event.preventDefault();
    const next = teamNameDraft.trim();
    if (!next || next === connection.teamName) return;
    setRenaming(true);
    setTeamNameNotice('');
    try {
      const saved = await renameTeam(connection, next);
      setTeamNameNotice(`团队名称已改为「${saved}」，其他成员的客户端会自动刷新。`);
    } catch (err) {
      setTeamNameNotice(getApiErrorMessage(err, '修改团队名称失败'));
    } finally {
      setRenaming(false);
    }
  };

  useEffect(() => {
    if (!projectId && projects[0]?.id) setProjectId(projects[0].id);
  }, [projects, projectId]);

  const load = async () => {
    if (!connection.token) {
      setMembers([]);
      return;
    }
    setLoading(true);
    setError('');
    setGap('');
    try {
      // 优先按团队取成员：团队还没有项目组（或项目组都删了）时也能看到成员、设置管理员
      let memberList = await fetchTeamMembers(connection);
      if (memberList === null) {
        if (!projectId) {
          setMembers([]);
          return;
        }
        memberList = await fetchProjectMembers(connection, projectId);
      }
      const agentResult = await fetchConnectedAgents(connection);
      setMembers(mergeMembersWithAgents(memberList, agentResult.agents));
      if (agentResult.unavailableReason) setGap(agentResult.unavailableReason);
    } catch (err) {
      setError(getApiErrorMessage(err, '加载成员失败'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [connection.id, connection.token, connection.teamId, projectId, membersEvent]);

  const toggleAdmin = async (member: TeamMemberInfo) => {
    const toggle = adminToggleFor(connection, member);
    if (!toggle.show) return;
    setAdminBusy(member.userId);
    setAdminNotice('');
    setError('');
    try {
      await setMemberAdmin(connection, member.userId, toggle.nextIsAdmin);
      setAdminNotice(
        toggle.nextIsAdmin
          ? `已把「${member.name}」设为管理员，对方的客户端会自动刷新。`
          : `已取消「${member.name}」的管理员身份，对方的客户端会自动刷新。`
      );
      await load();
      // 改的是自己（自己取消管理员）时，本机的管理员界面也要立刻更新
      await refreshTeamInfo(connection);
    } catch (err) {
      setError(getApiErrorMessage(err, '修改管理员身份失败'));
    } finally {
      setAdminBusy('');
    }
  };

  const openResetModal = (member: TeamMemberInfo) => {
    setResetTarget(member);
    setResetCustomPassword('');
    setResetError('');
    setGeneratedPassword('');
    setCopiedTempPassword(false);
  };

  const closeResetModal = () => {
    if (resetBusy) return;
    setResetTarget(null);
    setResetCustomPassword('');
    setResetError('');
    setGeneratedPassword('');
    setCopiedTempPassword(false);
  };

  const submitResetPassword = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!resetTarget) return;
    setResetBusy(true);
    setResetError('');
    try {
      const result = await resetMemberPassword(
        connection,
        resetTarget.userId,
        resetCustomPassword || undefined
      );
      if (result.temporaryPassword) {
        setGeneratedPassword(result.temporaryPassword);
        setAdminNotice(`已为「${resetTarget.name}」生成一次性临时密码，对方原有登录状态已失效。`);
      } else {
        setAdminNotice(`已重置「${resetTarget.name}」的密码，对方原有登录状态已失效。`);
        setResetTarget(null);
        setResetCustomPassword('');
      }
    } catch (err) {
      setResetError(getApiErrorMessage(err, '重置密码失败'));
    } finally {
      setResetBusy(false);
    }
  };

  const copyTempPassword = async () => {
    if (!generatedPassword) return;
    try {
      await navigator.clipboard.writeText(generatedPassword);
      setCopiedTempPassword(true);
      window.setTimeout(() => setCopiedTempPassword(false), 1800);
    } catch {
      setResetError('复制临时密码失败，请手动选中复制');
    }
  };

  const agents = useMemo(() => members.filter((item) => item.isAgent), [members]);
  const humans = useMemo(() => members.filter((item) => !item.isAgent), [members]);
  const canRegister = canRegisterTeamAgent(connection);

  const copyMention = async (member: TeamMemberInfo) => {
    const token = mentionToken(member);
    try {
      await navigator.clipboard.writeText(token);
      setCopied(member.userId);
      window.setTimeout(() => setCopied(''), 1500);
    } catch {
      setError('复制 @ 失败');
    }
  };

  const registerAgent = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canRegisterTeamAgent(connection)) {
      setError('只有管理员可以登记 AI 成员');
      return;
    }
    if (!agentName.trim()) {
      setError('请填写 AI 名称');
      return;
    }
    setRegistering(true);
    setError('');
    try {
      await registerAgentMember(connection, {
        name: agentName.trim(),
        role: agentRole || MemberRole.Other,
        teamId: connection.teamId
      });
      setAgentName('');
      await load();
    } catch (err) {
      setError(getApiErrorMessage(err, '登记 AI 成员失败'));
    } finally {
      setRegistering(false);
    }
  };

  return (
    <div>
      <form className="card team-name-card" style={{ marginBottom: 16 }} onSubmit={(event) => void saveTeamName(event)}>
        <div className="card-title">团队名称</div>
        {connection.isAdmin ? (
          <>
            <div className="form-group">
              <input
                value={teamNameDraft}
                onChange={(event) => setTeamNameDraft(event.target.value)}
                maxLength={100}
                aria-label="团队名称"
              />
            </div>
            <button
              type="submit"
              className="btn btn-sm"
              disabled={renaming || !teamNameDraft.trim() || teamNameDraft.trim() === connection.teamName}
            >
              {renaming ? '保存中...' : '保存团队名称'}
            </button>
          </>
        ) : (
          <div className="card-content">{connection.teamName}（仅团队管理员可修改）</div>
        )}
        {teamNameNotice && <div className="card-content" role="status" style={{ marginTop: 8 }}>{teamNameNotice}</div>}
      </form>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-title">正式成员（含已连接的 AI）</div>
        <div className="card-content" style={{ color: 'var(--text-secondary)', lineHeight: 1.6, marginBottom: 12 }}>
          AI 作为正式成员出现：带 isAgent/kind 与 @ 标签，可被 @、可被分活。工作角色不是管理员权限。
        </div>
        <div className="form-group">
          <label>项目组</label>
          <select value={projectId} onChange={(event) => setProjectId(event.target.value)} disabled={!projects.length}>
            {projects.length === 0 && <option value="">暂无项目组</option>}
            {projects.map((project) => (
              <option key={project.id} value={project.id}>{project.name}</option>
            ))}
          </select>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={loading || !projectId}>
          {loading ? '刷新中...' : '刷新'}
        </button>
      </div>

      {canRegister && (
        <form className="card" style={{ marginBottom: 16 }} onSubmit={(event) => void registerAgent(event)}>
          <div className="card-title">登记 AI 成员</div>
          <div className="card-content" style={{ color: 'var(--text-secondary)', lineHeight: 1.6, marginBottom: 12 }}>
            仅管理员可调用 POST /api/agents；同名会复用已有成员。
          </div>
          <div className="form-group">
            <label>名称</label>
            <input value={agentName} onChange={(event) => setAgentName(event.target.value)} placeholder="例如 Cursor" />
          </div>
          <div className="form-group">
            <label>工作角色</label>
            <select value={agentRole} onChange={(event) => setAgentRole(event.target.value)}>
              {WORK_ROLES.map((role) => (
                <option key={role} value={role}>{role}</option>
              ))}
            </select>
          </div>
          <button type="submit" className="btn" disabled={registering || !agentName.trim()}>
            {registering ? '登记中...' : '登记 AI'}
          </button>
        </form>
      )}

      {adminNotice && (
        <div className="card-content" role="status" style={{ marginBottom: 12 }}>{adminNotice}</div>
      )}
      <ErrorBanner message={error} />
      {gap && (
        <div className="card" style={{ marginBottom: 16, background: 'var(--bg-secondary)', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
          {gap}
        </div>
      )}

      {loading && <div className="loading">加载成员...</div>}

      {!loading && (
        <>
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="card-title">人员（{humans.length}）</div>
            {humans.length === 0 ? (
              <div className="card-content">这个项目组还没有人员成员。</div>
            ) : (
              humans.map((member) => {
                const toggle = adminToggleFor(connection, member);
                const showReset = canResetMemberPassword(connection, member);
                return (
                  <div key={member.userId} className="sync-path-row">
                    <div>
                      <div className="sync-path-name">
                        {member.name}
                        {member.isOwner ? ' · 所有者' : member.isAdmin ? ' · 管理员' : ''}
                        {member.userId === connection.userId ? ' · 我' : ''}
                      </div>
                      <div className="sync-path-value">
                        角色：{member.role || '未设置'} · {mentionToken(member)} · {member.kind || 'human'}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {showReset && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          data-testid={`reset-password-${member.userId}`}
                          onClick={() => openResetModal(member)}
                        >
                          重置密码
                        </button>
                      )}
                      {toggle.show && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          data-testid={`admin-toggle-${member.userId}`}
                          disabled={adminBusy === member.userId}
                          onClick={() => void toggleAdmin(member)}
                        >
                          {adminBusy === member.userId ? '处理中...' : toggle.label}
                        </button>
                      )}
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyMention(member)}>
                        {copied === member.userId ? '已复制' : '复制 @'}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="card">
            <div className="card-title">AI 成员（{agents.length}）</div>
            {agents.length === 0 ? (
              <div className="card-content" style={{ lineHeight: 1.6 }}>
                还没有 AI 正式成员。可在上方登记，或等 MCP 连上后出现在成员列表（带 isAgent/kind）。
              </div>
            ) : (
              agents.map((member) => (
                <div key={member.userId} className="sync-path-row">
                  <div>
                    <div className="sync-path-name">{member.name} · AI</div>
                    <div className="sync-path-value">
                      角色：{member.role || '未设置'} · {mentionToken(member)}
                      {member.canBeAssigned ? ' · 可分活' : ''}
                      {member.canBeMentioned ? ' · 可 @' : ''}
                      {' · '}{member.kind || 'agent'}
                    </div>
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyMention(member)}>
                    {copied === member.userId ? '已复制' : '复制 @'}
                  </button>
                </div>
              ))
            )}
          </div>
        </>
      )}

      {resetTarget && (
        <Modal title={`重置密码 · ${resetTarget.name}`} onClose={closeResetModal}>
          {generatedPassword ? (
            <div>
              <p style={{ marginTop: 0, fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                已为 <strong>{resetTarget.name}</strong> 生成一次性临时密码，对方在所有设备上的原有登录态已立即失效。该密码仅显示这一次，请复制并安全发送给对方：
              </p>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '10px 12px',
                  borderRadius: 8,
                  backgroundColor: 'var(--bg-secondary)',
                  fontFamily: 'monospace',
                  fontSize: 15,
                  wordBreak: 'break-all',
                  marginBottom: 16
                }}
              >
                <span style={{ flex: 1 }}>{generatedPassword}</span>
                <button type="button" className="btn btn-sm" onClick={() => void copyTempPassword()}>
                  {copiedTempPassword ? '已复制' : '复制密码'}
                </button>
              </div>
              {resetError && <div className="error" style={{ marginBottom: 12 }}>{resetError}</div>}
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button type="button" className="btn" onClick={closeResetModal}>
                  我已记下，关闭
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={(event) => void submitResetPassword(event)}>
              <p style={{ marginTop: 0, fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                重置后，<strong>{resetTarget.name}</strong> 的旧登录令牌和在线连接会立即失效，需要使用新密码重新登录。
              </p>
              {resetError && <div className="error" style={{ marginBottom: 12 }}>{resetError}</div>}
              <div className="form-group">
                <label>新密码（可选，留空由服务器自动生成 16 位一次性强随机密码）</label>
                <input
                  type="password"
                  value={resetCustomPassword}
                  onChange={(event) => setResetCustomPassword(event.target.value)}
                  placeholder="留空自动生成，或输入至少 8 位新密码"
                  minLength={8}
                  maxLength={128}
                  autoComplete="new-password"
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn btn-secondary" onClick={closeResetModal} disabled={resetBusy}>
                  取消
                </button>
                <button type="submit" className="btn btn-danger" disabled={resetBusy}>
                  {resetBusy ? '重置中...' : resetCustomPassword ? '确认设为该密码' : '生成临时密码并重置'}
                </button>
              </div>
            </form>
          )}
        </Modal>
      )}
    </div>
  );
}

export default TeamMembersPanel;
