#!/usr/bin/env node

import { defaultParentForRole } from './roleFolder.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  InitializeRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  SubscribeRequestSchema,
  Tool,
  UnsubscribeRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import axios, { AxiosInstance } from 'axios';
import { z } from 'zod';
import {
  assertPublishFields,
  applyRepoBootstrap,
  buildCreateDraftApiPayload,
  buildHandoffBody,
  draftSummary,
  localDiffPaths,
  previewRepoBootstrap,
  readTemplate,
  restErrorMessage
} from './specTools.js';
import { assertRegisteredRepo, registerProjectRepo } from './repoGuard.js';
import { CredentialLoader, type LoadedConfig } from './credentialLoader.js';
import { hasTeamsEnv, legacyTeamsFromEnv } from './legacyEnv.js';
import {
  createFolder,
  createFolderTool,
  listFolders,
  listFoldersTool,
  moveFolder,
  moveFolderTool,
  repairDocumentMimes as repairDocumentMimesRequest,
  repairDocumentMimesTool,
  toolTextResult,
  uploadFile,
  uploadFileTool
} from './fileTools.js';
import {
  listGlobalDocs as listGlobalDocsRequest,
  listGlobalDocsTool,
  listProjectLibraryDocs,
  readDoc as readDocRequest,
  readDocTool,
  searchDocs as searchDocsRequest,
  searchDocsTool,
  writeDoc as writeDocRequest,
  writeDocTool
} from './docTools.js';
import {
  ensureAgentSession,
  postAgentHeartbeat,
  type AgentSessionStore
} from './agentSession.js';
import {
  getSharedTaskList as getSharedTaskListRequest,
  getSharedTaskListTool,
  setSharedTaskItem as setSharedTaskItemRequest,
  setSharedTaskItemTool,
  extractShareOrigin
} from './taskListTools.js';
import {
  SERVER_INSTRUCTIONS,
  buildBackfillHint,
  reportProgress,
  reportProgressTool,
  watchItem,
  withBackfillRule,
  type ReportProgressArgs
} from './progressTools.js';
import {
  buildToolsForProfile,
  gteamChatRead,
  gteamChatSend,
  gteamContext,
  gteamRulesSync,
  resolveMcpProfile,
  type McpProfile
} from './compactTools.js';
import {
  BOT_TASKS_RESOURCE_URI,
  BotTaskChannelBridge,
  gteamBotInbox,
  gteamPollBotEvents,
  isChannelModeEnabled
} from './botInboxTools.js';

/**
 * GTeam MCP Server - 多团队支持版本
 * 
 * 架构说明:
 * - 支持连接多个团队（每个团队独立服务器）
 * - 工具接受可选的 team 参数（serverUrl 或 teamName）
 * - 配置默认激活的团队
 * - 提供 list_teams 工具查看所有连接的团队
 */

interface TeamConfig {
  serverUrl: string;
  token: string;
  teamName?: string;
  /** 已登记 AI 成员 ID；与 agentName 二选一，用于签发 AI 令牌并上报动态 */
  agentId?: string;
  /** 已登记 AI 成员名称；也可用环境变量 GTEAM_AGENT_NAME */
  agentName?: string;
}

interface ServerConfig {
  teams: TeamConfig[];
  defaultTeam?: string; // serverUrl 或 teamName
}

export const DEFAULT_API_TIMEOUT_MS = 15_000;

export function resolveApiTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.GTEAM_API_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return DEFAULT_API_TIMEOUT_MS;
}

export class GteamMCPServer {
  private server: Server;
  private config: ServerConfig;
  private apiClients: Map<string, AxiosInstance> = new Map();
  private botTaskBridges: BotTaskChannelBridge[] = [];
  private channelModeEnabled = isChannelModeEnabled();
  private agentSessions: AgentSessionStore = new Map();
  private loader?: CredentialLoader;

  constructor(config: ServerConfig, loader?: CredentialLoader) {
    this.config = config;
    this.loader = loader;
    
    // 为每个团队创建 API 客户端（统一默认超时，防止网络抖动或服务端异常导致 MCP 工具挂死）
    config.teams.forEach((team) => {
      this.apiClients.set(team.serverUrl, this.createApiClient(team));
    });

    this.server = new Server(
      {
        name: 'gteam-multi',
        version: '0.6.9'
      },
      {
        capabilities: {
          tools: {},
          resources: { subscribe: true },
          ...(this.channelModeEnabled ? { experimental: { 'claude/channel': {} } } : {})
        }
      }
    );

    this.setupHandlers();
  }

  private createApiClient(team: TeamConfig): AxiosInstance {
    const api = axios.create({
      baseURL: team.serverUrl,
      timeout: resolveApiTimeoutMs(),
      headers: {
        'Authorization': `Bearer ${team.token}`,
        'Content-Type': 'application/json'
      }
    });
    this.attachAuthReload(api, team.serverUrl);
    return api;
  }

  /**
   * 收到 401 时重新读取凭据库 / 配置文件；若拿到了不同的新令牌，用新令牌把原请求重试一次。
   * 新令牌为空、与发出的令牌相同、或重试后仍 401：不再重试，让 401 原样向上抛（提示令牌已失效）。
   */
  private attachAuthReload(api: AxiosInstance, serverUrl: string) {
    api.interceptors.response.use(
      (response) => response,
      async (error: any) => {
        const original = error?.config as (Record<string, any> & { headers?: any }) | undefined;
        if (
          !this.loader ||
          error?.response?.status !== 401 ||
          !original ||
          original._gteamRetriedAfterReload
        ) {
          throw error;
        }
        const sentToken = bearerToken(original.headers) ??
          this.config.teams.find((t) => t.serverUrl === serverUrl)?.token ?? '';
        let freshToken = '';
        const currentToken = this.config.teams.find((t) => t.serverUrl === serverUrl)?.token ?? '';
        if (currentToken && currentToken !== sentToken) {
          // 同一时刻的其他请求已经重载出新令牌，直接复用，不再重复读取凭据库
          freshToken = currentToken;
        } else {
          try {
            const loaded = await this.loader.reload();
            this.applyLoadedConfig(loaded);
            freshToken = loaded.teams.find((t) => t.serverUrl === serverUrl)?.token ?? '';
          } catch {
            throw error;
          }
        }
        if (!freshToken || freshToken === sentToken) {
          throw error;
        }
        original._gteamRetriedAfterReload = true;
        setAuthorization(original.headers, freshToken);
        return api.request(original as any);
      }
    );
  }

