import { buildAIPromptForFile, extractPlainTextForFile } from './file-manager/copyDocumentHelpers';
import { buildLocationFiles } from './file-manager/buildLocationFiles';
import ErrorBoundary from './ErrorBoundary';
import { confirmAction } from '../lib/confirmDialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Issue,
  Project,
  Requirement,
  RequirementStage,
  StageTodo,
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
import { normalizeDocument, normalizeRequirement, normalizeStageTodo, normalizeVersionedDocument, normalizeAppNotification, type DocumentAuthorFields } from '../lib/normalize';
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
} from '../lib/localSyncRuntime';
import { reloadProjects } from '../lib/teamData';
import { fetchPendingBackfill, groupPendingByItem, pendingBackfillTitle, type PendingBackfill } from '../lib/backfill';
import {
  libraryListPath,
  fetchDocumentBytes,
  saveBlob
} from '../lib/libraryFiles';
import { canExtractInApp, defaultExtractFolderName } from '../lib/archiveExtract';
import { ensureLibraryFolder } from '../lib/libraryFolders';
import { canOpenPreviewWindow, isZipArchiveName, storedPreviewKind } from '../lib/storedPreview';
import { openPreviewWindow } from '../lib/previewWindow';
import { payloadFromSibling, type PreviewSibling } from '../lib/previewNav';
import {
  libraryParentFromLocation,
  linkContextFromLibraryDoc,
  resolveLinkLocation,
  type PreviewLinkLocation
} from '../lib/markdownLinkResolve';
import { basenamePath } from '../lib/simpleMarkdown';
import ErrorBanner from './ErrorBanner';
import TaskListView from './TaskListView';
import { fetchMyWorkRole, shouldAutoOpenRoleOnboarding } from '../lib/memberRole';
import { SHORTCUT_EVENT, isInAppShortcutsEnabled, matchShortcut, shortcutPlatform, isTypingTarget, requestSettingsTab, type ShortcutAction } from '../lib/shortcuts';
import ShareLinksManager from './ShareLinksManager';
import ProjectChatRoom from './ProjectChatRoom';
import type { AgentSeat, MemberOption, ProjectWorkspaceTab } from '../lib/projectChat';
import { canCreateTaskList, isTaskListDocument, taskListCreatePayload } from '../lib/taskListDocument';
import { TEST_FEEDBACK_LABEL } from '../lib/testFeedback';
import {
  ARCHIVE_API_MISSING_MESSAGE,
  archivedProjectLabel,
  isArchiveApiMissing,
  isProjectArchived,
  projectArchivedAt,
  setProjectArchived
} from '../lib/projectArchive';
import DocumentPreview from './DocumentPreview';
import SettingsView from './SettingsView';
import ReconnectPrompt from './ReconnectPrompt';
import { projectsForSpace } from '../lib/projectMigration';
import { classifyLocationError } from '../lib/locationErrors';

