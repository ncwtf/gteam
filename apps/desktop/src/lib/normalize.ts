import {
  Document,
  DocumentVersion,
  Issue,
  IssueReply,
  Project,
  ProjectRepo,
  Requirement,
  StageTodo,
  Subscription,
  AppNotification,
  VersionedDocument,
  normalizeRequirementStages
} from '@gteam/shared';

function parseMetadata(value: unknown): Document['metadata'] {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return { projectId: '', ownerId: '' };
    }
  }
  if (value && typeof value === 'object') return value as Document['metadata'];
  return { projectId: '', ownerId: '' };
}

export function formatDate(value: unknown): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN');
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * 文件列表「修改时间」：按本地日历日判断今天/昨天（以前按「距今不足 24 小时」算今天，
 * 昨天下午改的文件会显示成「今天 16:50」）。时间一律按本机时区显示。
 */
export function formatModifiedTime(value: Date | string | null | undefined, now: Date = new Date()): string {
  if (!value) return '-';
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return '-';
  const hhmm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  if (sameLocalDay(date, now)) return `今天 ${hhmm}`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameLocalDay(date, yesterday)) return `昨天 ${hhmm}`;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfThatDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((startOfToday - startOfThatDay) / 86400000);
  if (days > 1 && days < 7) return `${days} 天前 ${hhmm}`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${hhmm}`;
}

export function previewText(value: unknown, max = 200): string {
  const text = typeof value === 'string' ? value : '';
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...`;
}

export function normalizeProject(raw: any): Project {
  return {
    id: String(raw?.id ?? ''),
    teamId: raw?.teamId ?? raw?.team_id,
    name: raw?.name ?? '',
    description: raw?.description ?? undefined,
    gitRepoUrl: raw?.gitRepoUrl ?? raw?.git_repo_url ?? undefined,
    linkedProjectIds: raw?.linkedProjectIds ?? raw?.linked_project_ids ?? undefined,
    createdAt: raw?.createdAt ?? raw?.created_at,
    updatedAt: raw?.updatedAt ?? raw?.updated_at,
    archivedAt: raw?.archivedAt ?? raw?.archived_at ?? null
  };
}

export type DocumentAuthorFields = {
  authorName?: string | null;
  authorEmail?: string | null;
  ownerName?: string | null;
};

/** 列表接口目前通常只有 ownerId；若服务端日后带出昵称，这里一并保留。 */
export function normalizeDocument(raw: any): Document & DocumentAuthorFields {
  return {
    id: String(raw?.id ?? ''),
    projectId: raw?.projectId ?? raw?.project_id,
    title: raw?.title ?? '',
    content: raw?.content ?? '',
    partition: raw?.partition,
    ownerId: raw?.ownerId ?? raw?.owner_id,
    metadata: parseMetadata(raw?.metadata),
    createdAt: raw?.createdAt ?? raw?.created_at,
    updatedAt: raw?.updatedAt ?? raw?.updated_at,
    kind: raw?.kind,
    parentType: raw?.parentType ?? raw?.parent_type ?? null,
    parentId: raw?.parentId ?? raw?.parent_id ?? null,
    stage: raw?.stage ?? raw?.parent_stage ?? null,
    fileName: raw?.fileName ?? raw?.file_name ?? null,
    mimeType: raw?.mimeType ?? raw?.mime_type ?? null,
    size: raw?.size ?? null,
    contentUrl: raw?.contentUrl ?? raw?.content_url,
    authorName: raw?.authorName ?? raw?.author_name ?? null,
    authorEmail: raw?.authorEmail ?? raw?.author_email ?? null,
    ownerName: raw?.ownerName ?? raw?.owner_name ?? null
  };
}

export function normalizeRequirement(raw: any): Requirement {
  return {
    id: String(raw?.id ?? ''),
    projectId: raw?.projectId ?? raw?.project_id,
    title: raw?.title ?? '',
    description: raw?.description ?? '',
    gitBranch: raw?.gitBranch ?? raw?.git_branch ?? '',
    gitRepoUrl: raw?.gitRepoUrl ?? raw?.git_repo_url ?? undefined,
    assigneeId: raw?.assigneeId ?? raw?.assignee_id ?? undefined,
    status: raw?.status ?? 'pending',
    stages: normalizeRequirementStages(raw?.stages),
    createdBy: raw?.createdBy ?? raw?.created_by,
    createdAt: raw?.createdAt ?? raw?.created_at,
    updatedAt: raw?.updatedAt ?? raw?.updated_at
  };
}

export function normalizeProjectRepo(raw: any): ProjectRepo {
  return {
    id: String(raw?.id ?? ''),
    projectId: raw?.projectId ?? raw?.project_id,
    name: raw?.name ?? '',
    gitUrl: raw?.gitUrl ?? raw?.git_url ?? '',
    createdAt: raw?.createdAt ?? raw?.created_at
  };
}

function normalizeDocumentVersion(raw: any): DocumentVersion | null {
  if (!raw) return null;
  return {
    id: String(raw.id ?? ''),
    documentId: raw.documentId ?? raw.document_id ?? '',
    version: Number(raw.version),
    status: raw.status,
    summary: raw.summary ?? null,
    body: raw.body ?? null,
    unverified: raw.unverified ?? null,
    needsConfirmation: raw.needsConfirmation ?? raw.needs_confirmation ?? null,
    createdAt: raw.createdAt ?? raw.created_at ?? null,
    updatedAt: raw.updatedAt ?? raw.updated_at ?? null
  };
}

