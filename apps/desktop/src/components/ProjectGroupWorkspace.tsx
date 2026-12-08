import { useEffect, useState } from 'react';
import {
  DEFAULT_REQUIREMENT_STAGES,
  Requirement,
  RequirementStage,
  StageTodo,
  TeamConnection,
  VersionedDocument
} from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import { normalizeProjectRepo, normalizeRequirement, normalizeStageTodo, normalizeVersionedDocument } from '../lib/normalize';
import ErrorBanner from './ErrorBanner';
import Modal from './Modal';
import ProjectSubscriptions from './ProjectSubscriptions';

interface ProjectGroupWorkspaceProps {
  projectId: string;
  connection: TeamConnection;
}

interface StageRow {
  key: string;
  name: string;
  role: string;
  originalName: string;
}

interface DraftForm {
  documentId: string;
  title: string;
  summary: string;
  body: string;
  unverified: string;
  needsConfirmation: string;
}

type Screen =
  | { kind: 'home' }
  | { kind: 'requirement'; requirement: Requirement }
  | { kind: 'global' };

let stageKey = 0;
function nextStageKey() {
  stageKey += 1;
  return `stage-${stageKey}`;
}

function stageRows(stages: RequirementStage[]): StageRow[] {
  return stages.map((stage) => ({
    key: nextStageKey(),
    name: stage.name,
    role: stage.role,
    originalName: stage.name
  }));
}

function sourceLabel(todo: StageTodo) {
  const replaced = todo.sourceStatus === 'superseded' ? ' · 已被替换' : '';
  const summary = todo.sourceSummary ? ` · ${todo.sourceSummary}` : '';
  return `《${todo.sourceDocumentTitle}》版本 ${todo.sourceVersion}${replaced}${summary}`;
}

function rowsToPayload(rows: StageRow[]) {
  return rows.map((row) => {
    const name = row.name.trim();
    const role = row.role.trim();
    const originalName = row.originalName.trim();
    return {
      name,
      role,
      ...(originalName && originalName !== name ? { previousName: originalName } : {})
    };
  });
}

