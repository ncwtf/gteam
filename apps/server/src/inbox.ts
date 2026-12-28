import { WSEventType } from '@gteam/shared';
import { broadcastEvent, pushToUsers } from './websocket';
import { resolveMentionedUserIds } from './mentions';

interface Queryable {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
}

export interface SubscriptionInput {
  subscriberId: string;
  targetUserId: string | null;
  targetRole: string | null;
  requirementId: string | null;
}

export function matchingSubscriberIds(
  authorId: string,
  authorRole: string | null,
  kind: 'publish' | 'note',
  requirementId: string | null,
  subscriptions: SubscriptionInput[]
): string[] {
  const ids = new Set<string>();
  for (const sub of subscriptions) {
    if (!sub.subscriberId || sub.subscriberId === authorId) continue;
    if (sub.requirementId && sub.requirementId !== requirementId) continue;
    const userHit = !!sub.targetUserId && sub.targetUserId === authorId;
    const roleHit = kind === 'publish' && !!sub.targetRole && !!authorRole && sub.targetRole === authorRole;
    const both = !!sub.targetUserId && !!sub.targetRole;
    if (both) {
      if (userHit && roleHit) ids.add(sub.subscriberId);
    } else if (userHit || roleHit) {
      ids.add(sub.subscriberId);
    }
  }
  return [...ids];
}

export interface PublishNotice {
  teamId: string;
  projectId: string;
  projectName: string;
  authorId: string;
  authorName: string;
  authorRole: string | null;
  requirementId: string | null;
  requirementTitle: string | null;
  stage: string | null;
  summary: string;
  documentId: string | null;
  documentVersionId: string | null;
  versionNumber: number | null;
  messageId: string;
  recipientIds: string[];
  notificationIds: string[];
}

function textOrEmpty(value: unknown): string {
  return value == null ? '' : String(value);
}

export async function recordPublishMessage(
  db: Queryable,
  input: {
    projectId: string;
    authorId: string;
    requirementId: string | null;
    stage: string | null;
    documentId: string;
    documentVersionId: string;
    versionNumber: number;
    versionSummary: string | null;
    documentTitle: string;
  }
): Promise<PublishNotice | null> {
  const project = await db.query(
    'SELECT id, name, team_id FROM projects WHERE id = $1',
    [input.projectId]
  );
  if (project.rows.length === 0) return null;
  const author = await db.query('SELECT name FROM users WHERE id = $1', [input.authorId]);
  const member = await db.query(
    'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
    [project.rows[0].team_id, input.authorId]
  );
  let requirementTitle: string | null = null;
  if (input.requirementId) {
    const requirement = await db.query(
      'SELECT title FROM requirements WHERE id = $1',
      [input.requirementId]
    );
    requirementTitle = requirement.rows[0]?.title ?? null;
  }
  const authorName = textOrEmpty(author.rows[0]?.name) || '作者';
  const authorRole = member.rows[0]?.role ?? null;
  const where = requirementTitle || '全局文档';
  const summary = [
    project.rows[0].name,
    where,
    input.stage,
    authorName,
    `版本 ${input.versionNumber}`,
    input.versionSummary || input.documentTitle
  ].filter((part) => part != null && String(part).trim() !== '').join(' · ');

  const message = await db.query(
    `INSERT INTO messages (project_id, author_id, kind, requirement_id, document_version_id, summary)
     VALUES ($1, $2, 'publish', $3, $4, $5) RETURNING *`,
    [input.projectId, input.authorId, input.requirementId, input.documentVersionId, summary]
  );
  const subscriptions = await db.query(
    'SELECT * FROM subscriptions WHERE project_id = $1',
    [input.projectId]
  );
  const recipientIds = matchingSubscriberIds(
    input.authorId,
    authorRole,
    'publish',
    input.requirementId,
    subscriptions.rows.map(mapSubscriptionInput)
  );
  const notificationIds = await insertNotifications(db, message.rows[0].id, recipientIds);
  return {
    teamId: project.rows[0].team_id,
    projectId: input.projectId,
    projectName: project.rows[0].name,
    authorId: input.authorId,
    authorName,
    authorRole,
    requirementId: input.requirementId,
    requirementTitle,
    stage: input.stage,
    summary,
    documentId: input.documentId,
    documentVersionId: input.documentVersionId,
    versionNumber: input.versionNumber,
    messageId: message.rows[0].id,
    recipientIds,
    notificationIds
  };
}