  /** 把重新加载的团队列表和令牌应用到内存配置与 API 客户端。 */
  private applyLoadedConfig(loaded: LoadedConfig) {
    const previous = new Map(this.config.teams.map((team) => [team.serverUrl, team]));
    const nextClients = new Map<string, AxiosInstance>();
    for (const team of loaded.teams) {
      const existing = this.apiClients.get(team.serverUrl);
      const before = previous.get(team.serverUrl);
      if (existing) {
        if (!before || before.token !== team.token) {
          existing.defaults.headers.common['Authorization'] = `Bearer ${team.token}`;
          (existing.defaults.headers as any)['Authorization'] = `Bearer ${team.token}`;
          // 人类令牌换了，之前用旧令牌签发的 AI 会话一并作废
          this.agentSessions.delete(team.serverUrl);
        }
        nextClients.set(team.serverUrl, existing);
      } else {
        nextClients.set(team.serverUrl, this.createApiClient(team as TeamConfig));
      }
    }
    for (const [url] of this.apiClients) {
      if (!nextClients.has(url)) this.agentSessions.delete(url);
    }
    this.apiClients = nextClients;
    this.config = {
      teams: loaded.teams as TeamConfig[],
      defaultTeam: loaded.defaultTeam ?? this.config.defaultTeam
    };
  }

  /** 配置文件有变化时，在处理工具调用前先重新加载团队与令牌。失败时保留上次状态。 */
  async refreshIfConfigChanged(): Promise<void> {
    if (!this.loader || !this.loader.configChanged()) return;
    try {
      this.applyLoadedConfig(await this.loader.reload());
    } catch {
      // 配置文件正在被重写等情况：保留上次可用状态，下次调用或 401 时再试
    }
  }

  /** 仅供测试：按团队取当前 API 客户端。 */
  apiClientForTest(teamIdentifier?: string): AxiosInstance {
    return this.getApiClient(teamIdentifier).api;
  }

  /**
   * SDK 0.5.0 的 initialize 响应还没有 instructions 字段：替换它注册的 initialize 处理器，
   * 在原响应上加 instructions（新协议字段，旧客户端会忽略）。
   */
  private installInstructions() {
    const server = this.server as unknown as { _oninitialize: (request: unknown) => Promise<Record<string, unknown>> };
    this.server.setRequestHandler(InitializeRequestSchema, async (request) => ({
      ...(await server._oninitialize.call(this.server, request)),
      instructions: SERVER_INSTRUCTIONS
    }) as any);
  }

  /** 为已配置的 AI 成员签发/复用令牌，并上报当前工具心跳。失败不影响工具本身。 */
  private async pulseAgentActivity(toolName: string, args?: Record<string, unknown>) {
    try {
      const teamIdentifier = typeof args?.team === 'string' ? args.team : undefined;
      const { api, teamConfig } = this.getApiClient(teamIdentifier);
      const session = await ensureAgentSession(this.agentSessions, api, teamConfig);
      if (!session) return;
      const projectId = typeof args?.projectId === 'string' ? args.projectId : undefined;
      await postAgentHeartbeat(session, teamConfig.serverUrl, {
        status: 'running',
        summary: toolName,
        detail: projectId ? `projectId=${projectId}` : null,
        projectId
      });
      this.agentSessions.set(teamConfig.serverUrl, session);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 不打印令牌或 Authorization
      console.error(`代理动态上报失败: ${message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')}`);
    }
  }

  private getApiClient(teamIdentifier?: string): { api: AxiosInstance; teamConfig: TeamConfig } {
    let serverUrl: string;

    if (!teamIdentifier) {
      // 使用默认团队
      const defaultTeam = this.config.teams.find(
        (t) => t.serverUrl === this.config.defaultTeam || t.teamName === this.config.defaultTeam
      ) || this.config.teams[0];
      
      if (!defaultTeam) {
        throw new Error('未配置任何团队');
      }
      serverUrl = defaultTeam.serverUrl;
    } else {
      // 查找指定的团队
      const team = this.config.teams.find(
        (t) => t.serverUrl === teamIdentifier || t.teamName === teamIdentifier
      );
      
      if (!team) {
        throw new Error(`未找到团队: ${teamIdentifier}`);
      }
      serverUrl = team.serverUrl;
    }

    const api = this.apiClients.get(serverUrl);
    const teamConfig = this.config.teams.find((t) => t.serverUrl === serverUrl)!;
    
    if (!api) {
      throw new Error(`团队 API 客户端未初始化: ${serverUrl}`);
    }

    return { api, teamConfig };
  }

