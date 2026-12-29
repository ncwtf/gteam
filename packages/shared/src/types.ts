/**
 * GTeam 核心类型定义
 * 
 * 架构说明:
 * - 每个团队自托管独立的服务器
 * - 桌面客户端可连接多个团队（Discord 风格）
 * - 数据在客户端按团队隔离存储
 */

// ============ 多团队连接 ============

export interface TeamConnection {
  id: string; // 本地生成的连接 ID
  serverUrl: string; // 团队服务器 URL
  teamName: string;
  token: string; // 该服务器的 JWT token
  userId: string;
  userName: string;
  email?: string;
  isActive: boolean; // 当前激活的团队
  joinedAt: Date;
  lastSyncAt?: Date;
  teamId?: string;
  isAdmin?: boolean;
}

export interface InviteLink {
  serverUrl: string;
  inviteCode: string;
  teamName?: string;
  expiresAt?: Date;
}

// ============ 用户和组织 ============

export interface User {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Organization {
  id: string;
  name: string;
  description?: string;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface Team {
  id: string;
  organizationId: string;
  name: string;
  description?: string;
  createdAt: Date;
  updatedAt: Date;
}

export enum MemberRole {
  UI = 'UI',
  Product = '产品',
  Backend = '后端',
  Frontend = '前端',
  FullStack = '全栈',
  Other = '其他'
}

export interface TeamMember {
  id: string;
  teamId: string;
  userId: string;
  role: MemberRole;
  isAdmin: boolean;
  joinedAt: Date;
}

// ============ 项目 ============

export interface Project {
  id: string;
  teamId: string;
  name: string;
  description?: string;
  gitRepoUrl?: string;
  accentColor?: string | null;
  linkedProjectIds?: string[];
  createdAt: Date;
  updatedAt: Date;
  /** 归档时间。有值表示项目组已归档，界面按时间排序并以年月日为名称前缀。 */
  archivedAt?: Date | string | null;
}

/**
 * 用户自建文件夹的父级。
 * project / global / requirement / stage 是现有目录；folder 表示再套一层用户文件夹。
 */
export const FOLDER_PARENT_TYPES = ['project', 'global', 'requirement', 'stage', 'folder'] as const;

export type FolderParentType = (typeof FOLDER_PARENT_TYPES)[number];

/** 项目组里的用户文件夹。不替代项目组、全局文档、需求或阶段。 */
export interface ProjectFolder {
  id: string;
  projectId: string;
  name: string;
  parentType: FolderParentType;
  parentId: string | null;
  stage: string | null;
  createdBy: string | null;
  createdAt: Date | string | null;
  updatedAt: Date | string | null;
}

/** 项目组下登记的 Git 仓库。只保存名称和地址，不托管源码。 */
export interface ProjectRepo {
  id: string;
  projectId: string;
  name: string;
  gitUrl: string;
  createdAt: Date | string;
}

export interface RequirementStage {
  name: string;
  role: string;
}

export const DEFAULT_REQUIREMENT_STAGES: RequirementStage[] = [
  { name: '产品原型', role: '产品' },
  { name: 'UI设计', role: 'UI' },
  { name: '后端接口', role: '后端' },
  { name: '前端开发', role: '前端' }
];

// ============ 文档 ============

export enum DocumentPartition {
  Personal = 'personal',
  Shared = 'shared',
  Collaborative = 'collaborative'
}

/** text 的正文在 content；file 的 content 为空，字节走下载接口。旧数据缺省视为 text。 */
export const DOCUMENT_KINDS = ['text', 'file'] as const;

export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/**
 * 单个上传文件的硬上限（100MB）。
 * 服务端可用环境变量 GTEAM_UPLOAD_MAX_BYTES 把实际上限调低，但不能超过该值。
 */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export interface DocumentMetadata {
  projectId: string;
  ownerId: string;
  role?: MemberRole;
  tags?: string[];
  relatedRequirementId?: string;
  relatedBranch?: string;
  /** 目录里的测试反馈（旧数据可能只标了 taskList）。 */
  taskList?: boolean;
  testFeedback?: boolean;
  status?: 'pending' | 'fixed' | 'retest_passed' | 'retest_failed';
  urgency?: 'low' | 'medium' | 'high' | 'urgent' | null;
}

export interface Document {
  id: string;
  projectId: string;
  title: string;
  content: string; // Markdown with front-matter。kind=file 时为空字符串。
  partition: DocumentPartition;
  ownerId: string;
  metadata: DocumentMetadata;
  createdAt: Date;
  updatedAt: Date;
  /** 缺省视为 text，兼容旧客户端和旧数据。 */
  kind?: DocumentKind;
  /** 未放入目录时为 null。folder 表示用户文件夹，其余与文件夹父级相同。 */
  parentType?: FolderParentType | null;
  parentId?: string | null;
  /** 仅 parentType=stage 时有阶段名。 */
  stage?: string | null;
  /** kind=file 时的原始或生成文件名。 */
  fileName?: string | null;
  mimeType?: string | null;
  /** 文件字节数。文本为 null。 */
  size?: number | null;
  /** 下载原始字节的路径，例如 /api/documents/:id/content。需要登录。 */
  contentUrl?: string;
}

// ============ 需求 ============

export interface Requirement {
  id: string;
  projectId: string;
  title: string;
  description: string;
  gitBranch: string;
  gitRepoUrl?: string;
  assigneeId?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'blocked';
  stages: RequirementStage[];
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/** 发布状态。和旧文档正文的就地修改不是同一套记录。 */
export type PublishStatus = 'drafting' | 'completed' | 'abandoned' | 'superseded';

export interface DocumentVersion {
  id: string;
  documentId: string;
  version: number;
  status: PublishStatus;
  summary: string | null;
  body: string | null;
  unverified: string | null;
  needsConfirmation: string | null;
  createdAt: Date | string | null;
  updatedAt: Date | string | null;
}

/** 带发布版本的文档。version 是默认阅读用的最新已完成版本。 */
export interface VersionedDocument {
  id: string;
  projectId: string;
  requirementId: string | null;
  stage: string | null;
  authorId: string;
  authorName?: string | null;
  authorEmail?: string | null;
  role: string | null;
  title: string;
  createdAt: Date | string | null;
  updatedAt: Date | string | null;
  version: DocumentVersion | null;
  draft?: DocumentVersion | null;
}

/** 阶段待办。只在某个阶段发布已完成版本后，由服务器写给下一阶段。 */
export type StageTodoStatus = 'open' | 'done';

export interface StageTodo {
  id: string;
  requirementId: string;
  requirementTitle: string;
  stage: string;
  role: string;
  status: StageTodoStatus;
  sourceVersionId: string;
  sourceDocumentId: string;
  sourceDocumentTitle: string;
  sourceVersion: number;
  sourceSummary: string | null;
  sourceStatus: string | null;
}

// ============ Git 进度 ============

export interface GitProgress {
  id: string;
  requirementId: string;
  userId: string;
  branch: string;
  repoPath: string;
  commitHash: string;
  commitMessage: string;
  timestamp: Date;
}

// ============ 问题和协作 ============

export interface Subscription {
  id: string;
  projectId: string;
  subscriberId: string;
  targetUserId: string | null;
  targetRole: string | null;
  requirementId: string | null;
  createdAt: Date | string | null;
}

export interface AppNotification {
  id: string;
  messageId: string;
  userId: string;
  readAt: string | null;
  createdAt: string | null;
  projectId: string;
  projectName: string;
  kind: 'publish' | 'note';
  summary: string;
  requirementId: string | null;
  requirementTitle: string | null;
  stage: string | null;
  authorId: string;
  authorName: string;
  authorRole: string | null;
  documentVersionId: string | null;
  versionNumber: number | null;
}

export interface Issue {
  id: string;
  projectId: string;
  requirementId?: string;
  title: string;
  description: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  status: 'open' | 'in_progress' | 'resolved' | 'closed';
  createdBy: string;
  assignedTo?: string;
  createdByAI: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface IssueReply {
  id: string;
  issueId: string;
  userId: string;
  content: string;
  createdByAI: boolean;
  createdAt: Date;
}

// ============ WebSocket 事件 ============

export enum WSEventType {
  // 项目事件
  ProjectCreated = 'project:created',
  ProjectUpdated = 'project:updated',
  ProjectDeleted = 'project:deleted',