import type {
  ContextMenuState,
  FileItem,
  FileManagerAppProps,
  Location,
  PendingMarkdownOpen,
  ProjectLocation,
  TreeNode
} from './file-manager/types';
import {
  canCreateTextDocument,
  documentInLocation,
  formatTime,
  isDeletableFile,
  isDownloadableFile,
  isUserFolder,
  libraryParentOf,
  markdownFileNameOf,
  mergeMemberMaps,
  samePlace
} from './file-manager/utils';
import { useTransferQueue } from './file-manager/useTransferQueue';
import FileManagerToolbar from './file-manager/FileManagerToolbar';
import FileTreeSidebar from './file-manager/FileTreeSidebar';
import FileListPane from './file-manager/FileListPane';
import FileManagerModals from './file-manager/FileManagerModals';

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
  const [projectWorkspaceTab, setProjectWorkspaceTab] = useState<ProjectWorkspaceTab>('chat');
  const [chatFocusMessageId, setChatFocusMessageId] = useState<string | null>(null);
  const [projectAgentSeats, setProjectAgentSeats] = useState<AgentSeat[]>([]);
  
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
      if (!isInAppShortcutsEnabled()) return;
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
      setProjectWorkspaceTab('chat');
      setCurrentLocation({
        type: 'project',
        projectId: node.projectId,
        projectName: node.projectName
      });
    } else if (node.type === 'global') {
      setProjectWorkspaceTab('files');
      setCurrentLocation({
        type: 'global',
        projectId: node.projectId,
        projectName: node.projectName
      });
    } else if (node.type === 'requirement') {
      setProjectWorkspaceTab('files');
      setCurrentLocation({
        type: 'requirement',
        projectId: node.projectId,
        projectName: node.projectName,
        requirement: node.requirementData!
      });
    } else if (node.type === 'stage') {
      setProjectWorkspaceTab('files');
      setCurrentLocation({
        type: 'stage',
        projectId: node.projectId,
        projectName: node.projectName,
        requirement: node.requirementData!,
        stageName: node.stageName!
      });
    } else if (node.type === 'folder') {
      setProjectWorkspaceTab('files');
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
  const currentProjectName = currentProjectId
    ? (projects.find((item) => item.id === currentProjectId)?.name || (currentLocation && 'projectName' in currentLocation ? currentLocation.projectName : '项目组'))
    : '';
  const chatMemberOptions: MemberOption[] = Object.entries(currentMembers).map(([userId, name]) => ({
    userId,
    name
  }));
  const onlineAgentCount = projectAgentSeats.filter((seat) => seat.enabled && seat.online).length;
  const showProjectWorkspace = topView === 'files' && Boolean(currentProjectId) && !shareManagerOpen;
  const teamNameForSync = connection.teamName || '团队';
  const currentSyncRoot = currentProjectId
    ? engineRootForProject(syncState, {
        projectId: currentProjectId,
        projectName: projects.find((item) => item.id === currentProjectId)?.name || '项目组',
        teamName: teamNameForSync,
        teamId: connection.teamId
      })
    : null;

  const getFilesForLocation = (location: Location | null): FileItem[] => buildLocationFiles({
    location,
    connection,
    messages,
    wsNotifications: bucket?.notifications || [],
    allIssues,
    projectRequirements,
    allFolders,
    allDocs,
    allDrafts,
    libraryDocs,
    currentMembers,
    getFoldersForLocation,
    displayFolderName,
    authorFromUserId,
    libraryAuthor
  });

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
    if (!currentLocation) return;
    navigator.clipboard.writeText(buildAIPromptForFile(currentLocation, file));
  };

  const copyContent = (file: FileItem) => {
    navigator.clipboard.writeText(extractPlainTextForFile(file));
  };

  const choosePaneView = (view: 'list' | 'grid') => {
    setPaneView(view);
    try {
      localStorage.setItem('fileManager.paneView', view);
    } catch {
      // 记不住时仍切换当前这次的视图。
    }
  };


  const {
    transfers,
    transfersCollapsed,
    chooseTransfersCollapsed,
    clearCompletedTransfers,
    handleDropUpload,
    cancelTransfer,
    retryTransfer
  } = useTransferQueue({
    connection,
    currentLocation,
    currentLocationRef,
    loadLocation,
    setError
  });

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
    const confirmed = await confirmAction({
      title: '删除项目组',
      message: `确定删除项目组「${projectName}」？其中的文件夹、文档和记录也会一并删除，且无法恢复。`,
      confirmText: '删除',
      danger: true
    });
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

  return (
    <div className="file-manager-root">
      {error && <ErrorBanner message={error} />}
      {leftoverHint && <div className="file-manager-notice" role="status">{leftoverHint}</div>}

      <FileManagerToolbar
        connection={connection}
        connections={connections}
        onSelectConnection={setActiveConnection}
        onAddTeam={onAddTeam}
        onOpenRoleOnboarding={() => setRoleOnboardingOpen(true)}
        shareManagerOpen={shareManagerOpen}
        onToggleShareManager={() => setShareManagerOpen((open) => !open)}
        topView={topView}
        onSelectTopView={(view) => {
          setTopView(view);
          setShareManagerOpen(false);
          if (view === 'messages') setLastViewedMessagesTime(Date.now());
        }}
        unreadCount={getUnreadNotificationCount()}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        searchInputRef={searchInputRef}
      />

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
          {topView === 'files' && (
            <FileTreeSidebar
              width={treeWidth}
              connection={connection}
              needsReconnect={needsReconnect}
              projectsLoaded={bucket?.projectsLoaded}
              projectsError={bucket?.projectsError}
              projects={projects}
              treeNodes={treeNodes}
              currentLocation={currentLocation}
              showArchivedProjects={showArchivedProjects}
              onToggleArchivedProjects={() => setShowArchivedProjects((value) => !value)}
              onShowArchivedProjects={() => setShowArchivedProjects(true)}
              onArchiveProject={handleArchiveProject}
              onCreateProject={() => setShowCreateProject(true)}
              onSelectNode={selectNode}
              onToggleNode={toggleNode}
              onNodeContextMenu={handleTreeNodeContextMenu}
              onError={setError}
              onStartResize={() => setResizing('tree')}
            />
          )}

          {shareManagerOpen ? (
            <ShareLinksManager
              connection={connection}
              onClose={() => setShareManagerOpen(false)}
            />
          ) : showProjectWorkspace && currentProjectId ? (
            <div className="project-workspace-column">
              <div className="project-workspace-tabs-bar">
                <div className="project-workspace-title-wrap">
                  <span className="project-workspace-title">{currentProjectName}</span>
                  <span className="project-workspace-agent-count" title="当前项目群内本机在线的 Agent 席位数">
                    <span className={`chat-online-dot ${onlineAgentCount > 0 ? 'online' : 'offline'}`} />
                    {onlineAgentCount} 个 Agent 在线
                  </span>
                </div>
                <div className="project-workspace-tabs" role="tablist" aria-label="项目工作区视图">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={projectWorkspaceTab === 'chat'}
                    className={`project-workspace-tab ${projectWorkspaceTab === 'chat' ? 'active' : ''}`}
                    onClick={() => setProjectWorkspaceTab('chat')}
                  >
                    群聊
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={projectWorkspaceTab === 'decisions'}
                    className={`project-workspace-tab ${projectWorkspaceTab === 'decisions' ? 'active' : ''}`}
                    onClick={() => setProjectWorkspaceTab('decisions')}
                  >
                    待我拍板 / 产出
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={projectWorkspaceTab === 'files'}
                    className={`project-workspace-tab ${projectWorkspaceTab === 'files' ? 'active' : ''}`}
                    onClick={() => setProjectWorkspaceTab('files')}
                  >
                    群资料
                  </button>
                </div>
              </div>

              {projectWorkspaceTab === 'chat' || projectWorkspaceTab === 'decisions' ? (
                <ErrorBoundary
                  title="项目群作战室渲染异常"
                  resetKey={`${currentProjectId}:${projectWorkspaceTab}`}
                  compact
                >
                  <ProjectChatRoom
                    connection={connection}
                    projectId={currentProjectId}
                    projectName={currentProjectName}
                    mode={projectWorkspaceTab}
                    members={chatMemberOptions}
                    hasLocalSyncRoot={Boolean(currentSyncRoot)}
                    focusMessageId={chatFocusMessageId}
                    onFocusMessageHandled={() => setChatFocusMessageId(null)}
                    onJumpToChatMessage={(messageId) => {
                      setChatFocusMessageId(messageId);
                      setProjectWorkspaceTab('chat');
                    }}
                    onOpenSettings={() => {
                      setTopView('settings');
                      setShareManagerOpen(false);
                    }}
                    onSeatsChange={setProjectAgentSeats}
                  />
                </ErrorBoundary>
              ) : (
                <div className="project-workspace-files-body">
            <FileListPane
              currentLocation={currentLocation}
              loading={loading}
              dragOver={dragOver}
              onDragOverChange={setDragOver}
              paneView={paneView}
              onChoosePaneView={choosePaneView}
              filteredFiles={filteredFiles}
              selectedFile={selectedFile}
              selectedIds={selectedIds}
              selectedFiles={selectedFiles}
              syncedIds={syncedIds}
              renaming={renaming}
              newName={newName}
              onNewNameChange={setNewName}
              onCancelRename={() => setRenaming(null)}
              onSaveRename={(file) => void saveRename(file)}
              onSelectAll={() => {
                applySelection({
                  selectedIds: filteredFiles.map((file) => file.id),
                  anchorId: filteredFiles[0]?.id || null
                });
              }}
              onBatchDelete={(files) => void handleBatchDelete(files)}
              onBatchDownload={(files) => void handleBatchDownload(files)}
              onDropUpload={(location, data) => void handleDropUpload(location, data)}
              onListBackgroundClick={handleListBackgroundClick}
              onFileClick={handleFileClick}
              onFileDoubleClick={handleFileDoubleClick}
              onContextMenu={handleContextMenu}
              renderBackfillBadge={backfillBadge}
              transfers={transfers}
              transfersCollapsed={transfersCollapsed}
              onToggleTransfersCollapsed={chooseTransfersCollapsed}
              onClearCompletedTransfers={clearCompletedTransfers}
              onCancelTransfer={(id) => void cancelTransfer(id)}
              onRetryTransfer={(id) => void retryTransfer(id)}
            />

          <div
            className="resize-handle"
            onMouseDown={() => setResizing('preview')}
          />
          <div className="file-manager-preview" style={{ width: `${previewWidth}px` }}>
            {selectedFile && currentLocation && currentLocation.type !== 'settings' && selectedFile.itemType === 'library' && isTaskListDocument(selectedFile.data as Document) ? (
              <ErrorBoundary title="任务清单渲染异常" resetKey={selectedFile.id} compact>
                <TaskListView
                  connection={connection}
                  document={selectedFile.data as Document}
                  projectId={'projectId' in currentLocation ? currentLocation.projectId : undefined}
                  parent={libraryParentOf(currentLocation)}
                  onSaved={(saved) => { void refreshSavedLibraryText(saved); }}
                />
              </ErrorBoundary>
            ) : selectedFile && currentLocation && currentLocation.type !== 'settings' ? (
              <ErrorBoundary title="文档预览渲染异常" resetKey={selectedFile.id} compact>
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
              </ErrorBoundary>
            ) : (
              <div className="file-manager-preview-empty">
                <div>选择一个文件查看预览</div>
              </div>
            )}
          </div>
                </div>
              )}
            </div>
          ) : (
            <>
              <FileListPane
                currentLocation={currentLocation}
                loading={loading}
                dragOver={dragOver}
                onDragOverChange={setDragOver}
                paneView={paneView}
                onChoosePaneView={choosePaneView}
                filteredFiles={filteredFiles}
                selectedFile={selectedFile}
                selectedIds={selectedIds}
                selectedFiles={selectedFiles}
                syncedIds={syncedIds}
                renaming={renaming}
                newName={newName}
                onNewNameChange={setNewName}
                onCancelRename={() => setRenaming(null)}
                onSaveRename={(file) => void saveRename(file)}
                onSelectAll={() => {
                  applySelection({
                    selectedIds: filteredFiles.map((file) => file.id),
                    anchorId: filteredFiles[0]?.id || null
                  });
                }}
                onBatchDelete={(files) => void handleBatchDelete(files)}
                onBatchDownload={(files) => void handleBatchDownload(files)}
                onDropUpload={(location, data) => void handleDropUpload(location, data)}
                onListBackgroundClick={handleListBackgroundClick}
                onFileClick={handleFileClick}
                onFileDoubleClick={handleFileDoubleClick}
                onContextMenu={handleContextMenu}
                renderBackfillBadge={backfillBadge}
                transfers={transfers}
                transfersCollapsed={transfersCollapsed}
                onToggleTransfersCollapsed={chooseTransfersCollapsed}
                onClearCompletedTransfers={clearCompletedTransfers}
                onCancelTransfer={(id) => void cancelTransfer(id)}
                onRetryTransfer={(id) => void retryTransfer(id)}
              />
              <div
                className="resize-handle"
                onMouseDown={() => setResizing('preview')}
              />
              <div className="file-manager-preview" style={{ width: `${previewWidth}px` }}>
                {selectedFile && currentLocation && currentLocation.type !== 'settings' ? (
                  <ErrorBoundary title="文档预览渲染异常" resetKey={selectedFile.id} compact>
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
                  </ErrorBoundary>
                ) : (
                  <div className="file-manager-preview-empty">
                    <div>选择一个文件查看预览</div>
                  </div>
                )}
              </div>
            </>
          )}
        </>
        )}
      </div>

      <FileManagerModals
        connection={connection}
        projects={projects}
        allFolders={allFolders}
        projectRequirements={projectRequirements}
        syncState={syncState}
        teamNameForSync={teamNameForSync}
        currentLocation={currentLocation}
        roleOnboardingOpen={roleOnboardingOpen}
        onCloseRoleOnboarding={() => setRoleOnboardingOpen(false)}
        shareDialog={shareDialog}
        onCloseShareDialog={() => setShareDialog(null)}
        reposDialog={reposDialog}
        onCloseReposDialog={() => setReposDialog(null)}
        contextMenu={contextMenu}
        onCloseContextMenu={() => setContextMenu(null)}
        contextMenuItems={getContextMenuItems()}
        migrateProjectTarget={migrateProjectTarget}
        onCloseMigrateProject={() => setMigrateProjectTarget(null)}
        onProjectMigrated={(projectId) => {
          if (currentLocation && 'projectId' in currentLocation && currentLocation.projectId === projectId) {
            setCurrentLocation(null);
            setSelectedFile(null);
            setLastFileLocation(null);
          }
        }}
        showCreateProject={showCreateProject}
        onCloseCreateProject={() => setShowCreateProject(false)}
        onProjectCreated={handleProjectCreated}
      />
    </div>
  );
}

export default FileManagerApp;
