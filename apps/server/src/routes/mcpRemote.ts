import { Router, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { getServerVersion } from '../config';
import {
  McpAuthenticatedRequest,
  authenticateMcpBearerMiddleware
} from '../mcp/oauth';
import {
  EventsTransportDeps,
  McpJsonRpcError,
  handleEventsList,
  handleEventsSubscribe,
  handleEventsUnsubscribe
} from '../mcp/events';
import { callRemoteMcpTool, listRemoteMcpTools } from '../mcp/remoteTools';

const SUPPORTED_PROTOCOL_VERSIONS = ['2026-07-28', '2025-06-18', '2025-03-26', '2024-11-05'];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function makeJsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function makeJsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: Record<string, unknown>
) {
  return {
    jsonrpc: '2.0',
    id,
    error: data ? { code, message, data } : { code, message }
  };
}


function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clipLogText(value: unknown, max = 200): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/** Parameter key names only — never values, tokens, secrets, or callback URLs. */
function collectMcpLogKeys(params: Record<string, unknown>): {
  paramKeys: string[];
  argumentKeys?: string[];
  deliveryKeys?: string[];
} {
  const out: { paramKeys: string[]; argumentKeys?: string[]; deliveryKeys?: string[] } = {
    paramKeys: Object.keys(params)
  };
  if (isPlainObject(params.arguments)) out.argumentKeys = Object.keys(params.arguments);
  if (isPlainObject(params.delivery)) out.deliveryKeys = Object.keys(params.delivery);
  return out;
}

function callbackHostFromParams(params: Record<string, unknown>): string | undefined {
  if (!isPlainObject(params.delivery) || typeof params.delivery.url !== 'string') return undefined;
  try {
    const host = new URL(params.delivery.url).hostname;
    return host || undefined;
  } catch {
    return undefined;
  }
}

function mcpLogExtras(method: string, params: Record<string, unknown>): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  if (method === 'tools/call' && typeof params.name === 'string') {
    const toolName = clipLogText(params.name, 120);
    if (toolName) extras.toolName = toolName;
  }
  if (method === 'events/subscribe' || method === 'events/unsubscribe') {
    if (typeof params.name === 'string') {
      const eventName = clipLogText(params.name, 80);
      if (eventName) extras.eventName = eventName;
    }
    const callbackHost = callbackHostFromParams(params);
    if (callbackHost) extras.callbackHost = callbackHost;
  }
  return extras;
}

function logMcpRemote(level: 'info' | 'warn', payload: Record<string, unknown>): void {
  const line = `[mcp-remote] ${JSON.stringify(payload)}`;
  if (level === 'warn') console.warn(line);
  else console.info(line);
}