  // 文档事件
  DocumentCreated = 'document:created',
  DocumentUpdated = 'document:updated',
  DocumentDeleted = 'document:deleted',

  // 文件夹事件（资料库树/列表实时刷新）
  FolderCreated = 'folder:created',
  FolderUpdated = 'folder:updated',
  FolderDeleted = 'folder:deleted',
  
  // 需求事件
  RequirementCreated = 'requirement:created',
  RequirementUpdated = 'requirement:updated',
  RequirementStatusChanged = 'requirement:status_changed',
  RequirementDeleted = 'requirement:deleted',
  
  // Git 进度事件
  GitProgressUpdated = 'git:progress_updated',
  
  // 问题事件
  IssueCreated = 'issue:created',
  IssueUpdated = 'issue:updated',
  IssueReplied = 'issue:replied',
  IssueDeleted = 'issue:deleted',
  
  // 团队事件（改名等）
  TeamUpdated = 'team:updated',

  // 系统事件
  UserJoined = 'user:joined',
  UserLeft = 'user:left',
  // 成员资料变化（昵称、头像、角色、个人 Bot 席位名称），推给该用户所在的每个团队
  UserUpdated = 'user:updated',

  DocumentPublished = 'document.published',
  NotificationCreated = 'notification.created',

  // AI 进度回填 / 待回填状态变化（report_progress、读取登记、提醒）
  ProgressUpdated = 'progress:updated',

