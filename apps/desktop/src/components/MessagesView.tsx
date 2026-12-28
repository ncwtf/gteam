import { useEffect, useState } from 'react';
import { AppNotification, Requirement } from '@gteam/shared';
import { createApiClient, useStore } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import { formatDate, normalizeAppNotification, normalizeRequirement } from '../lib/normalize';
import ErrorBanner from './ErrorBanner';
import { collectMentionedUserIds, fetchProjectMembers, insertMention, mentionToken, type TeamMemberInfo } from '../lib/teamMembers';

function MessagesView() {
  const { getActiveConnection, teamData, activeConnectionId } = useStore();
  const connection = getActiveConnection();
  const projects = activeConnectionId ? teamData[activeConnectionId]?.projects || [] : [];
  const [items, setItems] = useState<AppNotification[]>([]);
  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [authorId, setAuthorId] = useState('');
  const [role, setRole] = useState('');
  const [filterRequirementId, setFilterRequirementId] = useState('');
  const [noteRequirementId, setNoteRequirementId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [summary, setSummary] = useState('');
  const [sending, setSending] = useState(false);
  const [members, setMembers] = useState<TeamMemberInfo[]>([]);
  const [mentionUserId, setMentionUserId] = useState('');

  const load = async () => {
    if (!connection?.token) return;
    setLoading(true);
    setError('');
    try {
      const api = createApiClient(connection);
      const response = await api.get('/api/notifications');
      if (response.data?.success === false) throw new Error(response.data.error || '加载提醒失败');
      setItems((response.data?.data || []).map(normalizeAppNotification));
    } catch (err) {
      setError(getApiErrorMessage(err, '加载提醒失败'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [connection?.id, connection?.token]);

  useEffect(() => {
    if (!connection?.token || !projectId) {
      setRequirements([]);
      setMembers([]);
      return;
    }
    const api = createApiClient(connection);
    api.get(`/api/projects/${projectId}/requirements`).then((response) => {
      setRequirements((response.data?.data || []).map(normalizeRequirement));
    }).catch(() => setRequirements([]));
    fetchProjectMembers(connection, projectId).then(setMembers).catch(() => setMembers([]));
  }, [connection?.id, connection?.token, projectId]);

  const markRead = async (id: string) => {
    if (!connection) return;
    try {
      const api = createApiClient(connection);
      const response = await api.post(`/api/notifications/${id}/read`);
      if (response.data?.success === false) throw new Error(response.data.error || '标记已读失败');
      setItems((current) => current.map((item) => (
        item.id === id ? normalizeAppNotification(response.data.data) : item
      )));
    } catch (err) {
      setError(getApiErrorMessage(err, '标记已读失败'));
    }
  };

  const sendNote = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!connection || !projectId || !summary.trim()) {
      setError('请选择项目组并填写提醒');
      return;
    }
    setSending(true);
    setError('');
    try {
      const api = createApiClient(connection);
      const mentionedUserIds = collectMentionedUserIds(summary.trim(), members);
      const response = await api.post(`/api/projects/${projectId}/messages`, {
        summary: summary.trim(),
        ...(noteRequirementId ? { requirementId: noteRequirementId } : {}),
        ...(mentionedUserIds.length ? { mentionedUserIds } : {})
      });
      if (response.data?.success === false) throw new Error(response.data.error || '发送失败');
      setSummary('');
      await load();
    } catch (err) {
      setError(getApiErrorMessage(err, '发送失败'));
    } finally {
      setSending(false);
    }
  };

  const authors = new Map<string, string>();
  const roles = new Set<string>();
  const requirementOptions = new Map<string, string>();
  for (const item of items) {
    if (item.authorId) authors.set(item.authorId, item.authorName || item.authorId);
    if (item.authorRole) roles.add(item.authorRole);
    if (item.requirementId) requirementOptions.set(item.requirementId, item.requirementTitle || item.requirementId);
  }
  const visible = items.filter((item) => (
    (!authorId || item.authorId === authorId)
    && (!role || item.authorRole === role)
    && (!filterRequirementId || item.requirementId === filterRequirementId)
  ));

  if (!connection) return null;

  return (
    <div>
      <div className="header">
        <h1>消息</h1>
      </div>
      <ErrorBanner message={error} />
      <form className="card" onSubmit={(event) => void sendNote(event)}>
        <div className="card-title">写一条短提醒</div>
        <p className="card-content" style={{ marginBottom: 12 }}>短提醒属于项目组，可以指向一个需求，不代替文档正文。</p>
        <div className="form-group">
          <label>项目组</label>
          <select value={projectId} onChange={(event) => { setProjectId(event.target.value); setNoteRequirementId(''); }}>
            <option value="">请选择</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </div>
        <div className="form-group">
          <label>需求</label>
          <select value={noteRequirementId} onChange={(event) => setNoteRequirementId(event.target.value)}>
            <option value="">不指向需求</option>
            {requirements.map((requirement) => (
              <option key={requirement.id} value={requirement.id}>{requirement.title}</option>
            ))}
          </select>
        </div>
        <div className="form-group">
          <label>@ 成员（含 AI）</label>
          <div className="detail-actions">
            <select
              aria-label="选择要 @ 的成员"
              value={mentionUserId}
              onChange={(event) => setMentionUserId(event.target.value)}
              disabled={!members.length}
            >
              <option value="">{members.length ? '选择成员' : '暂无成员'}</option>
              {members.filter((member) => member.canBeMentioned !== false).map((member) => (
                <option key={member.userId} value={member.userId}>
                  {member.name}{member.isAgent ? ' · AI' : ''}{member.role ? ` · ${member.role}` : ''}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!mentionUserId}
              onClick={() => {
                const member = members.find((item) => item.userId === mentionUserId);
                if (!member) return;
                setSummary((current) => insertMention(current, member));
              }}
            >
              插入 @
            </button>
          </div>
          <p className="card-content" style={{ marginTop: 8, color: 'var(--text-secondary)', fontSize: 12 }}>
            插入后会把 {members[0] ? mentionToken(members[0]) : '@昵称'} 写进正文，并随短提醒提交 mentionedUserIds，服务端会发 @ 通知。
          </p>
        </div>
        <div className="form-group">
          <label>内容</label>
          <textarea value={summary} onChange={(event) => setSummary(event.target.value)} />
        </div>
        <button type="submit" className="btn" disabled={sending}>{sending ? '发送中...' : '发送短提醒'}</button>
      </form>

      <div className="detail-actions">
        <select aria-label="按人筛选" value={authorId} onChange={(event) => setAuthorId(event.target.value)}>
          <option value="">全部人</option>
          {[...authors.entries()].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select aria-label="按角色筛选" value={role} onChange={(event) => setRole(event.target.value)}>
          <option value="">全部角色</option>
          {[...roles].map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
        <select aria-label="按需求筛选" value={filterRequirementId} onChange={(event) => setFilterRequirementId(event.target.value)}>
          <option value="">全部需求</option>
          {[...requirementOptions.entries()].map(([id, title]) => <option key={id} value={id}>{title}</option>)}
        </select>
      </div>
      {loading && <div className="loading">加载中...</div>}
      {!loading && visible.length === 0 && <p className="card-content">没有收到提醒。</p>}
      {visible.map((item) => (
        <article key={item.id} className="card">
          <div className="card-title">{item.authorName || item.authorRole || '有人'} · {item.projectName}</div>
          <p className="card-content">
            {item.kind === 'note' ? '短提醒' : '发布'}
            {item.authorRole ? ` · ${item.authorRole}` : ''}
            {item.requirementTitle ? ` · ${item.requirementTitle}` : ' · 全局文档'}
            {item.stage ? ` · ${item.stage}` : ''}
            {item.versionNumber != null ? ` · 版本 ${item.versionNumber}` : ''}
            {item.readAt ? ' · 已读' : ' · 未读'}
          </p>
          <p className="card-content">{item.summary}</p>
          <p className="card-content">{formatDate(item.createdAt)}</p>
          {!item.readAt && (
            <div className="detail-actions">
              <button type="button" className="btn btn-secondary" onClick={() => void markRead(item.id)}>标为已读</button>
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

export default MessagesView;
