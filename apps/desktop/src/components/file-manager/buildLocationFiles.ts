import type {
  AppNotification,
  Document,
  Issue,
  ProjectFolder,
  Requirement,
  TeamConnection,
  VersionedDocument,
  WSEvent
} from '@gteam/shared';
import { messageAuthorLabel, type DocumentAuthorFields } from '../../lib/normalize';
import { docRelativePathInFolder } from '../../lib/markdownLinkResolve';
import { isTaskListDocument } from '../../lib/taskListDocument';
import { TEST_FEEDBACK_LABEL } from '../../lib/testFeedback';
import type { FileItem, Location } from './types';
import { documentInLocation, formatAuthor, formatTime, getEventLabel, libraryParentOf } from './utils';

export interface BuildLocationFilesParams {
  location: Location | null;
  connection: TeamConnection;
  messages: AppNotification[];
  wsNotifications: WSEvent[];
  allIssues: Issue[];
  projectRequirements: Record<string, Requirement[]>;
  allFolders: ProjectFolder[];
  allDocs: VersionedDocument[];
  allDrafts: VersionedDocument[];
  libraryDocs: Document[];
  currentMembers: Record<string, string>;
  getFoldersForLocation: (projectId: string, parentType: string, parentId: string | null, stage?: string | null) => ProjectFolder[];
  displayFolderName: (folder: ProjectFolder) => string;
  authorFromUserId: (userId: string | null | undefined, projectId?: string | null) => string;
  libraryAuthor: (doc: Document & DocumentAuthorFields) => string;
}

export function buildLocationFiles(params: BuildLocationFilesParams): FileItem[] {
  const {
    location,
    connection,
    messages,
    wsNotifications,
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
  } = params;
  const bucket = { notifications: wsNotifications };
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
}
