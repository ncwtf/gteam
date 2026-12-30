import { randomUUID } from 'node:crypto';
import { WSEventType } from '@gteam/shared';
import { query } from '../db';
import { memberPermission } from '../memberPermissions';
import { avatarUrlForUser } from '../avatars';
import { isUuid } from '../http';
import { loadProjectAccess } from '../access';
import { broadcastEvent } from '../websocket';
import {
  agentTypingActorKey,
  clearTypingOnMessageSent,
  clearTypingState,
  resolveTypingTtlMs,
  sanitizeTypingStatusText,
  setTypingState
} from '../chatTyping';
import { normalizeBotDisplayIdentityMode, personalBotHandleForName } from '../personalBots';
import type { McpPrincipal } from './oauth';
import {
  McpOAuthScope,
  principalCanAccessProject,
  principalCanUseBot,
  principalHasScope
} from './oauth';
import { JSONRPC_FORBIDDEN, JSONRPC_INVALID_PARAMS, McpJsonRpcError } from './events';

export interface RemoteMcpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface RemoteMcpToolDefinition {
  name: string;
  description: string;
  requiredScope: McpOAuthScope;
  inputSchema: Record<string, unknown>;
  annotations: RemoteMcpToolAnnotations;
}

/**
 * Strictly isolated remote MCP tool catalog.
 * NEVER exposes desktop credential helper, local filesystem, or local git repo tools.
 */
