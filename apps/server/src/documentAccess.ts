import { Response } from 'express';
import { WSEventType } from '@gteam/shared';
import { query } from './db';
import { sendPermission } from './http';
import { loadProjectAccess, sendAccessError } from './access';
import { PermissionChecker } from './permissions';
import { memberPermission } from './memberPermissions';
import { broadcastEvent } from './websocket';
import { mapDocument } from './serialize';

export async function loadDocumentRow(documentId: string) {
  const result = await query('SELECT * FROM documents d WHERE d.id = $1', [documentId]);
  return result.rows[0] || null;
}

/**
 * 文件夹内文档先应用成员权限，未配置时保留项目组成员原有权限。
 * 没放进目录的旧文档仍按分区权限。带 author_id 的发布文档对这个接口保持 404。
 */
export async function authorizeDocument(
  userId: string,
  row: any,
  action: 'read' | 'write' | 'delete',
  res: Response,
  requiresManage = false
): Promise<boolean> {
  if (!row) {
    res.status(404).json({ success: false, error: '文档不存在' });
    return false;
  }
  if (action !== 'read' && !row.author_id && row.partition !== 'personal' && row.owner_id !== userId) {
    const level = await memberPermission(row.project_id, 'document', row.id, userId);
    if (level) {
      if (level === 'manage' || (level === 'write' && action === 'write' && !requiresManage)) return true;
      res.status(403).json({ success: false, error: '成员权限不允许此操作' });
      return false;
    }
  }
  if (row.parent_type && (row.partition !== 'personal' || action === 'read')) {
    if (row.author_id) {
      res.status(404).json({ success: false, error: '文档不存在' });
      return false;
    }
    const access = await loadProjectAccess(userId, row.project_id);
    if (!access.ok) {
      sendAccessError(res, access);
      return false;
    }
    return true;
  }

  const permission = await PermissionChecker.check({
    userId,
    resourceType: 'document',
    resourceId: row.id,
    action
  });
  if (!permission.allowed) {
    sendPermission(res, permission);
    return false;
  }
  if (row.author_id) {
    res.status(404).json({ success: false, error: '文档不存在' });
    return false;
  }
  return true;
}

const MAX_WS_DOCUMENT_CONTENT_CHARS = 32 * 1024;

function compactDocumentWsPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const obj = payload as Record<string, unknown>;
  if (typeof obj.content === 'string' && obj.content.length > MAX_WS_DOCUMENT_CONTENT_CHARS) {
    return { ...obj, content: '', contentTruncated: true };
  }
  return payload;
}

export async function emitDocumentEvent(
  projectId: string,
  type: WSEventType,
  payload: unknown,
  userId?: string,
  knownTeamId?: string
) {
  let teamId = knownTeamId;
  if (!teamId) {
    const projectData = await query('SELECT team_id FROM projects WHERE id = $1', [projectId]);
    if (projectData.rows.length === 0) return;
    teamId = projectData.rows[0].team_id;
  }
  broadcastEvent({
    type,
    teamId: String(teamId),
    projectId,
    payload: compactDocumentWsPayload(payload),
    timestamp: new Date(),
    userId
  });
}

export async function emitDocumentUpdated(row: any, userId?: string) {
  if (!row?.project_id) return;
  await emitDocumentEvent(row.project_id, WSEventType.DocumentUpdated, mapDocument(row), userId);
}
