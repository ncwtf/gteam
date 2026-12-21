/**
 * Markdown 文档间相对链接解析：多级 ../、子目录、浮动预览窗匹配。
 * 与 FileManager / PreviewWindow 共用，避免只靠 basename 或半截已加载树。
 */

import type { LibraryParent } from './libraryFiles';
import {
  basenamePath,
  findByResolvedPath,
  normalizePosixPath,
  resolveMarkdownLinkPath
} from './simpleMarkdown';

export type FolderLike = {
  id: string;
  projectId: string;
  name: string;
  parentType: string;
  parentId: string | null;
  stage?: string | null;
};

export type RequirementLike = {
  id: string;
  title?: string;
};

/** 打开预览时带到独立窗的定位信息（不依赖主窗内存树）。 */
export type PreviewLinkLocation =
  | { type: 'project'; projectId: string }
  | { type: 'global'; projectId: string }
  | { type: 'requirement'; projectId: string; requirementId: string }
  | { type: 'stage'; projectId: string; requirementId: string; stageName: string }
  | { type: 'folder'; projectId: string; folderId: string };

export type PreviewLinkContext = {
  projectId: string;
  location: PreviewLinkLocation;
};

export type ParsedResolvedMdPath = {
  ups: number;
  dirs: string[];
  fileName: string;
};

export function parseResolvedMdPath(resolved: string): ParsedResolvedMdPath | null {
  const parts = String(resolved || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.');
  if (!parts.length) return null;
  let ups = 0;
  while (parts[0] === '..') {
    ups += 1;
    parts.shift();
    if (!parts.length) return null;
  }
  const fileName = parts.pop();
  if (!fileName) return null;
  return { ups, dirs: parts, fileName };
}

export function libraryParentFromLocation(location: PreviewLinkLocation): LibraryParent | null {
  if (location.type === 'project') return { type: 'project' };
  if (location.type === 'global') return { type: 'global' };
  if (location.type === 'requirement') return { type: 'requirement', requirementId: location.requirementId };
  if (location.type === 'stage') {
    return { type: 'stage', requirementId: location.requirementId, stage: location.stageName };
  }
  if (location.type === 'folder') return { type: 'folder', folderId: location.folderId };
  return null;
}

export function linkContextFromLibraryDoc(doc: {
  projectId?: string | null;
  parentType?: string | null;
  parentId?: string | null;
  stage?: string | null;
}): PreviewLinkContext | null {
  const projectId = typeof doc.projectId === 'string' ? doc.projectId : '';
  if (!projectId) return null;
  const parentType = doc.parentType || null;
  const parentId = doc.parentId || null;
  const stage = doc.stage || null;
  if (parentType === 'folder' && parentId) {
    return { projectId, location: { type: 'folder', projectId, folderId: parentId } };
  }
  if (parentType === 'global') {
    return { projectId, location: { type: 'global', projectId } };
  }
  if (parentType === 'project') {
    return { projectId, location: { type: 'project', projectId } };
  }
  if (parentType === 'requirement' && parentId) {
    return { projectId, location: { type: 'requirement', projectId, requirementId: parentId } };
  }
  if (parentType === 'stage' && parentId && stage) {
    return { projectId, location: { type: 'stage', projectId, requirementId: parentId, stageName: stage } };
  }
  return null;
}

/** 从草稿/完成版（VersionedDocument）还原独立预览窗的相对链接定位上下文。 */
export function linkContextFromVersionedDoc(doc: {
  projectId?: string | null;
  requirementId?: string | null;
  stage?: string | null;
}): PreviewLinkContext | null {
  const projectId = typeof doc.projectId === 'string' ? doc.projectId : '';
  if (!projectId) return null;
  const requirementId = typeof doc.requirementId === 'string' && doc.requirementId ? doc.requirementId : null;
  const stage = typeof doc.stage === 'string' && doc.stage ? doc.stage : null;
  if (requirementId && stage) {
    return { projectId, location: { type: 'stage', projectId, requirementId, stageName: stage } };
  }
  if (requirementId) {
    return { projectId, location: { type: 'requirement', projectId, requirementId } };
  }
  return { projectId, location: { type: 'global', projectId } };
}

/** 统一从图书馆文档或版本化文档（草稿/完成版）推导 linkContext。 */
export function linkContextFromDoc(doc: {
  projectId?: string | null;
  parentType?: string | null;
  parentId?: string | null;
  requirementId?: string | null;
  stage?: string | null;
}): PreviewLinkContext | null {
  return linkContextFromLibraryDoc(doc) || linkContextFromVersionedDoc(doc);
}

function folderById(folders: FolderLike[], id: string): FolderLike | undefined {
  return folders.find((folder) => folder.id === id);
}

/**
 * 从当前位置沿文件夹父子关系上溯一级。
 * 非 folder 位置无法再上溯（返回 null）。
 */
export function parentLinkLocationOf(
  location: PreviewLinkLocation,
  folders: FolderLike[]
): PreviewLinkLocation | null {
  if (location.type !== 'folder') return null;
  const folder = folderById(folders, location.folderId);
  if (!folder) return null;
  const projectId = location.projectId;
  if (folder.parentType === 'folder' && folder.parentId) {
    return { type: 'folder', projectId, folderId: folder.parentId };
  }
  if (folder.parentType === 'global') return { type: 'global', projectId };
  if (folder.parentType === 'project') return { type: 'project', projectId };
  if (folder.parentType === 'requirement' && folder.parentId) {
    return { type: 'requirement', projectId, requirementId: folder.parentId };
  }
  if (folder.parentType === 'stage' && folder.parentId && folder.stage) {
    return { type: 'stage', projectId, requirementId: folder.parentId, stageName: folder.stage };
  }
  return null;
}

export function childFolderLocationOf(
  location: PreviewLinkLocation,
  folderName: string,
  folders: FolderLike[]
): PreviewLinkLocation | null {
  const parent = libraryParentFromLocation(location);
  if (!parent) return null;
  const child = folders.find((folder) => {
    if (folder.projectId !== location.projectId || folder.name !== folderName) return false;
    if (parent.type === 'project') return folder.parentType === 'project' && !folder.parentId;
    if (parent.type === 'global') return folder.parentType === 'global' && !folder.parentId;
    if (parent.type === 'requirement') {
      return folder.parentType === 'requirement' && folder.parentId === parent.requirementId && !folder.stage;
    }
    if (parent.type === 'stage') {
      return folder.parentType === 'stage' && folder.parentId === parent.requirementId && folder.stage === parent.stage;
    }
    return folder.parentType === 'folder' && folder.parentId === parent.folderId;
  });
  if (!child) return null;
  return { type: 'folder', projectId: location.projectId, folderId: child.id };
}

/**
 * 相对当前位置解析 `../a/b.md` / `subdir/x.md`。
 * folders 应是该 project 的完整列表；缺父节点时返回 null（调用方应先拉取再试）。
 */
export function resolveLinkLocation(
  start: PreviewLinkLocation,
  resolvedPath: string,
  folders: FolderLike[]
): { location: PreviewLinkLocation; fileName: string } | null {
  const parsed = parseResolvedMdPath(resolvedPath);
  if (!parsed) return null;
  let loc: PreviewLinkLocation = start;
  for (let i = 0; i < parsed.ups; i += 1) {
    const parent = parentLinkLocationOf(loc, folders);
    if (!parent) return null;
    loc = parent;
  }
  for (const dir of parsed.dirs) {
    const child = childFolderLocationOf(loc, dir, folders);
    if (!child) return null;
    loc = child;
  }
  return { location: loc, fileName: parsed.fileName };
}

/** 用户文件夹链（顶层在前），用于拼 relativePath；缺父节点时链会在此截断。 */
export function folderNameChain(folderId: string, folders: FolderLike[]): string[] {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const chain: string[] = [];
  const seen = new Set<string>();
  let current = byId.get(folderId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current.name);
    if (current.parentType !== 'folder' || !current.parentId) break;
    current = byId.get(current.parentId);
  }
  return chain;
}