function ProjectGroupWorkspace({ projectId, connection }: ProjectGroupWorkspaceProps) {
  const [screen, setScreen] = useState<Screen>({ kind: 'home' });
  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [repos, setRepos] = useState<{ id: string; name: string; gitUrl: string }[]>([]);
  const [reading, setReading] = useState<VersionedDocument[]>([]);
  const [drafts, setDrafts] = useState<VersionedDocument[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [draftForm, setDraftForm] = useState<DraftForm | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [todos, setTodos] = useState<StageTodo[]>([]);

  const loadHome = async () => {
    setLoading(true);
    setError('');
    try {
      const api = createApiClient(connection);
      const [requirementRes, repoRes, todoRes] = await Promise.all([
        api.get(`/api/projects/${projectId}/requirements`),
        api.get(`/api/projects/${projectId}/repos`),
        api.get(`/api/projects/${projectId}/todos`)
      ]);
      if (requirementRes.data?.success === false) throw new Error(requirementRes.data.error || '加载需求失败');
      if (repoRes.data?.success === false) throw new Error(repoRes.data.error || '加载 Git 项目失败');
      if (todoRes.data?.success === false) throw new Error(todoRes.data.error || '加载阶段待办失败');
      setRequirements((requirementRes.data?.data || []).map(normalizeRequirement));
      setRepos((repoRes.data?.data || []).map(normalizeProjectRepo));
      setTodos((todoRes.data?.data || []).map(normalizeStageTodo));
    } catch (err) {
      setError(getApiErrorMessage(err, '加载项目组内容失败'));
    } finally {
      setLoading(false);
    }
  };

  const loadDocs = async (scope: 'global' | 'requirement', requirementId?: string) => {
    setLoading(true);
    setError('');
    try {
      const api = createApiClient(connection);
      const params = new URLSearchParams({ scope });
      if (requirementId) params.set('requirementId', requirementId);
      const readingRes = await api.get(`/api/projects/${projectId}/docs?${params}`);
      if (readingRes.data?.success === false) throw new Error(readingRes.data.error || '加载文档失败');
      const draftParams = new URLSearchParams(params);
      draftParams.set('includeDrafts', '1');
      const draftRes = await api.get(`/api/projects/${projectId}/docs?${draftParams}`);
      if (draftRes.data?.success === false) throw new Error(draftRes.data.error || '加载草稿失败');
      setReading((readingRes.data?.data || []).map(normalizeVersionedDocument));
      setDrafts(
        (draftRes.data?.data || [])
          .map(normalizeVersionedDocument)
          .filter((doc: VersionedDocument) => doc.draft && doc.draft.status === 'drafting')
      );
    } catch (err) {
      setError(getApiErrorMessage(err, '加载文档失败'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setScreen({ kind: 'home' });
    setReading([]);
    setDrafts([]);
    void loadHome();
  }, [projectId, connection.id, connection.token]);

  const loadTodos = async () => {
    const api = createApiClient(connection);
    const response = await api.get(`/api/projects/${projectId}/todos`);
    if (response.data?.success === false) throw new Error(response.data.error || '加载阶段待办失败');
    setTodos((response.data?.data || []).map(normalizeStageTodo));
  };

  const openRequirement = (requirement: Requirement) => {
    setScreen({ kind: 'requirement', requirement });
    void loadDocs('requirement', requirement.id);
  };

  const openGlobal = () => {
    setScreen({ kind: 'global' });
    void loadDocs('global');
  };

  const backHome = () => {
    setScreen({ kind: 'home' });
    setReading([]);
    setDrafts([]);
    setDraftForm(null);
    void loadHome();
  };

  const openDraft = (doc: VersionedDocument) => {
    const draft = doc.draft;
    if (!draft) return;
    setDraftForm({
      documentId: doc.id,
      title: doc.title,
      summary: draft.summary || '',
      body: draft.body || '',
      unverified: draft.unverified || '',
      needsConfirmation: draft.needsConfirmation || ''
    });
  };

  const startDraft = async (input: { title: string; requirementId?: string; stage?: string; documentId?: string }) => {
    setError('');
    try {
      const api = createApiClient(connection);
      const response = await api.post('/api/docs', {
        projectId,
        title: input.title,
        requirementId: input.requirementId,
        stage: input.stage,
        documentId: input.documentId
      });
      if (response.data?.success === false) throw new Error(response.data.error || '创建草稿失败');
      const doc = normalizeVersionedDocument(response.data.data);
      openDraft(doc);
      if (screen.kind === 'requirement') await loadDocs('requirement', screen.requirement.id);
      if (screen.kind === 'global') await loadDocs('global');
    } catch (err) {
      setError(getApiErrorMessage(err, '创建草稿失败'));
    }
  };

  const saveDraft = async () => {
    if (!draftForm) return;
    setSavingDraft(true);
    setError('');
    try {
      const api = createApiClient(connection);
      const response = await api.patch(`/api/docs/${draftForm.documentId}`, {
        title: draftForm.title,
        summary: draftForm.summary,
        body: draftForm.body,
        unverified: draftForm.unverified,
        needsConfirmation: draftForm.needsConfirmation
      });
      if (response.data?.success === false) throw new Error(response.data.error || '保存草稿失败');
      const doc = normalizeVersionedDocument(response.data.data);
      openDraft(doc);
    } catch (err) {
      setError(getApiErrorMessage(err, '保存草稿失败'));
    } finally {
      setSavingDraft(false);
    }
  };

  const publishDraft = async () => {
    if (!draftForm) return;
    setSavingDraft(true);
    setError('');
    try {
      const api = createApiClient(connection);
      await api.patch(`/api/docs/${draftForm.documentId}`, {
        title: draftForm.title,
        summary: draftForm.summary,
        body: draftForm.body,
        unverified: draftForm.unverified,
        needsConfirmation: draftForm.needsConfirmation
      });
      const response = await api.post(`/api/docs/${draftForm.documentId}/publish`, {
        summary: draftForm.summary,
        body: draftForm.body,
        unverified: draftForm.unverified,
        needsConfirmation: draftForm.needsConfirmation
      });
      if (response.data?.success === false) throw new Error(response.data.error || '发布失败');
      setDraftForm(null);
      if (screen.kind === 'requirement') await loadDocs('requirement', screen.requirement.id);
      if (screen.kind === 'global') await loadDocs('global');
      await loadTodos();
    } catch (err) {
      setError(getApiErrorMessage(err, '发布失败'));
    } finally {
      setSavingDraft(false);
    }
  };

  return (
    <div>
      <ErrorBanner message={error} />
      {screen.kind === 'home' && (
        <Home
          loading={loading}
          requirements={requirements}
          todos={todos}
          repos={repos}
          connection={connection}
          projectId={projectId}
          onOpenRequirement={openRequirement}
          onOpenGlobal={openGlobal}
          onCreate={() => setShowCreate(true)}
          onReposChanged={loadHome}
        />
      )}
      {screen.kind !== 'home' && (
        <DocumentScreen
          screen={screen}
          loading={loading}
          reading={reading}
          drafts={drafts}
          todos={todos}
          onBack={backHome}
          onStartDraft={startDraft}
          onOpenDraft={openDraft}
          onRequirementUpdated={(requirement) => {
            setScreen({ kind: 'requirement', requirement });
            void loadDocs('requirement', requirement.id);
            void loadTodos();
          }}
          connection={connection}
          projectId={projectId}
        />
      )}
      {showCreate && (
        <CreateRequirementModal
          projectId={projectId}
          connection={connection}
          onClose={() => setShowCreate(false)}
          onCreated={() => {
            setShowCreate(false);
            void loadHome();
          }}
        />
      )}
      {draftForm && (
        <Modal title="草稿 · 正在编辑" onClose={() => setDraftForm(null)} wide>
          <p className="card-content" style={{ marginBottom: 12 }}>
            这是未发布的草稿。已完成版本在阅读列表里只读，不会在这里被直接修改。
          </p>
          <div className="form-group">
            <label>标题</label>
            <input value={draftForm.title} onChange={(event) => setDraftForm({ ...draftForm, title: event.target.value })} />
          </div>
          <div className="form-group">
            <label>摘要</label>
            <input value={draftForm.summary} onChange={(event) => setDraftForm({ ...draftForm, summary: event.target.value })} />
          </div>
          <div className="form-group">
            <label>正文</label>
            <textarea style={{ minHeight: 220 }} value={draftForm.body} onChange={(event) => setDraftForm({ ...draftForm, body: event.target.value })} />
          </div>
          <div className="form-group">
            <label>没验证什么</label>
            <textarea value={draftForm.unverified} onChange={(event) => setDraftForm({ ...draftForm, unverified: event.target.value })} />
          </div>
          <div className="form-group">
            <label>需要确认的点</label>
            <textarea value={draftForm.needsConfirmation} onChange={(event) => setDraftForm({ ...draftForm, needsConfirmation: event.target.value })} />
          </div>
          <div className="detail-actions" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-secondary" onClick={() => setDraftForm(null)}>关闭</button>
            <button type="button" className="btn btn-secondary" onClick={() => void saveDraft()} disabled={savingDraft}>保存草稿</button>
            <button type="button" className="btn" onClick={() => void publishDraft()} disabled={savingDraft}>发布为已完成</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function Home({
  loading,
  requirements,
  todos,
  repos,
  connection,
  projectId,
  onOpenRequirement,
  onOpenGlobal,
  onCreate,
  onReposChanged
}: {
  loading: boolean;
  requirements: Requirement[];
  todos: StageTodo[];
  repos: { id: string; name: string; gitUrl: string }[];
  connection: TeamConnection;
  projectId: string;
  onOpenRequirement: (requirement: Requirement) => void;
  onOpenGlobal: () => void;
  onCreate: () => void;
  onReposChanged: () => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [gitUrl, setGitUrl] = useState('');
  const [repoError, setRepoError] = useState('');
  const [saving, setSaving] = useState(false);

  const registerRepo = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !gitUrl.trim()) {
      setRepoError('请填写名称和仓库地址');
      return;
    }
    setSaving(true);
    setRepoError('');
    try {
      const api = createApiClient(connection);
      const response = await api.post(`/api/projects/${projectId}/repos`, {
        name: name.trim(),
        gitUrl: gitUrl.trim()
      });
      if (response.data?.success === false) throw new Error(response.data.error || '登记失败');
      setName('');
      setGitUrl('');
      await onReposChanged();
    } catch (err) {
      setRepoError(getApiErrorMessage(err, '登记失败'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <div className="header" style={{ marginTop: 8 }}>
        <h2 className="section-title" style={{ margin: 0 }}>需求</h2>
        <button type="button" className="btn" onClick={onCreate}>新建需求</button>
      </div>
      {loading && <div className="loading">加载中...</div>}
      {!loading && requirements.length === 0 && (
        <div className="card"><p className="card-content">还没有需求。新建后会带上产品、UI、后端、前端四个阶段。</p></div>
      )}
      {requirements.map((requirement) => (
        <button
          key={requirement.id}
          type="button"
          className="card"
          onClick={() => onOpenRequirement(requirement)}
          style={{ display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer', background: 'white' }}
        >
          <div className="card-title">{requirement.title}</div>
          <div className="card-content">{requirement.description || '暂无描述'}</div>
          <div className="card-content" style={{ marginTop: 8 }}>
            {requirement.stages.map((stage) => `${stage.name}（${stage.role}）`).join(' → ')}
          </div>
        </button>
      ))}

      <ProjectSubscriptions projectId={projectId} connection={connection} requirements={requirements} />

      <h2 className="section-title">阶段待办</h2>
      <p className="card-content" style={{ marginBottom: 12 }}>
        只显示当前角色未完成的阶段待办。每条指向一份已发布的版本。
      </p>
      {todos.length === 0 ? (
        <p className="card-content">当前角色没有未完成的阶段待办。</p>
      ) : todos.map((todo) => {
        const requirement = requirements.find((item) => item.id === todo.requirementId);
        return (
          <article key={todo.id} className="card">
            <div className="card-title">{todo.requirementTitle}</div>
            <p className="card-content">{todo.stage}（{todo.role}）· 未完成</p>
            <p className="card-content">指向 {sourceLabel(todo)}</p>
            {requirement && (
              <div className="detail-actions">
                <button type="button" className="btn btn-secondary" onClick={() => onOpenRequirement(requirement)}>
                  打开需求
                </button>
              </div>
            )}
          </article>
        );
      })}

      <div className="header">
        <h2 className="section-title" style={{ margin: 0 }}>全局文档</h2>
        <button type="button" className="btn btn-secondary" onClick={onOpenGlobal}>打开全局文档</button>
      </div>
      <p className="card-content">全局文档属于这个项目组，不挂在单个需求上。</p>

      <h2 className="section-title">Git 项目</h2>
      <p className="card-content" style={{ marginBottom: 12 }}>只登记仓库名称和地址，不托管源码，也不在这里浏览文件。日常优先用 MCP <code>register_project_repo</code>；这里作备用入口。</p>
      <form onSubmit={(event) => void registerRepo(event)} className="card">
        {repoError && <div className="error">{repoError}</div>}
        <div className="form-group">
          <label>名称</label>
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder="前端仓库" />
        </div>
        <div className="form-group">
          <label>仓库地址</label>
          <input value={gitUrl} onChange={(event) => setGitUrl(event.target.value)} placeholder="https://example.com/web.git" />
        </div>
        <button type="submit" className="btn" disabled={saving}>{saving ? '登记中...' : '登记 Git 项目'}</button>
      </form>
      {repos.length === 0 ? (
        <p className="card-content">还没有登记 Git 项目。</p>
      ) : repos.map((repo) => (
        <div key={repo.id} className="card">
          <div className="card-title">{repo.name}</div>
          <div className="card-content">{repo.gitUrl}</div>
        </div>
      ))}
    </div>
  );
}

function DocumentScreen({
  screen,
  loading,
  reading,
  drafts,
  todos,
  onBack,
  onStartDraft,
  onOpenDraft,
  onRequirementUpdated,
  connection,
  projectId
}: {
  screen: Exclude<Screen, { kind: 'home' }>;
  loading: boolean;
  reading: VersionedDocument[];
  drafts: VersionedDocument[];
  todos: StageTodo[];
  onBack: () => void;
  onStartDraft: (input: { title: string; requirementId?: string; stage?: string; documentId?: string }) => Promise<void>;
  onOpenDraft: (doc: VersionedDocument) => void;
  onRequirementUpdated: (requirement: Requirement) => void;
  connection: TeamConnection;
  projectId: string;
}) {
  const requirement = screen.kind === 'requirement' ? screen.requirement : null;
  const stages = requirement?.stages || [];
  const [stageEditor, setStageEditor] = useState<StageRow[]>(() => stageRows(stages));
  const [stageError, setStageError] = useState('');
  const [savingStages, setSavingStages] = useState(false);

  useEffect(() => {
    setStageEditor(stageRows(requirement?.stages || []));
  }, [requirement?.id, JSON.stringify(requirement?.stages || [])]);

  const saveStages = async () => {
    if (!requirement) return;
    if (stageEditor.some((row) => !row.name.trim() || !row.role.trim())) {
      setStageError('每个阶段都要有名称和角色');
      return;
    }
    setSavingStages(true);
    setStageError('');
    try {
      const api = createApiClient(connection);
      const response = await api.put(`/api/projects/${projectId}/requirements/${requirement.id}`, {
        stages: rowsToPayload(stageEditor)
      });
      if (response.data?.success === false) throw new Error(response.data.error || '保存阶段失败');
      onRequirementUpdated(normalizeRequirement(response.data.data));
    } catch (err) {
      setStageError(getApiErrorMessage(err, '保存阶段失败'));
    } finally {
      setSavingStages(false);
    }
  };

  const completedIn = (stageName?: string) => reading.filter((doc) => {
    if (!doc.version || doc.version.status !== 'completed') return false;
    if (screen.kind === 'global') return true;
    return doc.stage === stageName;
  });

  return (
    <div>
      <div className="detail-actions">
        <button type="button" className="btn btn-secondary" onClick={onBack}>返回需求列表</button>
      </div>
      <h2 className="section-title">{requirement ? requirement.title : '全局文档'}</h2>
      {requirement && <p className="card-content">{requirement.description || '暂无描述'}</p>}
      {loading && <div className="loading">加载中...</div>}

      {requirement && (
        <div className="card">
          <div className="card-title">阶段</div>
          <p className="card-content" style={{ marginBottom: 12 }}>可以改名、增删和调序。已经有已完成文档的阶段不能删除。</p>
          {stageError && <div className="error">{stageError}</div>}
          {stageEditor.map((row, index) => (
            <div key={row.key} style={{ display: 'grid', gridTemplateColumns: '1fr 140px auto', gap: 8, marginBottom: 8 }}>
              <input
                aria-label="阶段名称"
                value={row.name}
                onChange={(event) => setStageEditor(stageEditor.map((item) => item.key === row.key ? { ...item, name: event.target.value } : item))}
              />
              <input
                aria-label="阶段角色"
                value={row.role}
                onChange={(event) => setStageEditor(stageEditor.map((item) => item.key === row.key ? { ...item, role: event.target.value } : item))}
              />
              <div style={{ display: 'flex', gap: 4 }}>
                <button type="button" className="btn btn-secondary" disabled={index === 0} onClick={() => {
                  const next = [...stageEditor];
                  const [item] = next.splice(index, 1);
                  next.splice(index - 1, 0, item);
                  setStageEditor(next);
                }}>上移</button>
                <button type="button" className="btn btn-secondary" disabled={index === stageEditor.length - 1} onClick={() => {
                  const next = [...stageEditor];
                  const [item] = next.splice(index, 1);
                  next.splice(index + 1, 0, item);
                  setStageEditor(next);
                }}>下移</button>
                <button type="button" className="btn btn-secondary" onClick={() => setStageEditor(stageEditor.filter((item) => item.key !== row.key))}>删除</button>
              </div>
            </div>
          ))}
          <div className="detail-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setStageEditor([...stageEditor, { key: nextStageKey(), name: '', role: '', originalName: '' }])}
            >
              添加阶段
            </button>
            <button type="button" className="btn" onClick={() => void saveStages()} disabled={savingStages}>保存阶段</button>
          </div>
        </div>
      )}

      <h3 className="section-title">已完成</h3>
      <p className="card-content" style={{ marginBottom: 12 }}>默认只显示每份文档最新的已完成版本，内容只读。</p>
      {screen.kind === 'global' && (
        <GlobalCompleted
          docs={completedIn()}
          drafts={drafts}
          onStartDraft={onStartDraft}
          onOpenDraft={onOpenDraft}
        />
      )}
      {requirement && stages.map((stage) => (
        <section key={stage.name} className="stage-block">
          <div className="card-title">{stage.name}<span className="card-content"> · {stage.role}</span></div>
          <StageCompleted
            docs={completedIn(stage.name)}
            drafts={drafts}
            todos={todos}
            stage={stage.name}
            requirementId={requirement.id}
            onStartDraft={onStartDraft}
            onOpenDraft={onOpenDraft}
          />
        </section>
      ))}

      <h3 className="section-title">草稿</h3>
      <p className="card-content" style={{ marginBottom: 12 }}>草稿单独放在这里，不进入上面的已完成列表。作者能看到自己的草稿，项目组管理员能看到这个项目组里的草稿。</p>
      {drafts.length === 0 ? (
        <p className="card-content">当前没有可见的草稿。</p>
      ) : drafts.map((doc) => (
        <div key={doc.id} className="card">
          <div className="card-title">{doc.title}</div>
          <div className="card-content">
            {doc.stage ? `${doc.stage} · ` : ''}草稿第 {doc.draft?.version} 版 · 未发布
          </div>
          <div className="detail-actions">
            <button type="button" className="btn" onClick={() => onOpenDraft(doc)}>继续写草稿</button>
          </div>
        </div>
      ))}
    </div>
  );
}

function StageCompleted({
  docs,
  drafts,
  todos,
  stage,
  requirementId,
  onStartDraft,
  onOpenDraft
}: {
  docs: VersionedDocument[];
  drafts: VersionedDocument[];
  todos: StageTodo[];
  stage: string;
  requirementId: string;
  onStartDraft: (input: { title: string; requirementId?: string; stage?: string; documentId?: string }) => Promise<void>;
  onOpenDraft: (doc: VersionedDocument) => void;
}) {
  const [title, setTitle] = useState('');
  const stageTodos = todos.filter((todo) => todo.requirementId === requirementId && todo.stage === stage);
  return (
    <div>
      {stageTodos.map((todo) => (
        <article key={todo.id} className="card">
          <div className="card-title">阶段待办</div>
          <p className="card-content">未完成 · 指向 {sourceLabel(todo)}</p>
        </article>
      ))}
      {docs.length === 0 && <p className="card-content">这一阶段还没有已完成文档。</p>}
      {docs.map((doc) => (
        <CompletedVersion
          key={doc.id}
          doc={doc}
          existingDraft={drafts.find((item) => item.id === doc.id)}
          pointedHere={todos.some((todo) => todo.sourceDocumentId === doc.id && todo.sourceVersionId === doc.version?.id)}
          onStartDraft={onStartDraft}
          onOpenDraft={onOpenDraft}
        />
      ))}
      <div className="detail-actions">
        <input
          aria-label={`${stage}的新草稿标题`}
          placeholder="新文档标题"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          style={{ flex: 1, minWidth: 160 }}
        />
        <button
          type="button"
          className="btn btn-secondary"
          disabled={!title.trim()}
          onClick={() => {
            const nextTitle = title.trim();
            setTitle('');
            void onStartDraft({ title: nextTitle, requirementId, stage });
          }}
        >
          写草稿
        </button>
      </div>
    </div>
  );
}

function GlobalCompleted({
  docs,
  drafts,
  onStartDraft,
  onOpenDraft
}: {
  docs: VersionedDocument[];
  drafts: VersionedDocument[];
  onStartDraft: (input: { title: string; requirementId?: string; stage?: string; documentId?: string }) => Promise<void>;
  onOpenDraft: (doc: VersionedDocument) => void;
}) {
  const [title, setTitle] = useState('');
  return (
    <div>
      {docs.length === 0 && <p className="card-content">还没有已完成的全局文档。</p>}
      {docs.map((doc) => (
        <CompletedVersion
          key={doc.id}
          doc={doc}
          existingDraft={drafts.find((item) => item.id === doc.id)}
          pointedHere={false}
          onStartDraft={onStartDraft}
          onOpenDraft={onOpenDraft}
        />
      ))}
      <div className="detail-actions">
        <input
          aria-label="全局文档草稿标题"
          placeholder="新文档标题"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          style={{ flex: 1, minWidth: 160 }}
        />
        <button
          type="button"
          className="btn btn-secondary"
          disabled={!title.trim()}
          onClick={() => {
            const nextTitle = title.trim();
            setTitle('');
            void onStartDraft({ title: nextTitle });
          }}
        >
          写草稿
        </button>
      </div>
    </div>
  );
}

function CompletedVersion({
  doc,
  existingDraft,
  pointedHere,
  onStartDraft,
  onOpenDraft
}: {
  doc: VersionedDocument;
  existingDraft?: VersionedDocument;
  pointedHere: boolean;
  onStartDraft: (input: { title: string; documentId?: string }) => Promise<void>;
  onOpenDraft: (doc: VersionedDocument) => void;
}) {
  const version = doc.version;
  if (!version || version.status !== 'completed') return null;
  return (
    <article className="card">
      <div className="card-title">{doc.title}</div>
      <p className="card-content">版本 {version.version} · 已完成 · 只读{doc.role ? ` · ${doc.role}` : ''}</p>
      {pointedHere && <p className="card-content">有阶段待办指向这个版本。</p>}
      {version.summary && <p className="card-content">摘要：{version.summary}</p>}
      <div className="read-only-version">{version.body || '（正文为空）'}</div>
      {version.unverified && <p className="card-content" style={{ marginTop: 8 }}>没验证什么：{version.unverified}</p>}
      {version.needsConfirmation && <p className="card-content">需要确认的点：{version.needsConfirmation}</p>}
      <div className="detail-actions">
        {existingDraft ? (
          <button type="button" className="btn btn-secondary" onClick={() => onOpenDraft(existingDraft)}>继续写草稿</button>
        ) : (
          <button type="button" className="btn btn-secondary" onClick={() => void onStartDraft({ title: doc.title, documentId: doc.id })}>
            撰写下一版
          </button>
        )}
      </div>
    </article>
  );
}

function CreateRequirementModal({
  projectId,
  connection,
  onClose,
  onCreated
}: {
  projectId: string;
  connection: TeamConnection;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [rows, setRows] = useState<StageRow[]>(() => stageRows(DEFAULT_REQUIREMENT_STAGES));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!title.trim()) {
      setError('请填写标题');
      return;
    }
    if (rows.some((row) => !row.name.trim() || !row.role.trim())) {
      setError('每个阶段都要有名称和角色');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const api = createApiClient(connection);
      const response = await api.post(`/api/projects/${projectId}/requirements`, {
        title: title.trim(),
        description: description.trim(),
        stages: rows.map((row) => ({ name: row.name.trim(), role: row.role.trim() }))
      });
      if (response.data?.success === false) throw new Error(response.data.error || '创建需求失败');
      onCreated();
    } catch (err) {
      setError(getApiErrorMessage(err, '创建需求失败'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="新建需求" onClose={onClose} wide>
      <ErrorBanner message={error} />
      <form onSubmit={(event) => void submit(event)}>
        <div className="form-group">
          <label>标题 *</label>
          <input value={title} onChange={(event) => setTitle(event.target.value)} autoFocus placeholder="现代企业制度" />
        </div>
        <div className="form-group">
          <label>描述</label>
          <textarea value={description} onChange={(event) => setDescription(event.target.value)} />
        </div>
        <div className="form-group">
          <label>阶段</label>
          {rows.map((row, index) => (
            <div key={row.key} style={{ display: 'grid', gridTemplateColumns: '1fr 140px auto', gap: 8, marginBottom: 8 }}>
              <input aria-label="阶段名称" value={row.name} onChange={(event) => setRows(rows.map((item) => item.key === row.key ? { ...item, name: event.target.value } : item))} />
              <input aria-label="阶段角色" value={row.role} onChange={(event) => setRows(rows.map((item) => item.key === row.key ? { ...item, role: event.target.value } : item))} />
              <button type="button" className="btn btn-secondary" onClick={() => setRows(rows.filter((_, itemIndex) => itemIndex !== index))}>删除</button>
            </div>
          ))}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setRows([...rows, { key: nextStageKey(), name: '', role: '', originalName: '' }])}
          >
            添加阶段
          </button>
        </div>
        <div className="detail-actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn btn-secondary" onClick={onClose}>取消</button>
          <button type="submit" className="btn" disabled={saving}>{saving ? '创建中...' : '创建需求'}</button>
        </div>
      </form>
    </Modal>
  );
}

export default ProjectGroupWorkspace;