export const REMOTE_MCP_TOOLS: ReadonlyArray<RemoteMcpToolDefinition> = [
  {
    name: 'gteam_list_authorized_scope',
    description: 'List the GTeam team, projects, personal Bots, and OAuth scopes authorized for this remote MCP connection.',
    requiredScope: 'mcp:read',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'gteam_get_project_context',
    description: 'Get lightweight project overview: metadata, folder tree, recent document titles/summaries, and active Bot seats. Use gteam_read_doc to fetch full document content.',
    requiredScope: 'mcp:read',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Authorized GTeam project UUID.' },
        docLimit: { type: 'number', description: 'Maximum recent documents to list (1-50, default 20).' }
      },
      required: ['projectId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'gteam_search_docs',
    description: 'Search documents in an authorized GTeam project by keyword, returning lightweight metadata and matching excerpts.',
    requiredScope: 'mcp:read',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Authorized GTeam project UUID.' },
        query: { type: 'string', description: 'Keyword to search in document titles and content.' },
        limit: { type: 'number', description: 'Maximum results (1-30, default 10).' }
      },
      required: ['projectId', 'query'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'gteam_read_doc',
    description: 'Read a document in an authorized GTeam project by documentId, with optional character offset and limit for chunked reading.',
    requiredScope: 'mcp:read',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Authorized GTeam project UUID.' },
        documentId: { type: 'string', description: 'Document UUID.' },
        offset: { type: 'number', description: 'Optional character offset (default 0).' },
        limit: { type: 'number', description: 'Optional max characters to return (default 12000, max 32000).' }
      },
      required: ['projectId', 'documentId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'gteam_create_doc',
    description: 'Create a new shared or collaborative document inside an authorized GTeam project.',
    requiredScope: 'mcp:docs:write',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Authorized GTeam project UUID.' },
        title: { type: 'string', description: 'Document title.' },
        content: { type: 'string', description: 'Document markdown/text content.' },
        folderId: { type: 'string', description: 'Optional target folder UUID within the project.' },
        partition: {
          type: 'string',
          enum: ['shared', 'collaborative', 'personal'],
          description: 'Document partition (default collaborative).'
        }
      },
      required: ['projectId', 'title', 'content'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'gteam_update_doc',
    description: 'Update the title or content of an existing document inside an authorized GTeam project.',
    requiredScope: 'mcp:docs:write',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Authorized GTeam project UUID.' },
        documentId: { type: 'string', description: 'Document UUID to update.' },
        title: { type: 'string', description: 'Optional updated document title.' },
        content: { type: 'string', description: 'Optional updated document content.' }
      },
      required: ['projectId', 'documentId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'gteam_chat_list',
    description: 'Read recent chat messages (or a specific message by messageId) in an authorized GTeam project to verify sender and thread context.',
    requiredScope: 'mcp:read',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Authorized GTeam project UUID.' },
        messageId: { type: 'string', description: 'Optional specific message UUID to inspect.' },
        limit: { type: 'number', description: 'Maximum recent messages (1-50, default 20).' }
      },
      required: ['projectId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'gteam_chat_reply',
    description: 'Send or quote-reply to a chat message in an authorized GTeam project strictly as an authorized personal Bot. Supply subscriptionId + eventId for idempotent deduplication across webhook retries.',
    requiredScope: 'mcp:chat:write',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Authorized GTeam project UUID.' },
        botId: { type: 'string', description: 'Authorized personal Bot seat UUID to speak as.' },
        content: { type: 'string', description: 'Reply text content.' },
        replyToMessageId: { type: 'string', description: 'Optional chat message UUID being replied to.' },
        taskId: { type: 'string', description: 'Optional agent_runner_tasks UUID to associate and mark completed.' },
        subscriptionId: { type: 'string', description: 'Optional MCP Event subscription ID for reply deduplication.' },
        eventId: { type: 'string', description: 'Optional MCP Event ID for reply deduplication.' }
      },
      required: ['projectId', 'botId', 'content'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'gteam_set_replying_status',
    description:
      'Set, refresh, or clear AI/Agent replying status ("AI/Agent 回复中") in an authorized GTeam project chat so team members know an AI is composing a reply. Call with active=true before generating a reply (default TTL 45s, max 120s), and active=false if aborting. Sending a message via gteam_chat_reply clears this status automatically.',
    requiredScope: 'mcp:chat:write',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Authorized GTeam project UUID.' },
        botId: {
          type: 'string',
          description: 'Optional authorized personal Bot seat UUID. If omitted, auto-selects your authorized Bot seat in this project when available.'
        },
        active: {
          type: 'boolean',
          description: 'true to set/refresh replying status (default), false to clear immediately.'
        },
        statusText: {
          type: 'string',
          description: 'Optional short status text (max 80 chars), e.g. "正在思考回复..." or "正在整理方案...".'
        },
        ttlSeconds: {
          type: 'number',
          description: 'Optional TTL in seconds (5-120, default 45).'
        },
        replyToMessageId: {
          type: 'string',
          description: 'Optional chat message UUID being replied to.'
        }
      },
      required: ['projectId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'gteam_list_tasks',
    description: 'List project requirements and personal Bot runner tasks in an authorized GTeam project.',
    requiredScope: 'mcp:read',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Authorized GTeam project UUID.' },
        status: { type: 'string', description: 'Optional status filter.' },
        limit: { type: 'number', description: 'Maximum items per section (1-50, default 20).' }
      },
      required: ['projectId'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'gteam_report_progress',
    description: 'Report progress or update status on a requirement or Bot task in an authorized GTeam project.',
    requiredScope: 'mcp:tasks:write',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Authorized GTeam project UUID.' },
        requirementId: { type: 'string', description: 'Optional requirement UUID to update.' },
        taskId: { type: 'string', description: 'Optional Bot runner task UUID to update.' },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'completed', 'blocked'],
          description: 'New status.'
        },
        summary: { type: 'string', description: 'Progress summary.' }
      },
      required: ['projectId', 'summary'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  }
];

const TOOL_BY_NAME = new Map(REMOTE_MCP_TOOLS.map((t) => [t.name, t]));

export function listRemoteMcpTools(principal: McpPrincipal) {
  // Return all remote tools allowed by the token's granted scopes (with exact MCP schema & annotations)
  return REMOTE_MCP_TOOLS.filter((t) => principalHasScope(principal, t.requiredScope)).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations
  }));
}

