import { normalizeRequirementStages } from '@gteam/shared';

/** 把数据库蛇形字段转成客户端和 shared 类型使用的驼峰字段。 */

export function toIso(value: unknown): string | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function parseJson(value: unknown): unknown {
  if (value == null) return {};
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value;
}

export function mapUser(row: any) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    createdAt: toIso(row.createdAt ?? row.created_at)
  };
}

export function mapTeam(row: any) {
  return {
    id: row.id,
    organizationId: row.organizationId ?? row.organization_id ?? null,
    name: row.name,
    description: row.description ?? null,
    createdAt: toIso(row.createdAt ?? row.created_at),
    updatedAt: toIso(row.updatedAt ?? row.updated_at),
    isAdmin: Boolean(row.isAdmin ?? row.is_admin),
    role: row.role ?? null
  };
}

export function mapInvite(row: any) {
  return {
    id: row.id,
    teamId: row.teamId ?? row.team_id,
    code: row.code,
    createdBy: row.createdBy ?? row.created_by,
    expiresAt: toIso(row.expiresAt ?? row.expires_at),
    maxUses: row.maxUses ?? row.max_uses ?? null,
    currentUses: row.currentUses ?? row.current_uses ?? 0,
    createdAt: toIso(row.createdAt ?? row.created_at)
  };
}

export function mapProject(row: any) {
  return {
    id: row.id,
    teamId: row.teamId ?? row.team_id,
    name: row.name,
    description: row.description ?? null,
    gitRepoUrl: row.gitRepoUrl ?? row.git_repo_url ?? null,
    linkedProjectIds: row.linkedProjectIds ?? row.linked_project_ids ?? [],
    createdAt: toIso(row.createdAt ?? row.created_at),
    updatedAt: toIso(row.updatedAt ?? row.updated_at)
  };
}

export function mapDocument(row: any) {
  return {
    id: row.id,
    projectId: row.projectId ?? row.project_id,
    title: row.title,
    content: row.content ?? '',
    partition: row.partition,
    ownerId: row.ownerId ?? row.owner_id,
    metadata: parseJson(row.metadata),
    createdAt: toIso(row.createdAt ?? row.created_at),
    updatedAt: toIso(row.updatedAt ?? row.updated_at)
  };
}

export function mapRequirement(row: any) {
  return {
    id: row.id,
    projectId: row.projectId ?? row.project_id,
    title: row.title,
    description: row.description ?? '',
    gitBranch: row.gitBranch ?? row.git_branch,
    gitRepoUrl: row.gitRepoUrl ?? row.git_repo_url ?? null,
    assigneeId: row.assigneeId ?? row.assignee_id ?? null,
    status: row.status,
    createdBy: row.createdBy ?? row.created_by,
    stages: normalizeRequirementStages(row.stages),
    createdAt: toIso(row.createdAt ?? row.created_at),
    updatedAt: toIso(row.updatedAt ?? row.updated_at)
  };
}

export function mapProjectRepo(row: any) {
  return {
    id: row.id,
    projectId: row.projectId ?? row.project_id,
    name: row.name,
    gitUrl: row.gitUrl ?? row.git_url,
    createdAt: toIso(row.createdAt ?? row.created_at)
  };
}

export function mapDocumentVersion(row: any) {
  return {
    id: row.id,
    documentId: row.documentId ?? row.document_id,
    version: Number(row.version),
    status: row.status,
    summary: row.summary ?? null,
    body: row.body ?? null,
    unverified: row.unverified ?? null,
    needsConfirmation: row.needsConfirmation ?? row.needs_confirmation ?? null,
    createdAt: toIso(row.createdAt ?? row.created_at),
    updatedAt: toIso(row.updatedAt ?? row.updated_at)
  };
}

