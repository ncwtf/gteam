import type { AxiosInstance } from 'axios';
import { httpErrorStatus } from './taskListApi';

export function projectArchivedAt(project: { archivedAt?: Date | string | null } | null | undefined): Date | null {
  if (!project?.archivedAt) return null;
  const date = project.archivedAt instanceof Date ? project.archivedAt : new Date(project.archivedAt);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function isProjectArchived(project: { archivedAt?: Date | string | null } | null | undefined): boolean {
  return projectArchivedAt(project) != null;
}

/** 归档项目组的显示名：年月日为前缀，例如 2026-12-07 原名称。 */
export function archivedProjectLabel(name: string, archivedAt: Date | string): string {
  const date = archivedAt instanceof Date ? archivedAt : new Date(archivedAt);
  if (Number.isNaN(date.getTime())) return name;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day} ${name}`;
}

export function sortArchivedProjects<T extends { archivedAt?: Date | string | null }>(projects: T[]): T[] {
  return [...projects].sort((a, b) => {
    const left = projectArchivedAt(a)?.getTime() ?? 0;
    const right = projectArchivedAt(b)?.getTime() ?? 0;
    return right - left;
  });
}

export async function setProjectArchived(api: AxiosInstance, projectId: string, archived: boolean): Promise<unknown> {
  const path = archived ? `/api/projects/${projectId}/archive` : `/api/projects/${projectId}/unarchive`;
  const response = await api.post(path);
  if (response.data?.success === false) throw new Error(response.data.error || (archived ? '归档失败' : '取消归档失败'));
  return response.data?.data;
}

export function isArchiveApiMissing(error: unknown): boolean {
  const status = httpErrorStatus(error);
  return status === 404 || status === 501;
}

export const ARCHIVE_API_MISSING_MESSAGE = '项目组归档需要服务端提供归档接口。接口好了之后就可以归档和取消归档。';
