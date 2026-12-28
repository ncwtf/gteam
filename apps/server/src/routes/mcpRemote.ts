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
      res.status(400).json(makeJsonRpcError(null, -32600, 'Invalid JSON-RPC request batch'));
      return;
    }

    const responses: Array<Record<string, unknown>> = [];

    for (const msg of messages) {
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        responses.push(makeJsonRpcError(null, -32600, 'Invalid JSON-RPC 2.0 request'));
        continue;
      }

      const isNotification = msg.id === undefined;
      const id = msg.id ?? null;
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

      // Handle notifications cleanly (no JSON-RPC response body)
      if (isNotification) {
        if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
          continue;
        }
        continue;
      }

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
      } catch (err) {
        if (err instanceof McpJsonRpcError) {
          responses.push(makeJsonRpcError(id, err.code, err.message, err.data));
        } else {
          console.error('Remote MCP method error:', { method: msg.method });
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
