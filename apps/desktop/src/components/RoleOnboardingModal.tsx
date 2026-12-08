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

type OnboardingStep = 1 | 2 | 3;

const STEPS: { step: OnboardingStep; title: string }[] = [
  { step: 1, title: '选角色' },
  { step: 2, title: '配置 MCP' },
  { step: 3, title: '复制提示词' }
];

function RoleOnboardingModal({ connection, open, onClose, isAdmin }: RoleOnboardingModalProps) {
  const [roles, setRoles] = useState<TeamWorkRole[]>([]);
  const [role, setRole] = useState('');
  const [prompt, setPrompt] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newRoleName, setNewRoleName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [step, setStep] = useState<OnboardingStep>(1);

  const reloadRoles = async () => {
    const list = await fetchTeamWorkRoles(connection);
    setRoles(list);
    return list;
  };

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setNotice(null);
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

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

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
  const customRoles = roles.filter((item) => item.id);

  const goTo = (next: OnboardingStep) => {
    setStep(next);
    setNotice(null);
  };

  return (
    <div className="role-onboarding-backdrop" onClick={onClose}>
      <div
        className="role-onboarding-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="role-onboarding-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="role-onboarding-header">
          <strong id="role-onboarding-title">角色与使用教程</strong>
          <button type="button" className="modal-close role-onboarding-close" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="role-onboarding-body">
          <ol className="role-onboarding-rail" aria-label="教程步骤">
            {STEPS.map(({ step: item, title }) => (
              <li key={item}>
                <button
                  type="button"
                  className={`role-onboarding-rail-item${step === item ? ' active' : ''}${step > item ? ' done' : ''}`}
                  aria-current={step === item ? 'step' : undefined}
                  onClick={() => goTo(item)}
                >
                  <span className="role-onboarding-rail-num" aria-hidden="true">{item}</span>
                  <span>{title}</span>
                </button>
              </li>
            ))}
          </ol>
          <div className="role-onboarding-pane">
            {step === 1 && (
              <section aria-labelledby="role-onboarding-step-1">
                <h3 id="role-onboarding-step-1">① 选角色</h3>
                <div className="role-onboarding-row">
                  <select
                    aria-label="工作角色"
                    value={role}
                    onChange={(e) => setRole(e.target.value)}
                  >
                    {selectableNames.map((name) => (
                      <option key={name} value={name}>{name}</option>
                    ))}
                  </select>
                  <button type="button" className="btn" onClick={() => void saveRole()} disabled={busy || !role}>保存角色</button>
                </div>
                {isAdmin && (
                  <div className="role-onboarding-admin">
                    <div className="role-onboarding-row">
                      <input
                        value={newRoleName}
                        onChange={(e) => setNewRoleName(e.target.value)}
                        placeholder="新角色名"
                        aria-label="新角色名"
                      />
                      <button type="button" className="btn btn-secondary" onClick={() => void addRole()} disabled={busy || !newRoleName.trim()}>添加角色</button>
                    </div>
                    {customRoles.length > 0 && (
                      <ul className="role-onboarding-admin-list" aria-label="自定义角色">
                        {customRoles.map((item) => (
                          <li key={item.id!}>
                            {editingId === item.id ? (
                              <>
                                <input
                                  value={editingName}
                                  onChange={(e) => setEditingName(e.target.value)}
                                  aria-label={`重命名 ${item.name}`}
                                />
                                <button type="button" className="btn btn-secondary" onClick={() => void saveEditedRole()} disabled={busy}>保存</button>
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
                                <span className="role-onboarding-admin-name">{item.name}</span>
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
                    )}
                    {customRoles.length === 0 && (
                      <p className="role-onboarding-admin-hint">当前仍是默认角色列表；添加任一角色后即可重命名/删除自定义项。</p>
                    )}
                  </div>
                )}
              </section>
            )}
            {step === 2 && (
              <section aria-labelledby="role-onboarding-step-2">
                <h3 id="role-onboarding-step-2">② 配置 MCP</h3>
                <p className="role-onboarding-desc">一键把本团队 MCP 写入 Cursor 等 IDE，令牌存入系统凭据库。</p>
                <div className="role-onboarding-row">
                  <button type="button" className="btn" onClick={() => void configureMcp()} disabled={busy}>写入 IDE 配置</button>
                </div>
              </section>
            )}
            {step === 3 && (
              <section aria-labelledby="role-onboarding-step-3">
                <h3 id="role-onboarding-step-3">③ 复制提示词</h3>
                <textarea aria-label="角色初始提示词" value={prompt} readOnly rows={6} />
                <div className="role-onboarding-row">
                  <button type="button" className="btn" onClick={() => void copyPrompt()}>复制</button>
                </div>
              </section>
            )}
            {notice && <div className="task-list-notice" role="status">{notice}</div>}
            <div className="role-onboarding-nav">
              {step > 1 && (
                <button type="button" className="btn btn-secondary" onClick={() => goTo((step - 1) as OnboardingStep)}>上一步</button>
              )}
              {step < 3 && (
                <button type="button" className="btn btn-secondary" onClick={() => goTo((step + 1) as OnboardingStep)}>下一步</button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default RoleOnboardingModal;
