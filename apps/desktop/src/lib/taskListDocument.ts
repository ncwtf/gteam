import type { Document } from '@gteam/shared';
import { DEFAULT_TASK_LIST_MARKDOWN } from './taskListMarkdown';

export const TASK_LIST_METADATA = { taskList: true as const };

export function isTaskListDocument(doc: { metadata?: { taskList?: unknown } | null } | null | undefined): boolean {
  return doc?.metadata?.taskList === true;
}

export function taskListKindLabel(doc: { metadata?: { taskList?: unknown } | null }): '任务清单' | '文档' | '文件' {
  return isTaskListDocument(doc) ? '任务清单' : '文档';
}

export type TaskListParentLocation = {
  type: string;
  requirement?: { id: string };
  folder?: { id: string };
  stageName?: string;
};

/** 任务清单可以建在项目组、全局文档、需求、阶段和普通文件夹下。 */
export function taskListParentFields(location: TaskListParentLocation | null): {
  parentType: string;
  parentId?: string | null;
  stage?: string | null;
} | null {
  if (!location) return null;
  if (location.type === 'project') return { parentType: 'project', parentId: null };
  if (location.type === 'global') return { parentType: 'global', parentId: null };
  if (location.type === 'requirement' && location.requirement) {
    return { parentType: 'requirement', parentId: location.requirement.id };
  }
  if (location.type === 'stage' && location.requirement) {
    return { parentType: 'stage', parentId: location.requirement.id, stage: location.stageName ?? null };
  }
  if (location.type === 'folder' && location.folder) {
    return { parentType: 'folder', parentId: location.folder.id };
  }
  return null;
}

export function canCreateTaskList(location: TaskListParentLocation | null): boolean {
  return taskListParentFields(location) != null;
}

export function taskListCreatePayload(
  projectId: string,
  title: string,
  location: TaskListParentLocation,
  partition: string
): Record<string, unknown> | null {
  const parent = taskListParentFields(location);
  if (!parent) return null;
  return {
    projectId,
    title,
    content: DEFAULT_TASK_LIST_MARKDOWN,
    partition,
    metadata: TASK_LIST_METADATA,
    ...parent
  };
}

export function documentContent(doc: Pick<Document, 'content'> | null | undefined): string {
  return doc?.content && doc.content.length > 0 ? doc.content : DEFAULT_TASK_LIST_MARKDOWN;
}
