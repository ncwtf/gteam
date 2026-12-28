import { useEffect, useState, type FormEvent } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';

type Repo = { id: string; name: string; gitUrl: string };

type ProjectReposDialogProps = {
  connection: TeamConnection;
  projectId: string;
  projectName: string;
  onClose: () => void;
};

function ProjectReposDialog({ connection, projectId, projectName, onClose }: ProjectReposDialogProps) {
  const [repos, setRepos] = useState<Repo[]>([]);
  const [name, setName] = useState('');
  const [gitUrl, setGitUrl] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    setNotice(null);
    try {
      const api = createApiClient(connection);
      const response = await api.get(`/api/projects/${projectId}/repos`);
      if (response.data?.success === false) throw new Error(response.data.error || '加载 Git 项目失败');
      const rows = Array.isArray(response.data?.data) ? response.data.data : [];
      setRepos(
        rows.map((row: any) => ({
          id: String(row.id),
          name: String(row.name || ''),
          gitUrl: String(row.gitUrl || row.git_url || '')
        }))
      );
    } catch (error) {
      setNotice(getApiErrorMessage(error, '加载 Git 项目失败'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [connection.id, projectId]);

  const registerRepo = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !gitUrl.trim()) {
      setNotice('请填写名称和仓库地址');
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const api = createApiClient(connection);
      const response = await api.post(`/api/projects/${projectId}/repos`, {
        name: name.trim(),
        gitUrl: gitUrl.trim()
      });
      if (response.data?.success === false) throw new Error(response.data.error || '登记失败');
      setName('');
      setGitUrl('');
      const already = Boolean(response.data?.meta?.alreadyRegistered);
      setNotice(already ? '该仓库已登记，已返回现有记录。' : '已登记 Git 项目。日常仍优先用 MCP register_project_repo。');
      await load();
    } catch (error) {
      setNotice(getApiErrorMessage(error, '登记失败'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="share-link-dialog" role="dialog" aria-label="Git 项目备用入口">
      <div className="share-link-dialog-title">
        <strong>Git 项目（备用）</strong>
        <span>{projectName}</span>
        <button type="button" className="btn btn-secondary" onClick={onClose}>关闭</button>
      </div>
      <p className="card-content" style={{ margin: '0 0 12px' }}>
        手动登记仓库名称和地址，作 MCP 登记的备用。不托管源码。
      </p>
      <form onSubmit={(event) => void registerRepo(event)} className="share-link-dialog-row" style={{ flexWrap: 'wrap' }}>
        <label>
          名称
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder="前端仓库" aria-label="Git 项目名称" />
        </label>
        <label style={{ flex: 1, minWidth: 220 }}>
          仓库地址
          <input value={gitUrl} onChange={(event) => setGitUrl(event.target.value)} placeholder="https://example.com/web.git" aria-label="Git 仓库地址" />
        </label>
        <button type="submit" className="btn" disabled={saving}>{saving ? '登记中…' : '登记 Git 项目'}</button>
      </form>
      {loading ? (
        <div className="task-list-notice" role="status">加载中…</div>
      ) : repos.length === 0 ? (
        <p className="card-content">还没有登记 Git 项目。</p>
      ) : (
        repos.map((repo) => (
          <div key={repo.id} className="task-list-share-url">
            <strong>{repo.name}</strong>
            <code>{repo.gitUrl}</code>
          </div>
        ))
      )}
      {notice && <div className="task-list-notice" role="status">{notice}</div>}
    </div>
  );
}

export default ProjectReposDialog;