async function assertAuthorizedProject(principal: McpPrincipal, projectId: unknown): Promise<{ projectId: string; teamId: string }> {
  const pid = String(projectId || '').trim();
  if (!isUuid(pid)) {
    throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'projectId must be a valid UUID');
  }
  if (!principalCanAccessProject(principal, pid)) {
    throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Project is outside this OAuth token authorized scope');
  }
  const access = await loadProjectAccess(principal.userId, pid);
  if (!access.ok) {
    throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'User no longer has access to this project');
  }
  return { projectId: pid, teamId: access.access.teamId };
}

function makeTextResult(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2)
      }
    ]
  };
}

export async function callRemoteMcpTool(
  principal: McpPrincipal,
  toolName: string,
  rawArgs: unknown
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const def = TOOL_BY_NAME.get(toolName);
  if (!def) {
    throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, `Unknown remote MCP tool: ${toolName}`);
  }
  if (!principalHasScope(principal, def.requiredScope)) {
    throw new McpJsonRpcError(
      JSONRPC_FORBIDDEN,
      `OAuth token does not grant required scope: ${def.requiredScope}`
    );
  }

  const args = rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {};

  switch (toolName) {
    case 'gteam_list_authorized_scope': {
      const projectIds = Array.from(principal.projectIds);
      const botIds = Array.from(principal.botIds);
      const projectsRes = projectIds.length
        ? await query(
            `SELECT p.id, p.name, p.description, p.team_id, t.name AS team_name
             FROM projects p
             JOIN teams t ON t.id = p.team_id
             JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = $1
             WHERE p.id = ANY($2::uuid[])
             ORDER BY p.name ASC`,
            [principal.userId, projectIds]
          )
        : { rows: [] };
      const botsRes = botIds.length
        ? await query(
            `SELECT id, project_id, display_name, handle, role_label, enabled
             FROM project_agent_seats
             WHERE owner_user_id = $1 AND enabled = TRUE AND id = ANY($2::uuid[])`,
            [principal.userId, botIds]
          )
        : { rows: [] };

      return makeTextResult({
        user: {
          id: principal.userId,
          email: principal.userEmail,
          name: principal.userName
        },
        scopes: Array.from(principal.scopes),
        projects: (projectsRes.rows || []).map((r: any) => ({
          id: String(r.id),
          name: String(r.name),
          description: r.description ?? null,
          teamId: String(r.team_id),
          teamName: String(r.team_name)
        })),
        bots: (botsRes.rows || []).map((r: any) => ({
          id: String(r.id),
          projectId: String(r.project_id),
          displayName: String(r.display_name),
          handle: String(r.handle || personalBotHandleForName(r.display_name, String(r.id))),
          roleLabel: String(r.role_label || '')
        }))
      });
    }

    case 'gteam_get_project_context': {
      const { projectId } = await assertAuthorizedProject(principal, args.projectId);
      const docLimit = Math.min(50, Math.max(1, Number(args.docLimit) || 20));

      const [projRes, foldersRes, docsRes, botsRes] = await Promise.all([
        query(`SELECT id, name, description, team_id, updated_at FROM projects WHERE id = $1`, [projectId]),
        query(
          `SELECT id, name, parent_id FROM folders WHERE project_id = $1 ORDER BY name ASC`,
          [projectId]
        ).catch(() => ({ rows: [] })),
        query(
          `SELECT id, title, partition, updated_at, LEFT(content, 240) AS excerpt
           FROM documents
           WHERE project_id = $1 AND (partition != 'personal' OR owner_id = $2)
           ORDER BY updated_at DESC
           LIMIT $3`,
          [projectId, principal.userId, docLimit]
        ),
        query(
          `SELECT id, display_name, handle, role_label, owner_user_id
           FROM project_agent_seats
           WHERE project_id = $1 AND enabled = TRUE`,
          [projectId]
        )
      ]);

      const proj = projRes.rows?.[0];
      return makeTextResult({
        project: proj
          ? {
              id: String(proj.id),
              name: String(proj.name),
              description: proj.description ?? null,
              updatedAt: proj.updated_at ? new Date(proj.updated_at).toISOString() : null
            }
          : null,
        folders: (foldersRes.rows || []).map((f: any) => ({
          id: String(f.id),
          name: String(f.name),
          parentId: f.parent_id ? String(f.parent_id) : null
        })),
        recentDocs: (docsRes.rows || []).map((d: any) => ({
          id: String(d.id),
          title: String(d.title),
          partition: String(d.partition),
          updatedAt: d.updated_at ? new Date(d.updated_at).toISOString() : null,
          excerpt: String(d.excerpt || '').replace(/\s+/g, ' ').trim()
        })),
        bots: (botsRes.rows || []).map((b: any) => ({
          id: String(b.id),
          displayName: String(b.display_name),
          handle: String(b.handle || personalBotHandleForName(b.display_name, String(b.id))),
          isMine: String(b.owner_user_id) === principal.userId
        }))
      });
    }

    case 'gteam_search_docs': {
      const { projectId } = await assertAuthorizedProject(principal, args.projectId);
      const q = String(args.query || '').trim();
      if (!q) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'query is required');
      const limit = Math.min(30, Math.max(1, Number(args.limit) || 10));
      const pattern = `%${q}%`;

      const res = await query(
        `SELECT id, title, partition, updated_at, LEFT(content, 300) AS excerpt
         FROM documents
         WHERE project_id = $1
           AND (partition != 'personal' OR owner_id = $2)
           AND (title ILIKE $3 OR content ILIKE $3)
         ORDER BY updated_at DESC
         LIMIT $4`,
        [projectId, principal.userId, pattern, limit]
      );

      return makeTextResult({
        projectId,
        query: q,
        results: (res.rows || []).map((d: any) => ({
          id: String(d.id),
          title: String(d.title),
          partition: String(d.partition),
          updatedAt: d.updated_at ? new Date(d.updated_at).toISOString() : null,
          excerpt: String(d.excerpt || '').replace(/\s+/g, ' ').trim()
        }))
      });
    }

    case 'gteam_read_doc': {
      const { projectId } = await assertAuthorizedProject(principal, args.projectId);
      const docId = String(args.documentId || '').trim();
      if (!isUuid(docId)) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'documentId must be a valid UUID');

      const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
      const limit = Math.min(32_000, Math.max(100, Math.floor(Number(args.limit) || 12_000)));

      const res = await query(
        `SELECT id, title, content, partition, owner_id, updated_at
         FROM documents
         WHERE id = $1 AND project_id = $2`,
        [docId, projectId]
      );
      const doc = res.rows?.[0];
      if (!doc) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'Document not found in this project');
      if (doc.partition === 'personal' && String(doc.owner_id) !== principal.userId) {
        throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Cannot read another user personal document');
      }

      const full = String(doc.content || '');
      const chunk = full.slice(offset, offset + limit);
      return makeTextResult({
        id: String(doc.id),
        projectId,
        title: String(doc.title),
        partition: String(doc.partition),
        updatedAt: doc.updated_at ? new Date(doc.updated_at).toISOString() : null,
        totalChars: full.length,
        offset,
        returnedChars: chunk.length,
        hasMore: offset + chunk.length < full.length,
        content: chunk
      });
    }

    case 'gteam_create_doc': {
      const { projectId } = await assertAuthorizedProject(principal, args.projectId);
      const title = String(args.title || '').trim();
      const content = typeof args.content === 'string' ? args.content : '';
      if (!title) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'title is required');
      const partitionRaw = String(args.partition || 'collaborative').trim();
      const partition = ['shared', 'collaborative', 'personal'].includes(partitionRaw)
        ? partitionRaw
        : 'collaborative';
      const folderId = args.folderId ? String(args.folderId).trim() : null;
      if (folderId && !isUuid(folderId)) {
        throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'folderId must be a valid UUID');
      }

      const docId = randomUUID();
      const metadata = folderId ? { folderId } : {};
      const res = await query(
        `INSERT INTO documents (id, project_id, title, content, partition, owner_id, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         RETURNING id, title, partition, created_at, updated_at`,
        [docId, projectId, title.slice(0, 500), content, partition, principal.userId, JSON.stringify(metadata)]
      );
      const row = res.rows?.[0] || { id: docId, title, partition };
      return makeTextResult({
        created: true,
        id: String(row.id),
        projectId,
        title: String(row.title),
        partition: String(row.partition)
      });
    }

    case 'gteam_update_doc': {
      const { projectId } = await assertAuthorizedProject(principal, args.projectId);
      const docId = String(args.documentId || '').trim();
      if (!isUuid(docId)) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'documentId must be a valid UUID');

      const existing = await query(
        `SELECT id, title, content, partition, owner_id FROM documents WHERE id = $1 AND project_id = $2`,
        [docId, projectId]
      );
      const doc = existing.rows?.[0];
      if (!doc) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'Document not found in this project');
      if (doc.partition === 'personal' && String(doc.owner_id) !== principal.userId) {
        throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Cannot modify another user personal document');
      }

      if (doc.owner_id !== principal.userId &&
          await memberPermission(projectId, 'document', docId, principal.userId) === 'read') {
        throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Document is read-only');
      }
      const nextTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 500) : String(doc.title);
      const nextContent = typeof args.content === 'string' ? args.content : String(doc.content);

      await query(
        `UPDATE documents SET title = $1, content = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3 AND project_id = $4`,
        [nextTitle, nextContent, docId, projectId]
      );

      return makeTextResult({
        updated: true,
        id: docId,
        projectId,
        title: nextTitle
      });
    }

    case 'gteam_chat_list': {
      const { projectId } = await assertAuthorizedProject(principal, args.projectId);
      const messageId = args.messageId ? String(args.messageId).trim() : null;
      if (messageId) {
        if (!isUuid(messageId)) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'messageId must be a valid UUID');
        const res = await query(
          `SELECT id, sender_user_id, sender_type, sender_agent_seat_id, sender_name, content, reply_to_message_id, created_at
           FROM chat_messages
           WHERE id = $1 AND project_id = $2`,
          [messageId, projectId]
        );
        const row = res.rows?.[0];
        return makeTextResult({
          projectId,
          messages: row
            ? [{
                id: String(row.id),
                senderUserId: row.sender_user_id ? String(row.sender_user_id) : null,
                senderType: String(row.sender_type),
                senderBotId: row.sender_agent_seat_id ? String(row.sender_agent_seat_id) : null,
                senderName: String(row.sender_name),
                content: String(row.content),
                replyToMessageId: row.reply_to_message_id ? String(row.reply_to_message_id) : null,
                createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
              }]
            : []
        });
      }

      const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));
      const res = await query(
        `SELECT id, sender_user_id, sender_type, sender_agent_seat_id, sender_name, content, reply_to_message_id, created_at
         FROM chat_messages
         WHERE project_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [projectId, limit]
      );
      return makeTextResult({
        projectId,
        messages: (res.rows || []).reverse().map((row: any) => ({
          id: String(row.id),
          senderUserId: row.sender_user_id ? String(row.sender_user_id) : null,
          senderType: String(row.sender_type),
          senderBotId: row.sender_agent_seat_id ? String(row.sender_agent_seat_id) : null,
          senderName: String(row.sender_name),
          content: String(row.content),
          replyToMessageId: row.reply_to_message_id ? String(row.reply_to_message_id) : null,
          createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
        }))
      });
    }

    case 'gteam_chat_reply': {
      const { projectId, teamId } = await assertAuthorizedProject(principal, args.projectId);
      const botId = String(args.botId || '').trim();
      const content = String(args.content || '').trim();
      if (!isUuid(botId)) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'botId must be a valid UUID');
      if (!content) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'content is required');
      if (!principalCanUseBot(principal, botId)) {
        throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Bot is not authorized by this OAuth token');
      }

      // Live DB verification that this Bot seat belongs to the authenticated user & project
      const botRes = await query(
        `SELECT id, display_name, handle, owner_user_id, enabled,
                COALESCE(display_identity_mode, 'bot') AS display_identity_mode
         FROM project_agent_seats
         WHERE id = $1 AND project_id = $2 AND owner_user_id = $3 AND enabled = TRUE`,
        [botId, projectId, principal.userId]
      );
      const bot = botRes.rows?.[0];
      if (!bot) {
        throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Authorized personal Bot seat not found or disabled');
      }

      const replyToMessageId = args.replyToMessageId ? String(args.replyToMessageId).trim() : null;
      if (replyToMessageId && !isUuid(replyToMessageId)) {
        throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'replyToMessageId must be a valid UUID');
      }
      const taskId = args.taskId ? String(args.taskId).trim() : null;
      if (taskId && !isUuid(taskId)) {
        throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'taskId must be a valid UUID');
      }

      // Deduplication via subscriptionId + eventId to prevent duplicate replies on webhook retries
      const subscriptionId = args.subscriptionId ? String(args.subscriptionId).trim() : null;
      const eventId = args.eventId ? String(args.eventId).trim() : null;
      if (subscriptionId && eventId) {
        const dupRes = await query(
          `SELECT message_id FROM mcp_event_reply_dedup WHERE subscription_id = $1 AND event_id = $2`,
          [subscriptionId, eventId]
        );
        if (dupRes.rows?.length) {
          return makeTextResult({
            deduplicated: true,
            messageId: dupRes.rows[0].message_id ? String(dupRes.rows[0].message_id) : null,
            projectId,
            botId
          });
        }
      }

      // Verify parent message belongs to the same project if replyToMessageId given
      let rootThreadId: string | null = null;
      let round = 1;
      if (replyToMessageId) {
        const parentRes = await query(
          `SELECT id, root_thread_id, round FROM chat_messages WHERE id = $1 AND project_id = $2`,
          [replyToMessageId, projectId]
        );
        const parent = parentRes.rows?.[0];
        if (!parent) {
          throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'replyToMessageId not found in this project');
        }
        rootThreadId = parent.root_thread_id ? String(parent.root_thread_id) : String(parent.id);
        round = Number(parent.round || 0) + 1;
      }

      const newMsgId = randomUUID();
      const storedSenderName = String(bot.display_name || bot.handle || 'Bot');
      let effectiveSenderName = storedSenderName;
      let senderAvatarUrl: string | null = null;
      if (normalizeBotDisplayIdentityMode(bot.display_identity_mode) === 'account') {
        try {
          const userRes = await query(
            'SELECT id, name, avatar_storage_key, avatar_updated_at FROM users WHERE id = $1',
            [principal.userId]
          );
          const boundUser = userRes.rows?.[0];
          if (boundUser) {
            if (typeof boundUser.name === 'string' && boundUser.name.trim()) {
              effectiveSenderName = boundUser.name;
            }
            senderAvatarUrl = avatarUrlForUser(
              boundUser.id,
              boundUser.avatar_storage_key,
              boundUser.avatar_updated_at
            );
          }
        } catch {
          // 兼容未模拟 users 查询的测试桩
        }
      }
      const senderName = storedSenderName;

      await query(
        `INSERT INTO chat_messages (
           id, project_id, team_id, sender_user_id, sender_type, sender_agent_seat_id,
           sender_name, content, message_kind, reply_to_message_id, mentions_json,
           attachments_json, root_thread_id, round
         ) VALUES (
           $1, $2, $3, $4, 'agent', $5,
           $6, $7, 'chat', $8, '[]'::jsonb,
           '[]'::jsonb, $9, $10
         )`,
        [
          newMsgId,
          projectId,
          teamId,
          principal.userId,
          botId,
          senderName,
          content,
          replyToMessageId,
          rootThreadId ?? newMsgId,
          round
        ]
      );

      if (subscriptionId && eventId) {
        await query(
          `INSERT INTO mcp_event_reply_dedup (subscription_id, event_id, message_id, project_id, bot_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (subscription_id, event_id) DO NOTHING`,
          [subscriptionId, eventId, newMsgId, projectId, botId]
        );
      }

      if (taskId) {
        await query(
          `UPDATE agent_runner_tasks
           SET status = 'completed', completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND project_id = $2 AND seat_id = $3`,
          [taskId, projectId, botId]
        ).catch(() => {});
      }

      clearTypingOnMessageSent({
        projectId,
        teamId,
        userId: principal.userId,
        senderType: 'agent',
        agentSeatId: botId
      });

      // Broadcast to live desktop/web clients; does NOT trigger MCP Events (senderType === 'agent' loop guard)
      try {
        broadcastEvent({
          type: WSEventType.ChatMessageCreated,
          teamId,
          projectId,
          payload: {
            id: newMsgId,
            projectId,
            senderUserId: principal.userId,
            senderType: 'agent',
            senderAgentSeatId: botId,
            senderName: effectiveSenderName,
            senderAvatarUrl,
            content,
            replyToMessageId,
            createdAt: new Date().toISOString()
          },
          timestamp: new Date(),
          userId: principal.userId
        });
      } catch {
        // Ignore broadcast error in tests
      }

      return makeTextResult({
        sent: true,
        deduplicated: false,
        messageId: newMsgId,
        projectId,
        botId,
        senderName: effectiveSenderName,
        senderAvatarUrl,
        replyToMessageId
      });
    }

    case 'gteam_set_replying_status': {
      const { projectId, teamId } = await assertAuthorizedProject(principal, args.projectId);
      const active = args.active === undefined ? true : Boolean(args.active);
      const requestedBotId = args.botId ? String(args.botId).trim() : '';
      if (requestedBotId && !isUuid(requestedBotId)) {
        throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'botId must be a valid UUID');
      }
      if (requestedBotId && !principalCanUseBot(principal, requestedBotId)) {
        throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Bot is not authorized by this OAuth token');
      }

      const replyToMessageId = args.replyToMessageId ? String(args.replyToMessageId).trim() : null;
      if (replyToMessageId && !isUuid(replyToMessageId)) {
        throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'replyToMessageId must be a valid UUID');
      }

      let bot: any = null;
      if (requestedBotId) {
        const botRes = await query(
          `SELECT id, display_name, handle, owner_user_id, enabled
           FROM project_agent_seats
           WHERE id = $1 AND project_id = $2 AND owner_user_id = $3 AND enabled = TRUE`,
          [requestedBotId, projectId, principal.userId]
        );
        bot = botRes.rows?.[0] || null;
        if (!bot) {
          throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Authorized personal Bot seat not found or disabled');
        }
      } else {
        const seatsRes = await query(
          `SELECT id, display_name, handle, owner_user_id, enabled
           FROM project_agent_seats
           WHERE project_id = $1 AND owner_user_id = $2 AND enabled = TRUE
           ORDER BY created_at ASC`,
          [projectId, principal.userId]
        );
        const seats = (seatsRes.rows || []).filter((row: any) =>
          principalCanUseBot(principal, String(row.id))
        );
        bot = seats[0] || null;
      }

      const resolvedBotId = bot ? String(bot.id) : null;
      if (!active) {
        const actorKey = agentTypingActorKey(principal.userId, resolvedBotId);
        const actors = clearTypingState({ projectId, teamId, actorKey });
        return makeTextResult({
          projectId,
          botId: resolvedBotId,
          active: false,
          actors
        });
      }

      let displayName = bot ? String(bot.display_name || bot.handle || 'AI 助手') : '';
      if (!displayName) {
        const userRes = await query('SELECT name FROM users WHERE id = $1 LIMIT 1', [principal.userId]);
        displayName = String(userRes.rows?.[0]?.name || 'AI 助手');
      }

      const statusText = sanitizeTypingStatusText(args.statusText);
      const ttlMs = resolveTypingTtlMs(true, args.ttlSeconds);
      const { actor, actors } = setTypingState({
        projectId,
        teamId,
        userId: principal.userId,
        displayName,
        isAgent: true,
        agentSeatId: resolvedBotId,
        statusText,
        replyToMessageId,
        ttlMs
      });

      return makeTextResult({
        projectId,
        botId: resolvedBotId,
        active: true,
        actor,
        actors
      });
    }

    case 'gteam_list_tasks': {
      const { projectId } = await assertAuthorizedProject(principal, args.projectId);
      const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));
      const status = args.status ? String(args.status).trim() : null;

      const [reqsRes, botTasksRes] = await Promise.all([
        status
          ? query(
              `SELECT id, title, status, git_branch, updated_at FROM requirements WHERE project_id = $1 AND status = $2 ORDER BY updated_at DESC LIMIT $3`,
              [projectId, status, limit]
            )
          : query(
              `SELECT id, title, status, git_branch, updated_at FROM requirements WHERE project_id = $1 ORDER BY updated_at DESC LIMIT $2`,
              [projectId, limit]
            ),
        query(
          `SELECT id, seat_id, trigger_message_id, status, created_at, completed_at
           FROM agent_runner_tasks
           WHERE project_id = $1 AND owner_user_id = $2
           ORDER BY created_at DESC
           LIMIT $3`,
          [projectId, principal.userId, limit]
        )
      ]);

      return makeTextResult({
        projectId,
        requirements: (reqsRes.rows || []).map((r: any) => ({
          id: String(r.id),
          title: String(r.title),
          status: String(r.status),
          gitBranch: r.git_branch ? String(r.git_branch) : null,
          updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null
        })),
        botTasks: (botTasksRes.rows || []).map((t: any) => ({
          id: String(t.id),
          botId: String(t.seat_id),
          triggerMessageId: t.trigger_message_id ? String(t.trigger_message_id) : null,
          status: String(t.status),
          createdAt: t.created_at ? new Date(t.created_at).toISOString() : null,
          completedAt: t.completed_at ? new Date(t.completed_at).toISOString() : null
        }))
      });
    }

    case 'gteam_report_progress': {
      const { projectId } = await assertAuthorizedProject(principal, args.projectId);
      const summary = String(args.summary || '').trim();
      if (!summary) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'summary is required');
      const status = args.status ? String(args.status).trim() : null;
      const requirementId = args.requirementId ? String(args.requirementId).trim() : null;
      const taskId = args.taskId ? String(args.taskId).trim() : null;

      if (requirementId) {
        if (!isUuid(requirementId)) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'requirementId must be a valid UUID');
        if (status && ['pending', 'in_progress', 'completed', 'blocked'].includes(status)) {
          await query(
            `UPDATE requirements SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND project_id = $3`,
            [status, requirementId, projectId]
          );
        }
      }
      if (taskId) {
        if (!isUuid(taskId)) throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'taskId must be a valid UUID');
        const mappedTaskStatus = status === 'completed' ? 'completed' : status === 'blocked' ? 'failed' : 'running';
        await query(
          `UPDATE agent_runner_tasks
           SET status = $1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2 AND project_id = $3 AND owner_user_id = $4`,
          [mappedTaskStatus, taskId, projectId, principal.userId]
        );
      }

      return makeTextResult({
        recorded: true,
        projectId,
        requirementId,
        taskId,
        status,
        summary
      });
    }

    default:
      throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, `Unsupported tool: ${toolName}`);
  }
}
