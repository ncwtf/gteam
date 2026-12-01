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
import { normalizeRequirement, normalizeStageTodo, normalizeVersionedDocument } from '../lib/normalize';
import ErrorBanner from './ErrorBanner';
import Modal from './Modal';
import ProjectSubscriptions from './ProjectSubscriptions';

interface FinderViewProps {
  projectId: string;
  connection: TeamConnection;
}

interface TreeNode {
  id: string;
  label: string;
  type: 'root' | 'global' | 'requirement' | 'stage';
  requirementId?: string;
  stageName?: string;
  children?: TreeNode[];
}

interface FileItem {
  id: string;
  name: string;
  kind: string;
  modified: string;
  author: string;
  data: VersionedDocument | StageTodo;
  type: 'completed' | 'draft' | 'issue';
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

function formatTime(dateStr: Date | string | null): string {
  if (!dateStr) return '-';
  const date = typeof dateStr === 'string' ? new Date(dateStr) : dateStr;
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const days = Math.floor(diff / (1000 * 60 * 60 * 24));
  
  if (days === 0) {
    const hours = date.getHours();
    const minutes = date.getMinutes();
    return `今天 ${hours}:${minutes.toString().padStart(2, '0')}`;
  } else if (days < 7) {
    return `${days} 天前`;
  } else {
    return date.toLocaleDateString('zh-CN');
  }
}

function FinderView({ projectId, connection }: FinderViewProps) {
  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [allDocs, setAllDocs] = useState<VersionedDocument[]>([]);
  const [allDrafts, setAllDrafts] = useState<VersionedDocument[]>([]);
  const [todos, setTodos] = useState<StageTodo[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  
  const [selectedNode, setSelectedNode] = useState<TreeNode | null>(null);
  const [selectedFile, setSelectedFile] = useState<FileItem | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(new Set(['root']));
  
  const [showCreateReq, setShowCreateReq] = useState(false);
  const [draftForm, setDraftForm] = useState<DraftForm | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);

  const loadAll = async () => {
    setLoading(true);
    setError('');
    try {
      const api = createApiClient(connection);
      const [requirementRes, todoRes] = await Promise.all([
        api.get(`/api/projects/${projectId}/requirements`),
        api.get(`/api/projects/${projectId}/todos`)
      ]);
      if (requirementRes.data?.success === false) throw new Error(requirementRes.data.error || '加载需求失败');
      if (todoRes.data?.success === false) throw new Error(todoRes.data.error || '加载阶段待办失败');
      
      const reqs = (requirementRes.data?.data || []).map(normalizeRequirement);
      setRequirements(reqs);
      setTodos((todoRes.data?.data || []).map(normalizeStageTodo));
      
      await loadAllDocs(reqs);
    } catch (err) {
      setError(getApiErrorMessage(err, '加载项目组内容失败'));
    } finally {
      setLoading(false);
    }
  };

  const loadAllDocs = async (reqs: Requirement[]) => {
    try {
      const api = createApiClient(connection);
      const globalParams = new URLSearchParams({ scope: 'global' });
      const globalReadingRes = await api.get(`/api/projects/${projectId}/docs?${globalParams}`);
      
      const reqDocsPromises = reqs.map(async (req) => {
        const params = new URLSearchParams({ scope: 'requirement', requirementId: req.id });
        const res = await api.get(`/api/projects/${projectId}/docs?${params}`);
        return res.data?.data || [];
      });
      
      const reqDocsArrays = await Promise.all(reqDocsPromises);
      const allReadingDocs = [
        ...(globalReadingRes.data?.data || []),
        ...reqDocsArrays.flat()
      ].map(normalizeVersionedDocument);
      
      const globalDraftParams = new URLSearchParams({ scope: 'global', includeDrafts: '1' });
      const globalDraftRes = await api.get(`/api/projects/${projectId}/docs?${globalDraftParams}`);
      
      const reqDraftPromises = reqs.map(async (req) => {
        const params = new URLSearchParams({ scope: 'requirement', requirementId: req.id, includeDrafts: '1' });
        const res = await api.get(`/api/projects/${projectId}/docs?${params}`);
        return res.data?.data || [];
      });
      
      const reqDraftArrays = await Promise.all(reqDraftPromises);
      const allDraftDocs = [
        ...(globalDraftRes.data?.data || []),
        ...reqDraftArrays.flat()
      ]
        .map(normalizeVersionedDocument)
        .filter((doc: VersionedDocument) => doc.draft && doc.draft.status === 'drafting');
      
      setAllDocs(allReadingDocs);
      setAllDrafts(allDraftDocs);
    } catch (err) {
      setError(getApiErrorMessage(err, '加载文档失败'));
    }
  };

  useEffect(() => {
    void loadAll();
  }, [projectId, connection.id, connection.token]);

  const buildTree = (): TreeNode => {
    const root: TreeNode = {
      id: 'root',
      label: '项目组',
      type: 'root',
      children: [
        {
          id: 'global',
          label: '全局文档',
          type: 'global'
        }
      ]
    };

    requirements.forEach((req) => {
      const reqNode: TreeNode = {
        id: `req-${req.id}`,
        label: req.title,
        type: 'requirement',
        requirementId: req.id,
        children: req.stages.map((stage: RequirementStage) => ({
          id: `stage-${req.id}-${stage.name}`,
          label: `${stage.name}（${stage.role}）`,
          type: 'stage',
          requirementId: req.id,
          stageName: stage.name
        }))
      };
      root.children!.push(reqNode);
    });

    return root;
  };

  const getFilesForNode = (node: TreeNode | null): FileItem[] => {
    if (!node) return [];

    const files: FileItem[] = [];

    if (node.type === 'global') {
      const globalCompleted = allDocs.filter(
        (doc) => !doc.requirementId && doc.version && doc.version.status === 'completed'
      );
      globalCompleted.forEach((doc) => {
        files.push({
          id: `completed-${doc.id}`,
          name: doc.title,
          kind: '已完成',
          modified: formatTime(doc.version?.updatedAt || doc.updatedAt),
          author: doc.role || '-',
          data: doc,
          type: 'completed'
        });
      });

      const globalDrafts = allDrafts.filter((doc) => !doc.requirementId);
      globalDrafts.forEach((doc) => {
        files.push({
          id: `draft-${doc.id}`,
          name: doc.title,
          kind: '草稿',
          modified: formatTime(doc.draft?.updatedAt || doc.updatedAt),
          author: doc.role || '-',
          data: doc,
          type: 'draft'
        });
      });
    } else if (node.type === 'requirement') {
      const reqId = node.requirementId!;
      const reqCompleted = allDocs.filter(
        (doc) => doc.requirementId === reqId && doc.version && doc.version.status === 'completed'
      );
      reqCompleted.forEach((doc) => {
        files.push({
          id: `completed-${doc.id}`,
          name: doc.title,
          kind: doc.stage ? `${doc.stage} · 已完成` : '已完成',
          modified: formatTime(doc.version?.updatedAt || doc.updatedAt),
          author: doc.role || '-',
          data: doc,
          type: 'completed'
        });
      });

      const reqDrafts = allDrafts.filter((doc) => doc.requirementId === reqId);
      reqDrafts.forEach((doc) => {
        files.push({
          id: `draft-${doc.id}`,
          name: doc.title,
          kind: doc.stage ? `${doc.stage} · 草稿` : '草稿',
          modified: formatTime(doc.draft?.updatedAt || doc.updatedAt),
          author: doc.role || '-',
          data: doc,
          type: 'draft'
        });
      });
    } else if (node.type === 'stage') {
      const reqId = node.requirementId!;
      const stageName = node.stageName!;
      
      const stageTodos = todos.filter(
        (todo) => todo.requirementId === reqId && todo.stage === stageName
      );
      stageTodos.forEach((todo) => {
        files.push({
          id: `todo-${todo.id}`,
          name: `待办：${todo.sourceDocumentTitle}`,
          kind: '问题',
          modified: '-',
          author: todo.role,
          data: todo,
          type: 'issue'
        });
      });

      const stageCompleted = allDocs.filter(
        (doc) => doc.requirementId === reqId && doc.stage === stageName && doc.version && doc.version.status === 'completed'
      );
      stageCompleted.forEach((doc) => {
        files.push({
          id: `completed-${doc.id}`,
          name: doc.title,
          kind: '已完成',
          modified: formatTime(doc.version?.updatedAt || doc.updatedAt),
          author: doc.role || '-',
          data: doc,
          type: 'completed'
        });
      });

      const stageDrafts = allDrafts.filter(
        (doc) => doc.requirementId === reqId && doc.stage === stageName
      );
      stageDrafts.forEach((doc) => {
        files.push({
          id: `draft-${doc.id}`,
          name: doc.title,
          kind: '草稿',
          modified: formatTime(doc.draft?.updatedAt || doc.updatedAt),
          author: doc.role || '-',
          data: doc,
          type: 'draft'
        });
      });
    }

    return files;
  };

  const toggleNode = (nodeId: string) => {
    const newExpanded = new Set(expandedNodes);
    if (newExpanded.has(nodeId)) {
      newExpanded.delete(nodeId);
    } else {
      newExpanded.add(nodeId);
    }
    setExpandedNodes(newExpanded);
  };

  const handleNodeSelect = (node: TreeNode) => {
    setSelectedNode(node);
    setSelectedFile(null);
  };

  const handleFileSelect = (file: FileItem) => {
    setSelectedFile(file);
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
      await loadAll();
    } catch (err) {
      setError(getApiErrorMessage(err, '创建草稿失败'));
    }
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
      await loadAll();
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
      await loadAll();
    } catch (err) {
      setError(getApiErrorMessage(err, '发布失败'));
    } finally {
      setSavingDraft(false);
    }
  };

  const tree = buildTree();
  const files = getFilesForNode(selectedNode);

  const renderTree = (node: TreeNode, level: number = 0): JSX.Element => {
    const hasChildren = node.children && node.children.length > 0;
    const isExpanded = expandedNodes.has(node.id);
    const isSelected = selectedNode?.id === node.id;

    return (
      <div key={node.id}>
        <div
          className={`finder-tree-item ${isSelected ? 'selected' : ''}`}
          style={{ paddingLeft: `${level * 16 + 8}px` }}
          onClick={() => {
            if (hasChildren) toggleNode(node.id);
            handleNodeSelect(node);
          }}
        >
          {hasChildren && <span className="tree-arrow">{isExpanded ? '▼' : '▶'}</span>}
          {!hasChildren && <span className="tree-arrow" style={{ opacity: 0 }}>▶</span>}
          <span className="tree-label">{node.label}</span>
        </div>
        {hasChildren && isExpanded && (
          <div>
            {node.children!.map((child) => renderTree(child, level + 1))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="finder-container">
      <ErrorBanner message={error} />
      
      <div className="finder-toolbar">
        <div className="finder-path">
          {selectedNode ? selectedNode.label : '项目组'}
        </div>
        <div className="finder-toolbar-actions">
          <input
            type="text"
            placeholder="搜索"
            className="finder-search"
          />
          <button type="button" className="btn btn-secondary" onClick={() => setShowCreateReq(true)}>
            新建需求
          </button>
        </div>
      </div>

      <div className="finder-panes">
        <div className="finder-sidebar">
          {loading && <div className="loading">加载中...</div>}
          {!loading && renderTree(tree)}
        </div>

        <div className="finder-file-list">
          <div className="finder-file-header">
            <div className="finder-file-col-name">名称</div>
            <div className="finder-file-col-kind">种类</div>
            <div className="finder-file-col-modified">修改时间</div>
            <div className="finder-file-col-author">作者</div>
          </div>
          {files.length === 0 && (
            <div className="finder-empty">此文件夹为空</div>
          )}
          {files.map((file) => (
            <div
              key={file.id}
              className={`finder-file-row ${selectedFile?.id === file.id ? 'selected' : ''}`}
              onClick={() => handleFileSelect(file)}
            >
              <div className="finder-file-col-name">
                <span className="file-icon">📄</span>
                {file.name}
              </div>
              <div className="finder-file-col-kind">{file.kind}</div>
              <div className="finder-file-col-modified">{file.modified}</div>
              <div className="finder-file-col-author">{file.author}</div>
            </div>
          ))}
        </div>

        <div className="finder-preview">
          {selectedFile ? (
            <FilePreview
              file={selectedFile}
              todos={todos}
              onOpenDraft={(doc) => openDraft(doc)}
              onStartDraft={startDraft}
              allDrafts={allDrafts}
            />
          ) : selectedNode && selectedNode.type === 'requirement' ? (
            <RequirementPreview
              requirement={requirements.find((r) => r.id === selectedNode.requirementId)!}
              connection={connection}
              projectId={projectId}
              onUpdated={() => loadAll()}
            />
          ) : (
            <div className="finder-preview-empty">
              <div>选择一个项目查看预览</div>
            </div>
          )}
        </div>
      </div>

      {showCreateReq && (
        <CreateRequirementModal
          projectId={projectId}
          connection={connection}
          onClose={() => setShowCreateReq(false)}
          onCreated={() => {
            setShowCreateReq(false);
            void loadAll();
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

      <div style={{ marginTop: 24, padding: '0 24px' }}>
        <ProjectSubscriptions projectId={projectId} connection={connection} requirements={requirements} />
      </div>
    </div>
  );
}

function FilePreview({
  file,
  todos,
  onOpenDraft,
  onStartDraft,
  allDrafts
}: {
  file: FileItem;
  todos: StageTodo[];
  onOpenDraft: (doc: VersionedDocument) => void;
  onStartDraft: (input: { title: string; documentId?: string }) => Promise<void>;
  allDrafts: VersionedDocument[];
}) {
  if (file.type === 'issue') {
    const todo = file.data as StageTodo;
    return (
      <div className="finder-preview-content">
        <h3 className="preview-title">阶段待办</h3>
        <div className="preview-section">
          <div className="preview-label">需求</div>
          <div className="preview-value">{todo.requirementTitle}</div>
        </div>
        <div className="preview-section">
          <div className="preview-label">阶段</div>
          <div className="preview-value">{todo.stage}（{todo.role}）</div>
        </div>
        <div className="preview-section">
          <div className="preview-label">状态</div>
          <div className="preview-value">未完成</div>
        </div>
        <div className="preview-section">
          <div className="preview-label">指向</div>
          <div className="preview-value">{sourceLabel(todo)}</div>
        </div>
      </div>
    );
  }

  const doc = file.data as VersionedDocument;
  const version = doc.version;
  const draft = doc.draft;
  const existingDraft = allDrafts.find((item) => item.id === doc.id);
  const pointedHere = todos.some((todo) => todo.sourceDocumentId === doc.id && todo.sourceVersionId === version?.id);

  if (file.type === 'draft') {
    return (
      <div className="finder-preview-content">
        <h3 className="preview-title">{doc.title}</h3>
        <div className="preview-section">
          <div className="preview-label">版本</div>
          <div className="preview-value">草稿第 {draft?.version} 版 · 未发布</div>
        </div>
        {doc.stage && (
          <div className="preview-section">
            <div className="preview-label">阶段</div>
            <div className="preview-value">{doc.stage}</div>
          </div>
        )}
        {doc.role && (
          <div className="preview-section">
            <div className="preview-label">角色</div>
            <div className="preview-value">{doc.role}</div>
          </div>
        )}
        {draft?.summary && (
          <div className="preview-section">
            <div className="preview-label">摘要</div>
            <div className="preview-value">{draft.summary}</div>
          </div>
        )}
        <div className="preview-actions">
          <button type="button" className="btn" onClick={() => onOpenDraft(doc)}>继续写草稿</button>
        </div>
      </div>
    );
  }

  if (file.type === 'completed' && version) {
    return (
      <div className="finder-preview-content">
        <h3 className="preview-title">{doc.title}</h3>
        <div className="preview-section">
          <div className="preview-label">版本 · 已完成 · 只读</div>
          <div className="preview-value">版本 {version.version}{doc.role ? ` · ${doc.role}` : ''}</div>
        </div>
        {pointedHere && (
          <div className="preview-section">
            <div className="preview-label">提示</div>
            <div className="preview-value">有阶段待办指向这个版本</div>
          </div>
        )}
        {version.summary && (
          <div className="preview-section">
            <div className="preview-label">摘要</div>
            <div className="preview-value">{version.summary}</div>
          </div>
        )}
        <div className="preview-body">
          {version.body || '（正文为空）'}
        </div>
        {version.unverified && (
          <div className="preview-section">
            <div className="preview-label">没验证什么</div>
            <div className="preview-value">{version.unverified}</div>
          </div>
        )}
        {version.needsConfirmation && (
          <div className="preview-section">
            <div className="preview-label">需要确认的点</div>
            <div className="preview-value">{version.needsConfirmation}</div>
          </div>
        )}
        <div className="preview-actions">
          {existingDraft ? (
            <button type="button" className="btn btn-secondary" onClick={() => onOpenDraft(existingDraft)}>继续写草稿</button>
          ) : (
            <button type="button" className="btn btn-secondary" onClick={() => void onStartDraft({ title: doc.title, documentId: doc.id })}>
              撰写下一版
            </button>
          )}
        </div>
      </div>
    );
  }

  return null;
}

function RequirementPreview({
  requirement,
  connection,
  projectId,
  onUpdated
}: {
  requirement: Requirement;
  connection: TeamConnection;
  projectId: string;
  onUpdated: () => void;
}) {
  const [stageEditor, setStageEditor] = useState<StageRow[]>(() => stageRows(requirement.stages));
  const [stageError, setStageError] = useState('');
  const [savingStages, setSavingStages] = useState(false);

  useEffect(() => {
    setStageEditor(stageRows(requirement.stages));
  }, [requirement.id, JSON.stringify(requirement.stages)]);

  const saveStages = async () => {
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
      onUpdated();
    } catch (err) {
      setStageError(getApiErrorMessage(err, '保存阶段失败'));
    } finally {
      setSavingStages(false);
    }
  };

  return (
    <div className="finder-preview-content">
      <h3 className="preview-title">{requirement.title}</h3>
      <div className="preview-section">
        <div className="preview-label">描述</div>
        <div className="preview-value">{requirement.description || '暂无描述'}</div>
      </div>
      
      <div className="preview-section">
        <div className="preview-label">阶段</div>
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
    </div>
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

export default FinderView;