  private setupHandlers() {
    this.installInstructions();
    this.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [
        {
          uri: BOT_TASKS_RESOURCE_URI,
          name: 'GTeam 个人 Bot 待办任务（待我拍板 / 产出）',
          description: '当前用户个人 <昵称>_bot 收到的待认领/待拍板任务列表',
          mimeType: 'application/json'
        }
      ]
    }));

    this.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      if (request.params.uri !== BOT_TASKS_RESOURCE_URI) {
        throw new Error(`未知资源: ${request.params.uri}`);
      }
      const { api } = this.getApiClient();
      const tasks = await gteamBotInbox(api, { action: 'list', status: 'open' });
      return {
        contents: [
          {
            uri: BOT_TASKS_RESOURCE_URI,
            mimeType: 'application/json',
            text: JSON.stringify(tasks, null, 2)
          }
        ]
      };
    });

    this.server.setRequestHandler(SubscribeRequestSchema, async (request) => {
      if (request.params.uri === BOT_TASKS_RESOURCE_URI) {
        for (const bridge of this.botTaskBridges) bridge.setResourceSubscribed(true);
      }
      return {};
    });

    this.server.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
      if (request.params.uri === BOT_TASKS_RESOURCE_URI) {
        for (const bridge of this.botTaskBridges) bridge.setResourceSubscribed(false);
      }
      return {};
    });

    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: this.toolsForProfile(resolveMcpProfile()).map((tool) => ({
          ...tool,
          description: withBackfillRule(tool.description ?? '')
        }))
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        await this.refreshIfConfigChanged();
        if (
          name !== 'list_teams' &&
          name !== 'get_shared_task_list' &&
          name !== 'set_shared_task_item'
        ) {
          await this.pulseAgentActivity(name, args as Record<string, unknown> | undefined);
        }
        switch (name) {
          case 'list_teams':
            return await this.listTeams();
          
          case 'list_projects':
            return await this.listProjects(args as any);
          
          case 'get_project_context':
            return await this.getProjectContext(args as any);
          
          case 'search_docs':
            return await this.searchDocs(args as any);
          
          case 'read_doc':
            return await this.readDoc(args as any);

          case 'list_global_docs':
            return await this.listGlobalDocs(args as any);

          case 'list_requirement_docs':
            return await this.listRequirementDocs(args as any);

          case 'list_my_todos':
            return await this.listMyTodos(args as any);

          case 'get_my_role':
            return await this.getMyRole(args as any);

          case 'set_my_role':
            return await this.setMyRole(args as any);

          case 'create_draft':
            return await this.createDraft(args as any);

          case 'publish':
            return await this.publishDoc(args as any);

          case 'list_messages':
            return await this.listMessages(args as any);
          
          case 'write_doc':
            return await this.writeDoc(args as any);

          case 'create_folder':
            return await this.createFolder(args as any);

          case 'list_folders':
            return await this.listFolders(args as any);

          case 'move_folder':
            return await this.moveFolder(args as any);

          case 'upload_file':
            return await this.uploadFile(args as any);

          case 'repair_document_mimes':
            return await this.repairDocumentMimes(args as any);
          
          case 'list_requirements':
            return await this.listRequirements(args as any);
          
          case 'get_requirement':
            return await this.getRequirement(args as any);
          
          case 'post_issue':
            return await this.postIssue(args as any);
          
          case 'list_issues':
            return await this.listIssues(args as any);
          
          case 'reply_issue':
            return await this.replyIssue(args as any);
          
          case 'get_git_progress':
            return await this.getGitProgress(args as any);

          case 'get_shared_task_list':
            return await this.getSharedTaskList(args as any);

          case 'set_shared_task_item':
            return await this.setSharedTaskItem(args as any);

          case 'report_progress':
            return await this.reportProgressTool(args as any);

          case 'register_project_repo':
            return await this.registerProjectRepoTool(args as any);

          case 'ensure_repo_rules':
            return await this.ensureRepoRulesTool(args as any);

          case 'apply_repo_rules':
            return await this.applyRepoRulesTool(args as any);

          case 'gteam_context': {
            const a = (args ?? {}) as any;
            const { api } = this.getApiClient(a.team);
            const configuredTeams = this.config.teams.map((t) => ({
              serverUrl: t.serverUrl,
              teamName: t.teamName || 'Unknown',
              isDefault: t.serverUrl === this.config.defaultTeam || t.teamName === this.config.defaultTeam
            }));
            return this.textResult(await gteamContext(api, a, configuredTeams));
          }

          case 'gteam_chat_read': {
            const a = (args ?? {}) as any;
            const { api } = this.getApiClient(a.team);
            return this.textResult(await gteamChatRead(api, a));
          }

          case 'gteam_bot_inbox': {
            const a = (args ?? {}) as any;
            const { api } = this.getApiClient(a.team);
            return this.textResult(await gteamBotInbox(api, a));
          }

          case 'gteam_poll_bot_events':
          case 'poll_bot_events': {
            const a = (args ?? {}) as any;
            const { api } = this.getApiClient(a.team);
            return this.textResult(await gteamPollBotEvents(api, a));
          }

          case 'gteam_chat_send': {
            const a = (args ?? {}) as any;
            const { api } = this.getApiClient(a.team);
            return this.textResult(await gteamChatSend(api, a));
          }

          case 'gteam_docs_search': {
            const a = (args ?? {}) as any;
            if (a.scope === 'global' || a.global === true) {
              return await this.listGlobalDocs({ projectId: a.projectId, team: a.team });
            }
            return await this.searchDocs(a);
          }

          case 'gteam_docs_read':
            return await this.readDoc((args ?? {}) as any);

          case 'gteam_docs_write': {
            const a = (args ?? {}) as any;
            if (typeof a.filePath === 'string' && a.filePath.trim()) {
              return await this.uploadFile(a);
            }
            return await this.writeDoc(a);
          }

          case 'gteam_tasks':
            return await this.gteamTasks((args ?? {}) as any);

          case 'gteam_rules_sync': {
            const a = (args ?? {}) as any;
            const { api } = this.getApiClient(a.team);
            return this.textResult(await gteamRulesSync(api, a));
          }

          default:
            throw new Error(`未知工具: ${name}`);
        }
      } catch (error: unknown) {
        return {
          content: [
            {
              type: 'text',
              text: restErrorMessage(error)
            }
          ],
          isError: true
        };
      }
    });
  }

  /** 按 profile 组装工具列表（测试与 ListTools 处理器共用）。 */
  toolsForProfile(profile: McpProfile = resolveMcpProfile()): Tool[] {
    return buildToolsForProfile(this.getTools(), profile);
  }

  private async gteamTasks(args: Record<string, unknown>) {
    const action = args.action;
    const rest = { ...args };
    delete rest.action;
    switch (action) {
      case 'list':
        return await this.getSharedTaskList(rest as any);
      case 'set':
        return await this.setSharedTaskItem(rest as any);
      case 'report_progress':
        return await this.reportProgressTool(rest as any);
      default:
        throw new Error('gteam_tasks 的 action 必须是 list / set / report_progress');
    }
  }

  private getTools(): Tool[] {
    const teamParam = {
      team: {
        type: 'string',
        description: '团队标识（serverUrl 或 teamName），不提供则使用默认团队'
      }
    };

    return [
      {
        name: 'list_teams',
        description: '列出所有已连接的团队',
        inputSchema: {
          type: 'object',
          properties: {},
          required: []
        }
      },
      {
        name: 'list_projects',
        description: '列出指定团队的所有项目',
        inputSchema: {
          type: 'object',
          properties: teamParam,
          required: []
        }
      },
      {
        name: 'get_project_context',
        description: '获取项目的完整上下文：项目信息、版本文档、图书馆可见文档、需求列表',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: '项目 ID' },
            ...teamParam
          },
          required: ['projectId']
        }
      },
      {
        name: searchDocsTool.name,
        description: searchDocsTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...searchDocsTool.inputProperties,
            ...teamParam
          },
          required: [...searchDocsTool.required]
        }
      },
      {
        name: readDocTool.name,
        description: readDocTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...readDocTool.inputProperties,
            ...teamParam
          },
          required: [...readDocTool.required]
        }
      },
      {
        name: listGlobalDocsTool.name,
        description: listGlobalDocsTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...listGlobalDocsTool.inputProperties,
            ...teamParam
          },
          required: [...listGlobalDocsTool.required]
        }
      },
      {
        name: 'list_requirement_docs',
        description: '列出某个需求的文档，可按阶段过滤，默认只返回最新已完成版本',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: '项目组 ID' },
            requirementId: { type: 'string', description: '需求 ID' },
            stage: { type: 'string', description: '阶段名称' },
            ...teamParam
          },
          required: ['projectId', 'requirementId']
        }
      },
      {
        name: 'list_my_todos',
        description: '列出当前用户角色在该项目组中未完成的阶段待办',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: '项目组 ID' },
            ...teamParam
          },
          required: ['projectId']
        }
      },
      {
        name: 'get_my_role',
        description: '查询当前账号在团队里保存的工作角色（产品、UI、后端、前端、全栈、其他）',
        inputSchema: {
          type: 'object',
          properties: {
            teamId: { type: 'string', description: '团队 ID，不提供则使用当前账号最早加入的团队' },
            ...teamParam
          },
          required: []
        }
      },
      {
        name: 'set_my_role',
        description: '设置当前账号在团队里的工作角色，并保存到该账号。不能用此接口给自己开管理员权限',
        inputSchema: {
          type: 'object',
          properties: {
            role: {
              type: 'string',
              enum: ['产品', 'UI', '后端', '前端', '全栈', '其他'],
              description: '工作角色'
            },
            teamId: { type: 'string', description: '团队 ID，不提供则使用当前账号最早加入的团队' },
            ...teamParam
          },
          required: ['role']
        }
      },
      {
        name: 'create_draft',
        description: '用本机 git diff 和会话摘要生成交接/底稿。可挂到指定需求和阶段；若项目组暂无需求，也可省略 requirementId/stage，写成项目组级草稿以便发布与交接。只做草稿，不是写入 gteam-rules 的前提；写规则请先 ensure_repo_rules 预览，用户同意后再 apply_repo_rules。',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: '项目组 ID' },
            requirementId: { type: 'string', description: '需求 ID；与 stage 一起省略时写项目组级草稿' },
            stage: { type: 'string', description: '阶段名称；与 requirementId 一起省略时写项目组级草稿' },
            summary: { type: 'string', description: '这次会话做了什么' },
            title: { type: 'string', description: '草稿标题' },
            repoRoot: { type: 'string', description: '当前仓库根目录，必须由调用方传入，不能使用 MCP 进程目录' },
            ...teamParam
          },
          required: ['projectId', 'summary', 'repoRoot']
        }
      },
      {
        name: 'publish',
        description: '发布草稿。没验证什么和要求确认的点都必须填写',
        inputSchema: {
          type: 'object',
          properties: {
            documentId: { type: 'string', description: '文档 ID' },
            unverified: { type: 'string', description: '没验证什么' },
            needsConfirmation: { type: 'string', description: '需要确认的点' },
            projectId: { type: 'string', description: '项目组 ID，用于首次写入仓库规则' },
            ...teamParam
          },
          required: ['documentId', 'unverified', 'needsConfirmation']
        }
      },
      {
        name: 'list_messages',
        description: '列出当前用户收到的提醒',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: '项目组 ID，用于首次写入仓库规则' },
            ...teamParam
          },
          required: []
        }
      },
      {
        name: writeDocTool.name,
        description: writeDocTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...writeDocTool.inputProperties,
            ...teamParam
          },
          required: [...writeDocTool.required]
        }
      },
      {
        name: createFolderTool.name,
        description: createFolderTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...createFolderTool.inputProperties,
            ...teamParam
          },
          required: [...createFolderTool.required]
        }
      },
      {
        name: listFoldersTool.name,
        description: listFoldersTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...listFoldersTool.inputProperties,
            ...teamParam
          },
          required: [...listFoldersTool.required]
        }
      },
      {
        name: moveFolderTool.name,
        description: moveFolderTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...moveFolderTool.inputProperties,
            ...teamParam
          },
          required: [...moveFolderTool.required]
        }
      },
      {
        name: uploadFileTool.name,
        description: uploadFileTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...uploadFileTool.inputProperties,
            ...teamParam
          },
          required: [...uploadFileTool.required]
        }
      },
      {
        name: repairDocumentMimesTool.name,
        description: repairDocumentMimesTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...repairDocumentMimesTool.inputProperties,
            ...teamParam
          },
          required: [...repairDocumentMimesTool.required]
        }
      },
      {
        name: 'list_requirements',
        description: '列出项目的需求列表',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: '项目 ID' },
            ...teamParam
          },
          required: ['projectId']
        }
      },
      {
        name: 'get_requirement',
        description: '获取需求详情，包括关联的 Git 分支',
        inputSchema: {
          type: 'object',
          properties: {
            requirementId: { type: 'string', description: '需求 ID' },
            ...teamParam
          },
          required: ['requirementId']
        }
      },
      {
        name: 'post_issue',
        description: 'AI 报告问题或向团队提问',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: '项目 ID' },
            requirementId: { type: 'string', description: '相关需求 ID (可选)' },
            title: { type: 'string', description: '问题标题' },
            description: { type: 'string', description: '问题描述' },
            priority: {
              type: 'string',
              enum: ['low', 'medium', 'high', 'urgent'],
              description: '优先级'
            },
            ...teamParam
          },
          required: ['projectId', 'title', 'description']
        }
      },
      {
        name: 'list_issues',
        description: '列出项目的问题列表',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: '项目 ID' },
            status: {
              type: 'string',
              enum: ['open', 'in_progress', 'resolved', 'closed'],
              description: '问题状态'
            },
            ...teamParam
          },
          required: ['projectId']
        }
      },
      {
        name: 'reply_issue',
        description: '回复问题',
        inputSchema: {
          type: 'object',
          properties: {
            issueId: { type: 'string', description: '问题 ID' },
            content: { type: 'string', description: '回复内容' },
            ...teamParam
          },
          required: ['issueId', 'content']
        }
      },
      {
        name: 'get_git_progress',
        description: '获取需求的 Git 进度',
        inputSchema: {
          type: 'object',
          properties: {
            requirementId: { type: 'string', description: '需求 ID' },
            ...teamParam
          },
          required: ['requirementId']
        }
      },
      {
        name: 'register_project_repo',
        description: '把当前本地仓库（从 git remote 读取地址，https/ssh 归一化后比对）登记到指定项目组；已登记则直接返回。登记后只返回规则预览，不写仓库；需用户在对话中同意后再调用 apply_repo_rules。不必先 create_draft 或先建需求。',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: '项目组 ID' },
            repoRoot: { type: 'string', description: '当前仓库根目录，必须由调用方传入' },
            name: { type: 'string', description: '可选显示名；默认取远程路径最后一段' },
            ...teamParam
          },
          required: ['projectId', 'repoRoot']
        }
      },
      {
        name: 'ensure_repo_rules',
        description: '预览将把 gteam-rules 写入当前仓库的哪些文件（.gteam/AGENTS.md、已有 AGENTS.md/CLAUDE.md/.cursorrules 追加、.gitignore 加 .gteam/）。本工具绝不写盘。请把 summary 展示给用户；用户在对话中同意后再调用 apply_repo_rules。不要求 create_draft，也不要求已有需求。',
        inputSchema: {
          type: 'object',
          properties: {
            repoRoot: { type: 'string', description: '当前仓库根目录，必须由调用方传入' },
            ...teamParam
          },
          required: ['repoRoot']
        }
      },
      {
        name: 'apply_repo_rules',
        description: '在用户已于对话中明确同意后，把 gteam-rules 写入当前仓库（创建 .gteam/AGENTS.md 与根 AGENTS.md 链接或副本；已有 CLAUDE.md/.cursorrules 仅追加；.gitignore 加 .gteam/）。written 会包含根 AGENTS.md。未获用户同意前不要调用。不要求 create_draft，也不要求已有需求。',
        inputSchema: {
          type: 'object',
          properties: {
            repoRoot: { type: 'string', description: '当前仓库根目录，必须由调用方传入' },
            ...teamParam
          },
          required: ['repoRoot']
        }
      },
      {
        name: getSharedTaskListTool.name,
        description: getSharedTaskListTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...getSharedTaskListTool.inputProperties
          },
          required: [...getSharedTaskListTool.required]
        }
      },
      {
        name: setSharedTaskItemTool.name,
        description: setSharedTaskItemTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...setSharedTaskItemTool.inputProperties
          },
          required: [...setSharedTaskItemTool.required]
        }
      },
      {
        name: reportProgressTool.name,
        description: reportProgressTool.description,
        inputSchema: {
          type: 'object',
          properties: {
            ...reportProgressTool.inputProperties
          },
          required: [...reportProgressTool.required]
        }
      }
    ];
  }

  // ========== 工具实现 ==========

  private async listTeams() {
    const teams = this.config.teams.map((team) => ({
      serverUrl: team.serverUrl,
      teamName: team.teamName || 'Unknown',
      isDefault: team.serverUrl === this.config.defaultTeam || team.teamName === this.config.defaultTeam
    }));

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(teams, null, 2)
        }
      ]
    };
  }

  private async listProjects(args: { team?: string }) {
    const { api, teamConfig } = this.getApiClient(args.team);
    const response = await api.get('/api/projects');
    
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            team: teamConfig.teamName || teamConfig.serverUrl,
            projects: response.data.data
          }, null, 2)
        }
      ]
    };
  }

  private async getProjectContext(args: { projectId: string; team?: string }) {
    const { api, teamConfig } = this.getApiClient(args.team);

    const [project, docs, library, requirements] = await Promise.all([
      api.get(`/api/projects/${args.projectId}`),
      api.get(`/api/projects/${args.projectId}/docs?scope=all`),
      listProjectLibraryDocs(api, { projectId: args.projectId }),
      api.get(`/api/projects/${args.projectId}/requirements`)
    ]);

    const context = {
      team: teamConfig.teamName || teamConfig.serverUrl,
      project: project.data.data,
      documents: docs.data.data,
      libraryDocuments: library,
      requirements: requirements.data.data
    };

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(context, null, 2)
        }
      ]
    };
  }

  private async searchDocs(args: { projectId: string; query?: string; partition?: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    return this.textResult(await searchDocsRequest(api, args));
  }

  private textResult(data: unknown) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(data, null, 2)
        }
      ]
    };
  }

  private async readDoc(args: { documentId: string; version?: number; team?: string; projectId?: string }) {
    const { api, teamConfig } = this.getApiClient(args.team);
    const result = await readDocRequest(api, args);
    const document = (result as { document?: Record<string, unknown> }).document ?? {};
    const watched = await watchItem(api, args.documentId, 'document', teamConfig.agentName);
    return this.withHint(this.textResult(result), {
      itemType: 'document',
      itemId: args.documentId,
      title: typeof document.title === 'string' ? document.title : undefined,
      team: args.team,
      markdown: typeof document.content === 'string' ? document.content : typeof document.body === 'string' ? document.body : undefined
    }, watched);
  }

  /** 读条目的结果末尾追加回填提示（第二段文本） */
  private withHint(
    result: { content: Array<{ type: string; text: string }> },
    hint: Parameters<typeof buildBackfillHint>[0],
    watched: boolean
  ) {
    const text = buildBackfillHint(hint) + (watched ? '\n（已登记：回填前桌面端会显示「待回填」。）' : '');
    return { ...result, content: [...result.content, { type: 'text', text }] };
  }

  private async reportProgressTool(args: ReportProgressArgs) {
    const { api, teamConfig } = this.getApiClient(args.team);
    return this.textResult(await reportProgress(api, args, { agentName: teamConfig.agentName }));
  }

  private async listGlobalDocs(args: { projectId: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    return this.textResult(await listGlobalDocsRequest(api, args));
  }

  private async listRequirementDocs(args: { projectId: string; requirementId: string; stage?: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    const params = new URLSearchParams({ scope: 'requirement', requirementId: args.requirementId });
    if (args.stage) params.set('stage', args.stage);
    const response = await api.get(`/api/projects/${args.projectId}/docs?${params}`);
    return this.textResult(response.data.data);
  }

  private async listMyTodos(args: { projectId: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    const response = await api.get(`/api/projects/${args.projectId}/todos`);
    const result = this.textResult(response.data.data);
    const todos: Array<Record<string, unknown>> = Array.isArray(response.data.data) ? response.data.data : [];
    const examples = todos
      .map((todo) => String(todo.requirementId ?? todo.requirement_id ?? ''))
      .filter((id, index, all) => id && all.indexOf(id) === index)
      .slice(0, 5)
      .map((id) => `- report_progress ${JSON.stringify({ itemId: id, itemType: 'requirement', status: 'in_progress', note: '<准备做什么>', ...(args.team ? { team: args.team } : {}) })}`);
    const text = [
      '---',
      '【回填提示】领了其中哪一项，就对它所属的需求调用 report_progress（开工 in_progress，收尾 done + note）。',
      ...examples
    ].join('\n');
    return { ...result, content: [...result.content, { type: 'text', text }] };
  }

  private async getMyRole(args: { teamId?: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    const params = new URLSearchParams();
    if (args.teamId) params.set('teamId', args.teamId);
    const query = params.toString();
    const response = await api.get(`/api/auth/member-role${query ? `?${query}` : ''}`);
    return this.textResult(response.data.data);
  }

  private async setMyRole(args: { role: string; teamId?: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    const response = await api.put('/api/auth/member-role', {
      role: args.role,
      teamId: args.teamId
    });
    return this.textResult(response.data.data);
  }

  private async registerProjectRepoTool(args: {
    projectId: string;
    repoRoot?: string;
    name?: string;
    team?: string;
  }) {
    const { api } = this.getApiClient(args.team);
    const registered = await registerProjectRepo(api, args.projectId, args.repoRoot, args.name);
    const rules = previewRepoBootstrap(registered.root);
    return this.textResult({
      projectId: args.projectId,
      repoRoot: registered.root,
      gitUrl: registered.gitUrl,
      alreadyRegistered: registered.alreadyRegistered,
      repo: registered.repo,
      rules: {
        needed: rules.inspection.needed,
        written: rules.written,
        changes: rules.inspection.changes,
        summary: rules.inspection.summary,
        nextStep: rules.inspection.needed
          ? '请把 summary 展示给用户；用户同意后再调用 apply_repo_rules 写入。本步未改任何仓库文件。'
          : '仓库规则已就绪，无需再写。'
      }
    });
  }

  private async ensureRepoRulesTool(args: { repoRoot?: string; team?: string }) {
    const requested = String(args.repoRoot || '').trim();
    if (!requested) {
      throw new Error('请传入当前仓库根目录 repoRoot，不能使用 MCP 进程的当前目录');
    }
    const preview = previewRepoBootstrap(requested);
    return this.textResult({
      repoRoot: preview.inspection.root,
      needed: preview.inspection.needed,
      written: preview.written,
      changes: preview.inspection.changes,
      summary: preview.inspection.summary,
      nextStep: preview.inspection.needed
        ? '请把 summary 展示给用户，询问是否允许修改该仓库；用户同意后再调用 apply_repo_rules。本工具未写入任何文件。'
        : '仓库规则已就绪，无需再写。'
    });
  }

  private async applyRepoRulesTool(args: { repoRoot?: string; team?: string }) {
    const requested = String(args.repoRoot || '').trim();
    if (!requested) {
      throw new Error('请传入当前仓库根目录 repoRoot，不能使用 MCP 进程的当前目录');
    }
    const applied = applyRepoBootstrap(requested);
    return this.textResult({
      repoRoot: applied.inspection.root,
      needed: applied.inspection.needed,
      written: applied.written,
      changes: applied.inspection.changes,
      summary: applied.inspection.summary
    });
  }

  private async createDraft(args: {
    projectId: string;
    requirementId?: string;
    stage?: string;
    summary: string;
    title?: string;
    repoRoot?: string;
    team?: string;
  }) {
    const { api } = this.getApiClient(args.team);
    const root = await assertRegisteredRepo(api, args.projectId, args.repoRoot);
    const paths = localDiffPaths(root);
    const summary = draftSummary(args.summary, paths);
    const body = buildHandoffBody(readTemplate('handoff.md'), args.summary, paths);
    const payload = buildCreateDraftApiPayload({
      projectId: args.projectId,
      requirementId: args.requirementId,
      stage: args.stage,
      title: args.title || args.summary,
      summary,
      body
    });
    const response = await api.post('/api/docs', payload);
    return this.textResult(response.data.data);
  }

  private async publishDoc(args: {
    documentId: string;
    unverified: string;
    needsConfirmation: string;
    projectId?: string;
    team?: string;
  }) {
    assertPublishFields(args.unverified, args.needsConfirmation);
    const { api } = this.getApiClient(args.team);
    const response = await api.post(`/api/docs/${args.documentId}/publish`, {
      unverified: args.unverified,
      needsConfirmation: args.needsConfirmation
    });
    return this.textResult(response.data.data);
  }

  private async listMessages(args: { projectId?: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    const response = await api.get('/api/notifications');
    return this.textResult(response.data.data);
  }

  private async writeDoc(args: any) {
    const { api } = this.getApiClient(args.team);
    // 新建图书馆文档且没指定位置：默认放进与自己角色同名的目录
    if (args?.partition && !args?.documentId) {
      const { parent, placement } = await defaultParentForRole(api, args);
      const result = await writeDocRequest(api, { ...args, ...parent });
      return this.textResult(placement ? { ...result, placement } : result);
    }
    return this.textResult(await writeDocRequest(api, args));
  }

  private async createFolder(args: {
    projectId: string;
    name: string;
    parentType?: string;
    parentId?: string;
    stage?: string;
    team?: string;
  }) {
    const { api } = this.getApiClient(args.team);
    const { parent, placement } = await defaultParentForRole(api, args as any, { folderName: args.name });
    const result = await createFolder(api, { ...args, ...parent });
    return toolTextResult(placement ? { ...result, placement } : result);
  }

  private async listFolders(args: {
    projectId: string;
    parentType?: string;
    parentId?: string;
    stage?: string;
    team?: string;
  }) {
    const { api } = this.getApiClient(args.team);
    return toolTextResult(await listFolders(api, args));
  }

  private async moveFolder(args: {
    projectId: string;
    folderId: string;
    parentType?: string;
    parentId?: string;
    stage?: string;
    name?: string;
    team?: string;
  }) {
    const { api } = this.getApiClient(args.team);
    return toolTextResult(await moveFolder(api, args));
  }

  private async uploadFile(args: {
    projectId: string;
    filePath?: string;
    parentType?: string;
    parentId?: string;
    stage?: string;
    title?: string;
    fileName?: string;
    mimeType?: string;
    partition?: string;
    metadata?: unknown;
    team?: string;
  }) {
    const { api } = this.getApiClient(args.team);
    const { parent, placement } = await defaultParentForRole(api, args as any);
    const result = await uploadFile(api, { ...args, ...parent });
    return toolTextResult(placement ? { ...(result as any), placement } : result);
  }

  private async repairDocumentMimes(args: { projectId: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    return toolTextResult(await repairDocumentMimesRequest(api, args));
  }

  private async listRequirements(args: { projectId: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    const response = await api.get(`/api/projects/${args.projectId}/requirements`);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(response.data.data, null, 2)
        }
      ]
    };
  }

  private async getRequirement(args: { requirementId: string; team?: string }) {
    const { api, teamConfig } = this.getApiClient(args.team);
    const response = await api.get(`/api/requirements/${args.requirementId}`);
    const data = response.data.data ?? {};
    const watched = await watchItem(api, args.requirementId, 'requirement', teamConfig.agentName);
    return this.withHint({
      content: [
        {
          type: 'text',
          text: JSON.stringify(data, null, 2)
        }
      ]
    }, {
      itemType: 'requirement',
      itemId: args.requirementId,
      title: typeof data.title === 'string' ? data.title : undefined,
      team: args.team
    }, watched);
  }

  private async postIssue(args: any) {
    const { api } = this.getApiClient(args.team);
    const response = await api.post('/api/issues', {
      projectId: args.projectId,
      requirementId: args.requirementId,
      title: args.title,
      description: args.description,
      priority: args.priority || 'medium',
      createdByAI: true
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(response.data.data, null, 2)
        }
      ]
    };
  }

  private async listIssues(args: { projectId: string; status?: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    const params = new URLSearchParams({ projectId: args.projectId });
    if (args.status) {
      params.append('status', args.status);
    }

    const response = await api.get(`/api/issues?${params}`);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(response.data.data, null, 2)
        }
      ]
    };
  }

  private async replyIssue(args: { issueId: string; content: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    const response = await api.post(`/api/issues/${args.issueId}/replies`, {
      content: args.content,
      createdByAI: true
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(response.data.data, null, 2)
        }
      ]
    };
  }

  private async getGitProgress(args: { requirementId: string; team?: string }) {
    const { api } = this.getApiClient(args.team);
    const response = await api.get(`/api/git/progress/${args.requirementId}`);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(response.data.data, null, 2)
        }
      ]
    };
  }
  private async getSharedTaskList(args: { token?: string; url?: string; team?: string }) {
    const teamIdentifier = typeof args.team === 'string' ? args.team : undefined;
    let fallbackBaseUrl: string | undefined;
    try {
      fallbackBaseUrl = this.getApiClient(teamIdentifier).teamConfig.serverUrl;
    } catch {
      fallbackBaseUrl = undefined;
    }
    const data = await getSharedTaskListRequest(args, fallbackBaseUrl);
    const result = toolTextResult(data);
    const documentId = typeof data?.documentId === 'string' ? data.documentId : null;
    if (!documentId) return result;
    // 分享链接指向本机已配置的团队服务器时，才能用成员令牌登记/回填
    const shareOrigin =
      extractShareOrigin(String(args.url ?? '')) ?? extractShareOrigin(String(args.token ?? '')) ?? safeOrigin(fallbackBaseUrl ?? '');
    const team = shareOrigin ? this.config.teams.find((t) => safeOrigin(t.serverUrl) === shareOrigin) : undefined;
    let watched = false;
    if (team) {
      const api = this.apiClients.get(team.serverUrl);
      if (api) watched = await watchItem(api, documentId, 'document', team.agentName);
    }
    return this.withHint(result, {
      itemType: 'document',
      itemId: documentId,
      title: typeof data?.title === 'string' ? data.title : undefined,
      team: team ? (team.teamName || team.serverUrl) : undefined,
      markdown: typeof data?.markdown === 'string' ? data.markdown : undefined,
      shareOnly: !team || !watched
    }, watched);
  }

  private async setSharedTaskItem(args: {
    token?: string;
    url?: string;
    line: number;
    checked?: boolean;
    team?: string;
  }) {
    const teamIdentifier = typeof args.team === 'string' ? args.team : undefined;
    let fallbackBaseUrl: string | undefined;
    try {
      fallbackBaseUrl = this.getApiClient(teamIdentifier).teamConfig.serverUrl;
    } catch {
      fallbackBaseUrl = undefined;
    }
    const data = await setSharedTaskItemRequest(args, fallbackBaseUrl);
    return toolTextResult(data);
  }


  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    for (const team of this.config.teams) {
      const bridge = new BotTaskChannelBridge({
        serverUrl: team.serverUrl,
        getToken: () => this.config.teams.find((t) => t.serverUrl === team.serverUrl)?.token || team.token || null,
        enableClaudeChannel: this.channelModeEnabled,
        onChannelNotification: (note) => {
          void (this.server as any).notification(note).catch(() => {});
        },
        onResourceUpdated: (uri) => {
          void (this.server as any).notification({ method: 'notifications/resources/updated', params: { uri } }).catch(() => {});
        }
      });
      this.botTaskBridges.push(bridge);
      if (this.channelModeEnabled) {
        bridge.start();
      }
    }
    console.error('GTeam MCP Server (多团队) 运行中...');
  }
}

