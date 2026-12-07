import { useEffect, useMemo, useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { useStore } from '../store';
import {
  fetchConnectedAgents,
  fetchProjectMembers,
  mentionToken,
  mergeMembersWithAgents,
  type TeamMemberInfo
} from '../lib/teamMembers';
import { getApiErrorMessage } from '../lib/apiError';
import ErrorBanner from './ErrorBanner';

function TeamMembersPanel({ connection }: { connection: TeamConnection }) {
  const teamData = useStore((state) => state.teamData);
  const projects = teamData[connection.id]?.projects || [];
  const [projectId, setProjectId] = useState(projects[0]?.id || '');
  const [members, setMembers] = useState<TeamMemberInfo[]>([]);
  const [gap, setGap] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState('');

  useEffect(() => {
    if (!projectId && projects[0]?.id) setProjectId(projects[0].id);
  }, [projects, projectId]);

  const load = async () => {
    if (!connection.token || !projectId) {
      setMembers([]);
      return;
    }
    setLoading(true);
    setError('');
    setGap('');
    try {
      const [memberList, agentResult] = await Promise.all([
        fetchProjectMembers(connection, projectId),
        fetchConnectedAgents(connection)
      ]);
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
  }, [connection.id, connection.token, projectId]);

  const agents = useMemo(() => members.filter((item) => item.isAgent), [members]);
  const humans = useMemo(() => members.filter((item) => !item.isAgent), [members]);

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

  return (
    <div>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-title">正式成员（含已连接的 AI）</div>
        <div className="card-content" style={{ color: 'var(--text-secondary)', lineHeight: 1.6, marginBottom: 12 }}>
          AI 连上 MCP 后应作为正式成员出现：有工作角色与权限，可被 @，可被分活。工作角色不是管理员权限。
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
              humans.map((member) => (
                <div key={member.userId} className="sync-path-row">
                  <div>
                    <div className="sync-path-name">{member.name}{member.isAdmin ? ' · 管理员' : ''}</div>
                    <div className="sync-path-value">角色：{member.role || '未设置'} · {member.userId}</div>
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyMention(member)}>
                    {copied === member.userId ? '已复制' : '复制 @'}
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="card">
            <div className="card-title">AI 成员（{agents.length}）</div>
            {agents.length === 0 ? (
              <div className="card-content" style={{ lineHeight: 1.6 }}>
                还没有识别到 AI 正式成员。成员接口若返回 isAgent/kind=agent 会显示在这里；完整注册仍需服务端 AI 成员列表接口。
              </div>
            ) : (
              agents.map((member) => (
                <div key={member.userId} className="sync-path-row">
                  <div>
                    <div className="sync-path-name">{member.name} · AI</div>
                    <div className="sync-path-value">角色：{member.role || '未设置'} · 可 @、可分活 · {member.userId}</div>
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
    </div>
  );
}

export default TeamMembersPanel;
