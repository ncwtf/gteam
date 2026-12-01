import { useEffect, useState } from 'react';
import {
  Issue,
  Requirement,
  RequirementStage,
  StageTodo,
  TeamConnection,
  VersionedDocument,
  AppNotification
} from '@gteam/shared';
import { createApiClient, useStore } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import { normalizeRequirement, normalizeStageTodo, normalizeVersionedDocument } from '../lib/normalize';
import ErrorBanner from './ErrorBanner';
import ContextMenu from './ContextMenu';
import DocumentPreview from './DocumentPreview';
import SettingsView from './SettingsView';

interface FileManagerAppProps {
  connection: TeamConnection;
}

type Location = 
  | { type: 'project'; projectId: string; projectName: string }
  | { type: 'global'; projectId: string; projectName: string }
  | { type: 'requirement'; projectId: string; projectName: string; requirement: Requirement }
  | { type: 'stage'; projectId: string; projectName: string; requirement: Requirement; stageName: string }
  | { type: 'messages' }
  | { type: 'issues' }
  | { type: 'settings' };

interface FileItem {
  id: string;
  name: string;
  kind: string;
  modified: string;
  author: string;
  data: VersionedDocument | Issue | AppNotification | Requirement | RequirementStage | any;
  itemType: 'completed' | 'draft' | 'issue' | 'message' | 'folder';
}