export function createMcpRemoteRouter(deps?: EventsTransportDeps): Router {
  const router = Router();

  router.post('/', authenticateMcpBearerMiddleware, async (req: McpAuthenticatedRequest, res: Response) => {
    const principal = req.mcpPrincipal!;
    const protocolHeader = String(req.headers['mcp-protocol-version'] || '').trim();
    const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(protocolHeader)
      ? protocolHeader
      : '2025-03-26';

    const existingSessionId = String(req.headers['mcp-session-id'] || '').trim();
    const sessionId = existingSessionId || randomUUID();

    res.setHeader('MCP-Protocol-Version', negotiatedVersion);
    res.setHeader('Mcp-Session-Id', sessionId);

    const body = req.body;
    const isBatch = Array.isArray(body);
    const messages: JsonRpcRequest[] = isBatch ? body : [body];

    if (messages.length === 0 || messages.length > 50) {
      logMcpRemote('warn', {
        method: null,
        status: 'error',
        errorCode: -32600,
        errorMessage: 'Invalid JSON-RPC request batch',
        batchSize: messages.length
      });
      res.status(400).json(makeJsonRpcError(null, -32600, 'Invalid JSON-RPC request batch'));
      return;
    }

    const responses: Array<Record<string, unknown>> = [];

    for (const msg of messages) {
      const startedAt = Date.now();
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        logMcpRemote('warn', {
          method: null,
          status: 'error',
          durationMs: Date.now() - startedAt,
          errorCode: -32600,
          errorMessage: 'Invalid JSON-RPC 2.0 request'
        });
        responses.push(makeJsonRpcError(null, -32600, 'Invalid JSON-RPC 2.0 request'));
        continue;
      }

      const isNotification = msg.id === undefined;
      const id = msg.id ?? null;
      const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};
      const keys = collectMcpLogKeys(params);
      const keyFields = {
        paramKeys: keys.paramKeys,
        ...(keys.argumentKeys ? { argumentKeys: keys.argumentKeys } : {}),
        ...(keys.deliveryKeys ? { deliveryKeys: keys.deliveryKeys } : {})
      };

      // Handle notifications cleanly (no JSON-RPC response body)
      if (isNotification) {
        logMcpRemote('info', {
          method: clipLogText(msg.method, 120),
          notification: true,
          durationMs: Date.now() - startedAt,
          ...keyFields
        });
        continue;
      }

      const responseStart = responses.length;
      try {
        switch (msg.method) {
          case 'initialize': {
            const clientVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : negotiatedVersion;
            const version = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion) ? clientVersion : '2025-03-26';
            res.setHeader('MCP-Protocol-Version', version);
            responses.push(
              makeJsonRpcResult(id, {
                protocolVersion: version,
                capabilities: {
                  tools: {},
                  events: {}
                },
                serverInfo: {
                  name: 'gteam-remote-mcp',
                  version: getServerVersion()
                }
              })
            );
            break;
          }

          case 'server/discover': {
            responses.push(
              makeJsonRpcResult(id, {
                resultType: 'complete',
                supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
                capabilities: {
                  tools: {},
                  events: {}
                },
                serverInfo: {
                  name: 'gteam-remote-mcp',
                  version: getServerVersion()
                }
              })
            );
            break;
          }

          case 'ping': {
            responses.push(makeJsonRpcResult(id, {}));
            break;
          }

          case 'tools/list': {
            responses.push(makeJsonRpcResult(id, { tools: listRemoteMcpTools(principal) }));
            break;
          }

          case 'tools/call': {
            const toolName = String(params.name || '').trim();
            if (!toolName) {
              responses.push(makeJsonRpcError(id, -32602, 'Tool name is required'));
              break;
            }
            const result = await callRemoteMcpTool(principal, toolName, params.arguments);
            responses.push(makeJsonRpcResult(id, result));
            break;
          }

          case 'events/list': {
            responses.push(makeJsonRpcResult(id, handleEventsList(principal)));
            break;
          }

          case 'events/subscribe': {
            const result = await handleEventsSubscribe(principal, params, deps);
            responses.push(makeJsonRpcResult(id, result));
            break;
          }

          case 'events/unsubscribe': {
            const result = await handleEventsUnsubscribe(principal, params);
            responses.push(makeJsonRpcResult(id, result));
            break;
          }

          default: {
            responses.push(makeJsonRpcError(id, -32601, `Method not found: ${msg.method}`));
          }
        }
        const produced = responses.length > responseStart ? responses[responses.length - 1] : undefined;
        const producedError = produced && isPlainObject(produced.error) ? produced.error : null;
        if (producedError) {
          const data = isPlainObject(producedError.data) ? producedError.data : undefined;
          const callbackHost = callbackHostFromParams(params);
          logMcpRemote('warn', {
            method: clipLogText(msg.method, 120),
            status: 'error',
            durationMs: Date.now() - startedAt,
            errorCode: typeof producedError.code === 'number' ? producedError.code : null,
            errorMessage: clipLogText(producedError.message),
            errorReason: typeof data?.reason === 'string' ? clipLogText(data.reason, 80) : null,
            ...keyFields,
            ...mcpLogExtras(msg.method, params),
            ...(callbackHost ? { callbackHost } : {})
          });
        } else {
          logMcpRemote('info', {
            method: clipLogText(msg.method, 120),
            status: 'ok',
            durationMs: Date.now() - startedAt,
            ...keyFields,
            ...mcpLogExtras(msg.method, params)
          });
        }
      } catch (err) {
        if (err instanceof McpJsonRpcError) {
          const reason = err.data && typeof err.data.reason === 'string' ? clipLogText(err.data.reason, 80) : null;
          const callbackHost = callbackHostFromParams(params);
          logMcpRemote('warn', {
            method: clipLogText(msg.method, 120),
            status: 'error',
            durationMs: Date.now() - startedAt,
            errorCode: err.code,
            errorMessage: clipLogText(err.message),
            errorReason: reason,
            ...keyFields,
            ...mcpLogExtras(msg.method, params),
            ...(callbackHost ? { callbackHost } : {})
          });
          responses.push(makeJsonRpcError(id, err.code, err.message, err.data));
        } else {
          const callbackHost = callbackHostFromParams(params);
          logMcpRemote('warn', {
            method: clipLogText(msg.method, 120),
            status: 'error',
            durationMs: Date.now() - startedAt,
            errorCode: -32603,
            errorMessage: 'Internal MCP server error',
            errorReason: null,
            ...keyFields,
            ...(callbackHost ? { callbackHost } : {})
          });
          responses.push(makeJsonRpcError(id, -32603, 'Internal MCP server error'));
        }
      }
    }

    if (responses.length === 0) {
      res.status(202).end();
      return;
    }

    res.setHeader('Content-Type', 'application/json');
    res.status(200).json(isBatch ? responses : responses[0]);
  });

  router.get('/', authenticateMcpBearerMiddleware, (_req, res) => {
    res.setHeader('Allow', 'POST, DELETE');
    res.status(405).json({ error: 'method_not_allowed', error_description: 'Use POST /mcp for Streamable HTTP JSON-RPC' });
  });

  router.delete('/', authenticateMcpBearerMiddleware, (_req, res) => {
    res.status(204).end();
  });

  return router;
}

export default createMcpRemoteRouter();
