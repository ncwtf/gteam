import axios from 'axios';
import type { ProjectFolder, TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';
import { parentFormFields, type LibraryParent } from './libraryFiles';

function serverBase(connection: TeamConnection): string {
  return connection.serverUrl.replace(/\/$/, '');
}

function bearer(connection: TeamConnection): { Authorization: string } {
  return { Authorization: `Bearer ${connection.token}` };
}

export function folderToParent(folder: { id: string }): LibraryParent {
  return { type: 'folder', folderId: folder.id };
}

export async function listProjectFolders(connection: TeamConnection, projectId: string): Promise<ProjectFolder[]> {
  try {
    const response = await axios.get(`${serverBase(connection)}/api/projects/${projectId}/folders`, {
      headers: bearer(connection)
    });
    if (response.data?.success === false) throw new Error(response.data.error || '读取文件夹失败');
    return Array.isArray(response.data?.data) ? response.data.data as ProjectFolder[] : [];
  } catch (err) {
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(getApiErrorMessage(err, '读取文件夹失败'));
  }
}

function sameParent(folder: ProjectFolder, parent: LibraryParent): boolean {
  if (parent.type === 'project') return folder.parentType === 'project' && !folder.parentId;
  if (parent.type === 'global') return folder.parentType === 'global' && !folder.parentId;
  if (parent.type === 'requirement') return folder.parentType === 'requirement' && folder.parentId === parent.requirementId;
  if (parent.type === 'stage') {
    return folder.parentType === 'stage' && folder.parentId === parent.requirementId && folder.stage === parent.stage;
  }
  return folder.parentType === 'folder' && folder.parentId === parent.folderId;
}

export async function ensureLibraryFolder(
  connection: TeamConnection,
  projectId: string,
  name: string,
  parent: LibraryParent
): Promise<ProjectFolder> {
  const body = { name, ...parentFormFields(parent) };
  try {
    const response = await axios.post(`${serverBase(connection)}/api/projects/${projectId}/folders`, body, {
      headers: bearer(connection)
    });
    if (response.data?.success === false) throw new Error(response.data.error || '创建文件夹失败');
    const row = response.data?.data as ProjectFolder | undefined;
    if (!row?.id) throw new Error('创建文件夹失败');
    return row;
  } catch (err) {
    const message = axios.isAxiosError(err)
      ? getApiErrorMessage(err, '创建文件夹失败')
      : err instanceof Error ? err.message : '创建文件夹失败';
    if (!message.includes('同名文件夹')) {
      if (err instanceof Error && !axios.isAxiosError(err)) throw err;
      throw new Error(message);
    }
    const folders = await listProjectFolders(connection, projectId);
    const existing = folders.find((folder) => folder.name === name && sameParent(folder, parent));
    if (!existing) throw new Error(message);
    return existing;
  }
}