  // 项目聊天 / Agent 席位 / Runner 任务事件
  ChatMessageCreated = 'chat:message_created',
  ChatReactionUpdated = 'chat:reaction_updated',
  ChatTypingUpdated = 'chat:typing_updated',
  MemberPresence = 'member:presence',
  BotAvatarUpdated = 'agent_seat:avatar',
  AgentSeatPresence = 'agent_seat:presence',
  RunnerTaskUpdated = 'runner:task_updated',
  RunnerTaskAssigned = 'runner:task_assigned',
  RunnerTaskDispatch = 'runner:task_dispatch',
  RunnerCancel = 'runner:cancel'
}

export interface WSEvent<T = any> {
  type: WSEventType;
  teamId: string;
  projectId?: string;
  payload: T;
  timestamp: Date;
  userId?: string;
  // 新增: 用于客户端聚合通知时标识来源
  serverUrl?: string;
  teamName?: string;
}

// ============ API 请求/响应 ============

export interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
}

export interface PaginationParams {
  page?: number;
  limit?: number;
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

// ============ 权限 ============

export interface PermissionCheck {
  userId: string;
  resourceType: 'document' | 'project' | 'requirement' | 'issue';
  resourceId: string;
  action: 'read' | 'write' | 'delete' | 'admin';
}

export interface PermissionResult {
  allowed: boolean;
  reason?: string;
}

// ============ 邀请系统 ============

export interface Invite {
  id: string;
  teamId: string;
  code: string;
  createdBy: string;
  expiresAt?: Date;
  maxUses?: number;
  currentUses: number;
  createdAt: Date;
}

// ============ 个人 Bot、静默反应与 #话题 (v0.6.2) ============

export type BotDisplayIdentityMode = 'bot' | 'account';

export type BotTaskDecisionStatus =
  | 'pending_claim'
  | 'in_progress'
  | 'ready_for_review'
  | 'approved'
  | 'dismissed';

export interface ChatMessageReaction {
  id?: string;
  messageId: string;
  emoji: string;
  code: string;
  label: string;
  actorType: 'user' | 'agent_seat';
  actorUserId?: string | null;
  actorSeatId?: string | null;
  actorName: string;
  taskId?: string | null;
  createdAt?: string | null;
}

export interface ChatTopic {
  id: string;
  projectId: string;
  name: string;
  messageCount: number;
  lastUsedAt: string | null;
  createdAt: string | null;
}

export interface PersonalBotTask {
  id: string;
  taskId: string;
  projectId: string;
  projectName?: string | null;
  teamId: string;
  seatId: string;
  seatDisplayName?: string | null;
  seatHandle?: string | null;
  ownerUserId: string;
  triggerMessageId: string;
  triggerContent?: string | null;
  triggerSenderName?: string | null;
  triggerTopics?: string[];
  status: string;
  decisionStatus: BotTaskDecisionStatus;
  summary: string | null;
  resultMarkdown: string | null;
  resultDocId: string | null;
  claimedBy: string | null;
  claimedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
}

// ============ 聊天回复中状态（人类与 AI/Agent） ============

export interface ChatTypingActor {
  actorKey: string;
  userId: string;
  displayName: string;
  avatarUrl?: string | null;
  isAgent: boolean;
  agentSeatId?: string | null;
  statusText?: string | null;
  replyToMessageId?: string | null;
  updatedAt: string;
  expiresAt: string;
}

export interface ChatTypingUpdatePayload {
  projectId: string;
  actors: ChatTypingActor[];
}
