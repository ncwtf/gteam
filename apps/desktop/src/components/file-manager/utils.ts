import {
  WSEventType,
  type Document,
  type TeamConnection,
  type VersionedDocument
} from '@gteam/shared';
import type { LibraryParent } from '../../lib/libraryFiles';
import { formatModifiedTime } from '../../lib/normalize';
import { authorLabel } from '../../lib/authorLabel';
import { basenamePath } from '../../lib/simpleMarkdown';
import type { FileIconKind } from '../FileTypeIcon';
import type { FileItem, Location } from './types';

export function markdownFileNameOf(doc: Document): string {
  return basenamePath(String(doc.kind === 'file' ? (doc.fileName || doc.title || '') : (doc.title || doc.fileName || '')));
}

export function libraryParentOf(location: Location): LibraryParent | null {
  if (location.type === 'project') return { type: 'project' };
  if (location.type === 'global') return { type: 'global' };
  if (location.type === 'requirement') return { type: 'requirement', requirementId: location.requirement.id };
  if (location.type === 'stage') return { type: 'stage', requirementId: location.requirement.id, stage: location.stageName };
  if (location.type === 'folder') return { type: 'folder', folderId: location.folder.id };
  return null;
}

export function documentInLocation(doc: Document, location: Location): boolean {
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

export function samePlace(a: Location | null, b: Location | null): boolean {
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

export function canCreateTextDocument(location: Location | null): boolean {
  return !!location && (
    location.type === 'global' ||
    location.type === 'requirement' ||
    location.type === 'stage' ||
    location.type === 'folder'
  );
}

export function formatTime(dateStr: Date | string | null): string {
  return formatModifiedTime(dateStr);
}

export function getDocumentPath(location: Location, fileName?: string): string {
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

export function formatAuthor(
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

export function isUserFolder(file: FileItem): boolean {
  return file.itemType === 'folder' && file.id.startsWith('folder-');
}

export function isDeletableFile(file: FileItem): boolean {
  return file.itemType === 'completed' || file.itemType === 'draft' || file.itemType === 'library' || file.itemType === 'issue' || isUserFolder(file);
}

export function isDownloadableFile(file: FileItem): boolean {
  return file.itemType === 'library';
}

export function mergeMemberMaps(maps: Array<Record<string, string> | undefined>): Record<string, string> {
  return Object.assign({}, ...maps.filter(Boolean));
}

export function getEventLabel(type: WSEventType): string {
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
    [WSEventType.UserUpdated]: '成员资料更新',
    [WSEventType.DocumentPublished]: '文档已发布',
    [WSEventType.NotificationCreated]: '新提醒',
    [WSEventType.ProgressUpdated]: 'AI 进度回填',
    [WSEventType.ChatMessageCreated]: '群聊新消息',
    [WSEventType.MemberPresence]: '成员在线状态',
    [WSEventType.BotAvatarUpdated]: 'Bot 头像已更新',
    [WSEventType.AgentSeatPresence]: 'AI 席位在线状态',
    [WSEventType.RunnerTaskUpdated]: 'Runner 任务更新',
    [WSEventType.RunnerTaskAssigned]: 'Runner 任务分配',
    [WSEventType.RunnerCancel]: 'Runner 任务取消',
    [WSEventType.ChatReactionUpdated]: '群聊消息反应',
    [WSEventType.RunnerTaskDispatch]: '个人 Bot 任务派发',
    [WSEventType.ChatTypingUpdated]: '群聊回复中状态'
  };
  return labels[type] || type;
}

export function detectFormat(title: string, content: string): 'markdown' | 'text' | 'image' | 'office' {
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

export function getFileIconKind(item: FileItem): FileIconKind {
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
