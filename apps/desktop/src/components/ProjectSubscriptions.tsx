import { useEffect, useState } from 'react';
import { Requirement, Subscription, TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import { normalizeSubscription } from '../lib/normalize';

interface Member {
  userId: string;
  name: string;
  role: string | null;
}

function ProjectSubscriptions({
  projectId,
  connection,
  requirements
}: {
  projectId: string;
  connection: TeamConnection;
  requirements: Requirement[];
}) {
  const [members, setMembers] = useState<Member[]>([]);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [error, setError] = useState('');
  const [requirementId, setRequirementId] = useState('');

  const load = async () => {
    const api = createApiClient(connection);
    const [memberRes, subRes] = await Promise.all([
      api.get(`/api/projects/${projectId}/members`),
      api.get(`/api/projects/${projectId}/subscriptions`)
    ]);
    if (memberRes.data?.success === false) throw new Error(memberRes.data.error || '加载成员失败');
    if (subRes.data?.success === false) throw new Error(subRes.data.error || '加载订阅失败');
    setMembers(memberRes.data?.data || []);
    setSubscriptions((subRes.data?.data || []).map(normalizeSubscription));
  };

  useEffect(() => {
    let cancelled = false;
    setError('');
    load().catch((err) => {
      if (!cancelled) setError(getApiErrorMessage(err, '加载订阅失败'));
    });
    return () => {
      cancelled = true;
    };
  }, [projectId, connection.id, connection.token]);

  const scoped = (item: Subscription) => (item.requirementId || '') === requirementId;

  const findUserSub = (userId: string) => subscriptions.find((item) => (
    scoped(item) && item.targetUserId === userId && !item.targetRole
  ));

  const findRoleSub = (role: string) => subscriptions.find((item) => (
    scoped(item) && item.targetRole === role && !item.targetUserId
  ));

  const toggle = async (current: Subscription | undefined, body: Record<string, string>) => {
    setError('');
    try {
      const api = createApiClient(connection);
      if (current) {
        const response = await api.delete(`/api/subscriptions/${current.id}`);
        if (response.data?.success === false) throw new Error(response.data.error || '取消订阅失败');
      } else {
        const response = await api.post(`/api/projects/${projectId}/subscriptions`, {
          ...body,
          ...(requirementId ? { requirementId } : {})
        });
        if (response.data?.success === false) throw new Error(response.data.error || '订阅失败');
      }
      await load();
    } catch (err) {
      setError(getApiErrorMessage(err, '更新订阅失败'));
    }
  };

  const roles = [...new Set(members.map((member) => member.role).filter((role): role is string => !!role))];

  return (
    <div>
      <h2 className="section-title">订阅</h2>
      <p className="card-content" style={{ marginBottom: 12 }}>
        默认不接收整个项目组。打开某个人，会在他发布文档或写短提醒时提醒你。打开某个角色，会在这个角色的成员发布文档时提醒你。
      </p>
      {error && <div className="error">{error}</div>}
      <div className="form-group">
        <label>限定需求</label>
        <select value={requirementId} onChange={(event) => setRequirementId(event.target.value)}>
          <option value="">整个项目组</option>
          {requirements.map((requirement) => (
            <option key={requirement.id} value={requirement.id}>{requirement.title}</option>
          ))}
        </select>
      </div>
      {members.map((member) => (
        <label key={member.userId} className="card" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            type="checkbox"
            checked={!!findUserSub(member.userId)}
            onChange={() => void toggle(findUserSub(member.userId), { targetUserId: member.userId })}
          />
          <span>{member.name}{member.role ? ` · ${member.role}` : ''}</span>
        </label>
      ))}
      {roles.map((role) => (
        <label key={role} className="card" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            type="checkbox"
            checked={!!findRoleSub(role)}
            onChange={() => void toggle(findRoleSub(role), { targetRole: role })}
          />
          <span>角色 {role} 的发布</span>
        </label>
      ))}
    </div>
  );
}

export default ProjectSubscriptions;
