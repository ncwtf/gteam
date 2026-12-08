import { useEffect, useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import {
  WORK_ROLES,
  fetchMyWorkRole,
  fetchTeamWorkRoles,
  setMyWorkRole,
  type TeamWorkRole
} from '../lib/memberRole';
import { buildRoleInitialPrompt } from '../lib/rolePrompts';
import { configureIde } from '../lib/ideConfig';
import { useStore } from '../store';

type RoleOnboardingModalProps = {
  connection: TeamConnection;
  open: boolean;
  onClose: () => void;
  isAdmin?: boolean;
};

function RoleOnboardingModal({ connection, open, onClose, isAdmin }: RoleOnboardingModalProps) {
  const [roles, setRoles] = useState<TeamWorkRole[]>([]);
  const [role, setRole] = useState('');
  const [prompt, setPrompt] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newRoleName, setNewRoleName] = useState('');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await fetchTeamWorkRoles(connection);
        if (cancelled) return;
        setRoles(list);
        const mine = await fetchMyWorkRole(connection);
        const initial = mine || list[0]?.name || WORK_ROLES[0];
        setRole(initial);
        if (!cancelled) setPrompt(buildRoleInitialPrompt(initial, { teamName: connection.teamName }));
      } catch (error) {
        if (!cancelled) setNotice(getApiErrorMessage(error, '加载角色失败'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, connection.id, connection.token]);

  useEffect(() => {
    if (!open || !role) return;
    setPrompt(buildRoleInitialPrompt(role, { teamName: connection.teamName }));
  }, [role]);

  if (!open) return null;

  const saveRole = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await setMyWorkRole(connection, role);
      setNotice('角色已保存。');
    } catch (error) {
      setNotice(getApiErrorMessage(error, '保存角色失败'));
    } finally {
      setBusy(false);
    }
  };

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setNotice('提示词已复制，可粘贴到 IDE 初始化 MCP。');
    } catch {
      setNotice('复制失败，请手动复制。');
    }
  };

  const configureMcp = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const connections = useStore.getState().connections || [connection];
      const result = await configureIde('cursor', connections, connection.id);
      setNotice(result.message || (result.success ? '已写入 IDE MCP 配置。' : '配置 MCP 失败'));
    } catch (error) {
      setNotice(getApiErrorMessage(error, '配置 MCP 失败，也可到设置页手动配置'));
    } finally {
      setBusy(false);
    }
  };

  const addRole = async () => {
    const name = newRoleName.trim();
    if (!name) return;
    setBusy(true);
    try {
      const api = createApiClient(connection);
      const response = await api.post(`/api/teams/${connection.teamId}/work-roles`, { name });
      if (response.data?.success === false) throw new Error(response.data.error || '添加失败');
      const list = await fetchTeamWorkRoles(connection);
      setRoles(list);
      setNewRoleName('');
      setNotice('已添加角色。');
    } catch (error) {
      setNotice(getApiErrorMessage(error, '添加角色失败'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="role-onboarding-backdrop" role="dialog" aria-label="角色与使用教程">
      <div className="role-onboarding-modal">
        <div className="role-onboarding-header">
          <strong>角色与使用教程</strong>
          <button type="button" className="btn btn-secondary" onClick={onClose}>关闭</button>
        </div>
        <div className="role-onboarding-grid">
          <section>
            <h3>① 选角色</h3>
            <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="工作角色">
              {(roles.length ? roles.map((r) => r.name) : WORK_ROLES).map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
            <button type="button" className="btn" onClick={() => void saveRole()} disabled={busy || !role}>保存角色</button>
            {isAdmin && (
              <div className="role-onboarding-admin">
                <input value={newRoleName} onChange={(e) => setNewRoleName(e.target.value)} placeholder="新角色名" aria-label="新角色名" />
                <button type="button" className="btn btn-secondary" onClick={() => void addRole()} disabled={busy}>添加角色</button>
              </div>
            )}
          </section>
          <section>
            <h3>② 配置 MCP 到 IDE</h3>
            <p>把当前团队的 MCP 写入 Cursor 等 IDE，令牌进系统凭据库。</p>
            <button type="button" className="btn" onClick={() => void configureMcp()} disabled={busy}>写入 IDE 配置</button>
          </section>
          <section>
            <h3>③ 复制提示词</h3>
            <textarea value={prompt} readOnly rows={10} aria-label="角色初始提示词" />
            <button type="button" className="btn" onClick={() => void copyPrompt()}>复制提示词</button>
          </section>
        </div>
        {notice && <div className="task-list-notice" role="status">{notice}</div>}
      </div>
    </div>
  );
}

export default RoleOnboardingModal;
