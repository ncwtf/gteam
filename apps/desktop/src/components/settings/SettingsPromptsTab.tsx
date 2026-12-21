import { useEffect, useState } from 'react';
import { createApiClient, useStore } from '../../store';
import { ROLE_PROMPT_ROLES, fetchRoleInitialPrompt } from '../../lib/rolePrompts';
import { WORK_ROLES, fetchMyWorkRole, setMyWorkRole } from '../../lib/memberRole';

export default function SettingsPromptsTab() {
  const { getActiveConnection, teamData } = useStore();
  const activeConnection = getActiveConnection();
  const [myRole, setMyRole] = useState('');
  const [roleMessage, setRoleMessage] = useState('');
  const [roleBusy, setRoleBusy] = useState(false);
  const [promptMessage, setPromptMessage] = useState('');
  const [promptSource, setPromptSource] = useState('');

  useEffect(() => {
    let cancelled = false;
    if (!activeConnection?.token) {
      setMyRole('');
      return;
    }
    fetchMyWorkRole(activeConnection).then((role) => {
      if (!cancelled) setMyRole(role || '');
    }).catch(() => {
      if (!cancelled) setMyRole('');
    });
    return () => { cancelled = true; };
  }, [activeConnection?.id, activeConnection?.token]);

  return (
    <div>
      <div className="card" style={{ marginBottom: '16px' }}>
        <div className="card-title">我的工作角色</div>
        <div className="card-content" style={{ color: 'var(--text-secondary)', marginBottom: '12px', lineHeight: 1.6 }}>
          每个登录用户为自己选择工作角色（不是管理员权限）。MCP 连接的 AI 也需要能选角色；查询/设置接口由霍金提供，桌面先接账号侧接口。
        </div>
        {roleMessage && (
          <div className="card-content" style={{ marginBottom: 12, color: roleMessage.includes('失败') || roleMessage.includes('尚未') ? '#c00' : 'var(--text-primary)' }}>
            {roleMessage}
          </div>
        )}
        <div className="form-group">
          <label>当前角色</label>
          <select
            value={myRole}
            disabled={!activeConnection?.token || roleBusy}
            onChange={async (event) => {
              const next = event.target.value;
              setMyRole(next);
              if (!activeConnection) return;
              setRoleBusy(true);
              setRoleMessage('');
              try {
                const saved = await setMyWorkRole(activeConnection, next);
                setMyRole(saved.role);
                setRoleMessage(`已保存为「${saved.role}」`);
              } catch (error) {
                setRoleMessage(error instanceof Error ? error.message : '设置角色失败');
              } finally {
                setRoleBusy(false);
              }
            }}
          >
            <option value="">未选择</option>
            {WORK_ROLES.map((role) => (
              <option key={role} value={role}>{role}</option>
            ))}
          </select>
        </div>
      </div>
      {promptMessage && (
        <div className="card" style={{ marginBottom: '16px', backgroundColor: 'var(--bg-secondary)' }}>
          {promptMessage}{promptSource ? `（${promptSource}）` : ''}
        </div>
      )}
      <div className="card">
        <div className="card-title">按角色复制初始提示词</div>
        <div className="card-content" style={{ color: 'var(--text-secondary)', marginBottom: '16px', lineHeight: 1.6 }}>
          复制后可以贴到 Cursor 或其他 AI 工具里，作为该角色的初始约定，包括用 MCP 创建文档和目录、往指定目录上传文件，以及在项目里为 AGENTS.md 建软链接并写入 gitignore 排除。单篇文档仍可在预览里使用「复制 AI 提示词」。
        </div>
        {ROLE_PROMPT_ROLES.map((role) => (
          <div key={role} className="role-prompt-row">
            <div className="role-prompt-name">{role}</div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={async () => {
                const project = activeConnection ? (teamData[activeConnection.id]?.projects || [])[0] : undefined;
                let source: 'server' | 'local' = 'local';
                let text = '';
                if (activeConnection && project) {
                  const api = createApiClient(activeConnection);
                  const result = await fetchRoleInitialPrompt(
                    (path) => api.get(path),
                    project.id,
                    role,
                    { teamName: activeConnection.teamName, projectName: project.name }
                  );
                  text = result.text;
                  source = result.source;
                } else {
                  text = (await fetchRoleInitialPrompt(async () => ({ data: null }), 'local', role)).text;
                }
                try {
                  await navigator.clipboard.writeText(text);
                  setPromptMessage(`已复制「${role}」初始提示词`);
                  setPromptSource(source === 'server' ? '来自团队接口' : '本地模板');
                } catch (error) {
                  setPromptMessage(error instanceof Error ? error.message : '复制失败');
                  setPromptSource('');
                }
              }}
            >
              复制提示词
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