export function normalizeVersionedDocument(raw: any): VersionedDocument {
  const document: VersionedDocument = {
    id: String(raw?.id ?? ''),
    projectId: raw?.projectId ?? raw?.project_id,
    requirementId: raw?.requirementId ?? raw?.requirement_id ?? null,
    stage: raw?.stage ?? null,
    authorId: raw?.authorId ?? raw?.author_id ?? '',
    authorName: raw?.authorName ?? raw?.author_name ?? null,
    authorEmail: raw?.authorEmail ?? raw?.author_email ?? null,
    role: raw?.role ?? null,
    title: raw?.title ?? '',
    createdAt: raw?.createdAt ?? raw?.created_at ?? null,
    updatedAt: raw?.updatedAt ?? raw?.updated_at ?? null,
    version: normalizeDocumentVersion(raw?.version)
  };
  if (raw && Object.prototype.hasOwnProperty.call(raw, 'draft')) {
    document.draft = normalizeDocumentVersion(raw.draft);
  }
  return document;
}

export function normalizeStageTodo(raw: any): StageTodo {
  return {
    id: String(raw?.id ?? ''),
    requirementId: raw?.requirementId ?? raw?.requirement_id ?? '',
    requirementTitle: raw?.requirementTitle ?? raw?.requirement_title ?? '',
    stage: raw?.stage ?? '',
    role: raw?.role ?? '',
    status: raw?.status === 'done' ? 'done' : 'open',
    sourceVersionId: raw?.sourceVersionId ?? raw?.source_version_id ?? '',
    sourceDocumentId: raw?.sourceDocumentId ?? raw?.source_document_id ?? '',
    sourceDocumentTitle: raw?.sourceDocumentTitle ?? raw?.source_document_title ?? '',
    sourceVersion: Number(raw?.sourceVersion ?? raw?.source_version_number ?? 0),
    sourceSummary: raw?.sourceSummary ?? raw?.source_summary ?? null,
    sourceStatus: raw?.sourceStatus ?? raw?.source_status ?? null
  };
}

export function normalizeSubscription(raw: any): Subscription {
  return {
    id: String(raw?.id ?? ''),
    projectId: raw?.projectId ?? raw?.project_id ?? '',
    subscriberId: raw?.subscriberId ?? raw?.subscriber_id ?? '',
    targetUserId: raw?.targetUserId ?? raw?.target_user_id ?? null,
    targetRole: raw?.targetRole ?? raw?.target_role ?? null,
    requirementId: raw?.requirementId ?? raw?.requirement_id ?? null,
    createdAt: raw?.createdAt ?? raw?.created_at ?? null
  };
}

export function normalizeAppNotification(raw: any): AppNotification {
  const version = raw?.versionNumber ?? raw?.version_number;
  return {
    id: String(raw?.id ?? ''),
    messageId: raw?.messageId ?? raw?.message_id ?? '',
    userId: raw?.userId ?? raw?.user_id ?? '',
    readAt: raw?.readAt ?? raw?.read_at ?? null,
    createdAt: raw?.createdAt ?? raw?.created_at ?? null,
    projectId: raw?.projectId ?? raw?.project_id ?? '',
    projectName: raw?.projectName ?? raw?.project_name ?? '',
    kind: raw?.kind === 'note' ? 'note' : 'publish',
    summary: raw?.summary ?? '',
    requirementId: raw?.requirementId ?? raw?.requirement_id ?? null,
    requirementTitle: raw?.requirementTitle ?? raw?.requirement_title ?? null,
    stage: raw?.stage ?? null,
    authorId: raw?.authorId ?? raw?.author_id ?? '',
    authorName: raw?.authorName ?? raw?.author_name ?? '',
    authorRole: raw?.authorRole ?? raw?.author_role ?? null,
    documentVersionId: raw?.documentVersionId ?? raw?.document_version_id ?? null,
    versionNumber: version == null || version === '' ? null : Number(version)
  };
}

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 消息作者：昵称，其次角色；空串和 UUID 都不显示。 */
export function messageAuthorLabel(authorName?: string | null, authorRole?: string | null): string {
  for (const value of [authorName, authorRole]) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || UUID_TEXT.test(text)) continue;
    return text;
  }
  return '—';
}

export function notificationSystemTitle(payload: {
  authorName?: string | null;
  authorRole?: string | null;
  requirementTitle?: string | null;
  kind?: string | null;
}): string {
  const who = payload.authorName || payload.authorRole || '有人';
  const what = payload.requirementTitle || (payload.kind === 'note' ? '一条提醒' : '全局文档');
  return `${who} 更新了 ${what}`;
}

export function normalizeIssue(raw: any): Issue {
  return {
    id: String(raw?.id ?? ''),
    projectId: raw?.projectId ?? raw?.project_id,
    requirementId: raw?.requirementId ?? raw?.requirement_id ?? undefined,
    title: raw?.title ?? '',
    description: raw?.description ?? '',
    priority: raw?.priority ?? 'medium',
    status: raw?.status ?? 'open',
    createdBy: raw?.createdBy ?? raw?.created_by,
    assignedTo: raw?.assignedTo ?? raw?.assigned_to ?? undefined,
    createdByAI: Boolean(raw?.createdByAI ?? raw?.created_by_ai),
    createdAt: raw?.createdAt ?? raw?.created_at,
    updatedAt: raw?.updatedAt ?? raw?.updated_at
  };
}

export function normalizeReply(raw: any): IssueReply {
  return {
    id: String(raw?.id ?? ''),
    issueId: raw?.issueId ?? raw?.issue_id,
    userId: raw?.userId ?? raw?.user_id,
    content: raw?.content ?? '',
    createdByAI: Boolean(raw?.createdByAI ?? raw?.created_by_ai),
    createdAt: raw?.createdAt ?? raw?.created_at
  };
}
