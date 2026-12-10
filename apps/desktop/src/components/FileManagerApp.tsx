import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Issue,
  Project,
  Requirement,
  RequirementStage,
  StageTodo,
  TeamConnection,
  VersionedDocument,
  AppNotification,
  WSEventType,
  publishFieldsRejected,
  ProjectFolder,
  Document,
  DocumentPartition
} from '@gteam/shared';
import { createApiClient, useStore } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import { formatModifiedTime, messageAuthorLabel, normalizeDocument, normalizeRequirement, normalizeStageTodo, normalizeVersionedDocument, normalizeAppNotification, type DocumentAuthorFields } from '../lib/normalize';
import { authorLabel, membersByUserId } from '../lib/authorLabel';
import { isFolderNotEmptyError, planFolderCascade, runFolderCascade } from '../lib/folderDelete';
import { nextSelection, selectionModeFromEvent } from '../lib/fileSelection';
import {
  leftoverReservedFolderHint,
  leftoverReservedFolderLabel,
  leftoverReservedFolderName,
  localFolderToOpen,
  openLocalFolder,
  relativeSyncSegments,
  reservedFolderCreateError,
  type SyncLocationKind
} from '../lib/localSyncUi';
import {
  engineRootForProject,
  loadSyncState,
  type LocalSyncState
} from '../lib/localSyncState';
import {
  formatSyncRunErrors,
  getSyncedItemIds,
  startProjectSync,
  subscribeSyncEngine,
  type ProjectSyncRequest
} from '../lib/localSyncRuntime';
import { reloadProjects } from '../lib/teamData';
import { fetchPendingBackfill, groupPendingByItem, pendingBackfillTitle, type PendingBackfill } from '../lib/backfill';
import {
  LibraryParent,
  cancelUploadSession,
  filesFromDataTransfer,
  libraryListPath,
  fetchDocumentBytes,
  rejectUploadLocally,
  saveBlob,
  transferPercent,
  uploadLibraryFile,
  uploadLibrarySession,
  usesUploadSession
} from '../lib/libraryFiles';
import { canExtractInApp, defaultExtractFolderName } from '../lib/archiveExtract';
import {
  childParentFor,
  collectDataTransferTree,
  planUploadTree,
  treeNeedsFolders
} from '../lib/folderDrop';
import { ensureLibraryFolder, folderToParent } from '../lib/libraryFolders';
import { canOpenPreviewWindow, isZipArchiveName, storedPreviewKind } from '../lib/storedPreview';
import { openPreviewWindow } from '../lib/previewWindow';
import { payloadFromSibling, type PreviewSibling } from '../lib/previewNav';
import {
  docRelativePathInFolder,
  libraryParentFromLocation,
  linkContextFromLibraryDoc,
  resolveLinkLocation,
  type PreviewLinkLocation
} from '../lib/markdownLinkResolve';
import { basenamePath } from '../lib/simpleMarkdown';
import ErrorBanner from './ErrorBanner';
import ContextMenu from './ContextMenu';
import TaskListView from './TaskListView';
import ShareLinkDialog from './ShareLinkDialog';
import RoleOnboardingModal from './RoleOnboardingModal';
import { fetchMyWorkRole, shouldAutoOpenRoleOnboarding } from '../lib/memberRole';
import { SHORTCUT_EVENT, matchShortcut, shortcutPlatform, isTypingTarget, requestSettingsTab, type ShortcutAction } from '../lib/shortcuts';
import ShareLinksManager from './ShareLinksManager';
import ProjectReposDialog from './ProjectReposDialog';
import { canCreateTaskList, isTaskListDocument, taskListCreatePayload } from '../lib/taskListDocument';
import { TEST_FEEDBACK_LABEL } from '../lib/testFeedback';
import {
  ARCHIVE_API_MISSING_MESSAGE,
  archivedProjectLabel,
  isArchiveApiMissing,
  isProjectArchived,
  projectArchivedAt,
  setProjectArchived,
  sortArchivedProjects
} from '../lib/projectArchive';
import DocumentPreview from './DocumentPreview';
import FileTypeIcon, { FileIconKind } from './FileTypeIcon';
import SettingsView from './SettingsView';
import ReconnectPrompt from './ReconnectPrompt';
import CreateProjectModal from './CreateProjectModal';
import SyncConflictDialog from './SyncConflictDialog';
import MigrateProjectModal from './MigrateProjectModal';
import { projectsForSpace } from '../lib/projectMigration';
import { classifyLocationError } from '../lib/locationErrors';

interface FileManagerAppProps {
  connection: TeamConnection;
  onAddTeam: () => void;
  needsReconnect?: boolean;
}

type Location = 
  | { type: 'project'; projectId: string; projectName: string }
  | { type: 'global'; projectId: string; projectName: string }
  | { type: 'requirement'; projectId: string; projectName: string; requirement: Requirement }
  | { type: 'stage'; projectId: string; projectName: string; requirement: Requirement; stageName: string }
  | { type: 'folder'; projectId: string; projectName: string; folder: ProjectFolder }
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
  itemType: 'completed' | 'draft' | 'issue' | 'message' | 'folder' | 'library';
  relativePath?: string;
}

type PendingMarkdownOpen = {
  location: Location;
  fileName: string;
  hash: string | null;
};

function markdownFileNameOf(doc: Document): string {
  return basenamePath(String(doc.kind === 'file' ? (doc.fileName || doc.title || '') : (doc.title || doc.fileName || '')));
}

function libraryParentOf(location: Location): LibraryParent | null {
  if (location.type === 'project') return { type: 'project' };
  if (location.type === 'global') return { type: 'global' };
  if (location.type === 'requirement') return { type: 'requirement', requirementId: location.requirement.id };
  if (location.type === 'stage') return { type: 'stage', requirementId: location.requirement.id, stage: location.stageName };
  if (location.type === 'folder') return { type: 'folder', folderId: location.folder.id };
  return null;
}

function documentInLocation(doc: Document, location: Location): boolean {
  if (!('projectId' in location) || doc.projectId !== location.projectId) return false;
  const parentType = doc.parentType ?? null;
  const parentId = doc.parentId ?? null;
  const stage = doc.stage ?? null;
  if (location.type === 'project') return parentType === 'project' && !parentId && !stage;
  if (location.type === 'global') return parentType === 'global' && !parentId && !stage;
  if (location.type === 'requirement') {
    return parentType === 'requirement' && parentId === location.requirement.id && !stage;
  }
  if (location.type === 'stage') {
    return parentType === 'stage' && parentId === location.requirement.id && stage === location.stageName;
  }
  if (location.type === 'folder') return parentType === 'folder' && parentId === location.folder.id && !stage;
  return false;
}

function samePlace(a: Location | null, b: Location | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === 'messages' || a.type === 'issues' || a.type === 'settings') return true;
  if ((a.type === 'project' && b.type === 'project') || (a.type === 'global' && b.type === 'global')) {
    return a.projectId === b.projectId;
  }
  if (a.type === 'requirement' && b.type === 'requirement') {
    return a.projectId === b.projectId && a.requirement.id === b.requirement.id;
  }
  if (a.type === 'stage' && b.type === 'stage') {
    return a.projectId === b.projectId && a.requirement.id === b.requirement.id && a.stageName === b.stageName;
  }
  if (a.type === 'folder' && b.type === 'folder') {
    return a.projectId === b.projectId && a.folder.id === b.folder.id;
  }
  return false;
}

type ProjectLocation = Exclude<Location, { type: 'messages' | 'issues' | 'settings' }>;

function canCreateTextDocument(location: Location | null): boolean {
  return !!location && (
    location.type === 'global' ||
    location.type === 'requirement' ||
    location.type === 'stage' ||
    location.type === 'folder'
  );
}

interface ContextMenuState {
  x: number;
  y: number;
  item: FileItem | null;
  location: Location | null;
  treeNode?: TreeNode | null;
}

interface TreeNode {
  id: string;
  label: string;
  type: 'project' | 'global' | 'requirement' | 'stage' | 'folder';
  expanded: boolean;
  children: TreeNode[];
  projectId: string;
  projectName: string;
  requirementData?: Requirement;
  stageName?: string;
  folderData?: ProjectFolder;
}

function formatTime(dateStr: Date | string | null): string {
  return formatModifiedTime(dateStr);
}

