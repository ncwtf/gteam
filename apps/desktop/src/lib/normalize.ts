import {
  Document,
  DocumentVersion,
  Issue,
  IssueReply,
  Project,
  ProjectRepo,
  Requirement,
  StageTodo,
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
    updatedAt: raw?.updatedAt ?? raw?.updated_at
  };
}

export function normalizeDocument(raw: any): Document {
  return {
    id: String(raw?.id ?? ''),
    projectId: raw?.projectId ?? raw?.project_id,
    title: raw?.title ?? '',
    content: raw?.content ?? '',
    partition: raw?.partition,
    ownerId: raw?.ownerId ?? raw?.owner_id,
    metadata: parseMetadata(raw?.metadata),
    createdAt: raw?.createdAt ?? raw?.created_at,
    updatedAt: raw?.updatedAt ?? raw?.updated_at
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