interface ContextMenuState {
  x: number;
  y: number;
  item: FileItem | null;
  location: Location | null;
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

function getDocumentPath(location: Location, fileName?: string): string {
  const parts: string[] = [];
  
  if (location.type === 'project' || location.type === 'global' || location.type === 'requirement' || location.type === 'stage') {
    parts.push(location.projectName);
    
    if (location.type === 'global') {
      parts.push('全局文档');
    } else if (location.type === 'requirement' || location.type === 'stage') {
      parts.push(location.requirement.title);
      
      if (location.type === 'stage') {
        parts.push(location.stageName);
      }
    }
  } else if (location.type === 'messages') {
    parts.push('消息');
  } else if (location.type === 'issues') {
    parts.push('问题');
  } else if (location.type === 'settings') {
    parts.push('设置');
  }
  
  if (fileName) {
    parts.push(fileName);
  }
  
  return parts.join(' / ');
}

function FileManagerApp({ connection }: FileManagerAppProps) {
  const { teamData } = useStore();
  const bucket = teamData[connection.id];
  const projects = bucket?.projects || [];
  
  const [currentLocation, setCurrentLocation] = useState<Location | null>(null);
  const [selectedFile, setSelectedFile] = useState<FileItem | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  
  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [allDocs, setAllDocs] = useState<VersionedDocument[]>([]);
  const [allDrafts, setAllDrafts] = useState<VersionedDocument[]>([]);
  const [allIssues, setAllIssues] = useState<Issue[]>([]);
  const [messages, setMessages] = useState<AppNotification[]>([]);
  const [todos, setTodos] = useState<StageTodo[]>([]);
  
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  
  const [renaming, setRenaming] = useState<string | null>(null);
  const [newName, setNewName] = useState('');

  useEffect(() => {
    if (!currentLocation) return;
    void loadLocation(currentLocation);
  }, [currentLocation, connection.id]);

  const loadLocation = async (location: Location) => {
    setLoading(true);
    setError('');
    setSelectedFile(null);
    
    try {
      if (location.type === 'messages') {
        await loadMessages();
      } else if (location.type === 'issues') {
        await loadAllIssues();
      } else if (location.type === 'settings') {
        // Settings screen - no data to load
      } else {
        await loadProjectLocation(location);
      }
    } catch (err) {
      setError(getApiErrorMessage(err, '加载失败'));
    } finally {
      setLoading(false);
    }
  };

  const loadProjectLocation = async (location: Exclude<Location, { type: 'messages' | 'issues' | 'settings' }>) => {
    const api = createApiClient(connection);
    
    const [requirementRes, todoRes, issueRes] = await Promise.all([
      api.get(`/api/projects/${location.projectId}/requirements`),
      api.get(`/api/projects/${location.projectId}/todos`),
      api.get(`/api/issues?projectId=${location.projectId}`)
    ]);
    
    if (requirementRes.data?.success === false) throw new Error(requirementRes.data.error);
    if (todoRes.data?.success === false) throw new Error(todoRes.data.error);
    if (issueRes.data?.success === false) throw new Error(issueRes.data.error);
    
    const reqs = (requirementRes.data?.data || []).map(normalizeRequirement);
    setRequirements(reqs);
    setTodos((todoRes.data?.data || []).map(normalizeStageTodo));
    setAllIssues(issueRes.data?.data || []);
    
    await loadDocs(location.projectId, reqs, location);
  };

  const loadDocs = async (projectId: string, _reqs: Requirement[], location: Location) => {
    const api = createApiClient(connection);
    
    if (location.type === 'global' || location.type === 'project') {
      const params = new URLSearchParams({ scope: 'global' });
      const res = await api.get(`/api/projects/${projectId}/docs?${params}`);
      const draftParams = new URLSearchParams({ scope: 'global', includeDrafts: '1' });
      const draftRes = await api.get(`/api/projects/${projectId}/docs?${draftParams}`);
      
      setAllDocs((res.data?.data || []).map(normalizeVersionedDocument));
      setAllDrafts(
        (draftRes.data?.data || [])
          .map(normalizeVersionedDocument)
          .filter((doc: VersionedDocument) => doc.draft && doc.draft.status === 'drafting')
      );
    } else if (location.type === 'requirement' || location.type === 'stage') {
      const reqId = location.requirement.id;
      const params = new URLSearchParams({ scope: 'requirement', requirementId: reqId });
      const res = await api.get(`/api/projects/${projectId}/docs?${params}`);
      const draftParams = new URLSearchParams({ scope: 'requirement', requirementId: reqId, includeDrafts: '1' });
      const draftRes = await api.get(`/api/projects/${projectId}/docs?${draftParams}`);
      
      setAllDocs((res.data?.data || []).map(normalizeVersionedDocument));
      setAllDrafts(
        (draftRes.data?.data || [])
          .map(normalizeVersionedDocument)
          .filter((doc: VersionedDocument) => doc.draft && doc.draft.status === 'drafting')
      );
    }
  };

  const loadMessages = async () => {
    const api = createApiClient(connection);
    const res = await api.get('/api/messages');
    if (res.data?.success === false) throw new Error(res.data.error);
    setMessages(res.data?.data || []);
  };

  const loadAllIssues = async () => {
    const allProjectIssues: Issue[] = [];
    for (const project of projects) {
      try {
        const api = createApiClient(connection);
        const res = await api.get(`/api/issues?projectId=${project.id}`);
        if (res.data?.success !== false) {
          allProjectIssues.push(...(res.data?.data || []));
        }
      } catch {
        // Continue loading other projects
      }
    }
    setAllIssues(allProjectIssues);
  };

  const getFilesForLocation = (location: Location | null): FileItem[] => {
    if (!location) return [];
    
    const files: FileItem[] = [];
    
    if (location.type === 'messages') {
      messages.forEach((msg) => {
        files.push({
          id: `message-${msg.id}`,
          name: msg.summary,
          kind: msg.kind === 'publish' ? '发布' : '提醒',
          modified: formatTime(msg.createdAt),
          author: msg.authorName,
          data: msg,
          itemType: 'message'
        });
      });
    } else if (location.type === 'issues') {
      allIssues.forEach((issue) => {
        files.push({
          id: `issue-${issue.id}`,
          name: issue.title,
          kind: '问题',
          modified: formatTime(issue.updatedAt),
          author: '-',
          data: issue,
          itemType: 'issue'
        });
      });
    } else     if (location.type === 'project') {
      // Show 全局文档 folder
      files.push({
        id: 'global',
        name: '全局文档',
        kind: '文件夹',
        modified: '-',
        author: '-',
        data: { type: 'global' },
        itemType: 'folder'
      });
      
      // Show requirements as folders
      requirements.forEach((req) => {
        files.push({
          id: `req-${req.id}`,
          name: req.title,
          kind: '需求',
          modified: formatTime(req.updatedAt),
          author: '-',
          data: req,
          itemType: 'folder'
        });
      });
    } else if (location.type === 'global') {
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
          itemType: 'completed'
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
          itemType: 'draft'
        });
      });
    } else if (location.type === 'requirement') {
      const reqId = location.requirement.id;
      
      // Show stages as folders
      location.requirement.stages.forEach((stage) => {
        files.push({
          id: `stage-${reqId}-${stage.name}`,
          name: stage.name,
          kind: '阶段',
          modified: '-',
          author: stage.role,
          data: stage,
          itemType: 'folder'
        });
      });
      
      // Show docs not assigned to stages
      const reqCompleted = allDocs.filter(
        (doc) => doc.requirementId === reqId && !doc.stage && doc.version && doc.version.status === 'completed'
      );
      reqCompleted.forEach((doc) => {
        files.push({
          id: `completed-${doc.id}`,
          name: doc.title,
          kind: '已完成',
          modified: formatTime(doc.version?.updatedAt || doc.updatedAt),
          author: doc.role || '-',
          data: doc,
          itemType: 'completed'
        });
      });
      
      const reqDrafts = allDrafts.filter((doc) => doc.requirementId === reqId && !doc.stage);
      reqDrafts.forEach((doc) => {
        files.push({
          id: `draft-${doc.id}`,
          name: doc.title,
          kind: '草稿',
          modified: formatTime(doc.draft?.updatedAt || doc.updatedAt),
          author: doc.role || '-',
          data: doc,
          itemType: 'draft'
        });
      });
    } else if (location.type === 'stage') {
      const reqId = location.requirement.id;
      const stageName = location.stageName;
      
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
          itemType: 'completed'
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
          itemType: 'draft'
        });
      });
    }
    
    return files;
  };

  const handleFileDoubleClick = (file: FileItem) => {
    if (!currentLocation) return;
    
    // Handle folder items
    if (file.itemType === 'folder') {
      if (file.id === 'global' && currentLocation.type === 'project') {
        setCurrentLocation({
          type: 'global',
          projectId: currentLocation.projectId,
          projectName: currentLocation.projectName
        });
        return;
      }
      
      if (file.kind === '需求' && currentLocation.type === 'project') {
        const req = file.data as Requirement;
        setCurrentLocation({
          type: 'requirement',
          projectId: currentLocation.projectId,
          projectName: currentLocation.projectName,
          requirement: req
        });
        return;
      }
      
      if (file.kind === '阶段' && currentLocation.type === 'requirement') {
        const stage = file.data as RequirementStage;
        setCurrentLocation({
          type: 'stage',
          projectId: currentLocation.projectId,
          projectName: currentLocation.projectName,
          requirement: currentLocation.requirement,
          stageName: stage.name
        });
        return;
      }
    }
    
    // For documents, just select them (single-click already did this)
    setSelectedFile(file);
  };

  const handleContextMenu = (e: React.MouseEvent, file: FileItem | null) => {
    e.preventDefault();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      item: file,
      location: currentLocation
    });
  };

  const handleDelete = async (file: FileItem) => {
    // Don't allow deleting folders
    if (file.itemType === 'folder') {
      setError('不支持删除文件夹');
      return;
    }
    
    if (!confirm(`确认删除「${file.name}」？`)) return;
    
    try {
      const api = createApiClient(connection);
      
      if (file.itemType === 'completed' || file.itemType === 'draft') {
        const doc = file.data as VersionedDocument;
        await api.delete(`/api/docs/${doc.id}`);
      } else if (file.itemType === 'issue') {
        const issue = file.data as Issue;
        await api.delete(`/api/issues/${issue.id}`);
      }
      
      if (currentLocation) {
        await loadLocation(currentLocation);
      }
    } catch (err) {
      setError(getApiErrorMessage(err, '删除失败'));
    }
  };

  const handleRename = (file: FileItem) => {
    // Don't allow renaming folders
    if (file.itemType === 'folder') {
      setError('不支持重命名文件夹');
      return;
    }
    
    setRenaming(file.id);
    setNewName(file.name);
  };

  const saveRename = async (file: FileItem) => {
    if (!newName.trim()) {
      setRenaming(null);
      return;
    }
    
    if (file.itemType === 'folder') {
      setRenaming(null);
      return;
    }
    
    try {
      const api = createApiClient(connection);
      
      if (file.itemType === 'completed' || file.itemType === 'draft') {
        const doc = file.data as VersionedDocument;
        await api.patch(`/api/docs/${doc.id}`, { title: newName.trim() });
      } else if (file.itemType === 'issue') {
        const issue = file.data as Issue;
        await api.put(`/api/issues/${issue.id}`, { title: newName.trim() });
      }
      
      setRenaming(null);
      if (currentLocation) {
        await loadLocation(currentLocation);
      }
    } catch (err) {
      setError(getApiErrorMessage(err, '重命名失败'));
    }
  };

  const handleNew = async () => {
    if (!currentLocation) return;
    
    const title = prompt('输入新文档名称:');
    if (!title?.trim()) return;
    
    try {
      const api = createApiClient(connection);
      
      if (currentLocation.type === 'global') {
        await api.post('/api/docs', {
          projectId: currentLocation.projectId,
          title: title.trim()
        });
      } else if (currentLocation.type === 'stage') {
        await api.post('/api/docs', {
          projectId: currentLocation.projectId,
          title: title.trim(),
          requirementId: currentLocation.requirement.id,
          stage: currentLocation.stageName
        });
      } else if (currentLocation.type === 'requirement') {
        await api.post('/api/docs', {
          projectId: currentLocation.projectId,
          title: title.trim(),
          requirementId: currentLocation.requirement.id
        });
      }
      
      await loadLocation(currentLocation);
    } catch (err) {
      setError(getApiErrorMessage(err, '创建失败'));
    }
  };

  const copyAIPrompt = (file: FileItem) => {
    const path = getDocumentPath(currentLocation!, file.name);
    let content = `文档路径: ${path}\n\n`;
    
    if (file.itemType === 'completed') {
      const doc = file.data as VersionedDocument;
      const body = doc.version?.body || '';
      const format = detectFormat(doc.title, body);
      content += `如何读取: 已完成文档，格式为 ${format === 'markdown' ? 'Markdown' : format === 'text' ? '纯文本' : format}\n`;
      if (doc.role) content += `角色: ${doc.role}\n`;
      if (doc.stage) content += `阶段: ${doc.stage}\n`;
      if (doc.version) {
        content += `版本: ${doc.version.version}\n`;
        if (doc.version.summary) content += `摘要: ${doc.version.summary}\n`;
        content += `\n正文:\n${body}`;
      }
    } else if (file.itemType === 'draft') {
      const doc = file.data as VersionedDocument;
      const body = doc.draft?.body || '';
      const format = detectFormat(doc.title, body);
      content += `如何读取: 草稿（未发布），格式为 ${format === 'markdown' ? 'Markdown' : format === 'text' ? '纯文本' : format}\n`;
      if (doc.role) content += `角色: ${doc.role}\n`;
      if (doc.stage) content += `阶段: ${doc.stage}\n`;
      if (doc.draft) {
        content += `草稿版本: ${doc.draft.version}\n`;
        if (doc.draft.summary) content += `摘要: ${doc.draft.summary}\n`;
        content += `\n正文:\n${body}`;
      }
    } else if (file.itemType === 'issue') {
      const issue = file.data as Issue;
      content += `如何读取: 问题，纯文本\n`;
      content += `优先级: ${issue.priority}\n`;
      content += `状态: ${issue.status}\n`;
      content += `\n描述:\n${issue.description}`;
    } else if (file.itemType === 'message') {
      const msg = file.data as AppNotification;
      content += `如何读取: ${msg.kind === 'publish' ? '发布' : '提醒'}消息\n`;
      content += `作者: ${msg.authorName}\n`;
      content += `\n内容:\n${msg.summary}`;
    }
    
    navigator.clipboard.writeText(content);
  };

  function detectFormat(title: string, content: string): 'markdown' | 'text' | 'image' | 'office' {
    const ext = title.split('.').pop()?.toLowerCase();
    
    if (['jpg', 'jpeg', 'png', 'gif', 'svg', 'webp'].includes(ext || '')) {
      return 'image';
    }
    
    if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext || '')) {
      return 'office';
    }
    
    if (ext === 'md' || content.includes('# ') || content.includes('## ')) {
      return 'markdown';
    }
    
    return 'text';
  }

  const allFiles = getFilesForLocation(currentLocation);
  const files = searchQuery
    ? allFiles.filter((file) => file.name.toLowerCase().includes(searchQuery.toLowerCase()))
    : allFiles;

  return (
    <div className="file-manager-container">
      <ErrorBanner message={error} />
      
      <div className="file-manager-toolbar">
        <div className="file-manager-breadcrumb">
          {currentLocation ? getDocumentPath(currentLocation) : '选择位置'}
        </div>
        <div className="file-manager-toolbar-actions">
          <input
            type="text"
            placeholder="搜索"
            className="file-manager-search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>
      </div>

      <div className="file-manager-panes">
        <div className="file-manager-sidebar">
          <div className="sidebar-section">
            <div className="sidebar-section-title">位置</div>
            <div
              className={`sidebar-item ${currentLocation?.type === 'messages' ? 'active' : ''}`}
              onClick={() => setCurrentLocation({ type: 'messages' })}
            >
              消息
            </div>
            <div
              className={`sidebar-item ${currentLocation?.type === 'issues' ? 'active' : ''}`}
              onClick={() => setCurrentLocation({ type: 'issues' })}
            >
              问题
            </div>
            <div
              className={`sidebar-item ${currentLocation?.type === 'settings' ? 'active' : ''}`}
              onClick={() => setCurrentLocation({ type: 'settings' })}
            >
              设置
            </div>
          </div>
          
          <div className="sidebar-section">
            <div className="sidebar-section-title">项目组</div>
            {projects.map((project) => (
              <div
                key={project.id}
                className={`sidebar-item ${currentLocation?.type === 'project' && currentLocation.projectId === project.id ? 'active' : ''}`}
                onClick={() => setCurrentLocation({ type: 'project', projectId: project.id, projectName: project.name })}
              >
                {project.name}
              </div>
            ))}
          </div>
        </div>

        <div className="file-manager-file-list">
          <div className="file-manager-file-header">
            <div className="file-manager-file-col-name">名称</div>
            <div className="file-manager-file-col-kind">种类</div>
            <div className="file-manager-file-col-modified">修改时间</div>
            <div className="file-manager-file-col-author">作者</div>
          </div>
          <div
            className="file-manager-file-list-body"
            onContextMenu={(e) => {
              const target = e.target as HTMLElement;
              if (target.classList.contains('file-manager-file-list-body') || target.classList.contains('file-manager-empty')) {
                handleContextMenu(e, null);
              }
            }}
          >
            {loading && <div className="loading">加载中...</div>}
            {!loading && files.length === 0 && currentLocation?.type !== 'settings' && (
              <div className="file-manager-empty">此位置为空</div>
            )}
            {!loading && files.map((file) => (
              <div
                key={file.id}
                className={`file-manager-file-row ${selectedFile?.id === file.id ? 'selected' : ''}`}
                onClick={() => setSelectedFile(file)}
                onDoubleClick={() => handleFileDoubleClick(file)}
                onContextMenu={(e) => handleContextMenu(e, file)}
              >
                <div className="file-manager-file-col-name">
                  {renaming === file.id ? (
                    <input
                      type="text"
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      onBlur={() => void saveRename(file)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveRename(file);
                        if (e.key === 'Escape') setRenaming(null);
                      }}
                      autoFocus
                      className="rename-input"
                    />
                  ) : (
                    <>
                      <span className="file-icon-simple"></span>
                      {file.name}
                    </>
                  )}
                </div>
                <div className="file-manager-file-col-kind">{file.kind}</div>
                <div className="file-manager-file-col-modified">{file.modified}</div>
                <div className="file-manager-file-col-author">{file.author}</div>
              </div>
            ))}
          </div>
        </div>

        <div className="file-manager-preview">
          {currentLocation?.type === 'settings' ? (
            <div className="settings-container">
              <SettingsView />
            </div>
          ) : selectedFile && currentLocation ? (
            <DocumentPreview
              file={selectedFile}
              connection={connection}
              todos={todos}
              onCopyAIPrompt={() => copyAIPrompt(selectedFile)}
              onReload={() => currentLocation && loadLocation(currentLocation)}
            />
          ) : (
            <div className="file-manager-preview-empty">
              <div>选择一个文件查看预览</div>
            </div>
          )}
        </div>
      </div>

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          items={
            contextMenu.item
              ? [
                  {
                    label: '复制 AI 提示词',
                    onClick: () => {
                      if (contextMenu.item) copyAIPrompt(contextMenu.item);
                      setContextMenu(null);
                    },
                    disabled: contextMenu.item.itemType === 'folder'
                  },
                  {
                    label: '重命名',
                    onClick: () => {
                      if (contextMenu.item) handleRename(contextMenu.item);
                      setContextMenu(null);
                    },
                    disabled: contextMenu.item.itemType === 'folder'
                  },
                  {
                    label: '删除',
                    onClick: () => {
                      if (contextMenu.item) void handleDelete(contextMenu.item);
                      setContextMenu(null);
                    },
                    disabled: contextMenu.item.itemType === 'folder'
                  }
                ]
              : [
                  {
                    label: '新建文档',
                    onClick: () => {
                      setContextMenu(null);
                      void handleNew();
                    },
                    disabled: !contextMenu.location || (
                      contextMenu.location.type !== 'global' &&
                      contextMenu.location.type !== 'requirement' &&
                      contextMenu.location.type !== 'stage'
                    )
                  }
                ]
          }
        />
      )}
    </div>
  );
}

export default FileManagerApp;