function getDocumentPath(location: Location, fileName?: string): string {
  const parts: string[] = [];
  
  if (location.type === 'project' || location.type === 'global' || location.type === 'requirement' || location.type === 'stage' || location.type === 'folder') {
    parts.push(location.projectName);
    
    if (location.type === 'global') {
      parts.push('全局文档');
    } else if (location.type === 'requirement' || location.type === 'stage') {
      parts.push(location.requirement.title);
      
      if (location.type === 'stage') {
        parts.push(location.stageName);
      }
    } else if (location.type === 'folder') {
      parts.push(location.folder.name);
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

function formatAuthor(
  doc: VersionedDocument,
  connection: TeamConnection,
  members?: Record<string, string>
): string {
  return authorLabel({
    authorName: doc.authorName,
    authorId: doc.authorId,
    members,
    currentUserId: connection.userId,
    currentUserName: connection.userName
  });
}

function isUserFolder(file: FileItem): boolean {
  return file.itemType === 'folder' && file.id.startsWith('folder-');
}

function isDeletableFile(file: FileItem): boolean {
  return file.itemType === 'completed' || file.itemType === 'draft' || file.itemType === 'library' || file.itemType === 'issue' || isUserFolder(file);
}

function isDownloadableFile(file: FileItem): boolean {
  return file.itemType === 'library';
}

function mergeMemberMaps(maps: Array<Record<string, string> | undefined>): Record<string, string> {
  return Object.assign({}, ...maps.filter(Boolean));
}

function FileManagerApp({ connection, onAddTeam, needsReconnect }: FileManagerAppProps) {
  const { teamData, connections, setActiveConnection } = useStore();
  const authFailed = useStore((state) => Boolean(state.authFailed[connection.id]));
  const bucket = teamData[connection.id];
  const projects = useMemo(
    () => projectsForSpace(bucket?.projects || [], connection.teamId),
    [bucket?.projects, connection.teamId]
  );
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  
  const [currentLocation, setCurrentLocation] = useState<Location | null>(null);
  const [showArchivedProjects, setShowArchivedProjects] = useState(true);
  // 服务器地址变了（可能是另一台服务器）：旧的选中位置与报错都作废
  const serverUrlRef = useRef(connection.serverUrl);
  useEffect(() => {
    if (serverUrlRef.current === connection.serverUrl) return;
    serverUrlRef.current = connection.serverUrl;
    setCurrentLocation(null);
    setError('');
  }, [connection.serverUrl]);
  // 显示重新登录表单时，不再保留之前的加载失败红条
  useEffect(() => {
    if (authFailed) setError('');
  }, [authFailed]);
  const currentLocationRef = useRef<Location | null>(null);
  currentLocationRef.current = currentLocation;
  const treeNodesRef = useRef<TreeNode[]>([]);
  const libraryRequestSeq = useRef(0);
  const contentRefreshSeq = useRef(0);
  const [lastFileLocation, setLastFileLocation] = useState<Location | null>(null);
  const [selectedFile, setSelectedFile] = useState<FileItem | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [selectionAnchor, setSelectionAnchor] = useState<string | null>(null);
  const [projectMembers, setProjectMembers] = useState<Record<string, Record<string, string>>>({});
  const [syncState, setSyncState] = useState<LocalSyncState>({
    version: 2,
    globalRoot: null,
    enabledProjectIds: [],
    legacyRoots: {}
  });
  const [syncedIds, setSyncedIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [topView, setTopView] = useState<'files' | 'messages' | 'issues' | 'settings'>('files');
  
  const [treeNodes, setTreeNodes] = useState<TreeNode[]>([]);
  const [projectRequirements, setProjectRequirements] = useState<Record<string, Requirement[]>>({});
  
  const [allDocs, setAllDocs] = useState<VersionedDocument[]>([]);
  const [allDrafts, setAllDrafts] = useState<VersionedDocument[]>([]);
  const [allIssues, setAllIssues] = useState<Issue[]>([]);
  const [messages, setMessages] = useState<AppNotification[]>([]);
  const [todos, setTodos] = useState<StageTodo[]>([]);
  const [allFolders, setAllFolders] = useState<ProjectFolder[]>([]);
  const [libraryDocs, setLibraryDocs] = useState<Document[]>([]);
  const pendingMarkdownOpenRef = useRef<PendingMarkdownOpen | null>(null);
  const [externalDocHash, setExternalDocHash] = useState<{ fileId: string; hash: string } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [paneView, setPaneView] = useState<'list' | 'grid'>(() => {
    try {
      return localStorage.getItem('fileManager.paneView') === 'grid' ? 'grid' : 'list';
    } catch {
      return 'list';
    }
  });
  const [transfers, setTransfers] = useState<Array<{
    id: string;
    name: string;
    status: 'queued' | 'active' | 'done' | 'error' | 'cancelled';
    loaded: number;
    total?: number;
    error?: string;
    sessionId?: string;
    resumable?: boolean;
  }>>([]);
  const uploadJobs = useRef(new Map<string, {
    file: File;
    projectId: string;
    parent: LibraryParent;
    location: Location;
    sessionId?: string;
  }>());
  const uploadAborts = useRef(new Map<string, AbortController>());
  const cancelledTransfers = useRef(new Set<string>());
  const [transfersCollapsed, setTransfersCollapsed] = useState(() => {
    try {
      return localStorage.getItem('fileManager.transfersCollapsed') === '1';
    } catch {
      return false;
    }
  });
  
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  
  const [renaming, setRenaming] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [migrateProjectTarget, setMigrateProjectTarget] = useState<{ id: string; name: string } | null>(null);
  const [lastViewedMessagesTime, setLastViewedMessagesTime] = useState<number>(Date.now());
  
  // Resizable panes
  const [treeWidth, setTreeWidth] = useState(() => {
    const saved = localStorage.getItem('fileManager.treeWidth');
    return saved ? parseInt(saved, 10) : 240;
  });
  const [previewWidth, setPreviewWidth] = useState(() => {
    const saved = localStorage.getItem('fileManager.previewWidth');
    return saved ? parseInt(saved, 10) : 400;
  });
  const [resizing, setResizing] = useState<'tree' | 'preview' | null>(null);
  const [roleOnboardingOpen, setRoleOnboardingOpen] = useState(false);
  useEffect(() => {
    if (!connection?.id) return;
    const key = `gteam.role-onboarding:${connection.id}`;
    let shown = false;
    try {
      shown = Boolean(localStorage.getItem(key));
    } catch { /* ignore */ }
    if (shown) return;
    // 邀请加入时服务端默认给「其他」、建团给「管理员」，都算还没选过角色
    void fetchMyWorkRole(connection).then((role) => {
      if (shouldAutoOpenRoleOnboarding(false, role)) {
        setRoleOnboardingOpen(true);
      }
      try { localStorage.setItem(key, '1'); } catch { /* ignore */ }
    });
  }, [connection.id, connection.token]);
  const [shareManagerOpen, setShareManagerOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // 应用内快捷键（说明见 设置 → 快捷键）
  useEffect(() => {
    const platform = shortcutPlatform();
    const run = (action: ShortcutAction) => {
      switch (action) {
        case 'view-files':
          setTopView('files'); setShareManagerOpen(false); break;
        case 'view-messages':
          setTopView('messages'); setShareManagerOpen(false); setLastViewedMessagesTime(Date.now()); break;
        case 'view-issues':
          setTopView('issues'); setShareManagerOpen(false); break;
        case 'view-settings':
          setTopView('settings'); setShareManagerOpen(false); break;
        case 'shortcut-help':
          requestSettingsTab('shortcuts');
          setTopView('settings'); setShareManagerOpen(false);
          window.dispatchEvent(new CustomEvent(SHORTCUT_EVENT, { detail: action }));
          break;
        case 'focus-search':
          searchInputRef.current?.focus(); searchInputRef.current?.select(); break;
        case 'role-onboarding':
          setRoleOnboardingOpen(true); break;
        case 'share-manager':
          setShareManagerOpen((open) => !open); break;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const action = matchShortcut(event, platform, isTypingTarget(event.target));
      if (!action) return;
      event.preventDefault();
      run(action);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const [shareDialog, setShareDialog] = useState<{ targetType: 'document' | 'folder'; targetId: string; name: string } | null>(null);
  const [reposDialog, setReposDialog] = useState<{ projectId: string; projectName: string } | null>(null);

  // 项目列表变化时重建树，但保留已展开节点和已加载的子树。
  // projects 必须是稳定引用（useMemo）；若每次 render 都是新数组，这里会反复把树折回去。
  useEffect(() => {
    setTreeNodes((prev) => {
      const prevByProjectId = new Map(prev.map((node) => [node.projectId, node]));
      return projects.map((project) => {
        const existing = prevByProjectId.get(project.id);
        if (existing) {
          return {
            ...existing,
            id: `project-${project.id}`,
            label: projectArchivedAt(project) ? archivedProjectLabel(project.name, projectArchivedAt(project)!) : project.name,
            projectName: project.name
          };
        }
        return {
          id: `project-${project.id}`,
          label: projectArchivedAt(project) ? archivedProjectLabel(project.name, projectArchivedAt(project)!) : project.name,
          type: 'project' as const,
          expanded: false,
          children: [],
          projectId: project.id,
          projectName: project.name
        };
      });
    });
  }, [projects]);
  
  // Handle project creation
  const handleProjectCreated = async (project: Project) => {
    // Reload projects to get the new one
    await reloadProjects(connection);
    
    // Select the new project
    const newLocation: Location = {
      type: 'project',
      projectId: project.id,
      projectName: project.name
    };
    setCurrentLocation(newLocation);
    setLastFileLocation(newLocation);
    setTopView('files');
  };
  
  // Calculate unread notification count (both API messages and WebSocket notifications)
  const getUnreadNotificationCount = () => {
    let count = 0;
    
    // Count API messages that are newer than last viewed time
    const apiMessages = messages || [];
    const unreadApiMessages = apiMessages.filter(msg => {
      if (!msg.createdAt) return false;
      const msgTime = new Date(msg.createdAt).getTime();
      return msgTime > lastViewedMessagesTime;
    });
    count += unreadApiMessages.length;
    
    // Create a set of API message IDs for deduplication
    const apiMessageIds = new Set(apiMessages.map(msg => msg.id));
    
    // Count WebSocket notifications that are newer than last viewed time
    // Exclude NotificationCreated events that already exist in API messages
    const wsNotifications = bucket?.notifications || [];
    count += wsNotifications.filter(n => {
      const timestamp = typeof n.timestamp === 'number' ? n.timestamp : new Date(n.timestamp).getTime();
      if (timestamp <= lastViewedMessagesTime) return false;

      // 与 store 一致：文档更新等不计入未读，避免打开/勾选分享清单刷角标
      if (
        n.type !== WSEventType.NotificationCreated &&
        n.type !== WSEventType.IssueCreated &&
        n.type !== WSEventType.IssueReplied &&
        n.type !== WSEventType.DocumentPublished
      ) {
        return false;
      }

      // If this is a NotificationCreated event and its ID matches an API message, skip it (dedupe)
      if (n.type === WSEventType.NotificationCreated && n.payload?.id) {
        if (apiMessageIds.has(n.payload.id)) {
          return false;
        }
      }

      return true;
    }).length;
    
    return count;
  };
  
  // Handle resizing
  useEffect(() => {
    if (!resizing) return;
    
    const handleMouseMove = (e: MouseEvent) => {
      if (resizing === 'tree') {
        const newWidth = Math.max(150, Math.min(500, e.clientX));
        setTreeWidth(newWidth);
        localStorage.setItem('fileManager.treeWidth', String(newWidth));
      } else if (resizing === 'preview') {
        const newWidth = Math.max(300, Math.min(800, window.innerWidth - e.clientX));
        setPreviewWidth(newWidth);
        localStorage.setItem('fileManager.previewWidth', String(newWidth));
      }
    };
    
    const handleMouseUp = () => {
      setResizing(null);
    };
    
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [resizing]);

  // Load location data when it changes
  useEffect(() => {
    if (!currentLocation) return;
    void loadLocation(currentLocation);
  }, [currentLocation, connection.id]);

  // Handle top view changes
  useEffect(() => {
    if (topView === 'messages') {
      // Remember current file location before switching
      if (currentLocation && currentLocation.type !== 'messages' && currentLocation.type !== 'issues' && currentLocation.type !== 'settings') {
        setLastFileLocation(currentLocation);
      }
      setCurrentLocation({ type: 'messages' });
    } else if (topView === 'issues') {
      if (currentLocation && currentLocation.type !== 'messages' && currentLocation.type !== 'issues' && currentLocation.type !== 'settings') {
        setLastFileLocation(currentLocation);
      }
      setCurrentLocation({ type: 'issues' });
    } else if (topView === 'settings') {
      if (currentLocation && currentLocation.type !== 'messages' && currentLocation.type !== 'issues' && currentLocation.type !== 'settings') {
        setLastFileLocation(currentLocation);
      }
      setCurrentLocation({ type: 'settings' });
    } else if (topView === 'files') {
      // Restore last file location, or select first project
      if (lastFileLocation) {
        setCurrentLocation(lastFileLocation);
      } else if (projects.length > 0) {
        setCurrentLocation({
          type: 'project',
          projectId: projects[0].id,
          projectName: projects[0].name
        });
      }
    }
  }, [topView]);

  const toggleNode = (node: TreeNode) => {
    const willExpand = !node.expanded;
    setTreeNodes(prev => {
      const updateNodes = (nodes: TreeNode[]): TreeNode[] => {
        return nodes.map(current => {
          if (current.id === node.id) {
            return { ...current, expanded: !current.expanded };
          }
          if (current.children.length > 0) {
            return { ...current, children: updateNodes(current.children) };
          }
          return current;
        });
      };
      return updateNodes(prev);
    });
    // Every expand refetches. A collapsed project keeps its children, so a
    // later expand must not depend on children.length === 0.
    if (willExpand && node.type === 'project') {
      void loadRequirementsForNode(node);
    }
  };

  const collectExpandedIds = (nodes: TreeNode[], into: Set<string>) => {
    nodes.forEach(current => {
      if (current.expanded) into.add(current.id);
      if (current.children.length > 0) collectExpandedIds(current.children, into);
    });
  };

  const buildFolderTreeNodes = (
    folders: ProjectFolder[],
    parentType: string,
    parentId: string | null,
    stage: string | null,
    projectId: string,
    projectName: string,
    expandedIds: Set<string>
  ): TreeNode[] => {
    return folders
      .filter(folder =>
        folder.projectId === projectId &&
        folder.parentType === parentType &&
        (folder.parentId ?? null) === parentId &&
        (folder.stage ?? null) === stage
      )
      .map(folder => {
        const id = `folder-${folder.id}`;
        return {
          id,
          label: displayFolderName(folder),
          type: 'folder' as const,
          expanded: expandedIds.has(id),
          children: buildFolderTreeNodes(folders, 'folder', folder.id, null, projectId, projectName, expandedIds),
          projectId,
          projectName,
          folderData: folder
        };
      });
  };

  const loadRequirementsForNode = async (node: TreeNode) => {
    try {
      const api = createApiClient(connection);
      const [reqRes, folderRes] = await Promise.all([
        api.get(`/api/projects/${node.projectId}/requirements`),
        api.get(`/api/projects/${node.projectId}/folders`)
      ]);
      if (reqRes.data?.success === false) throw new Error(reqRes.data.error);
      if (folderRes.data?.success === false) throw new Error(folderRes.data.error);

      const reqs = (reqRes.data?.data || []).map(normalizeRequirement);
      const folders: ProjectFolder[] = folderRes.data?.data || [];
      setProjectRequirements(prev => ({ ...prev, [node.projectId]: reqs }));
      setAllFolders(prev => [
        ...prev.filter(folder => folder.projectId !== node.projectId),
        ...folders
      ]);

      setTreeNodes(prev => {
        const updateNodes = (nodes: TreeNode[]): TreeNode[] => {
          return nodes.map(n => {
            if (n.id === node.id) {
              const expandedIds = new Set<string>();
              collectExpandedIds(n.children, expandedIds);
              const projectId = node.projectId;
              const projectName = node.projectName || n.projectName;
              const globalId = `global-${projectId}`;

              const children: TreeNode[] = [
                {
                  id: globalId,
                  label: '全局文档',
                  type: 'global',
                  expanded: expandedIds.has(globalId),
                  children: buildFolderTreeNodes(folders, 'global', null, null, projectId, projectName, expandedIds),
                  projectId,
                  projectName
                },
                ...reqs.map((req: Requirement) => {
                  const reqId = `req-${projectId}-${req.id}`;
                  return {
                    id: reqId,
                    label: req.title,
                    type: 'requirement' as const,
                    expanded: expandedIds.has(reqId),
                    children: [
                      ...req.stages.map((stage: RequirementStage) => {
                        const stageId = `stage-${projectId}-${req.id}-${stage.name}`;
                        return {
                          id: stageId,
                          label: stage.name,
                          type: 'stage' as const,
                          expanded: expandedIds.has(stageId),
                          children: buildFolderTreeNodes(folders, 'stage', req.id, stage.name, projectId, projectName, expandedIds),
                          projectId,
                          projectName,
                          requirementData: req,
                          stageName: stage.name
                        };
                      }),
                      ...buildFolderTreeNodes(folders, 'requirement', req.id, null, projectId, projectName, expandedIds)
                    ],
                    projectId,
                    projectName,
                    requirementData: req
                  };
                }),
                ...buildFolderTreeNodes(folders, 'project', null, null, projectId, projectName, expandedIds)
              ];

              return { ...n, projectName, children };
            }
            if (n.children.length > 0) {
              return { ...n, children: updateNodes(n.children) };
            }
            return n;
          });
        };
        return updateNodes(prev);
      });
    } catch (err) {
      console.error('Failed to load requirements:', err);
    }
  };

  treeNodesRef.current = treeNodes;

  const softRefreshProjectContent = async (projectId: string) => {
    const requestId = ++contentRefreshSeq.current;
    const stillCurrent = () => requestId === contentRefreshSeq.current;
    const projectNode = treeNodesRef.current.find((node) => node.type === 'project' && node.projectId === projectId);
    if (projectNode?.expanded) {
      await loadRequirementsForNode(projectNode);
      if (!stillCurrent()) return;
    } else {
      try {
        const api = createApiClient(connection);
        const folderRes = await api.get(`/api/projects/${projectId}/folders`);
        if (!stillCurrent()) return;
        if (folderRes.data?.success !== false) {
          const folders: ProjectFolder[] = folderRes.data?.data || [];
          setAllFolders((prev) => [
            ...prev.filter((folder) => folder.projectId !== projectId),
            ...folders
          ]);
        }
      } catch (err) {
        console.warn('实时刷新文件夹失败', projectId, err);
      }
    }

    const location = currentLocationRef.current;
    if (!location || !('projectId' in location) || location.projectId !== projectId) return;
    try {
      await loadDocs(projectId, location);
    } catch (err) {
      console.warn('实时刷新文件列表失败', projectId, err);
    }
  };

  const contentEvent = bucket?.lastContentEvent || null;
  const contentEventKey = contentEvent
    ? `${String(contentEvent.type)}:${String(contentEvent.timestamp)}:${contentEvent.projectId || ''}`
    : '';

  useEffect(() => {
    if (!contentEvent?.projectId) return;
    if (!projects.some((project) => project.id === contentEvent.projectId)) return;
    void softRefreshProjectContent(contentEvent.projectId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentEventKey, connection.id]);

  // 「待回填」：AI 读过/领过但还没 report_progress 的条目（当前项目组）
  const [pendingBackfill, setPendingBackfill] = useState<{ projectId: string; byItem: Record<string, PendingBackfill[]>; remindAfterMinutes: number } | null>(null);
  const progressEvent = bucket?.lastProgressEvent || null;
  const progressEventKey = progressEvent ? `${String(progressEvent.timestamp)}:${progressEvent.projectId || ''}` : '';
  const backfillProjectId = currentLocation && 'projectId' in currentLocation ? (currentLocation as { projectId?: string }).projectId || '' : '';
  useEffect(() => {
    if (!backfillProjectId) {
      setPendingBackfill(null);
      return;
    }
    let cancelled = false;
    void fetchPendingBackfill(connection, backfillProjectId).then((result) => {
      if (cancelled) return;
      setPendingBackfill(result ? { projectId: backfillProjectId, byItem: groupPendingByItem(result.items), remindAfterMinutes: result.remindAfterMinutes } : null);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backfillProjectId, progressEventKey, contentEventKey, connection.id, connection.token]);
  const backfillBadge = (file: FileItem) => {
    const itemId = file.data && typeof file.data === 'object' ? String((file.data as { id?: unknown }).id ?? '') : '';
    const entries = itemId && pendingBackfill ? pendingBackfill.byItem[itemId] : undefined;
    if (!entries || entries.length === 0) return null;
    return (
      <span className="backfill-badge" title={pendingBackfillTitle(entries, pendingBackfill!.remindAfterMinutes)}>
        待回填
      </span>
    );
  };

  const expandNode = (node: TreeNode) => {
    if (node.expanded) return;
    setTreeNodes(prev => {
      const updateNodes = (nodes: TreeNode[]): TreeNode[] => {
        return nodes.map(current => {
          if (current.id === node.id) {
            return { ...current, expanded: true };
          }
          if (current.children.length > 0) {
            return { ...current, children: updateNodes(current.children) };
          }
          return current;
        });
      };
      return updateNodes(prev);
    });
    if (node.type === 'project') {
      void loadRequirementsForNode(node);
    }
  };

  const selectNode = (node: TreeNode) => {
    setTopView('files');
    // Row click selects and expands. It does not collapse an open directory.
    expandNode(node);
    
    if (node.type === 'project') {
      setCurrentLocation({
        type: 'project',
        projectId: node.projectId,
        projectName: node.projectName
      });
    } else if (node.type === 'global') {
      setCurrentLocation({
        type: 'global',
        projectId: node.projectId,
        projectName: node.projectName
      });
    } else if (node.type === 'requirement') {
      setCurrentLocation({
        type: 'requirement',
        projectId: node.projectId,
        projectName: node.projectName,
        requirement: node.requirementData!
      });
    } else if (node.type === 'stage') {
      setCurrentLocation({
        type: 'stage',
        projectId: node.projectId,
        projectName: node.projectName,
        requirement: node.requirementData!,
        stageName: node.stageName!
      });
    } else if (node.type === 'folder') {
      setCurrentLocation({
        type: 'folder',
        projectId: node.projectId,
        projectName: node.projectName,
        folder: node.folderData!
      });
    }
  };

  const loadLocation = async (location: Location) => {
    setLoading(true);
    setError('');
    setSelectedFile(null);
    setSelectedIds([]);
    setSelectionAnchor(null);
    setSyncedIds([]);
    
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
      const decision = classifyLocationError(err, {
        authFailed: Boolean(useStore.getState().authFailed[connection.id]),
        projectId: 'projectId' in location ? (location as { projectId?: string }).projectId : null,
        knownProjectIds: projectsRef.current.map((item) => item.id)
      });
      if (decision === 'reset-location') {
        // 换服务器后残留的旧项目组：清掉选中位置，不弹「项目组不存在」
        if (samePlace(currentLocationRef.current, location)) setCurrentLocation(null);
      } else if (decision === 'show') {
        setError(getApiErrorMessage(err, '加载失败'));
      }
    } finally {
      setLoading(false);
    }
  };

  const loadProjectLocation = async (location: Exclude<Location, { type: 'messages' | 'issues' | 'settings' }>) => {
    const api = createApiClient(connection);
    
    const [requirementRes, todoRes, foldersRes, memberRes] = await Promise.all([
      api.get(`/api/projects/${location.projectId}/requirements`),
      api.get(`/api/projects/${location.projectId}/todos`),
      api.get(`/api/projects/${location.projectId}/folders`),
      api.get(`/api/projects/${location.projectId}/members`).catch(() => null)
    ]);
    
    if (requirementRes.data?.success === false) throw new Error(requirementRes.data.error);
    if (todoRes.data?.success === false) throw new Error(todoRes.data.error);
    if (foldersRes.data?.success === false) throw new Error(foldersRes.data.error);
    
    setTodos((todoRes.data?.data || []).map(normalizeStageTodo));
    setAllFolders(foldersRes.data?.data || []);
    if (memberRes && memberRes.data?.success !== false) {
      const names = membersByUserId(memberRes.data?.data || []);
      setProjectMembers((prev) => ({ ...prev, [location.projectId]: names }));
    }
    
    await loadDocs(location.projectId, location);
  };

  const loadDocs = async (projectId: string, location: Location) => {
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
      await loadLibraryDocs(projectId, location);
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
      await loadLibraryDocs(projectId, location);
    } else if (location.type === 'folder') {
      setAllDocs([]);
      setAllDrafts([]);
      await loadLibraryDocs(projectId, location);
    }
  };

  const loadLibraryDocs = async (projectId: string, location: Location): Promise<Document[] | null> => {
    const requestId = ++libraryRequestSeq.current;
    const stillCurrent = () =>
      requestId === libraryRequestSeq.current && samePlace(currentLocationRef.current, location);
    const parent = libraryParentOf(location);
    if (!parent) {
      if (stillCurrent()) setLibraryDocs([]);
      return null;
    }
    const api = createApiClient(connection);
    let res;
    try {
      res = await api.get(libraryListPath(projectId, parent));
    } catch (err) {
      if (!stillCurrent()) return null;
      throw err;
    }
    if (!stillCurrent()) return null;
    if (res.data?.success === false) throw new Error(res.data.error);
    const docs = (Array.isArray(res.data?.data) ? res.data.data : [])
      .map(normalizeDocument)
      .filter((doc: Document) => documentInLocation(doc, location));
    if (!stillCurrent()) return null;
    setLibraryDocs(docs);
    return docs;
  };

  const refreshSavedLibraryText = async (raw: unknown) => {
    const saved = normalizeDocument(raw);
    if (!saved.id || !currentLocation || !('projectId' in currentLocation)) return;
    const location = currentLocation;
    if (!samePlace(currentLocationRef.current, location)) return;
    const selectSaved = (doc: Document, replace: boolean) => {
      setSelectedFile((current) => {
        if (!current || current.itemType !== 'library') return current;
        const existing = current.data as Document;
        if (existing.id !== doc.id) return current;
        const data = replace
          ? doc
          : {
              ...existing,
              title: doc.title || existing.title,
              content: doc.content || existing.content,
              updatedAt: doc.updatedAt || existing.updatedAt
            };
        return {
          id: `library-${data.id}`,
          name: data.title,
          kind: isTaskListDocument(data) ? TEST_FEEDBACK_LABEL : data.kind === 'file' ? '文件' : '文档',
          modified: formatTime(data.updatedAt),
          author: current.author,
          data,
          itemType: 'library'
        };
      });
    };
    selectSaved(saved, false);
    try {
      const docs = await loadLibraryDocs(location.projectId, location);
      if (!docs || !samePlace(currentLocationRef.current, location)) return;
      const fresh = docs.find((item) => item.id === saved.id);
      if (fresh) selectSaved(fresh, true);
    } catch (err) {
      setError(getApiErrorMessage(err, '加载失败'));
    }
  };

  const loadMessages = async () => {
    const api = createApiClient(connection);
    const res = await api.get('/api/notifications');
    if (res.data?.success === false) throw new Error(res.data.error);
    const rawMessages = res.data?.data || [];
    setMessages(rawMessages.map((raw: any) => normalizeAppNotification(raw)));
  };

  const loadAllIssues = async () => {
    const allProjectIssues: Issue[] = [];
    const memberUpdates: Record<string, Record<string, string>> = {};
    for (const project of projects) {
      try {
        const api = createApiClient(connection);
        const [res, memberRes] = await Promise.all([
          api.get(`/api/issues?projectId=${project.id}`),
          api.get(`/api/projects/${project.id}/members`).catch(() => null)
        ]);
        if (res.data?.success !== false) {
          allProjectIssues.push(...(res.data?.data || []));
        }
        if (memberRes && memberRes.data?.success !== false) {
          memberUpdates[project.id] = membersByUserId(memberRes.data?.data || []);
        }
      } catch {
        // Continue loading other projects
      }
    }
    if (Object.keys(memberUpdates).length > 0) {
      setProjectMembers((prev) => ({ ...prev, ...memberUpdates }));
    }
    setAllIssues(allProjectIssues);
  };

  const getFoldersForLocation = (projectId: string, parentType: string, parentId: string | null, stage: string | null = null): ProjectFolder[] => {
    return allFolders.filter(folder =>
      folder.projectId === projectId &&
      folder.parentType === parentType &&
      (folder.parentId ?? null) === parentId &&
      (folder.stage ?? null) === stage
    );
  };

  const displayFolderName = (folder: ProjectFolder): string => {
    const requirements = projectRequirements[folder.projectId] || [];
    return leftoverReservedFolderName(folder, requirements)
      ? leftoverReservedFolderLabel(folder.name)
      : folder.name;
  };

  const leftoverHint = leftoverReservedFolderHint(
    allFolders.some((folder) => leftoverReservedFolderName(folder, projectRequirements[folder.projectId] || []))
  );

  const namesForProject = (projectId?: string | null): Record<string, string> => {
    if (projectId && projectMembers[projectId]) return projectMembers[projectId];
    return mergeMemberMaps(Object.values(projectMembers));
  };

  const authorFromUserId = (userId: string | null | undefined, projectId?: string | null): string => {
    return authorLabel({
      createdBy: userId,
      members: namesForProject(projectId),
      currentUserId: connection.userId,
      currentUserName: connection.userName
    });
  };

  const libraryAuthor = (doc: Document & DocumentAuthorFields): string => {
    return authorLabel({
      authorName: doc.authorName,
      ownerName: doc.ownerName,
      ownerId: doc.ownerId,
      members: namesForProject(doc.projectId),
      currentUserId: connection.userId,
      currentUserName: connection.userName
    });
  };

  const currentProjectId = currentLocation && 'projectId' in currentLocation ? currentLocation.projectId : null;
  const currentMembers = namesForProject(currentProjectId);
  const teamNameForSync = connection.teamName || '团队';
  const currentSyncRoot = currentProjectId
    ? engineRootForProject(syncState, {
        projectId: currentProjectId,
        projectName: projects.find((item) => item.id === currentProjectId)?.name || '项目组',
        teamName: teamNameForSync,
        teamId: connection.teamId
      })
    : null;

  const getFilesForLocation = (location: Location | null): FileItem[] => {
    if (!location) return [];
    
    const files: FileItem[] = [];
    
    if (location.type === 'messages') {
      // Show API notifications
      messages.forEach((msg) => {
        files.push({
          id: `message-${msg.id}`,
          name: msg.summary,
          kind: msg.kind === 'publish' ? '发布' : '提醒',
          modified: formatTime(msg.createdAt),
          author: messageAuthorLabel(msg.authorName, msg.authorRole),
          data: msg,
          itemType: 'message'
        });
      });
      
      // Show real-time WebSocket notifications
      const wsNotifications = bucket?.notifications || [];
      wsNotifications.forEach((notification, index) => {
        const eventLabel = getEventLabel(notification.type);
        const title = notification.payload?.title || notification.payload?.name || eventLabel;
        files.push({
          id: `ws-notification-${index}`,
          name: title,
          kind: '实时通知',
          modified: formatTime(new Date(notification.timestamp)),
          author: messageAuthorLabel(notification.payload?.authorName, notification.payload?.authorRole),
          data: notification,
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
          author: authorFromUserId(issue.createdBy, issue.projectId),
          data: issue,
          itemType: 'issue'
        });
      });
    } else if (location.type === 'project') {
      // Show folders: 全局文档 and requirements
      files.push({
        id: `global-${location.projectId}`,
        name: '全局文档',
        kind: '文件夹',
        modified: '—',
        author: '—',
        data: { type: 'global', projectId: location.projectId, projectName: location.projectName },
        itemType: 'folder'
      });
      
      const reqs = projectRequirements[location.projectId] || [];
      reqs.forEach((req) => {
        files.push({
          id: `req-${req.id}`,
          name: req.title,
          kind: '需求',
          modified: formatTime(req.updatedAt),
          author: authorFromUserId(req.createdBy, req.projectId),
          data: req,
          itemType: 'folder'
        });
      });
      
      // Show user-created folders at project root
      const projectFolders = getFoldersForLocation(location.projectId, 'project', null);
      projectFolders.forEach((folder) => {
        files.push({
          id: `folder-${folder.id}`,
          name: displayFolderName(folder),
          kind: '文件夹',
          modified: formatTime(folder.createdAt),
          author: authorFromUserId(folder.createdBy, folder.projectId),
          data: folder,
          itemType: 'folder'
        });
      });
    } else if (location.type === 'global') {
      // Show user-created folders in global
      const globalFolders = getFoldersForLocation(location.projectId, 'global', null);
      globalFolders.forEach((folder) => {
        files.push({
          id: `folder-${folder.id}`,
          name: displayFolderName(folder),
          kind: '文件夹',
          modified: formatTime(folder.createdAt),
          author: authorFromUserId(folder.createdBy, folder.projectId),
          data: folder,
          itemType: 'folder'
        });
      });
      
      // Show global docs
      allDocs.filter(doc => !doc.requirementId).forEach((doc) => {
        files.push({
          id: `doc-${doc.id}`,
          name: doc.title,
          kind: '已完成',
          modified: formatTime(doc.version?.createdAt || null),
          author: formatAuthor(doc, connection, currentMembers),
          data: doc,
          itemType: 'completed'
        });
      });
      
      allDrafts.filter(doc => !doc.requirementId).forEach((doc) => {
        files.push({
          id: `draft-${doc.id}`,
          name: doc.title,
          kind: '草稿',
          modified: formatTime(doc.draft?.createdAt || null),
          author: formatAuthor(doc, connection, currentMembers),
          data: doc,
          itemType: 'draft'
        });
      });
    } else if (location.type === 'requirement') {
      // Show stages as folders
      location.requirement.stages.forEach((stage) => {
        files.push({
          id: `stage-${location.requirement.id}-${stage.name}`,
          name: stage.name,
          kind: '阶段',
          modified: '-',
          author: stage.role,
          data: stage,
          itemType: 'folder'
        });
      });
      
      // Show user-created folders in requirement
      const reqFolders = getFoldersForLocation(location.projectId, 'requirement', location.requirement.id);
      reqFolders.forEach((folder) => {
        files.push({
          id: `folder-${folder.id}`,
          name: displayFolderName(folder),
          kind: '文件夹',
          modified: formatTime(folder.createdAt),
          author: authorFromUserId(folder.createdBy, folder.projectId),
          data: folder,
          itemType: 'folder'
        });
      });
      
      // Show requirement docs not specific to a stage
      allDocs.filter(doc => doc.requirementId === location.requirement.id && !doc.stage).forEach((doc) => {
        files.push({
          id: `doc-${doc.id}`,
          name: doc.title,
          kind: '已完成',
          modified: formatTime(doc.version?.createdAt || null),
          author: formatAuthor(doc, connection, currentMembers),
          data: doc,
          itemType: 'completed'
        });
      });
      
      allDrafts.filter(doc => doc.requirementId === location.requirement.id && !doc.stage).forEach((doc) => {
        files.push({
          id: `draft-${doc.id}`,
          name: doc.title,
          kind: '草稿',
          modified: formatTime(doc.draft?.createdAt || null),
          author: formatAuthor(doc, connection, currentMembers),
          data: doc,
          itemType: 'draft'
        });
      });
    } else if (location.type === 'stage') {
      // Show user-created folders in stage
      const stageFolders = getFoldersForLocation(location.projectId, 'stage', location.requirement.id, location.stageName);
      stageFolders.forEach((folder) => {
        files.push({
          id: `folder-${folder.id}`,
          name: displayFolderName(folder),
          kind: '文件夹',
          modified: formatTime(folder.createdAt),
          author: authorFromUserId(folder.createdBy, folder.projectId),
          data: folder,
          itemType: 'folder'
        });
      });
      
      // Show stage docs
      allDocs.filter(doc => 
        doc.requirementId === location.requirement.id && 
        doc.stage === location.stageName
      ).forEach((doc) => {
        files.push({
          id: `doc-${doc.id}`,
          name: doc.title,
          kind: '已完成',
          modified: formatTime(doc.version?.createdAt || null),
          author: formatAuthor(doc, connection, currentMembers),
          data: doc,
          itemType: 'completed'
        });
      });
      
      allDrafts.filter(doc => 
        doc.requirementId === location.requirement.id && 
        doc.stage === location.stageName
      ).forEach((doc) => {
        files.push({
          id: `draft-${doc.id}`,
          name: doc.title,
          kind: '草稿',
          modified: formatTime(doc.draft?.createdAt || null),
          author: formatAuthor(doc, connection, currentMembers),
          data: doc,
          itemType: 'draft'
        });
      });
    } else if (location.type === 'folder') {
      // Show nested folders inside this user folder
      const nestedFolders = getFoldersForLocation(location.projectId, 'folder', location.folder.id);
      nestedFolders.forEach((folder) => {
        files.push({
          id: `folder-${folder.id}`,
          name: displayFolderName(folder),
          kind: '文件夹',
          modified: formatTime(folder.createdAt),
          author: authorFromUserId(folder.createdBy, folder.projectId),
          data: folder,
          itemType: 'folder'
        });
      });
    }

    if (libraryParentOf(location)) {
      libraryDocs.filter((doc) => documentInLocation(doc, location)).forEach((doc) => {
        const fileName = doc.kind === 'file' ? (doc.fileName || doc.title) : doc.title;
        const folderId = location.type === 'folder' ? location.folder.id : (doc.parentType === 'folder' ? doc.parentId : null);
        files.push({
          id: `library-${doc.id}`,
          name: fileName,
          kind: isTaskListDocument(doc) ? TEST_FEEDBACK_LABEL : doc.kind === 'file' ? '文件' : '文档',
          modified: formatTime(doc.updatedAt),
          author: libraryAuthor(doc),
          data: doc,
          itemType: 'library',
          relativePath: docRelativePathInFolder(folderId, fileName, allFolders)
        });
      });
    }
    
    return files;
  };

  const filteredFiles = getFilesForLocation(currentLocation).filter(file => {
    if (!searchQuery) return true;
    return file.name.toLowerCase().includes(searchQuery.toLowerCase());
  });

  const selectedFileMap = new Map(filteredFiles.map((file) => [file.id, file]));
  const selectedFiles = selectedIds.map((id) => selectedFileMap.get(id)).filter((file): file is FileItem => !!file);

  const openLibraryDocPreviewWindow = async (doc: Document, hash: string | null) => {
    const title = doc.kind === 'file' ? (doc.fileName || doc.title) : doc.title;
    const body = typeof doc.content === 'string' ? doc.content : '';
    if (doc.kind !== 'file' && body) {
      const kind = storedPreviewKind({ title, fileName: doc.fileName || title });
      const sibling: PreviewSibling = {
        id: `library-${doc.id}`,
        title,
        kind: kind === 'markdown' || kind === 'html' || kind === 'text' ? kind : 'markdown',
        connectionId: connection.id,
        text: body,
        fileName: title,
        itemType: 'library',
        relativePath: basenamePath(title),
        linkContext: linkContextFromLibraryDoc(doc)
      };
      await openPreviewWindow(sibling.id, {
        ...payloadFromSibling(sibling, [sibling]),
        initialHash: hash || undefined
      });
      return;
    }
    const kind = storedPreviewKind({
      fileName: doc.fileName,
      title: doc.title,
      mimeType: doc.mimeType
    });
    if (!canOpenPreviewWindow(kind)) {
      setError('该文件无法在预览窗口打开');
      return;
    }
    const sibling: PreviewSibling = {
      id: doc.id,
      title: doc.fileName || doc.title || '预览',
      kind,
      connectionId: connection.id,
      documentId: doc.id,
      fileName: doc.fileName,
      mimeType: doc.mimeType,
      size: typeof doc.size === 'number' ? doc.size : null,
      itemType: 'library',
      relativePath: basenamePath(doc.fileName || doc.title || '预览'),
      linkContext: linkContextFromLibraryDoc(doc)
    };
    await openPreviewWindow(sibling.id, {
      ...payloadFromSibling(sibling, [sibling]),
      initialHash: hash || undefined
    });
  };

  const toLinkLocation = (location: ProjectLocation): PreviewLinkLocation | null => {
    if (location.type === 'project') return { type: 'project', projectId: location.projectId };
    if (location.type === 'global') return { type: 'global', projectId: location.projectId };
    if (location.type === 'requirement') {
      return { type: 'requirement', projectId: location.projectId, requirementId: location.requirement.id };
    }
    if (location.type === 'stage') {
      return {
        type: 'stage',
        projectId: location.projectId,
        requirementId: location.requirement.id,
        stageName: location.stageName
      };
    }
    if (location.type === 'folder') {
      return { type: 'folder', projectId: location.projectId, folderId: location.folder.id };
    }
    return null;
  };

  const fromLinkLocation = (
    anchor: PreviewLinkLocation,
    folders: ProjectFolder[],
    requirements: Requirement[]
  ): ProjectLocation | null => {
    const project = projects.find((item) => item.id === anchor.projectId);
    const projectName = project?.name || (currentLocation && 'projectName' in currentLocation ? currentLocation.projectName : '');
    if (anchor.type === 'project') return { type: 'project', projectId: anchor.projectId, projectName };
    if (anchor.type === 'global') return { type: 'global', projectId: anchor.projectId, projectName };
    if (anchor.type === 'requirement') {
      const requirement = requirements.find((item) => item.id === anchor.requirementId)
        || projectRequirements[anchor.projectId]?.find((item) => item.id === anchor.requirementId);
      if (!requirement) return null;
      return { type: 'requirement', projectId: anchor.projectId, projectName, requirement };
    }
    if (anchor.type === 'stage') {
      const requirement = requirements.find((item) => item.id === anchor.requirementId)
        || projectRequirements[anchor.projectId]?.find((item) => item.id === anchor.requirementId);
      if (!requirement) return null;
      return {
        type: 'stage',
        projectId: anchor.projectId,
        projectName,
        requirement,
        stageName: anchor.stageName
      };
    }
    const folder = folders.find((item) => item.id === anchor.folderId);
    if (!folder) return null;
    return { type: 'folder', projectId: anchor.projectId, projectName, folder };
  };

  const resolveTargetLocation = (
    resolvedPath: string,
    folders: ProjectFolder[] = allFolders
  ): { location: ProjectLocation; fileName: string } | null => {
    if (!currentLocation || currentLocation.type === 'messages' || currentLocation.type === 'issues' || currentLocation.type === 'settings') {
      return null;
    }
    const start = toLinkLocation(currentLocation);
    if (!start) return null;
    const hit = resolveLinkLocation(start, resolvedPath, folders);
    if (!hit) return null;
    const requirements = projectRequirements[currentLocation.projectId] || [];
    const location = fromLinkLocation(hit.location, folders, requirements);
    if (!location) return null;
    return { location, fileName: hit.fileName };
  };

  const handleResolveMarkdownPath = async (
    resolvedPath: string,
    hash: string | null,
    opts?: { newWindow?: boolean }
  ) => {
    let foldersForResolve = allFolders;
    let target = resolveTargetLocation(resolvedPath, foldersForResolve);
    // 多级 ../ 不依赖半截树：上溯失败时拉全量文件夹再解析一次
    if (!target && currentLocation && 'projectId' in currentLocation) {
      const projectId = currentLocation.projectId;
      try {
        const api = createApiClient(connection);
        const folderRes = await api.get(`/api/projects/${projectId}/folders`);
        if (folderRes.data?.success !== false) {
          foldersForResolve = folderRes.data?.data || [];
          setAllFolders((prev) => [
            ...prev.filter((folder) => folder.projectId !== projectId),
            ...foldersForResolve
          ]);
          target = resolveTargetLocation(resolvedPath, foldersForResolve);
        }
      } catch {
        /* 保持原错误 */
      }
    }
    if (!target) {
      setError(`找不到文档：${resolvedPath}`);
      return false;
    }
    const { location, fileName } = target;
    const wantName = fileName.toLowerCase();

    if (opts?.newWindow) {
      try {
        const parent = libraryParentOf(location) || libraryParentFromLocation(toLinkLocation(location)!);
        if (!parent) {
          setError(`找不到文档：${resolvedPath}`);
          return false;
        }
        const api = createApiClient(connection);
        const res = await api.get(libraryListPath(location.projectId, parent));
        if (res.data?.success === false) throw new Error(res.data.error || '读取文档失败');
        const docs = (Array.isArray(res.data?.data) ? res.data.data : [])
          .map(normalizeDocument)
          .filter((doc: Document) => documentInLocation(doc, location));
        const doc = docs.find((item: Document) => markdownFileNameOf(item).toLowerCase() === wantName);
        if (!doc) {
          setError(`找不到文档：${resolvedPath}`);
          return false;
        }
        await openLibraryDocPreviewWindow(doc, hash);
        return true;
      } catch (err) {
        setError(getApiErrorMessage(err, '打开文档失败'));
        return false;
      }
    }

    if (samePlace(currentLocation, location)) {
      const file = filteredFiles.find((item) => {
        if (item.itemType === 'folder') return false;
        const data: any = item.data || {};
        const names = [item.name, data.title, data.fileName, item.relativePath]
          .filter(Boolean)
          .map((value) => basenamePath(String(value)).toLowerCase());
        return names.includes(wantName);
      });
      if (!file) {
        setError(`找不到文档：${resolvedPath}`);
        return false;
      }
      setSelectedFile(file);
      setSelectedIds([file.id]);
      setSelectionAnchor(file.id);
      if (hash) setExternalDocHash({ fileId: file.id, hash });
      else setExternalDocHash(null);
      return true;
    }

    pendingMarkdownOpenRef.current = { location, fileName, hash };
    setCurrentLocation(location);
    return true;
  };

  useEffect(() => {
    const pending = pendingMarkdownOpenRef.current;
    if (!pending || loading) return;
    if (!samePlace(currentLocation, pending.location)) return;
    const wantName = pending.fileName.toLowerCase();
    const file = filteredFiles.find((item) => {
      if (item.itemType === 'folder') return false;
      const data: any = item.data || {};
      const names = [item.name, data.title, data.fileName, item.relativePath]
        .filter(Boolean)
        .map((value) => basenamePath(String(value)).toLowerCase());
      return names.includes(wantName);
    });
    if (!file) return;
    pendingMarkdownOpenRef.current = null;
    setSelectedFile(file);
    setSelectedIds([file.id]);
    setSelectionAnchor(file.id);
    if (pending.hash) setExternalDocHash({ fileId: file.id, hash: pending.hash });
    else setExternalDocHash(null);
  }, [loading, currentLocation, filteredFiles, libraryDocs]);

  const syncSegmentsFor = (location: Location | null, file?: FileItem | null): string[] | null => {
    if (!location || !('projectName' in location)) {
      return null;
    }
    let locationType: SyncLocationKind = location.type;
    let folder = location.type === 'folder' ? location.folder : null;
    let requirementTitle = location.type === 'requirement' || location.type === 'stage' ? location.requirement.title : undefined;
    let stageName = location.type === 'stage' ? location.stageName : undefined;
    let itemName: string | undefined;
    if (file) {
      if (isUserFolder(file)) {
        folder = file.data as ProjectFolder;
        locationType = 'folder';
        itemName = undefined;
      } else if (file.id.startsWith('global-')) {
        locationType = 'global';
      } else if (file.kind === '需求') {
        locationType = 'requirement';
        requirementTitle = file.name;
      } else if (file.kind === '阶段') {
        locationType = 'stage';
        stageName = file.name;
        if (location.type === 'requirement') requirementTitle = location.requirement.title;
      } else if (file.itemType !== 'folder') {
        itemName = file.name;
      }
    }
    return relativeSyncSegments({
      projectName: location.projectName,
      locationType,
      requirementTitle,
      stageName,
      folder,
      folders: allFolders,
      itemName
    });
  };

  const itemIsFileForSync = (file: FileItem) => file.itemType !== 'folder';

  useEffect(() => {
    let cancelled = false;
    loadSyncState().then((state) => {
      if (!cancelled) setSyncState(state);
    }).catch(() => {
      if (!cancelled) {
        setSyncState({ version: 2, globalRoot: null, enabledProjectIds: [], legacyRoots: {} });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [connection.id]);

  useEffect(() => {
    const jobs = projects.filter((project) => syncState.enabledProjectIds.includes(project.id));
    let cancelled = false;
    const run = async () => {
      if (cancelled) return;
      for (const project of jobs) {
        const root = engineRootForProject(syncState, {
          projectId: project.id,
          projectName: project.name,
          teamName: teamNameForSync,
          teamId: connection.teamId
        });
        if (!root) continue;
        let folders = allFolders.filter((folder) => folder.projectId === project.id);
        let requirements = projectRequirements[project.id] || [];
        if (folders.length === 0 || requirements.length === 0) {
          try {
            const api = createApiClient(connection);
            const [reqRes, folderRes] = await Promise.all([
              api.get(`/api/projects/${project.id}/requirements`),
              api.get(`/api/projects/${project.id}/folders`)
            ]);
            if (reqRes.data?.success !== false) {
              requirements = (reqRes.data?.data || []).map(normalizeRequirement);
              setProjectRequirements((prev) => ({ ...prev, [project.id]: requirements }));
            }
            if (folderRes.data?.success !== false) {
              folders = folderRes.data?.data || [];
              setAllFolders((prev) => [
                ...prev.filter((folder) => folder.projectId !== project.id),
                ...folders
              ]);
            }
          } catch (error) {
            console.warn('同步前加载项目组目录失败', project.id, error);
          }
        }
        try {
          const result = await startProjectSync({
            connection,
            projectId: project.id,
            projectName: project.name,
            root,
            folders,
            requirements
          });
          if (!cancelled) {
            const syncError = formatSyncRunErrors(result.errors);
            if (syncError) setError(syncError);
            if (currentProjectId === project.id) {
              setSyncedIds(getSyncedItemIds(project.id));
            }
          }
        } catch (error) {
          console.warn('项目组同步失败', project.id, error);
          if (!cancelled) {
            const raw = error instanceof Error ? error.message : '同步失败';
            const lower = raw.toLowerCase();
            if (lower.includes('network') || lower.includes('econn') || lower.includes('timeout') || lower.includes('503') || lower.includes('502') || lower.includes('401') || lower.includes('令牌')) {
              setError(`同步失败（网络或登录）：${raw}`);
            } else if (lower.includes('权限') || lower.includes('scope') || lower.includes('not allowed')) {
              setError(`同步失败（本地目录权限）：${raw}`);
            } else {
              setError(`同步失败：${raw}`);
            }
          }
        }
      }
    };
    void run();
    const timer = window.setInterval(() => { void run(); }, 20000);
    const unsubscribe = subscribeSyncEngine((event) => {
      if (event.type === 'status' && event.projectId === currentProjectId) {
        setSyncedIds(event.syncedIds);
      }
    });
    if (currentProjectId) setSyncedIds(getSyncedItemIds(currentProjectId));
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [connection.id, connection.token, connection.teamId, teamNameForSync, currentProjectId, projects.map((project) => project.id).join('|'), JSON.stringify(syncState), allFolders.length, Object.keys(projectRequirements).join('|')]);

  const applySelection = (next: { selectedIds: string[]; anchorId: string | null }, files = filteredFiles) => {
    setSelectedIds(next.selectedIds);
    setSelectionAnchor(next.anchorId);
    const previewId = next.selectedIds.length ? next.selectedIds[next.selectedIds.length - 1] : null;
    setSelectedFile(files.find((file) => file.id === previewId) || null);
  };

  const handleFileClick = (file: FileItem, event: React.MouseEvent) => {
    event.stopPropagation();
    const next = nextSelection({
      ids: filteredFiles.map((item) => item.id),
      current: selectedIds,
      anchorId: selectionAnchor,
      targetId: file.id,
      mode: selectionModeFromEvent(event)
    });
    applySelection(next);
  };

  const handleListBackgroundClick = (event: React.MouseEvent) => {
    const target = event.target as HTMLElement;
    if (
      target.classList.contains('file-manager-file-list-body') ||
      target.classList.contains('file-grid-body') ||
      target.classList.contains('file-manager-empty')
    ) {
      applySelection({ selectedIds: [], anchorId: null });
    }
  };

  const handleOpenLocal = async (file: FileItem | null, location = currentLocation) => {
    const root = location && 'projectId' in location
      ? engineRootForProject(syncState, {
          projectId: location.projectId,
          projectName: location.projectName || projects.find((item) => item.id === location.projectId)?.name || '项目组',
          teamName: teamNameForSync,
          teamId: connection.teamId
        })
      : currentSyncRoot;
    if (!root) {
      setError('请先在设置中选择全局同步根目录并启用该项目组的同步');
      return;
    }
    const segments = syncSegmentsFor(location, file);
    if (!segments) {
      setError('无法确定本地路径');
      return;
    }
    try {
      const folderPath = localFolderToOpen(root, segments, !!(file && itemIsFileForSync(file)));
      // 目录不存在时先按规则创建（含团队名/项目组），再打开；不要只报失败。
      await openLocalFolder(folderPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : '打开本地文件夹失败');
    }
  };

  const handleBatchDelete = async (files: FileItem[]) => {
    const targets = files.filter(isDeletableFile);
    if (targets.length === 0) {
      if (files.some((file) => file.itemType === 'folder')) setError('不支持删除系统文件夹');
      return;
    }
    const errors: string[] = [];
    for (const file of targets) {
      try {
        await handleDelete(file);
      } catch (err) {
        errors.push(`${file.name}: ${getApiErrorMessage(err, '删除失败')}`);
      }
    }
    if (errors.length) setError(errors.join('；'));
  };

  const handleBatchDownload = async (files: FileItem[]) => {
    const targets = files.filter(isDownloadableFile);
    if (targets.length === 0) {
      setError('选中的项目没有可下载的文件');
      return;
    }
    const errors: string[] = [];
    for (const file of targets) {
      const doc = file.data as Document;
      try {
        const blob = await fetchDocumentBytes(connection, doc.id, 'attachment', undefined, {
          size: typeof doc.size === 'number' ? doc.size : undefined
        });
        saveBlob(blob, doc.fileName || doc.title || file.name);
      } catch (err) {
        errors.push(`${file.name}: ${getApiErrorMessage(err, '下载失败')}`);
      }
    }
    if (errors.length) setError(errors.join('；'));
  };

  const handleFileDoubleClick = (file: FileItem) => {
    if (!currentLocation) return;
    
    // Handle folder items
    if (file.itemType === 'folder') {
      if (file.id.startsWith('global-') && currentLocation.type === 'project') {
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
      
      // Handle user-created folders
      if (file.kind === '文件夹' && file.id.startsWith('folder-')) {
        const folder = file.data as ProjectFolder;
        if (currentLocation.type !== 'messages' && currentLocation.type !== 'issues' && currentLocation.type !== 'settings') {
          setCurrentLocation({
            type: 'folder',
            projectId: currentLocation.projectId,
            projectName: currentLocation.projectName,
            folder
          });
        }
        return;
      }
    }
    
    // For documents, just select them (single-click already did this)
    setSelectedFile(file);
  };

  const handleContextMenu = (e: React.MouseEvent, file: FileItem | null) => {
    e.preventDefault();
    if (file && !selectedIds.includes(file.id)) {
      applySelection({ selectedIds: [file.id], anchorId: file.id });
    }
    
    // If right-clicking a folder, derive the location that folder represents
    let contextLocation = currentLocation;
    if (file && file.itemType === 'folder') {
      if (file.id.startsWith('global-') && currentLocation?.type === 'project') {
        contextLocation = {
          type: 'global',
          projectId: currentLocation.projectId,
          projectName: currentLocation.projectName
        };
      } else if (file.kind === '需求' && currentLocation?.type === 'project') {
        const req = file.data as Requirement;
        contextLocation = {
          type: 'requirement',
          projectId: currentLocation.projectId,
          projectName: currentLocation.projectName,
          requirement: req
        };
      } else if (file.kind === '阶段' && currentLocation?.type === 'requirement') {
        const stage = file.data as RequirementStage;
        contextLocation = {
          type: 'stage',
          projectId: currentLocation.projectId,
          projectName: currentLocation.projectName,
          requirement: currentLocation.requirement,
          stageName: stage.name
        };
      } else if (file.kind === '文件夹' && file.id.startsWith('folder-')) {
        const folder = file.data as ProjectFolder;
        if (currentLocation && currentLocation.type !== 'messages' && currentLocation.type !== 'issues' && currentLocation.type !== 'settings') {
          contextLocation = {
            type: 'folder',
            projectId: currentLocation.projectId,
            projectName: currentLocation.projectName,
            folder
          };
        }
      }
    }
    
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      item: file,
      location: contextLocation
    });
  };

  const handleTreeNodeContextMenu = (e: React.MouseEvent, node: TreeNode) => {
    e.preventDefault();
    e.stopPropagation();
    
    // Derive location from tree node
    let location: Location | null = null;
    if (node.type === 'project') {
      location = { type: 'project', projectId: node.projectId, projectName: node.projectName };
    } else if (node.type === 'global') {
      location = { type: 'global', projectId: node.projectId, projectName: node.projectName };
    } else if (node.type === 'requirement') {
      location = { 
        type: 'requirement', 
        projectId: node.projectId, 
        projectName: node.projectName,
        requirement: node.requirementData!
      };
    } else if (node.type === 'stage') {
      location = {
        type: 'stage',
        projectId: node.projectId,
        projectName: node.projectName,
        requirement: node.requirementData!,
        stageName: node.stageName!
      };
    } else if (node.type === 'folder') {
      location = {
        type: 'folder',
        projectId: node.projectId,
        projectName: node.projectName,
        folder: node.folderData!
      };
    }
    
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      item: null,
      location,
      treeNode: node
    });
  };


  const deleteUserFolderCascade = async (folder: ProjectFolder) => {
    const api = createApiClient(connection);
    const [foldersRes, docsRes] = await Promise.all([
      api.get(`/api/projects/${folder.projectId}/folders`),
      api.get(`/api/documents?projectId=${encodeURIComponent(folder.projectId)}`)
    ]);
    if (foldersRes.data?.success === false) throw new Error(foldersRes.data.error || '加载文件夹失败');
    if (docsRes.data?.success === false) throw new Error(docsRes.data.error || '加载文档失败');
    const folders = (foldersRes.data?.data || []) as ProjectFolder[];
    const documents = (Array.isArray(docsRes.data?.data) ? docsRes.data.data : []).map(normalizeDocument);
    const ops = planFolderCascade(folder, folders, documents);
    await runFolderCascade(ops, {
      deleteDocument: async (id) => {
        const response = await api.delete(`/api/documents/${id}`);
        if (response.data?.success === false) throw new Error(response.data.error || '删除失败');
      },
      deleteFolder: async (projectId, folderId) => {
        const response = await api.delete(`/api/projects/${projectId}/folders/${folderId}`);
        if (response.data?.success === false) throw new Error(response.data.error || '删除文件夹失败');
      }
    });
    setAllFolders(folders.filter((item) => !ops.some((op) => op.type === 'folder' && op.folderId === item.id)));
  };

  const handleDelete = async (file: FileItem) => {
    // Handle user-created folder deletion
    if (file.itemType === 'folder' && file.id.startsWith('folder-')) {
      const folder = file.data as ProjectFolder;
      try {
        const api = createApiClient(connection);
        try {
          const response = await api.delete(`/api/projects/${folder.projectId}/folders/${folder.id}`);
          if (response.data?.success === false) {
            const message = response.data.error || '删除文件夹失败';
            if (!isFolderNotEmptyError(message) && !message.includes('HTTP 409')) throw new Error(message);
            await deleteUserFolderCascade(folder);
          }
        } catch (err) {
          const message = getApiErrorMessage(err, '删除文件夹失败');
          if (!isFolderNotEmptyError(message) && !message.includes('HTTP 409')) throw err;
          await deleteUserFolderCascade(folder);
        }

        const projectName =
          projects.find(project => project.id === folder.projectId)?.name ||
          (currentLocation && 'projectName' in currentLocation && currentLocation.projectId === folder.projectId
            ? currentLocation.projectName
            : '');

        // Leave a deleted folder that is currently open. The location effect reloads that project.
        if (currentLocation && currentLocation.type === 'folder' && currentLocation.folder.id === folder.id) {
          setCurrentLocation({
            type: 'project',
            projectId: folder.projectId,
            projectName
          });
        } else if (
          currentLocation &&
          currentLocation.type !== 'messages' &&
          currentLocation.type !== 'issues' &&
          currentLocation.type !== 'settings' &&
          currentLocation.projectId === folder.projectId
        ) {
          await loadProjectLocation(currentLocation);
        }

        await loadRequirementsForNode({
          id: `project-${folder.projectId}`,
          label: projectName,
          type: 'project',
          expanded: false,
          children: [],
          projectId: folder.projectId,
          projectName
        });
      } catch (err) {
        setError(getApiErrorMessage(err, '删除文件夹失败'));
      }
      return;
    }
    
    // Don't allow deleting system folders
    if (file.itemType === 'folder') {
      setError('不支持删除系统文件夹');
      return;
    }
    
    try {
      const api = createApiClient(connection);
      
      if (file.itemType === 'completed' || file.itemType === 'draft') {
        const doc = file.data as VersionedDocument;
        await api.delete(`/api/docs/${doc.id}`);
      } else if (file.itemType === 'library') {
        const doc = file.data as Document;
        const response = await api.delete(`/api/documents/${doc.id}`);
        if (response.data?.success === false) throw new Error(response.data.error || '删除失败');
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
      } else if (file.itemType === 'library') {
        const doc = file.data as Document;
        const response = await api.put(`/api/documents/${doc.id}`, { title: newName.trim() });
        if (response.data?.success === false) throw new Error(response.data.error || '重命名失败');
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

  const handleNew = async (targetLocation?: Location | null) => {
    const location = targetLocation || currentLocation;
    if (!location) return;
    
    const title = prompt('输入新文档名称:');
    if (!title?.trim()) return;
    
    try {
      const api = createApiClient(connection);
      
      if (location.type === 'global') {
        await api.post('/api/docs', {
          projectId: location.projectId,
          title: title.trim()
        });
      } else if (location.type === 'stage') {
        await api.post('/api/docs', {
          projectId: location.projectId,
          title: title.trim(),
          requirementId: location.requirement.id,
          stage: location.stageName
        });
      } else if (location.type === 'requirement') {
        await api.post('/api/docs', {
          projectId: location.projectId,
          title: title.trim(),
          requirementId: location.requirement.id
        });
      } else if (location.type === 'folder') {
        const trimmed = title.trim();
        const response = await api.post('/api/documents', {
          projectId: location.projectId,
          title: trimmed,
          content: `# ${trimmed}\n`,
          partition: DocumentPartition.Collaborative,
          parentType: 'folder',
          parentId: location.folder.id
        });
        if (response.data?.success === false) throw new Error(response.data.error || '创建失败');
      }
      
      // Reload the location where the document was created
      await loadLocation(location);
      
      // If we're currently viewing a different location, also navigate to the target
      if (currentLocation && JSON.stringify(currentLocation) !== JSON.stringify(location)) {
        setCurrentLocation(location);
      }
    } catch (err) {
      setError(getApiErrorMessage(err, '创建失败'));
    }
  };

  const handleNewTaskList = async (targetLocation?: Location | null) => {
    const location = targetLocation || currentLocation;
    if (!location || !('projectId' in location) || !canCreateTaskList(location)) return;
    const title = prompt('输入测试反馈名称:')?.trim();
    if (!title) return;
    try {
      const api = createApiClient(connection);
      const payload = taskListCreatePayload(location.projectId, title, location, DocumentPartition.Collaborative);
      if (!payload) return;
      const response = await api.post('/api/documents', payload);
      if (response.data?.success === false) throw new Error(response.data.error || '创建失败');
      const created = normalizeDocument(response.data?.data);
      await loadLocation(location);
      if (currentLocation && JSON.stringify(currentLocation) !== JSON.stringify(location)) {
        setCurrentLocation(location);
      }
      if (created.id) {
        setSelectedFile({
          id: `library-${created.id}`,
          name: created.title,
          kind: TEST_FEEDBACK_LABEL,
          modified: formatTime(created.updatedAt),
          author: libraryAuthor(created),
          data: created,
          itemType: 'library'
        });
        setTopView('files');
      }
    } catch (err) {
      setError(getApiErrorMessage(err, '创建失败'));
    }
  };

  const handleNewFolder = async (location: Location | null) => {
    if (!location) return;
    
    // Only allow creating folders in specific locations
    if (location.type === 'messages' || location.type === 'issues' || location.type === 'settings') {
      setError('此位置不支持创建文件夹');
      return;
    }
    
    const name = prompt('文件夹名称:');
    if (!name || !name.trim()) return;

    const reservedError = reservedFolderCreateError(
      name,
      location,
      'projectId' in location ? (projectRequirements[location.projectId] || []) : []
    );
    if (reservedError) {
      setError(reservedError);
      return;
    }
    
    try {
      const api = createApiClient(connection);
      const body: any = { name: name.trim() };
      
      if (location.type === 'project') {
        body.parentType = 'project';
        // parentId omitted for project root
      } else if (location.type === 'global') {
        body.parentType = 'global';
      } else if (location.type === 'requirement') {
        body.parentType = 'requirement';
        body.parentId = location.requirement.id;
      } else if (location.type === 'stage') {
        body.parentType = 'stage';
        body.parentId = location.requirement.id;
        body.stage = location.stageName;
      } else if (location.type === 'folder') {
        body.parentType = 'folder';
        body.parentId = location.folder.id;
      }
      
      await api.post(`/api/projects/${location.projectId}/folders`, body);
      
      // Reload the middle pane, then rebuild the tree from a fresh folder list.
      await loadProjectLocation(location);
      await loadRequirementsForNode({
        id: `project-${location.projectId}`,
        label: location.projectName,
        type: 'project',
        expanded: false,
        children: [],
        projectId: location.projectId,
        projectName: location.projectName
      });
      
      // If we're currently viewing a different location, also navigate to the target
      if (currentLocation && JSON.stringify(currentLocation) !== JSON.stringify(location)) {
        setCurrentLocation(location);
      }
    } catch (err) {
      setError(getApiErrorMessage(err, '创建文件夹失败'));
    }
  };

  const handlePublishDraft = async (file: FileItem) => {
    const doc = file.data as VersionedDocument;
    const draft = doc.draft;
    
    if (!draft) {
      setError('草稿不存在');
      return;
    }
    
    // Check if fields would pass the gate
    if (publishFieldsRejected(draft.unverified, draft.needsConfirmation)) {
      // Fields are missing or invalid - select the draft and let user edit in preview
      setSelectedFile(file);
      setError('请在预览面板中填写「没验证什么」和「需要确认的点」后再发布');
      return;
    }
    
    try {
      const api = createApiClient(connection);
      
      // Save first
      await api.patch(`/api/docs/${doc.id}`, {
        title: doc.title,
        summary: draft.summary,
        body: draft.body,
        unverified: draft.unverified,
        needsConfirmation: draft.needsConfirmation
      });
      
      // Then publish
      const response = await api.post(`/api/docs/${doc.id}/publish`, {
        summary: draft.summary,
        body: draft.body,
        unverified: draft.unverified,
        needsConfirmation: draft.needsConfirmation
      });
      
      if (response.data?.success === false) throw new Error(response.data.error || '发布失败');
      
      if (currentLocation) {
        await loadLocation(currentLocation);
      }
    } catch (err) {
      setError(getApiErrorMessage(err, '发布失败'));
    }
  };

  const canPublish = (doc: VersionedDocument): boolean => {
    // Check if user is author or admin
    return doc.authorId === connection.userId || connection.isAdmin === true;
  };

  const getContextMenuItems = () => {
    if (!contextMenu) return [];

    // Tree node context menu
    if (contextMenu.treeNode) {
      const node = contextMenu.treeNode;
      const items: { label: string; onClick: () => void; disabled?: boolean }[] = [
        {
          label: node.type === 'project' && !node.expanded ? '展开' : node.expanded ? '收起' : '打开',
          onClick: () => {
            if (node.expanded) {
              toggleNode(node);
            } else {
              selectNode(node);
            }
            setContextMenu(null);
          }
        },
        {
          label: '新建文档',
          onClick: () => {
            const loc = contextMenu.location;
            setContextMenu(null);
            void handleNew(loc);
          },
          disabled: !canCreateTextDocument(contextMenu.location)
        },
        {
          label: '新建测试反馈',
          onClick: () => {
            const loc = contextMenu.location;
            setContextMenu(null);
            void handleNewTaskList(loc);
          },
          disabled: !canCreateTaskList(contextMenu.location)
        },
        {
          label: '新建文件夹',
          onClick: () => {
            const loc = contextMenu.location;
            setContextMenu(null);
            void handleNewFolder(loc);
          },
          disabled: !contextMenu.location || (
            contextMenu.location.type === 'messages' ||
            contextMenu.location.type === 'issues' ||
            contextMenu.location.type === 'settings'
          )
        }
      ];
      const treeProjectId = node.projectId;
      items.push({
        label: '打开本地文件夹',
        onClick: () => {
          void handleOpenLocal(null, contextMenu.location);
          setContextMenu(null);
        },
        disabled: !syncState.enabledProjectIds.includes(treeProjectId)
      });
      if (node.type === 'project') {
        const project = projects.find((item) => item.id === node.projectId);
        const archived = isProjectArchived(project);
        items.push({
          label: archived ? '取消归档' : '归档',
          onClick: () => {
            setContextMenu(null);
            void handleArchiveProject(node.projectId, !archived);
          }
        });
        items.push({
          label: 'Git 项目（备用）',
          onClick: () => {
            setContextMenu(null);
            setReposDialog({ projectId: node.projectId, projectName: node.projectName });
          }
        });
        items.push({
          label: '迁移到其他空间',
          onClick: () => {
            setContextMenu(null);
            setMigrateProjectTarget({ id: node.projectId, name: node.projectName });
          },
          disabled: connection.isAdmin !== true
        });
        items.push({
          label: '删除项目组',
          onClick: () => {
            setContextMenu(null);
            void handleDeleteProject(node.projectId, node.projectName);
          },
          disabled: connection.isAdmin !== true
        });
      }
      if (node.type === 'folder' && node.id.startsWith('folder-') && node.folderData) {
        const folder = node.folderData;
        items.push({
          label: '生成分享链接',
          onClick: () => {
            setContextMenu(null);
            setShareDialog({ targetType: 'folder', targetId: folder.id, name: folder.name });
          }
        });
        items.push({
          label: '删除',
          onClick: () => {
            void handleDelete({
              id: `folder-${folder.id}`,
              name: folder.name,
              kind: '文件夹',
              modified: '-',
              author: '-',
              data: folder,
              itemType: 'folder'
            });
            setContextMenu(null);
          }
        });
      }
      return items;
    }
    
    // File item context menu
    if (contextMenu.item) {
      const item = contextMenu.item;
      
      // Folder context menu
      if (item.itemType === 'folder') {
        const isUserFolder = item.id.startsWith('folder-');
        const menuItems = [
          {
            label: '打开',
            onClick: () => {
              handleFileDoubleClick(item);
              setContextMenu(null);
            }
          },
          {
            label: '新建文档',
            onClick: () => {
              const loc = contextMenu.location;
              setContextMenu(null);
              void handleNew(loc);
            },
            disabled: !canCreateTextDocument(contextMenu.location)
          },
          {
            label: '新建测试反馈',
            onClick: () => {
              const loc = contextMenu.location;
              setContextMenu(null);
              void handleNewTaskList(loc);
            },
            disabled: !canCreateTaskList(contextMenu.location)
          },
          {
            label: '新建文件夹',
            onClick: () => {
              const loc = contextMenu.location;
              setContextMenu(null);
              void handleNewFolder(loc);
            }
          }
        ];
        
        menuItems.push({
          label: '打开本地文件夹',
          onClick: () => {
            void handleOpenLocal(item, contextMenu.location || currentLocation);
            setContextMenu(null);
          },
          disabled: !(contextMenu.location && 'projectId' in contextMenu.location && syncState.enabledProjectIds.includes(contextMenu.location.projectId))
        });

        if (isUserFolder) {
          const folder = item.data as ProjectFolder;
          menuItems.push({
            label: '生成分享链接',
            onClick: () => {
              setContextMenu(null);
              setShareDialog({ targetType: 'folder', targetId: folder.id, name: folder.name });
            }
          });
        }

        const folderBatch = selectedIds.includes(item.id) ? selectedFiles : [item];
        if (folderBatch.filter(isDeletableFile).length > 1) {
          menuItems.push({
            label: `删除所选（${folderBatch.filter(isDeletableFile).length}）`,
            onClick: () => {
              void handleBatchDelete(folderBatch);
              setContextMenu(null);
            }
          });
        } else if (isUserFolder) {
          menuItems.push({
            label: '删除',
            onClick: () => {
              void handleDelete(item);
              setContextMenu(null);
            }
          });
        }
        
        return menuItems;
      }
      
      // Document context menu
      const batch = selectedIds.includes(item.id) && selectedFiles.length > 1 ? selectedFiles : [item];
      const downloadCount = batch.filter(isDownloadableFile).length;
      const deleteCount = batch.filter(isDeletableFile).length;
      const archiveName = item.itemType === 'library'
        ? (((item.data as Document).fileName || (item.data as Document).title || item.name))
        : '';
      const canUnzip = item.itemType === 'library' && storedPreviewKind(item.data as Document) === 'archive';
      return [
        {
          label: '打开',
          onClick: () => {
            setSelectedFile(item);
            setContextMenu(null);
          }
        },
        ...(canUnzip ? [{
          label: isZipArchiveName(archiveName) ? '解压到…' : '解压（仅支持 zip）',
          onClick: () => {
            setContextMenu(null);
            void handleExtractArchive(item);
          }
        }] : []),
        {
          label: '复制 AI 提示词',
          onClick: () => {
            copyAIPrompt(item);
            setContextMenu(null);
          }
        },
        {
          label: '打开本地文件夹',
          onClick: () => {
            void handleOpenLocal(item, contextMenu.location || currentLocation);
            setContextMenu(null);
          },
          disabled: !(currentLocation && 'projectId' in currentLocation && syncState.enabledProjectIds.includes(currentLocation.projectId))
        },
        ...(item.itemType === 'draft' && batch.length === 1 ? [{
          label: '发布为已完成',
          onClick: () => {
            void handlePublishDraft(item);
            setContextMenu(null);
          },
          disabled: item.data && !canPublish(item.data as VersionedDocument)
        }] : []),
        ...(item.itemType === 'completed' || item.itemType === 'draft' || item.itemType === 'library' ? [{
          label: '重命名',
          onClick: () => {
            handleRename(item);
            setContextMenu(null);
          },
          disabled: batch.length > 1
        }] : []),
        ...(item.itemType === 'library' && (item.data as Document)?.id ? [{
          label: '生成分享链接',
          onClick: () => {
            setContextMenu(null);
            setShareDialog({ targetType: 'document' as const, targetId: (item.data as Document).id, name: item.name });
          }
        }] : []),
        ...(downloadCount ? [{
          label: downloadCount > 1 ? `下载所选（${downloadCount}）` : '下载',
          onClick: () => {
            void handleBatchDownload(batch);
            setContextMenu(null);
          }
        }] : []),
        ...(deleteCount ? [{
          label: deleteCount > 1 ? `删除所选（${deleteCount}）` : '删除',
          onClick: () => {
            if (deleteCount > 1) void handleBatchDelete(batch);
            else void handleDelete(item);
            setContextMenu(null);
          }
        }] : [])
      ];
    }
    
    // Blank area context menu
    return [
      {
        label: '新建文档',
        onClick: () => {
          const loc = contextMenu.location;
          setContextMenu(null);
          void handleNew(loc);
        },
        disabled: !canCreateTextDocument(contextMenu.location)
      },
      {
        label: '新建测试反馈',
        onClick: () => {
          const loc = contextMenu.location;
          setContextMenu(null);
          void handleNewTaskList(loc);
        },
        disabled: !canCreateTaskList(contextMenu.location)
      },
      {
        label: '新建文件夹',
        onClick: () => {
          const loc = contextMenu.location;
          setContextMenu(null);
          void handleNewFolder(loc);
        },
        disabled: !contextMenu.location || (
          contextMenu.location.type === 'messages' ||
          contextMenu.location.type === 'issues' ||
          contextMenu.location.type === 'settings'
        )
      },
      {
        label: '刷新',
        onClick: () => {
          if (contextMenu.location) {
            void loadLocation(contextMenu.location);
          }
          setContextMenu(null);
        }
      }
    ];
  };

  const copyAIPrompt = (file: FileItem) => {
    const path = getDocumentPath(currentLocation!, file.name);
    let content = `文档路径: 「${path}」\n\n`;
    
    if (file.itemType === 'completed') {
      const doc = file.data as VersionedDocument;
      const body = doc.version?.body || '';
      const format = detectFormat(doc.title, body);
      content += `如何阅读本文档: 已完成文档，格式为 ${format === 'markdown' ? 'Markdown' : format === 'text' ? '纯文本' : format}\n`;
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
      content += `如何阅读本文档: 草稿（未发布），格式为 ${format === 'markdown' ? 'Markdown' : format === 'text' ? '纯文本' : format}\n`;
      if (doc.role) content += `角色: ${doc.role}\n`;
      if (doc.stage) content += `阶段: ${doc.stage}\n`;
      if (doc.draft) {
        content += `草稿版本: ${doc.draft.version}\n`;
        if (doc.draft.summary) content += `摘要: ${doc.draft.summary}\n`;
        content += `\n正文:\n${body}`;
      }
    } else if (file.itemType === 'issue') {
      const issue = file.data as Issue;
      content += `如何阅读本文档: 问题，纯文本格式\n`;
      content += `优先级: ${issue.priority}\n`;
      content += `状态: ${issue.status}\n`;
      content += `\n描述:\n${issue.description}`;
    } else if (file.itemType === 'message') {
      const msg = file.data as AppNotification & { payload?: { authorName?: string | null; authorRole?: string | null; kind?: string; summary?: string } };
      const authorName = msg.authorName || msg.payload?.authorName;
      const authorRole = msg.authorRole || msg.payload?.authorRole;
      const kind = msg.kind || msg.payload?.kind;
      const summary = msg.summary || msg.payload?.summary || '';
      content += `如何阅读本文档: ${kind === 'publish' ? '发布' : '提醒'}消息，纯文本格式\n`;
      content += `作者: ${messageAuthorLabel(authorName, authorRole)}\n`;
      content += `\n内容:\n${summary}`;
    } else if (file.itemType === 'library') {
      const doc = file.data as Document;
      if (doc.kind === 'file') {
        content += `如何阅读本文档: 文件 ${doc.fileName || doc.title}，请下载原始内容\n`;
      } else {
        content += `如何阅读本文档: Markdown\n\n正文:\n${doc.content}`;
      }
    }
    
    navigator.clipboard.writeText(content);
  };

  const copyContent = (file: FileItem) => {
    let content = '';
    if (file.itemType === 'draft') {
      const doc = file.data as VersionedDocument;
      content = doc.draft?.body || '';
    } else if (file.itemType === 'completed') {
      const doc = file.data as VersionedDocument;
      content = doc.version?.body || '';
    } else if (file.itemType === 'issue') {
      const issue = file.data as Issue;
      content = issue.description || '';
    } else if (file.itemType === 'message') {
      const msg = file.data as AppNotification;
      content = msg.summary || '';
    } else if (file.itemType === 'library') {
      const doc = file.data as Document;
      content = doc.kind === 'file' ? '' : (doc.content || '');
    }
    navigator.clipboard.writeText(content);
  };

  const choosePaneView = (view: 'list' | 'grid') => {
    setPaneView(view);
    try {
      localStorage.setItem('fileManager.paneView', view);
    } catch {
      // 记不住时仍切换当前这次的视图。
    }
  };

  const uploadFilesToLocation = async (location: Location, incoming: File[]) => {
    const parent = libraryParentOf(location);
    if (!parent || !('projectId' in location) || incoming.length === 0) return;
    const stamp = Date.now();
    const rows = incoming.map((file, index) => ({
      id: `${stamp}-${index}`,
      name: file.name || '未命名文件',
      status: 'queued' as const,
      loaded: 0,
      total: file.size > 0 ? file.size : undefined
    }));
    setTransfers((prev) => [...rows, ...prev].slice(0, 30));
    const errors: string[] = [];
    for (let index = 0; index < incoming.length; index += 1) {
      const file = incoming[index];
      const id = rows[index].id;
      const label = file.name || '未命名文件';
      if (cancelledTransfers.current.has(id)) {
        setTransfers((prev) => prev.map((item) => (
          item.id === id ? { ...item, status: 'cancelled', error: '已取消', resumable: false } : item
        )));
        continue;
      }
      const rejected = rejectUploadLocally(file);
      if (rejected) {
        errors.push(rejected);
        setTransfers((prev) => prev.map((item) => (
          item.id === id ? { ...item, status: 'error', error: rejected } : item
        )));
        continue;
      }
      uploadJobs.current.set(id, { file, projectId: location.projectId, parent, location });
      const controller = new AbortController();
      uploadAborts.current.set(id, controller);
      if (cancelledTransfers.current.has(id)) {
        controller.abort();
        uploadJobs.current.delete(id);
        uploadAborts.current.delete(id);
        setTransfers((prev) => prev.map((item) => (
          item.id === id ? { ...item, status: 'cancelled', error: '已取消', resumable: false } : item
        )));
        continue;
      }
      setTransfers((prev) => prev.map((item) => (item.id === id ? { ...item, status: 'active' } : item)));
      try {
        const onProgress = (progress: { loaded: number; total?: number }) => {
          setTransfers((prev) => prev.map((item) => (
            item.id === id
              ? { ...item, status: 'active', loaded: progress.loaded, total: progress.total ?? item.total }
              : item
          )));
        };
        if (usesUploadSession(file)) {
          await uploadLibrarySession(connection, file, location.projectId, parent, {
            signal: controller.signal,
            onProgress,
            onSession: (sessionId) => {
              const job = uploadJobs.current.get(id);
              if (job) job.sessionId = sessionId;
              setTransfers((prev) => prev.map((item) => (
                item.id === id ? { ...item, sessionId, resumable: true } : item
              )));
            }
          });
        } else {
          await uploadLibraryFile(connection, file, location.projectId, parent, onProgress, controller.signal);
        }
        uploadJobs.current.delete(id);
        uploadAborts.current.delete(id);
        setTransfers((prev) => prev.map((item) => (
          item.id === id ? { ...item, status: 'done', loaded: item.total ?? item.loaded, resumable: false } : item
        )));
      } catch (err) {
        const message = err instanceof Error ? err.message : '上传失败';
        uploadAborts.current.delete(id);
        if (message === '已取消') {
          uploadJobs.current.delete(id);
          setTransfers((prev) => prev.map((item) => (
            item.id === id ? { ...item, status: 'cancelled', error: '已取消', resumable: false } : item
          )));
          continue;
        }
        const detail = message.startsWith(label) ? message : `${label}：${message}`;
        errors.push(detail);
        const resumable = Boolean(uploadJobs.current.get(id)?.sessionId);
        if (!resumable) uploadJobs.current.delete(id);
        setTransfers((prev) => prev.map((item) => (
          item.id === id ? { ...item, status: 'error', error: detail, resumable } : item
        )));
      }
    }
    if (samePlace(currentLocationRef.current, location)) {
      await loadLocation(location);
    }
    if (errors.length > 0) setError(errors.join('；'));
  };


  const chooseTransfersCollapsed = (collapsed: boolean) => {
    setTransfersCollapsed(collapsed);
    try {
      localStorage.setItem('fileManager.transfersCollapsed', collapsed ? '1' : '0');
    } catch {
      // 记不住时仍切换当前这次。
    }
  };

  const uploadPlanToLocation = async (
    location: Location,
    plan: ReturnType<typeof planUploadTree>
  ) => {
    const rootParent = libraryParentOf(location);
    if (!rootParent || !('projectId' in location)) return;
    const created: Record<string, LibraryParent> = {};
    const errors: string[] = [];
    for (const folder of plan.folders) {
      try {
        const parent = childParentFor(folder.parentRelativePath, rootParent, created);
        const row = await ensureLibraryFolder(connection, location.projectId, folder.name, parent);
        created[folder.relativePath] = folderToParent(row);
      } catch (err) {
        errors.push(`${folder.relativePath}：${err instanceof Error ? err.message : '创建文件夹失败'}`);
      }
    }
    const pending = plan.files.filter((item) => {
      if (!item.parentRelativePath) return true;
      if (created[item.parentRelativePath]) return true;
      errors.push(`${item.relativePath}：上级文件夹未能创建`);
      return false;
    });
    for (const item of pending) {
      const parent = childParentFor(item.parentRelativePath, rootParent, created);
      const renamed = item.file.name === item.name
        ? item.file
        : new File([item.file], item.name, { type: item.file.type, lastModified: item.file.lastModified });
      await uploadFilesToLocationWithParent(location, parent, [renamed]);
    }
    if (samePlace(currentLocationRef.current, location)) {
      await loadLocation(location);
    }
    if (errors.length > 0) setError(errors.join('；'));
  };

  const uploadFilesToLocationWithParent = async (location: Location, parent: LibraryParent, incoming: File[]) => {
    if (!('projectId' in location) || incoming.length === 0) return;
    const stamp = Date.now();
    const rows = incoming.map((file, index) => ({
      id: `${stamp}-${index}`,
      name: file.name || '未命名文件',
      status: 'queued' as const,
      loaded: 0,
      total: file.size > 0 ? file.size : undefined
    }));
    setTransfers((prev) => [...rows, ...prev].slice(0, 30));
    const errors: string[] = [];
    for (let index = 0; index < incoming.length; index += 1) {
      const file = incoming[index];
      const id = rows[index].id;
      const label = file.name || '未命名文件';
      if (cancelledTransfers.current.has(id)) {
        setTransfers((prev) => prev.map((item) => (
          item.id === id ? { ...item, status: 'cancelled', error: '已取消', resumable: false } : item
        )));
        continue;
      }
      const rejected = rejectUploadLocally(file);
      if (rejected) {
        errors.push(rejected);
        setTransfers((prev) => prev.map((item) => (
          item.id === id ? { ...item, status: 'error', error: rejected } : item
        )));
        continue;
      }
      uploadJobs.current.set(id, { file, projectId: location.projectId, parent, location });
      const controller = new AbortController();
      uploadAborts.current.set(id, controller);
      setTransfers((prev) => prev.map((item) => (item.id === id ? { ...item, status: 'active' } : item)));
      try {
        const onProgress = (progress: { loaded: number; total?: number }) => {
          setTransfers((prev) => prev.map((item) => (
            item.id === id
              ? { ...item, status: 'active', loaded: progress.loaded, total: progress.total ?? item.total }
              : item
          )));
        };
        if (usesUploadSession(file)) {
          await uploadLibrarySession(connection, file, location.projectId, parent, {
            signal: controller.signal,
            onProgress,
            onSession: (sessionId) => {
              const job = uploadJobs.current.get(id);
              if (job) job.sessionId = sessionId;
              setTransfers((prev) => prev.map((item) => (
                item.id === id ? { ...item, sessionId, resumable: true } : item
              )));
            }
          });
        } else {
          await uploadLibraryFile(connection, file, location.projectId, parent, onProgress, controller.signal);
        }
        uploadJobs.current.delete(id);
        uploadAborts.current.delete(id);
        setTransfers((prev) => prev.map((item) => (
          item.id === id ? { ...item, status: 'done', loaded: item.total ?? item.loaded, resumable: false } : item
        )));
      } catch (err) {
        const message = err instanceof Error ? err.message : '上传失败';
        uploadAborts.current.delete(id);
        if (message === '已取消') {
          uploadJobs.current.delete(id);
          setTransfers((prev) => prev.map((item) => (
            item.id === id ? { ...item, status: 'cancelled', error: '已取消', resumable: false } : item
          )));
          continue;
        }
        const detail = message.startsWith(label) ? message : `${label}：${message}`;
        errors.push(detail);
        const resumable = Boolean(uploadJobs.current.get(id)?.sessionId);
        if (!resumable) uploadJobs.current.delete(id);
        setTransfers((prev) => prev.map((item) => (
          item.id === id ? { ...item, status: 'error', error: detail, resumable } : item
        )));
      }
    }
    if (errors.length > 0) setError((prev) => prev ? `${prev}；${errors.join('；')}` : errors.join('；'));
  };

  const handleDropUpload = async (location: Location, data: DataTransfer | null) => {
    const tree = await collectDataTransferTree(data);
    const plan = planUploadTree(tree.files, tree.emptyDirs);
    if (plan.files.length === 0 && plan.folders.length === 0) {
      const fallback = filesFromDataTransfer(data);
      if (fallback.length) await uploadFilesToLocation(location, fallback);
      return;
    }
    if (!treeNeedsFolders(plan)) {
      await uploadFilesToLocation(location, plan.files.map((item) => item.file));
      return;
    }
    await uploadPlanToLocation(location, plan);
  };

  const handleExtractArchive = async (item: FileItem) => {
    if (item.itemType !== 'library') return;
    const doc = item.data as Document;
    const name = doc.fileName || doc.title || 'archive.zip';
    const verdict = canExtractInApp(name);
    if (!verdict.ok) {
      setError(verdict.reason);
      return;
    }
    if (!currentLocation || !libraryParentOf(currentLocation) || !('projectId' in currentLocation)) {
      setError('请先打开要解压到的文件夹');
      return;
    }
    const folderName = window.prompt('解压到哪个文件夹？将在当前位置创建（已有同名文件夹则用已有的）。', defaultExtractFolderName(name));
    if (!folderName || !folderName.trim()) return;
    setError('');
    try {
      const rootParent = libraryParentOf(currentLocation)!;
      const dest = await ensureLibraryFolder(connection, currentLocation.projectId, folderName.trim(), rootParent);
      const api = createApiClient(connection);
      const response = await api.post(`/api/documents/${doc.id}/extract`, {
        parentType: 'folder',
        parentId: dest.id
      });
      if (response.data?.success === false) {
        throw new Error(response.data.error || '解压失败');
      }
      await loadLocation(currentLocation);
    } catch (err) {
      setError(getApiErrorMessage(err, '解压失败'));
    }
  };

  const handleDeleteProject = async (projectId: string, projectName: string) => {
    if (connection.isAdmin !== true) {
      setError('需要管理员权限才能删除项目组');
      return;
    }
    const confirmed = window.confirm(`确定删除项目组「${projectName}」？其中的文件夹、文档和记录也会一并删除，且无法恢复。`);
    if (!confirmed) return;
    setError('');
    try {
      const api = createApiClient(connection);
      const response = await api.delete(`/api/projects/${projectId}`);
      if (response.data?.success === false) {
        throw new Error(response.data?.error || '删除项目组失败');
      }
      const current = useStore.getState().teamData[connection.id]?.projects || [];
      useStore.getState().setProjects(connection.id, current.filter((item) => item.id !== projectId));
      if (currentLocation && 'projectId' in currentLocation && currentLocation.projectId === projectId) {
        setCurrentLocation(null);
        setSelectedFile(null);
        setLastFileLocation(null);
      }
    } catch (err) {
      setError(getApiErrorMessage(err, '删除项目组失败'));
    }
  };

  const handleArchiveProject = async (projectId: string, archived: boolean) => {
    setError('');
    try {
      const api = createApiClient(connection);
      await setProjectArchived(api, projectId, archived);
      await reloadProjects(connection);
    } catch (err) {
      setError(isArchiveApiMissing(err) ? ARCHIVE_API_MISSING_MESSAGE : getApiErrorMessage(err, archived ? '归档失败' : '取消归档失败'));
    }
  };

    const patchTransfer = (id: string, patch: Partial<(typeof transfers)[number]>) => {
    setTransfers((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const cancelTransfer = async (id: string) => {
    cancelledTransfers.current.add(id);
    uploadAborts.current.get(id)?.abort();
    const job = uploadJobs.current.get(id);
    uploadJobs.current.delete(id);
    if (job?.sessionId) {
      try {
        await cancelUploadSession(connection, job.sessionId);
      } catch (err) {
        setError(getApiErrorMessage(err, '取消上传失败'));
      }
    }
    patchTransfer(id, { status: 'cancelled', error: '已取消', resumable: false });
  };

  const retryTransfer = async (id: string) => {
    const job = uploadJobs.current.get(id);
    if (!job) return;
    const controller = new AbortController();
    uploadAborts.current.set(id, controller);
    patchTransfer(id, { status: 'active', error: undefined });
    try {
      const onProgress = (progress: { loaded: number; total?: number }) => {
        patchTransfer(id, { status: 'active', loaded: progress.loaded, total: progress.total, error: undefined });
      };
      if (job.sessionId) {
        await uploadLibrarySession(connection, job.file, job.projectId, job.parent, {
          sessionId: job.sessionId,
          signal: controller.signal,
          onProgress
        });
      } else {
        await uploadLibraryFile(connection, job.file, job.projectId, job.parent, onProgress, controller.signal);
      }
      uploadJobs.current.delete(id);
      uploadAborts.current.delete(id);
      patchTransfer(id, { status: 'done', resumable: false });
      if (samePlace(currentLocationRef.current, job.location)) {
        await loadLocation(job.location);
      }
    } catch (err) {
      uploadAborts.current.delete(id);
      const message = err instanceof Error ? err.message : '上传失败';
      if (message === '已取消') {
        uploadJobs.current.delete(id);
        patchTransfer(id, { status: 'cancelled', error: '已取消', resumable: false });
        return;
      }
      const label = job.file.name || '未命名文件';
      const detail = message.startsWith(label) ? message : `${label}：${message}`;
      const gone = detail.includes('上传会话不存在');
      if (gone) uploadJobs.current.delete(id);
      setError(detail);
      patchTransfer(id, { status: 'error', error: detail, resumable: gone ? false : Boolean(job.sessionId) });
    }
  };

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;
      if (!currentLocation || !libraryParentOf(currentLocation)) return;
      const files = filesFromDataTransfer(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      void uploadFilesToLocation(currentLocation, files);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [currentLocation, connection]);

  function getEventLabel(type: WSEventType): string {
    const labels: Record<WSEventType, string> = {
      [WSEventType.ProjectCreated]: '新项目组',
      [WSEventType.ProjectUpdated]: '项目组更新',
      [WSEventType.ProjectDeleted]: '项目组删除',
      [WSEventType.DocumentCreated]: '新文档',
      [WSEventType.DocumentUpdated]: '文档更新',
      [WSEventType.DocumentDeleted]: '文档删除',
      [WSEventType.FolderCreated]: '新文件夹',
      [WSEventType.FolderUpdated]: '文件夹更新',
      [WSEventType.FolderDeleted]: '文件夹删除',
      [WSEventType.RequirementCreated]: '新需求',
      [WSEventType.RequirementUpdated]: '需求更新',
      [WSEventType.RequirementStatusChanged]: '需求状态变更',
      [WSEventType.RequirementDeleted]: '需求删除',
      [WSEventType.GitProgressUpdated]: 'Git 提交',
      [WSEventType.IssueCreated]: '新问题',
      [WSEventType.IssueUpdated]: '问题更新',
      [WSEventType.IssueReplied]: '问题回复',
      [WSEventType.IssueDeleted]: '问题删除',
      [WSEventType.TeamUpdated]: '团队信息更新',
      [WSEventType.UserJoined]: '成员加入',
      [WSEventType.UserLeft]: '成员离开',
      [WSEventType.DocumentPublished]: '文档已发布',
      [WSEventType.NotificationCreated]: '新提醒',
      [WSEventType.ProgressUpdated]: 'AI 进度回填'
    };
    return labels[type] || type;
  }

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

  function getFileIconKind(item: FileItem): FileIconKind {
    if (item.itemType === 'folder') {
      return 'folder';
    }

    const filename = item.name;
    const parts = filename.split('.');
    const possibleExt = parts.length > 1 ? parts[parts.length - 1].toLowerCase() : '';
    const knownExtensions = [
      'jpg', 'jpeg', 'png', 'gif', 'svg', 'webp', 'bmp', 'ico',
      'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
      'pdf',
      'txt', 'log', 'csv',
      'js', 'ts', 'jsx', 'tsx', 'py', 'java', 'cpp', 'c', 'h', 'go', 'rs', 'rb', 'php',
      'json', 'yaml', 'yml', 'xml', 'toml',
      'zip', 'tar', 'gz', '7z', 'rar',
      'mp4', 'mov', 'webm', 'm4v', 'avi', 'mkv',
      'md'
    ];
    const ext = knownExtensions.includes(possibleExt) ? possibleExt : '';

    if (!ext || ext === 'md') return 'markdown';
    if (['jpg', 'jpeg', 'png', 'gif', 'svg', 'webp', 'bmp', 'ico'].includes(ext)) return 'image';
    if (['doc', 'docx'].includes(ext)) return 'word';
    if (['xls', 'xlsx'].includes(ext)) return 'excel';
    if (['ppt', 'pptx'].includes(ext)) return 'ppt';
    if (ext === 'pdf') return 'pdf';
    if (['txt', 'log', 'csv'].includes(ext)) return 'text';
    if (['js', 'ts', 'jsx', 'tsx', 'py', 'java', 'cpp', 'c', 'h', 'go', 'rs', 'rb', 'php'].includes(ext)) return 'code';
    if (['json', 'yaml', 'yml', 'xml', 'toml'].includes(ext)) return 'config';
    if (['zip', 'tar', 'gz', '7z', 'rar'].includes(ext)) return 'archive';
    if (['mp4', 'mov', 'webm', 'm4v', 'avi', 'mkv'].includes(ext)) return 'video';
    return 'unknown';
  }

  const renderTreeNode = (node: TreeNode, depth: number = 0): JSX.Element => {
    const isSelected = currentLocation &&
      ((node.type === 'project' && currentLocation.type === 'project' && currentLocation.projectId === node.projectId) ||
       (node.type === 'global' && currentLocation.type === 'global' && currentLocation.projectId === node.projectId) ||
       (node.type === 'requirement' && currentLocation.type === 'requirement' && currentLocation.requirement?.id === node.requirementData?.id) ||
       (node.type === 'stage' && currentLocation.type === 'stage' && currentLocation.requirement?.id === node.requirementData?.id && currentLocation.stageName === node.stageName) ||
       (node.type === 'folder' && currentLocation.type === 'folder' && currentLocation.folder?.id === node.folderData?.id));
    
    return (
      <div key={node.id} className="tree-node-container">
        <div
          className={`tree-node ${isSelected ? 'selected' : ''}`}
          style={{ paddingLeft: `${depth * 16 + 8}px` }}
          onClick={() => selectNode(node)}
          onContextMenu={(e) => handleTreeNodeContextMenu(e, node)}
        >
          <span
            className="tree-disclosure"
            onClick={(e) => {
              e.stopPropagation();
              toggleNode(node);
            }}
          >
            {node.expanded ? '▾' : '▸'}
          </span>
          <span className="tree-icon"><FileTypeIcon kind="folder" /></span>
          <span className="tree-label">{node.label}</span>
        </div>
        {node.expanded && node.children.map(child => renderTreeNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <div className="file-manager-root">
      {error && <ErrorBanner message={error} />}
      {leftoverHint && <div className="file-manager-notice" role="status">{leftoverHint}</div>}
      
      {/* Top toolbar */}
      <div className="file-manager-toolbar">
        <div className="toolbar-left">
          {/* Team switcher */}
          <select
            className="team-switcher"
            value={connection.id}
            onChange={(e) => {
              const conn = connections.find(c => c.id === e.target.value);
              if (conn) setActiveConnection(conn.id);
            }}
          >
            {connections.map((conn) => (
              <option key={conn.id} value={conn.id}>
                {conn.teamName || conn.userName || conn.serverUrl}
              </option>
            ))}
          </select>
          <button
            className="toolbar-button"
            onClick={onAddTeam}
            title="添加团队"
          >
            + 添加团队
          </button>
          <span className="toolbar-team-divider" aria-hidden="true" />
          <button
            type="button"
            className="toolbar-button"
            onClick={() => setRoleOnboardingOpen(true)}
            title="选择角色、配置 MCP、生成项目规则文件（Ctrl/⌘+Shift+M）"
          >
            角色教程
          </button>
          <button
            type="button"
            className={`toolbar-button ${shareManagerOpen ? 'active' : ''}`}
            onClick={() => setShareManagerOpen((open) => !open)}
            aria-pressed={shareManagerOpen}
            title="查看全部已生成的分享链接：续期、改只读/读写、重新生成链接"
          >
            我的分享
          </button>
        </div>
        
        <div className="toolbar-center">
          <button
            className={`toolbar-button ${topView === 'files' ? 'active' : ''}`}
            onClick={() => { setTopView('files'); setShareManagerOpen(false); }}
          >
            文件
          </button>
          <button
            className={`toolbar-button ${topView === 'messages' ? 'active' : ''}`}
            onClick={() => {
              setTopView('messages');
              setShareManagerOpen(false);
              setLastViewedMessagesTime(Date.now());
            }}
            style={{ position: 'relative' }}
          >
            消息
            {getUnreadNotificationCount() > 0 && (
              <span className="unread-badge">{getUnreadNotificationCount()}</span>
            )}
          </button>
          <button
            className={`toolbar-button ${topView === 'issues' ? 'active' : ''}`}
            onClick={() => { setTopView('issues'); setShareManagerOpen(false); }}
          >
            问题
          </button>
          <button
            className={`toolbar-button ${topView === 'settings' ? 'active' : ''}`}
            onClick={() => { setTopView('settings'); setShareManagerOpen(false); }}
          >
            设置
          </button>
        </div>
        
        <div className="toolbar-right">
          <input
            type="text"
            className="toolbar-search"
            ref={searchInputRef}
            placeholder="搜索...（Ctrl/⌘+K）"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>
      </div>

      {/* Reconnect prompt banner */}
      {needsReconnect && (
        <div style={{ padding: '16px', background: 'var(--bg-secondary)', borderBottom: '1px solid var(--border-color)' }}>
          <ReconnectPrompt connection={connection} />
        </div>
      )}

      <div className="file-manager-body">
        {topView === 'settings' && !shareManagerOpen ? (
          <div className="settings-container settings-full">
            <SettingsView onSyncStateChange={setSyncState} />
          </div>
        ) : (
        <>
        {/* Left tree sidebar */}
        {topView === 'files' && (
          <>
            <div className="file-manager-tree" style={{ width: `${treeWidth}px` }}>
              <div
                className="tree-header"
                style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
              >
                <span>项目组</span>
                <span style={{ display: 'flex', gap: '4px' }}>
                {(() => {
                  const selectedProjectId = currentLocation && 'projectId' in currentLocation ? (currentLocation as { projectId?: string }).projectId : undefined;
                  const selectedProject = selectedProjectId ? projects.find((item) => item.id === selectedProjectId) : undefined;
                  const selectedArchived = isProjectArchived(selectedProject);
                  return (
                    <button
                      type="button"
                      className="btn-secondary tree-archive-btn"
                      style={{ fontSize: '12px', padding: '4px 8px' }}
                      title={selectedProject
                        ? `${selectedArchived ? '取消归档' : '归档'}项目组「${selectedProject.name}」（也可在项目组上右键）`
                        : '先在下面选中一个项目组，再点这里归档；也可以在项目组上右键 →「归档」'}
                      onClick={() => {
                        if (!selectedProject) {
                          setError('先在左侧选中一个项目组，再点「归档」；也可以在项目组上右键 →「归档」。归档后的项目组在列表底部「已归档」里，按归档日期（年月日前缀）排序。');
                          return;
                        }
                        const verb = selectedArchived ? '取消归档' : '归档';
                        if (!window.confirm(`${verb}项目组「${selectedProject.name}」？`)) return;
                        setShowArchivedProjects(true);
                        void handleArchiveProject(selectedProject.id, !selectedArchived);
                      }}
                    >
                      {selectedArchived ? '取消归档' : '归档'}
                    </button>
                  );
                })()}
                <button
                  onClick={() => setShowCreateProject(true)}
                  className="btn-secondary"
                  style={{ fontSize: '12px', padding: '4px 8px' }}
                  title="新建项目组"
                >
                  +
                </button>
                </span>
              </div>
              <div className="tree-content">
                {treeNodes.length === 0 && bucket && !bucket.projectsLoaded && connection.token ? (
                  <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '13px' }}>
                    正在加载项目组…
                  </div>
                ) : treeNodes.length === 0 && (needsReconnect || bucket?.projectsError) ? (
                  <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '13px' }}>
                    {needsReconnect ? '重新登录后显示项目组' : `项目组加载失败：${bucket?.projectsError}`}
                  </div>
                ) : treeNodes.length === 0 ? (
                  <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                    <div style={{ fontSize: '13px', marginBottom: '12px' }}>还没有项目组</div>
                    <button
                      onClick={() => setShowCreateProject(true)}
                      className="btn"
                      style={{ fontSize: '13px', padding: '6px 12px' }}
                    >
                      新建项目组
                    </button>
                  </div>
                ) : (
                  (() => {
                    const activeNodes = treeNodes.filter((node) => !isProjectArchived(projects.find((item) => item.id === node.projectId)));
                    const archivedNodes = sortArchivedProjects(
                      treeNodes
                        .map((node) => {
                          const project = projects.find((item) => item.id === node.projectId);
                          return project && isProjectArchived(project) ? { node, archivedAt: project.archivedAt } : null;
                        })
                        .filter((item): item is { node: TreeNode; archivedAt: Date | string | null } => item != null)
                    ).map((item) => item.node);
                    return (
                      <>
                        {activeNodes.map((node) => renderTreeNode(node))}
                        <button
                          type="button"
                          className="tree-section-label tree-section-toggle"
                          aria-expanded={showArchivedProjects}
                          onClick={() => setShowArchivedProjects((value) => !value)}
                          title="归档后的项目组按归档日期排序，名称前加年月日"
                        >
                          {showArchivedProjects ? '▾' : '▸'} 已归档（{archivedNodes.length}）
                        </button>
                        {showArchivedProjects && (archivedNodes.length > 0
                          ? archivedNodes.map((node) => renderTreeNode(node))
                          : (
                            <div className="tree-section-hint">
                              暂无。选中项目组后点上方「归档」，或在项目组上右键 →「归档」。
                            </div>
                          ))}
                      </>
                    );
                  })()
                )}
              </div>
            </div>
            <div
              className="resize-handle"
              onMouseDown={() => setResizing('tree')}
            />
          </>
        )}

        <>
        {/* Middle file list */}
        {shareManagerOpen ? (
          <ShareLinksManager
            connection={connection}
            onClose={() => setShareManagerOpen(false)}
          />
        ) : (
        <div
          className={`file-manager-list${dragOver ? ' drag-over' : ''}`}
          tabIndex={0}
          onClick={handleListBackgroundClick}
          onKeyDown={(event) => {
            if (renaming) return;
            const key = event.key;
            if ((event.metaKey || event.ctrlKey) && (key === 'a' || key === 'A')) {
              event.preventDefault();
              applySelection({
                selectedIds: filteredFiles.map((file) => file.id),
                anchorId: filteredFiles[0]?.id || null
              });
              return;
            }
            if (key === 'Delete' || key === 'Backspace') {
              if (selectedFiles.length === 0) return;
              event.preventDefault();
              void handleBatchDelete(selectedFiles);
            }
          }}
          onDragEnter={(event) => {
            if (!currentLocation || !libraryParentOf(currentLocation)) return;
            if (filesFromDataTransfer(event.dataTransfer).length === 0 && !event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            setDragOver(true);
          }}
          onDragOver={(event) => {
            if (!currentLocation || !libraryParentOf(currentLocation)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
          }}
          onDragLeave={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
            setDragOver(false);
          }}
          onDrop={(event) => {
            if (!currentLocation || !libraryParentOf(currentLocation)) return;
            event.preventDefault();
            setDragOver(false);
            void handleDropUpload(currentLocation, event.dataTransfer);
          }}
        >
          <div className="file-manager-breadcrumb">
            <span className="file-manager-breadcrumb-path">
              {currentLocation ? getDocumentPath(currentLocation) : '选择一个位置'}
            </span>
            {selectedFiles.length > 1 && (
              <div className="batch-actions">
                <span>已选 {selectedFiles.length} 项</span>
                {selectedFiles.some(isDownloadableFile) && (
                  <button type="button" onClick={() => void handleBatchDownload(selectedFiles)}>下载</button>
                )}
                {selectedFiles.some(isDeletableFile) && (
                  <button type="button" onClick={() => void handleBatchDelete(selectedFiles)}>删除</button>
                )}
              </div>
            )}
            <div className="pane-view-toggle" role="group" aria-label="中栏视图">
              <button
                type="button"
                className={paneView === 'list' ? 'active' : ''}
                aria-pressed={paneView === 'list'}
                onClick={() => choosePaneView('list')}
              >
                列表
              </button>
              <button
                type="button"
                className={paneView === 'grid' ? 'active' : ''}
                aria-pressed={paneView === 'grid'}
                onClick={() => choosePaneView('grid')}
              >
                平铺
              </button>
            </div>
          </div>
          
          {paneView === 'list' && (
            <div className="file-manager-file-list-header">
              <div className="file-manager-file-col-name">名称</div>
              <div className="file-manager-file-col-kind">种类</div>
              <div className="file-manager-file-col-modified">修改时间</div>
              <div className="file-manager-file-col-author">作者</div>
            </div>
          )}
          
          <div
            className={paneView === 'grid' ? 'file-manager-file-list-body file-grid-body' : 'file-manager-file-list-body'}
            onContextMenu={(e) => {
              const target = e.target as HTMLElement;
              if (
                target.classList.contains('file-manager-file-list-body') ||
                target.classList.contains('file-grid-body') ||
                target.classList.contains('file-manager-empty')
              ) {
                handleContextMenu(e, null);
              }
            }}
          >
            {loading && <div className="loading">加载中...</div>}
            {!loading && filteredFiles.length === 0 && currentLocation?.type !== 'settings' && (
              <div className="file-manager-empty">此位置为空</div>
            )}
            {!loading && filteredFiles.map((file) => {
              const selected = selectedIds.includes(file.id) || selectedFile?.id === file.id;
              const synced = syncedIds.includes(file.id);
              const syncMark = synced ? (
                <span className="file-sync-mark" title="已同步到本地" aria-label="已同步到本地">✓</span>
              ) : null;
              const nameNode = renaming === file.id ? (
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
              ) : paneView === 'grid' ? (
                <span className="file-grid-name">{file.name}</span>
              ) : (
                <span className="file-row-label">{file.name}</span>
              );
              if (paneView === 'grid') {
                return (
                  <div
                    key={file.id}
                    className={`file-grid-card${selected ? ' selected' : ''}`}
                    onClick={(event) => handleFileClick(file, event)}
                    onDoubleClick={() => handleFileDoubleClick(file)}
                    onContextMenu={(e) => handleContextMenu(e, file)}
                    onMouseDown={(event) => {
                      if (event.shiftKey || event.ctrlKey || event.metaKey) event.preventDefault();
                    }}
                  >
                    <span className="file-grid-icon"><FileTypeIcon kind={getFileIconKind(file)} /></span>
                    {nameNode}
                    {backfillBadge(file)}
                    {syncMark}
                  </div>
                );
              }
              return (
                <div
                  key={file.id}
                  className={`file-manager-file-row${selected ? ' selected' : ''}`}
                  onClick={(event) => handleFileClick(file, event)}
                  onDoubleClick={() => handleFileDoubleClick(file)}
                  onContextMenu={(e) => handleContextMenu(e, file)}
                  onMouseDown={(event) => {
                    if (event.shiftKey || event.ctrlKey || event.metaKey) event.preventDefault();
                  }}
                >
                  <div className="file-manager-file-col-name">
                    <span className="file-icon-simple"><FileTypeIcon kind={getFileIconKind(file)} /></span>
                    {nameNode}
                    {backfillBadge(file)}
                    {syncMark}
                  </div>
                  <div className="file-manager-file-col-kind">{file.kind}</div>
                  <div className="file-manager-file-col-modified">{file.modified}</div>
                  <div className="file-manager-file-col-author">{file.author}</div>
                </div>
              );
            })}
          </div>
          {transfers.length > 0 && (
            <div className={`transfer-panel${transfersCollapsed ? ' collapsed' : ''}`} aria-live="polite">
              <div className="transfer-panel-head">
                <span>传输（{transfers.length}）</span>
                <div className="transfer-panel-head-actions">
                  <button
                    type="button"
                    onClick={() => chooseTransfersCollapsed(!transfersCollapsed)}
                  >
                    {transfersCollapsed ? '展开' : '折叠'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTransfers((prev) => prev.filter((item) => item.status === 'queued' || item.status === 'active' || item.status === 'error'))}
                  >
                    清除已完成
                  </button>
                </div>
              </div>
              {transfers.map((item) => {
                const percent = transferPercent(item);
                const statusText = item.status === 'queued'
                  ? '等待'
                  : item.status === 'done'
                    ? '完成'
                    : item.status === 'cancelled'
                      ? '已取消'
                      : item.status === 'error'
                        ? (item.error || '失败')
                        : percent == null
                          ? '上传中'
                          : `${percent}%`;
                return (
                  <div key={item.id} className={`transfer-row ${item.status}`}>
                    <span className="transfer-name">{item.name}</span>
                    <span className="transfer-status">{statusText}</span>
                    <span className="transfer-actions">
                      {(item.status === 'active' || item.status === 'queued') && (
                        <button type="button" onClick={() => void cancelTransfer(item.id)}>取消</button>
                      )}
                      {item.status === 'error' && item.resumable && (
                        <button type="button" onClick={() => void retryTransfer(item.id)}>重试</button>
                      )}
                      {item.status === 'error' && item.sessionId && (
                        <button type="button" onClick={() => void cancelTransfer(item.id)}>取消</button>
                      )}
                    </span>
                    {item.status === 'active' && percent != null && (
                      <span className="transfer-bar" aria-hidden="true">
                        <span style={{ width: `${percent}%` }} />
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
        )}

        {/* Right preview pane */}
        <div
          className="resize-handle"
          onMouseDown={() => setResizing('preview')}
        />
        <div className="file-manager-preview" style={{ width: `${previewWidth}px` }}>
          {selectedFile && currentLocation && currentLocation.type !== 'settings' && selectedFile.itemType === 'library' && isTaskListDocument(selectedFile.data as Document) ? (
            <TaskListView
              connection={connection}
              document={selectedFile.data as Document}
              projectId={'projectId' in currentLocation ? currentLocation.projectId : undefined}
              parent={libraryParentOf(currentLocation)}
              onSaved={(saved) => { void refreshSavedLibraryText(saved); }}
            />
          ) : selectedFile && currentLocation && currentLocation.type !== 'settings' ? (
            <DocumentPreview
              file={selectedFile}
              folderFiles={filteredFiles}
              connection={connection}
              todos={todos}
              canPublish={selectedFile.itemType === 'draft' && selectedFile.data ? canPublish(selectedFile.data as VersionedDocument) : false}
              onCopyAIPrompt={() => copyAIPrompt(selectedFile)}
              onReload={() => currentLocation && loadLocation(currentLocation)}
              onLibraryTextSaved={(saved) => { void refreshSavedLibraryText(saved); }}
              onRename={() => handleRename(selectedFile)}
              onDelete={() => void handleDelete(selectedFile)}
              onCopyContent={() => copyContent(selectedFile)}
              onExtract={() => void handleExtractArchive(selectedFile)}
              externalDocHash={externalDocHash?.fileId === selectedFile.id ? externalDocHash.hash : null}
              onExternalDocHashApplied={() => setExternalDocHash(null)}
              onResolveMarkdownPath={(path, hash, opts) => handleResolveMarkdownPath(path, hash, opts)}
              onOpenSiblingFile={(file) => {
                setSelectedFile(file);
                setSelectedIds([file.id]);
                setSelectionAnchor(file.id);
              }}
            />
          ) : (
            <div className="file-manager-preview-empty">
              <div>选择一个文件查看预览</div>
            </div>
          )}
        </div>
        </>
        </>
        )}
      </div>

            {roleOnboardingOpen && (
        <RoleOnboardingModal
          connection={connection}
          open={roleOnboardingOpen}
          onClose={() => setRoleOnboardingOpen(false)}
          isAdmin={Boolean((connection as any).isAdmin)}
        />
      )}
      {shareDialog && (
        <ShareLinkDialog
          connection={connection}
          targetType={shareDialog.targetType}
          targetId={shareDialog.targetId}
          name={shareDialog.name}
          onClose={() => setShareDialog(null)}
        />
      )}
      {reposDialog && (
        <ProjectReposDialog
          connection={connection}
          projectId={reposDialog.projectId}
          projectName={reposDialog.projectName}
          onClose={() => setReposDialog(null)}
        />
      )}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          items={getContextMenuItems()}
        />
      )}
      
      {migrateProjectTarget && (
        <MigrateProjectModal
          connection={connection}
          project={migrateProjectTarget}
          onClose={() => setMigrateProjectTarget(null)}
          onMigrated={() => {
            if (currentLocation && 'projectId' in currentLocation && currentLocation.projectId === migrateProjectTarget.id) {
              setCurrentLocation(null);
              setSelectedFile(null);
              setLastFileLocation(null);
            }
          }}
        />
      )}

      {showCreateProject && (
        <CreateProjectModal
          connection={connection}
          onClose={() => setShowCreateProject(false)}
          onCreated={handleProjectCreated}
        />
      )}

      <SyncConflictDialog
        projectNames={Object.fromEntries(projects.map((project) => [project.id, project.name]))}
        getRequest={(projectId): ProjectSyncRequest | null => {
          const project = projects.find((item) => item.id === projectId);
          if (!project) return null;
          const root = engineRootForProject(syncState, {
            projectId,
            projectName: project.name,
            teamName: teamNameForSync,
            teamId: connection.teamId
          });
          if (!root) return null;
          return {
            connection,
            projectId,
            projectName: project.name,
            root,
            folders: allFolders.filter((folder) => folder.projectId === projectId),
            requirements: projectRequirements[projectId] || []
          };
        }}
      />
    </div>
  );
}

export default FileManagerApp;