function bearerToken(headers: any): string | undefined {
  if (!headers) return undefined;
  const raw = typeof headers.get === 'function'
    ? headers.get('Authorization')
    : (headers.Authorization ?? headers.authorization);
  if (typeof raw !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : raw.trim();
}

function setAuthorization(headers: any, token: string) {
  if (!headers) return;
  if (typeof headers.set === 'function') headers.set('Authorization', `Bearer ${token}`);
  else headers.Authorization = `Bearer ${token}`;
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// 主函数
export async function main() {
  // 从环境变量读取配置
  // 兼容旧格式：没有 GTEAM_TEAMS 时，允许用 GTEAM_SERVER_URL（+ 可选 GTEAM_TOKEN）启动
  if (!hasTeamsEnv(process.env) && !legacyTeamsFromEnv(process.env)) {
    console.error('错误: 需要设置 GTEAM_TEAMS 环境变量（或旧格式的 GTEAM_SERVER_URL）');
    console.error('格式: [{"serverUrl":"https://team1.com","teamName":"Team1"},...]');
    console.error('令牌保存在系统凭据库，由 gteam-cred 读取，不要写进 mcp.json');
    process.exit(1);
  }

  let config: ServerConfig;
  let loader: CredentialLoader;
  try {
    loader = new CredentialLoader();
    const initial = loader.loadInitial();
    const teams = initial.teams;
    if (teams.some((team) => !team.token)) {
      console.error('错误: 未找到团队令牌，请在 gteam 客户端重新连接。令牌保存在系统凭据库，不写在 mcp.json 里');
      process.exit(1);
    }
    config = {
      teams,
      defaultTeam: initial.defaultTeam || process.env.GTEAM_DEFAULT_TEAM || teams[0]?.serverUrl
    };
  } catch (error) {
    console.error('错误: GTEAM_TEAMS 配置格式不正确');
    process.exit(1);
  }

  const server = new GteamMCPServer(config, loader);
  await server.run();
}
