import { useEffect, useState } from 'react';
import { Project, TeamConnection } from '@gteam/shared';
import { createApiClient, useStore } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import { normalizeProject } from '../lib/normalize';
import ErrorBanner from './ErrorBanner';
import FinderView from './FinderView';

interface ProjectDetailProps {
  project: Project;
  connection: TeamConnection;
  onClose: () => void;
  onChanged: () => void;
}

function ProjectDetail({ project, connection, onClose, onChanged }: ProjectDetailProps) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description || '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (editing) return;
    setName(project.name);
    setDescription(project.description || '');
  }, [project.id, project.name, project.description, editing]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const api = createApiClient(connection);
        const response = await api.get(`/api/projects/${project.id}`);
        if (response.data?.success === false || !response.data?.data) {
          throw new Error(response.data?.error || '加载项目组详情失败');
        }
        if (cancelled) return;
        const fresh = normalizeProject(response.data.data);
        const current = useStore.getState().teamData[connection.id]?.projects || [];
        useStore.getState().setProjects(
          connection.id,
          current.some((item) => item.id === fresh.id)
            ? current.map((item) => (item.id === fresh.id ? fresh : item))
            : [fresh, ...current]
        );
      } catch (err) {
        if (!cancelled) setError(getApiErrorMessage(err, '加载项目组详情失败'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [project.id, connection.id, connection.token]);

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const api = createApiClient(connection);
      const response = await api.put(`/api/projects/${project.id}`, {
        name: name.trim(),
        description: description.trim()
      });
      if (response.data?.success === false) {
        throw new Error(response.data?.error || '保存项目组失败');
      }
      setEditing(false);
      onChanged();
    } catch (err) {
      setError(getApiErrorMessage(err, '保存项目组失败'));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    setSaving(true);
    setError('');
    try {
      const api = createApiClient(connection);
      const response = await api.delete(`/api/projects/${project.id}`);
      if (response.data?.success === false) {
        throw new Error(response.data?.error || '删除项目组失败');
      }
      const current = useStore.getState().teamData[connection.id]?.projects || [];
      useStore.getState().setProjects(connection.id, current.filter((item) => item.id !== project.id));
      onChanged();
      onClose();
    } catch (err) {
      setError(getApiErrorMessage(err, '删除项目组失败'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 100, background: 'white', display: 'flex', flexDirection: 'column' }}>
      <div className="detail-actions" style={{ justifyContent: 'space-between', padding: '16px 24px', borderBottom: '1px solid var(--border-color)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
          <strong>{project.name}</strong>
          <button type="button" className="btn btn-secondary" onClick={() => setEditing(!editing)}>
            {editing ? '完成编辑' : '编辑资料'}
          </button>
          {editing && confirmDelete && (
            <>
              <button type="button" className="btn btn-danger" onClick={remove} disabled={saving}>确认删除</button>
              <button type="button" className="btn btn-secondary" onClick={() => setConfirmDelete(false)}>取消</button>
            </>
          )}
          {editing && !confirmDelete && (
            <button type="button" className="btn btn-danger" onClick={() => setConfirmDelete(true)}>删除项目组</button>
          )}
        </div>
        <button type="button" className="btn btn-secondary" onClick={onClose}>关闭</button>
      </div>
      {editing && (
        <div style={{ padding: '16px 24px', background: 'var(--bg-secondary)', borderBottom: '1px solid var(--border-color)' }}>
          <ErrorBanner message={error} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label>名称 *</label>
              <input value={name} onChange={(event) => setName(event.target.value)} />
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label>描述</label>
              <input value={description} onChange={(event) => setDescription(event.target.value)} />
            </div>
          </div>
          <div style={{ marginTop: '12px' }}>
            <button type="button" className="btn" onClick={save} disabled={saving || !name.trim()}>
              {saving ? '保存中...' : '保存'}
            </button>
          </div>
        </div>
      )}
      <div style={{ flex: 1, overflow: 'hidden' }}>
        <FinderView projectId={project.id} projectName={project.name} connection={connection} />
      </div>
    </div>
  );
}

export default ProjectDetail;
