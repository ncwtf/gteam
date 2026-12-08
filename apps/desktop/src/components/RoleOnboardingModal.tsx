import { useEffect, useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from '../lib/apiError';
import {
  WORK_ROLES,
  createTeamWorkRole,
  deleteTeamWorkRole,
  fetchMyWorkRole,
  fetchTeamWorkRoles,
  setMyWorkRole,
  updateTeamWorkRole,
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
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');

  const reloadRoles = async () => {
    const list = await fetchTeamWorkRoles(connection);
    setRoles(list);
    return list;
  };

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
      await createTeamWorkRole(connection, name);
      const list = await reloadRoles();
      setNewRoleName('');
      if (!role && list[0]?.name) setRole(list[0].name);
      setNotice('已添加角色。');
    } catch (error) {
      setNotice(getApiErrorMessage(error, '添加角色失败'));
    } finally {
      setBusy(false);
    }
  };

  const saveEditedRole = async () => {
    if (!editingId) return;
    const name = editingName.trim();
    if (!name) return;
    const previous = roles.find((item) => item.id === editingId)?.name;
    setBusy(true);
    try {
      const updated = await updateTeamWorkRole(connection, editingId, name);
      await reloadRoles();
      if (previous && role === previous) setRole(updated.name);
      setEditingId(null);
      setEditingName('');
      setNotice('角色已重命名。');
    } catch (error) {
      setNotice(getApiErrorMessage(error, '重命名角色失败'));
    } finally {
      setBusy(false);
    }
  };

  const removeRole = async (roleId: string, name: string) => {
    if (!window.confirm(`删除角色「${name}」？`)) return;
    setBusy(true);
    try {
      await deleteTeamWorkRole(connection, roleId);
      const list = await reloadRoles();
      if (role === name) {
        setRole(list[0]?.name || WORK_ROLES[0]);
      }
      if (editingId === roleId) {
        setEditingId(null);
        setEditingName('');
      }
      setNotice('角色已删除。');
    } catch (error) {
      setNotice(getApiErrorMessage(error, '删除角色失败'));
    } finally {
      setBusy(false);
    }
  };

  const selectableNames = roles.length ? roles.map((item) => item.name) : [...WORK_ROLES];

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
              {selectableNames.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
            <button type="button" className="btn" onClick={() => void saveRole()} disabled={busy || !role}>保存角色</button>
            {isAdmin && (
              <div className="role-onboarding-admin">
                <input value={newRoleName} onChange={(e) => setNewRoleName(e.target.value)} placeholder="新角色名" aria-label="新角色名" />
                <button type="button" className="btn btn-secondary" onClick={() => void addRole()} disabled={busy}>添加角色</button>
                <ul className="role-onboarding-admin-list" aria-label="团队角色维护">
                  {roles.filter((item) => item.id).map((item) => (
                    <li key={item.id!}>
                      {editingId === item.id ? (
                        <>
                          <input
                            value={editingName}
                            onChange={(e) => setEditingName(e.target.value)}
                            aria-label={`重命名 ${item.name}`}
                          />
                          <button type="button" className="btn" onClick={() => void saveEditedRole()} disabled={busy}>保存</button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => {
                              setEditingId(null);
                              setEditingName('');
                            }}
                            disabled={busy}
                          >取消</button>
                        </>
                      ) : (
                        <>
                          <span>{item.name}</span>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => {
                              setEditingId(item.id);
                              setEditingName(item.name);
                            }}
                            disabled={busy}
                          >重命名</button>
                          <button
                            type="button"
                            className="btn btn-danger"
                            onClick={() => void removeRole(item.id!, item.name)}
                            disabled={busy}
                          >删除</button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
                {roles.every((item) => !item.id) && (
                  <p className="role-onboarding-admin-hint">当前仍是默认角色列表；添加任一角色后即可重命名/删除自定义项。</p>
                )}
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