export function docRelativePathInFolder(folderId: string | null | undefined, fileName: string, folders: FolderLike[]): string {
  const base = basenamePath(fileName);
  if (!folderId) return base;
  const names = folderNameChain(folderId, folders);
  if (!names.length) return base;
  return normalizePosixPath([...names, base].join('/'));
}

export type PathCandidate<T> = { item: T; path: string };

/**
 * 按当前文档路径 + 链接解析后精确匹配；不用 basename 兜底。
 */
export function matchByMarkdownLink<T>(
  candidates: PathCandidate<T>[],
  currentFilePath: string,
  linkPath: string
): T | null {
  const resolved = resolveMarkdownLinkPath(currentFilePath, linkPath);
  return findByResolvedPath(candidates, resolved)?.item || null;
}

/**
 * 主预览同目录匹配失败后，是否还应交给跨目录导航。
 * 含 ../、子目录，或规范化后离开了「仅 basename」同目录范围。
 */
export function shouldResolveOutsideCurrentFolder(currentFilePath: string, linkPath: string): boolean {
  const link = String(linkPath || '').replace(/\\/g, '/');
  if (!link || link === basenamePath(link)) {
    // 纯同名：仅当 current 带目录前缀且解析结果离开当前目录文件名时才外抛
    const resolved = resolveMarkdownLinkPath(currentFilePath, linkPath);
    return normalizePosixPath(resolved).includes('/') || resolved.startsWith('..');
  }
  if (link.includes('/') || link.startsWith('..')) return true;
  const resolved = resolveMarkdownLinkPath(currentFilePath, linkPath);
  return normalizePosixPath(resolved) !== basenamePath(resolved) || resolved.includes('..');
}