export function mapVersionedDocument(row: any, version: any | null, draft?: any | null) {
  const document = {
    id: row.id,
    projectId: row.projectId ?? row.project_id,
    requirementId: row.requirementId ?? row.requirement_id ?? null,
    stage: row.stage ?? null,
    authorId: row.authorId ?? row.author_id,
    role: row.role ?? null,
    title: row.title,
    createdAt: toIso(row.createdAt ?? row.created_at),
    updatedAt: toIso(row.updatedAt ?? row.updated_at),
    version: version ? mapDocumentVersion(version) : null
  };
  if (draft !== undefined) {
    return { ...document, draft: draft ? mapDocumentVersion(draft) : null };
  }
  return document;
}

export function mapStageTodo(row: any) {
  return {
    id: row.id,
    requirementId: row.requirementId ?? row.requirement_id,
    requirementTitle: row.requirementTitle ?? row.requirement_title ?? '',
    stage: row.stage,
    role: row.role,
    status: row.status,
    sourceVersionId: row.sourceVersionId ?? row.source_version_id,
    sourceDocumentId: row.sourceDocumentId ?? row.source_document_id,
    sourceDocumentTitle: row.sourceDocumentTitle ?? row.source_document_title ?? '',
    sourceVersion: Number(row.sourceVersion ?? row.source_version_number),
    sourceSummary: row.sourceSummary ?? row.source_summary ?? null,
    sourceStatus: row.sourceStatus ?? row.source_status ?? null
  };
}

export function mapSubscription(row: any) {
  return {
    id: row.id,
    projectId: row.projectId ?? row.project_id,
    subscriberId: row.subscriberId ?? row.subscriber_id,
    targetUserId: row.targetUserId ?? row.target_user_id ?? null,
    targetRole: row.targetRole ?? row.target_role ?? null,
    requirementId: row.requirementId ?? row.requirement_id ?? null,
    createdAt: toIso(row.createdAt ?? row.created_at)
  };
}

export function mapAppNotification(row: any) {
  return {
    id: row.id,
    messageId: row.messageId ?? row.message_id,
    userId: row.userId ?? row.user_id,
    readAt: toIso(row.readAt ?? row.read_at),
    createdAt: toIso(row.createdAt ?? row.created_at ?? row.message_created_at),
    projectId: row.projectId ?? row.project_id,
    projectName: row.projectName ?? row.project_name ?? '',
    kind: row.kind,
    summary: row.summary ?? '',
    requirementId: row.requirementId ?? row.requirement_id ?? null,
    requirementTitle: row.requirementTitle ?? row.requirement_title ?? null,
    stage: row.stage ?? null,
    authorId: row.authorId ?? row.author_id,
    authorName: row.authorName ?? row.author_name ?? '',
    authorRole: row.authorRole ?? row.author_role ?? null,
    documentVersionId: row.documentVersionId ?? row.document_version_id ?? null,
    versionNumber: row.versionNumber == null && row.version_number == null
      ? null
      : Number(row.versionNumber ?? row.version_number)
  };
}

export function mapIssue(row: any) {
  return {
    id: row.id,
    projectId: row.projectId ?? row.project_id,
    requirementId: row.requirementId ?? row.requirement_id ?? null,
    title: row.title,
    description: row.description ?? '',
    priority: row.priority,
    status: row.status,
    createdBy: row.createdBy ?? row.created_by,
    assignedTo: row.assignedTo ?? row.assigned_to ?? null,
    createdByAI: Boolean(row.createdByAI ?? row.created_by_ai),
    createdAt: toIso(row.createdAt ?? row.created_at),
    updatedAt: toIso(row.updatedAt ?? row.updated_at)
  };
}

export function mapReply(row: any) {
  return {
    id: row.id,
    issueId: row.issueId ?? row.issue_id,
    userId: row.userId ?? row.user_id,
    content: row.content ?? '',
    createdByAI: Boolean(row.createdByAI ?? row.created_by_ai),
    createdAt: toIso(row.createdAt ?? row.created_at)
  };
}
