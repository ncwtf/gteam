import { confirmAction } from '../lib/confirmDialog';
import { useEffect, useState } from 'react';
import { windowsNameError, type TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from '../lib/apiError';
import {
  WORK_ROLES,
  createTeamWorkRole,
  deleteTeamWorkRole,
  fetchMyWorkRole,
  fetchTeamWorkRoles,
  materializeTeamWorkRoles,
  nextRoleSortOrder,
  setMyWorkRole,
  updateTeamWorkRole,
  type TeamWorkRole
} from '../lib/memberRole';
import { buildAgentsMdBlock, buildCursorRule, buildRuleFilesPrompt, CURSOR_RULE_PATH } from '../lib/ruleFiles';
import { chooseRepoDirectory, writeRuleFiles } from '../lib/ruleFilesWrite';
import { configureIde, ideConfigSnippet, inspectIdes, statusLabel, type IdeId } from '../lib/ideConfig';
import { ONBOARDING_IDE_OPTIONS, loadOnboardingIde, saveOnboardingIde, type OnboardingIdeChoice } from '../lib/onboardingIde';
import { useStore } from '../store';

type RoleOnboardingModalProps = {
  connection: TeamConnection;
  open: boolean;
  onClose: () => void;
  isAdmin?: boolean;
};

/**
 * 角色与使用教程：选角色 / 配置 MCP 到 IDE / 生成项目规则文件 三块放在同一页，互不依赖、没有先后顺序。
 * 首次加入团队自动弹出；顶部「角色教程」按钮和快捷键随时打开。
 */
function RoleOnboardingModal({ connection, open, onClose, isAdmin }: RoleOnboardingModalProps) {
  const [roles, setRoles] = useState<TeamWorkRole[]>([]);
  const [role, setRole] = useState('');
  const [savedRole, setSavedRole] = useState<string | null>(null);
  const [prompt, setPrompt] = useState('');
  const [roleNotice, setRoleNotice] = useState<string | null>(null);
  const [mcpNotice, setMcpNotice] = useState<string | null>(null);
  const [promptNotice, setPromptNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newRoleName, setNewRoleName] = useState('');
  const [editingName, setEditingName] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');
  const [ide, setIde] = useState<OnboardingIdeChoice>(() => loadOnboardingIde());
  const [ideStatus, setIdeStatus] = useState<Record<string, string>>({});
  const [snippet, setSnippet] = useState('');
  const [ruleTab, setRuleTab] = useState<'prompt' | 'agents' | 'cursor'>('prompt');

  const reloadRoles = async () => {
    const list = await fetchTeamWorkRoles(connection);
    setRoles(list);
    return list;
  };

  const refreshIdeStatus = async () => {
    try {
      const connections = useStore.getState().connections || [connection];
      const list = await inspectIdes(connections, connection.id);
      setIdeStatus(Object.fromEntries(list.map((item) => [item.id, statusLabel(item.status)])));
    } catch {
      setIdeStatus({});
    }
  };

  useEffect(() => {
    if (!open) return;
    setRoleNotice(null);
    setMcpNotice(null);
    setPromptNotice(null);
    let cancelled = false;
    void (async () => {
      try {
        const list = await fetchTeamWorkRoles(connection);
        if (cancelled) return;
        setRoles(list);
        const mine = await fetchMyWorkRole(connection);
        if (cancelled) return;
        setSavedRole(mine);
        const names = list.map((item) => item.name);
        const initial = mine && names.includes(mine) ? mine : list[0]?.name || WORK_ROLES[0];
        setRole(initial);
        setPrompt(buildRuleFilesPrompt(initial, { teamName: connection.teamName }));
      } catch (error) {
        if (!cancelled) setRoleNotice(getApiErrorMessage(error, '加载角色失败'));
      }
    })();
    void refreshIdeStatus();
    return () => {
      cancelled = true;
    };
  }, [open, connection.id, connection.token]);

  useEffect(() => {
    if (!open || !role) return;
    setPrompt(buildRuleFilesPrompt(role, { teamName: connection.teamName }));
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
    setRoleNotice(null);
    try {
      const saved = await setMyWorkRole(connection, role);
      setSavedRole(saved.role);
      setRoleNotice(`角色已保存为「${saved.role}」。`);
    } catch (error) {
      setRoleNotice(getApiErrorMessage(error, '保存角色失败'));
    } finally {
      setBusy(false);
    }
  };

  const chooseIde = (value: OnboardingIdeChoice) => {
    setIde(value);
    saveOnboardingIde(value);
    setSnippet('');
    setMcpNotice(null);
  };

  const configureMcp = async () => {
    setBusy(true);
    setMcpNotice(null);
    try {
      const connections = useStore.getState().connections || [connection];
      if (ide === 'other') {
        const text = await ideConfigSnippet('cursor', connections, connection.id);
        setSnippet(text);
        try {
          await navigator.clipboard.writeText(text);
          setMcpNotice('已复制 MCP 配置 JSON（mcpServers.gteam，不含令牌），粘贴到你所用 IDE 的 MCP 配置里即可。');
        } catch {
          setMcpNotice('系统不允许自动复制，请手动全选复制下面的 JSON（不含令牌）。');
        }
        return;
      }
      const result = await configureIde(ide as IdeId, connections, connection.id);
      setMcpNotice(result.message || (result.success ? '已写入 IDE MCP 配置。' : '配置 MCP 失败'));
      void refreshIdeStatus();
    } catch (error) {
      setMcpNotice(getApiErrorMessage(error, '配置 MCP 失败，也可到「设置 → IDE 连接」手动配置'));
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (text: string, done: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setPromptNotice(done);
    } catch {
      setPromptNotice('复制失败，请在下面文本框里手动全选复制。');
    }
  };
  const copyPrompt = () => copyText(prompt, '已复制：粘贴到 IDE 的 AI 对话里，它会在代码仓库根目录建好 AGENTS.md 和 .cursor/rules/gteam.mdc。');
  const ruleOptions = { teamName: connection.teamName };
  const ruleText = ruleTab === 'agents' ? buildAgentsMdBlock(role, ruleOptions) : ruleTab === 'cursor' ? buildCursorRule(role, ruleOptions) : prompt;
  const writeToRepo = async () => {
    try {
      const dir = await chooseRepoDirectory();
      if (!dir) return;
      const notes = await writeRuleFiles(dir, role, ruleOptions);
      setPromptNotice(`${dir}：${notes.join('；')}。`);
    } catch (error) {
      setPromptNotice(`写入失败：${error instanceof Error ? error.message : String(error)}（可改用「复制给 AI」让 AI 自己建文件）`);
    }
  };

  /** 管理员动作：默认列表先落成团队自己的列表，再按名字找到 id。 */
  const withEditableRoles = async (action: (list: TeamWorkRole[]) => Promise<string>) => {
    setBusy(true);
    setRoleNotice(null);
    try {
      const list = await materializeTeamWorkRoles(connection, roles);
      const message = await action(list);
      const fresh = await reloadRoles();
      if (!fresh.some((item) => item.name === role)) setRole(fresh[0]?.name || WORK_ROLES[0]);
      setRoleNotice(message);
    } catch (error) {
      setRoleNotice(getApiErrorMessage(error, '维护角色列表失败'));
    } finally {
      setBusy(false);
    }
  };

  const addRole = () => withEditableRoles(async (list) => {
    const name = newRoleName.trim();
    const fsError = windowsNameError(name, '角色名称');
    if (fsError) throw new Error(fsError);
    await createTeamWorkRole(connection, name, nextRoleSortOrder(list));
    setNewRoleName('');
    return `已添加角色「${name}」。`;
  });

  const renameRole = (oldName: string) => withEditableRoles(async (list) => {
    const name = editingValue.trim();
    const target = list.find((item) => item.name === oldName);
    if (!target?.id) throw new Error('角色不存在');
    const fsError = windowsNameError(name, '角色名称');
    if (fsError) throw new Error(fsError);
    const updated = await updateTeamWorkRole(connection, target.id, name);
    if (role === oldName) setRole(updated.name);
    // 服务端已把选了旧角色的成员一并改名，本人的已保存角色也跟着变
    if (savedRole === oldName) setSavedRole(updated.name);
    setEditingName(null);
    setEditingValue('');
    const synced = typeof updated.membersUpdated === 'number' ? `，已同步 ${updated.membersUpdated} 位成员` : '';
    return `已把「${oldName}」改名为「${updated.name}」${synced}。已有的同名角色文件夹不会自动改名。`;
  });

  const removeRole = async (name: string) => {
    const confirmed = await confirmAction({
      title: '删除角色',
      message: `删除角色「${name}」？已选这个角色的成员不受影响，但新成员不能再选它。`,
      confirmText: '删除',
      danger: true
    });
    if (!confirmed) return;
    void withEditableRoles(async (list) => {
      const target = list.find((item) => item.name === name);
      if (!target?.id) throw new Error('角色不存在');
      await deleteTeamWorkRole(connection, target.id);
      return `已删除角色「${name}」。`;
    });
  };

  const selectableNames = roles.length ? roles.map((item) => item.name) : [...WORK_ROLES];
  const usingDefaults = roles.length === 0 || roles.some((item) => !item.id);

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
          <div>
            <strong id="role-onboarding-title">角色与使用教程</strong>
            <p className="role-onboarding-subtitle">三件事都在这一页，没有先后顺序，做哪件都行；之后随时可从顶部「角色教程」或快捷键 Ctrl/⌘+Shift+M 打开。</p>
          </div>
          <button type="button" className="modal-close role-onboarding-close" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="role-onboarding-cards">
          <section className="role-onboarding-card" aria-labelledby="role-onboarding-role">
            <h3 id="role-onboarding-role">选角色</h3>
            <p className="role-onboarding-desc">
              当前：{!savedRole ? '未选择' : savedRole === '其他' || savedRole === '管理员' ? `未选择（加入时默认「${savedRole}」）` : `「${savedRole}」`}。AI 通过 MCP 建文件时默认放进项目组下与角色同名的目录。
            </p>
            <div className="role-onboarding-row">
              <select aria-label="工作角色" value={role} onChange={(e) => setRole(e.target.value)}>
                {selectableNames.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
              <button type="button" className="btn" onClick={() => void saveRole()} disabled={busy || !role}>保存角色</button>
            </div>
            {isAdmin && (
              <div className="role-onboarding-admin" aria-label="维护团队角色列表">
                <div className="role-onboarding-admin-title">维护团队角色列表（管理员）</div>
                <ul className="role-onboarding-admin-list">
                  {selectableNames.map((name) => (
                    <li key={name}>
                      {editingName === name ? (
                        <>
                          <input value={editingValue} onChange={(e) => setEditingValue(e.target.value)} aria-label={`重命名 ${name}`} />
                          <button type="button" className="btn btn-secondary" onClick={() => void renameRole(name)} disabled={busy || !editingValue.trim()}>保存</button>
                          <button type="button" className="btn btn-secondary" onClick={() => setEditingName(null)} disabled={busy}>取消</button>
                        </>
                      ) : (
                        <>
                          <span className="role-onboarding-admin-name">{name}</span>
                          <button type="button" className="btn btn-secondary" onClick={() => { setEditingName(name); setEditingValue(name); }} disabled={busy}>重命名</button>
                          <button type="button" className="btn btn-danger" onClick={() => removeRole(name)} disabled={busy || selectableNames.length <= 1}>删除</button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
                <div className="role-onboarding-row">
                  <input value={newRoleName} onChange={(e) => setNewRoleName(e.target.value)} placeholder="新角色名" aria-label="新角色名" />
                  <button type="button" className="btn btn-secondary" onClick={() => void addRole()} disabled={busy || !newRoleName.trim()}>添加角色</button>
                </div>
                {usingDefaults && <p className="role-onboarding-admin-hint">当前是内置默认列表；第一次增改删时会先把默认角色存成本团队的列表。</p>}
              </div>
            )}
            {roleNotice && <div className="task-list-notice" role="status">{roleNotice}</div>}
          </section>

          <section className="role-onboarding-card" aria-labelledby="role-onboarding-mcp">
            <h3 id="role-onboarding-mcp">配置 MCP 到 IDE</h3>
            <p className="role-onboarding-desc">选你用的 IDE，一键写入它的用户级 MCP 配置；令牌存系统凭据库，不写进配置文件。</p>
            <div className="role-onboarding-ide-list" role="radiogroup" aria-label="选择 IDE">
              {ONBOARDING_IDE_OPTIONS.map((option) => (
                <label key={option.id} className={`role-onboarding-ide${ide === option.id ? ' active' : ''}`}>
                  <input type="radio" name="onboarding-ide" value={option.id} checked={ide === option.id} onChange={() => chooseIde(option.id)} />
                  <span className="role-onboarding-ide-name">{option.name}</span>
                  {ideStatus[option.id] && <span className="role-onboarding-ide-status">{ideStatus[option.id]}</span>}
                  <span className="role-onboarding-ide-hint">{option.hint}</span>
                </label>
              ))}
            </div>
            <div className="role-onboarding-row">
              <button type="button" className="btn" onClick={() => void configureMcp()} disabled={busy}>
                {ide === 'other' ? '复制 MCP 配置' : '写入 IDE 配置'}
              </button>
            </div>
            {mcpNotice && <div className="task-list-notice" role="status">{mcpNotice}</div>}
            {ide === 'other' && snippet && (
              <textarea aria-label="MCP 配置 JSON" value={snippet} readOnly rows={8} onFocus={(e) => e.currentTarget.select()} />
            )}
          </section>

          <section className="role-onboarding-card" aria-labelledby="role-onboarding-prompt">
            <h3 id="role-onboarding-prompt">生成项目规则文件</h3>
            <p className="role-onboarding-desc">
              按角色「{role || '—'}」生成 AGENTS.md 和 {CURSOR_RULE_PATH}，内含收尾清单：开工先读上下文、领了任务做完必须用 report_progress 回填。
              规则文件放进代码仓库，之后每次对话都生效（不用每次粘贴提示词）。
            </p>
            <div className="role-onboarding-row role-rule-tabs" role="tablist" aria-label="规则文件预览">
              <button type="button" className={`btn btn-secondary${ruleTab === 'prompt' ? ' active' : ''}`} aria-selected={ruleTab === 'prompt'} onClick={() => setRuleTab('prompt')}>给 AI 的提示词</button>
              <button type="button" className={`btn btn-secondary${ruleTab === 'agents' ? ' active' : ''}`} aria-selected={ruleTab === 'agents'} onClick={() => setRuleTab('agents')}>AGENTS.md</button>
              <button type="button" className={`btn btn-secondary${ruleTab === 'cursor' ? ' active' : ''}`} aria-selected={ruleTab === 'cursor'} title={CURSOR_RULE_PATH} onClick={() => setRuleTab('cursor')}>Cursor 规则</button>
            </div>
            <textarea aria-label="项目规则文件内容" value={ruleText} readOnly rows={8} />
            <div className="role-onboarding-row role-rule-actions">
              <button type="button" className="btn" onClick={() => void writeToRepo()}>写入代码仓库…</button>
              <button type="button" className="btn btn-secondary" onClick={() => void copyPrompt()}>复制给 AI（让它建文件）</button>
              {ruleTab !== 'prompt' && (
                <button type="button" className="btn btn-secondary" onClick={() => void copyText(ruleText, `已复制 ${ruleTab === 'agents' ? 'AGENTS.md 段落' : CURSOR_RULE_PATH}。`)}>复制当前文件</button>
              )}
            </div>
            {promptNotice && <div className="task-list-notice" role="status">{promptNotice}</div>}
          </section>
        </div>
      </div>
    </div>
  );
}

export default RoleOnboardingModal;
