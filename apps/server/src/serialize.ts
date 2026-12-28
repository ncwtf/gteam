import { normalizeRequirementStages } from '@gteam/shared';
import { avatarUrlForUser } from './avatars';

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

export function mentionTokenForName(name: string, userId?: string): string {
  const label = String(name || '').replace(/\s+/g, '') || String(userId || '');
  return label ? `@${label}` : '';
}

export function isAgentKind(kind: unknown): boolean {
  const value = String(kind || '').trim().toLowerCase();
  return value === 'agent' || value === 'ai' || value === 'bot';
}

export function mapTeamMember(row: any) {
  const userId = String(row.userId ?? row.user_id ?? row.id ?? '');
  const name = String(row.name ?? userId);
  const kindRaw = row.kind ?? row.memberKind ?? row.member_kind;
  const kind = kindRaw == null || String(kindRaw).trim() === ''
    ? 'human'
    : String(kindRaw).trim().toLowerCase();
  const isAgent = isAgentKind(kind) || row.isAgent === true || row.is_agent === true;
  return {
    userId,
    name,
    role: row.role ?? null,
    isAdmin: Boolean(row.isAdmin ?? row.is_admin),
    ...(row.isOwner !== undefined || row.is_owner !== undefined
      ? { isOwner: Boolean(row.isOwner ?? row.is_owner) }
      : {}),
    isAgent,
    kind: isAgent ? (isAgentKind(kind) ? kind : 'agent') : 'human',
    mention: mentionTokenForName(name, userId),
    avatarUrl: avatarUrlForUser(
      userId,
      row.avatarStorageKey ?? row.avatar_storage_key,
      row.avatarUpdatedAt ?? row.avatar_updated_at
    ),
    canBeMentioned: true,
    canBeAssigned: true
  };
}

export function mapAgentActivity(row: any) {
  return {
    id: row.id,
    agentId: row.agentId ?? row.agent_id,
    agentName: String(row.agentName ?? row.agent_name ?? ''),
    status: String(row.status ?? 'running'),
    summary: String(row.summary ?? ''),
    detail: row.detail == null ? null : String(row.detail),
    projectId: row.projectId ?? row.project_id ?? null,
    projectName: row.projectName ?? row.project_name ?? null,
    updatedAt: toIso(row.updatedAt ?? row.updated_at)
  };
}

export function mapUser(row: any) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    avatarUrl: avatarUrlForUser(
      row.id,
      row.avatarStorageKey ?? row.avatar_storage_key,
      row.avatarUpdatedAt ?? row.avatar_updated_at
    ),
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
    accentColor: row.accentColor ?? row.accent_color ?? null,
    linkedProjectIds: row.linkedProjectIds ?? row.linked_project_ids ?? [],
    createdAt: toIso(row.createdAt ?? row.created_at),
    updatedAt: toIso(row.updatedAt ?? row.updated_at),
    archivedAt: toIso(row.archivedAt ?? row.archived_at),
    ownerId: row.ownerId ?? row.owner_id ?? null,
    accessMode: row.accessMode ?? row.access_mode ?? 'team'
  };
}

export function mapDocument(row: any) {
  const id = row.id;
  const kind = row.kind === 'file' ? 'file' : 'text';
  const rawSize = row.file_size ?? row.fileSize ?? row.size;
  return {
    id,
    projectId: row.projectId ?? row.project_id,
    title: row.title,
    content: row.content ?? '',
    revision: row.revision,
    partition: row.partition,
    ownerId: row.ownerId ?? row.owner_id,
    metadata: parseJson(row.metadata),
    createdAt: toIso(row.createdAt ?? row.created_at),
    updatedAt: toIso(row.updatedAt ?? row.updated_at),
    kind,
    parentType: row.parentType ?? row.parent_type ?? null,
    parentId: row.parentId ?? row.parent_id ?? null,
    stage: row.parentStage ?? row.parent_stage ?? null,
    fileName: row.fileName ?? row.file_name ?? null,
    mimeType: row.mimeType ?? row.mime_type ?? null,
    size: rawSize == null || rawSize === '' ? null : Number(rawSize),
    contentUrl: `/api/documents/${id}/content`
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

export function mapProjectFolder(row: any) {
  return {
    id: row.id,
    projectId: row.projectId ?? row.project_id,
    name: row.name,
    parentType: row.parentType ?? row.parent_type,
    parentId: row.parentId ?? row.parent_id ?? null,
    stage: row.stage ?? null,
    createdBy: row.createdBy ?? row.created_by ?? null,
    ownerId: row.ownerId ?? row.owner_id ?? row.createdBy ?? row.created_by ?? null,
    accessMode: row.accessMode ?? row.access_mode ?? 'team',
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

/** 只保留库里真实有的文本。空字符串不当成昵称或邮箱，也不用另一字段顶上。 */
function knownText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text === '' ? null : text;
}

/**
 * 版本化文档查询要关联 users。
 * author_name 是昵称（users.name），author_email 是 users.email。
 */
export function versionedDocumentsSql(whereSql: string): string {
  return `
    SELECT d.*, u.name AS author_name, u.email AS author_email
    FROM documents d
    LEFT JOIN users u ON u.id = d.author_id
    ${whereSql}
  `;
}

/** INSERT ... RETURNING 不能直接带出用户表，插完再按 author_id 关联。 */
export function insertedDocumentWithAuthorSql(insertSql: string): string {
  return `
    WITH inserted AS (
      ${insertSql}
      RETURNING *
    )
    SELECT inserted.*, u.name AS author_name, u.email AS author_email
    FROM inserted
    LEFT JOIN users u ON u.id = inserted.author_id
  `;
}

export function mapVersionedDocument(row: any, version: any | null, draft?: any | null) {
  const document = {
    id: row.id,
    projectId: row.projectId ?? row.project_id,
    requirementId: row.requirementId ?? row.requirement_id ?? null,
    stage: row.stage ?? null,
    authorId: row.authorId ?? row.author_id,
    authorName: knownText(row.authorName ?? row.author_name),
    authorEmail: knownText(row.authorEmail ?? row.author_email),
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