export async function recordNoteMessage(
  db: Queryable,
  input: {
    projectId: string;
    authorId: string;
    requirementId: string | null;
    summary: string;
    mentionedUserIds?: string[];
  }
): Promise<PublishNotice | null> {
  const project = await db.query(
    'SELECT id, name, team_id FROM projects WHERE id = $1',
    [input.projectId]
  );
  if (project.rows.length === 0) return null;
  const author = await db.query('SELECT name FROM users WHERE id = $1', [input.authorId]);
  const member = await db.query(
    'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
    [project.rows[0].team_id, input.authorId]
  );
  let requirementTitle: string | null = null;
  if (input.requirementId) {
    const requirement = await db.query(
      'SELECT title FROM requirements WHERE id = $1',
      [input.requirementId]
    );
    requirementTitle = requirement.rows[0]?.title ?? null;
  }
  const authorName = textOrEmpty(author.rows[0]?.name) || '作者';
  const authorRole = member.rows[0]?.role ?? null;
  const message = await db.query(
    `INSERT INTO messages (project_id, author_id, kind, requirement_id, document_version_id, summary)
     VALUES ($1, $2, 'note', $3, NULL, $4) RETURNING *`,
    [input.projectId, input.authorId, input.requirementId, input.summary]
  );
  const subscriptions = await db.query(
    'SELECT * FROM subscriptions WHERE project_id = $1',
    [input.projectId]
  );
  const members = await db.query(
    `SELECT tm.user_id, u.name
     FROM team_members tm
     JOIN users u ON u.id = tm.user_id
     WHERE tm.team_id = $1`,
    [project.rows[0].team_id]
  );
  const mentioned = resolveMentionedUserIds(
    members.rows.map((row: any) => ({ userId: row.user_id, name: row.name })),
    input.summary,
    input.mentionedUserIds || []
  ).filter((id) => id !== input.authorId);
  const recipientIds = [...new Set([
    ...matchingSubscriberIds(
      input.authorId,
      authorRole,
      'note',
      input.requirementId,
      subscriptions.rows.map(mapSubscriptionInput)
    ),
    ...mentioned
  ])];
  const notificationIds = await insertNotifications(db, message.rows[0].id, recipientIds);
  return {
    teamId: project.rows[0].team_id,
    projectId: input.projectId,
    projectName: project.rows[0].name,
    authorId: input.authorId,
    authorName,
    authorRole,
    requirementId: input.requirementId,
    requirementTitle,
    stage: null,
    summary: input.summary,
    documentId: null,
    documentVersionId: null,
    versionNumber: null,
    messageId: message.rows[0].id,
    recipientIds,
    notificationIds
  };
}

function mapSubscriptionInput(row: any): SubscriptionInput {
  return {
    subscriberId: row.subscriber_id,
    targetUserId: row.target_user_id ?? null,
    targetRole: row.target_role ?? null,
    requirementId: row.requirement_id ?? null
  };
}

async function insertNotifications(db: Queryable, messageId: string, userIds: string[]) {
  const ids: string[] = [];
  for (const userId of userIds) {
    const inserted = await db.query(
      'INSERT INTO notifications (message_id, user_id) VALUES ($1, $2) RETURNING id',
      [messageId, userId]
    );
    if (inserted.rows[0]?.id) ids.push(inserted.rows[0].id);
  }
  return ids;
}

export function emitPublishNotice(notice: PublishNotice, kind: 'publish' | 'note') {
  if (kind === 'publish') {
    // 团队里其他在线成员仍收到 document.published。作者本人不收这条发布提醒。
    broadcastEvent({
      type: WSEventType.DocumentPublished,
      teamId: notice.teamId,
      projectId: notice.projectId,
      payload: {
        documentId: notice.documentId,
        documentVersionId: notice.documentVersionId,
        versionNumber: notice.versionNumber,
        requirementId: notice.requirementId,
        requirementTitle: notice.requirementTitle,
        stage: notice.stage,
        summary: notice.summary,
        title: notice.summary
      },
      timestamp: new Date(),
      userId: notice.authorId
    }, { excludeUserId: notice.authorId });
  }
  const recipientIds = kind === 'publish'
    ? notice.recipientIds.filter((id) => id !== notice.authorId)
    : notice.recipientIds;
  if (recipientIds.length === 0) return;
  pushToUsers(recipientIds, {
    type: WSEventType.NotificationCreated,
    teamId: notice.teamId,
    projectId: notice.projectId,
    payload: {
      notificationId: notice.notificationIds[0] ?? null,
      messageId: notice.messageId,
      kind,
      authorName: notice.authorName,
      authorRole: notice.authorRole,
      requirementTitle: notice.requirementTitle,
      projectName: notice.projectName,
      summary: notice.summary
    },
    timestamp: new Date(),
    userId: notice.authorId
  });
}
