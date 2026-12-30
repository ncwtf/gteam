import { gteamBotInboxTool, gteamPollBotEventsTool } from './botInboxTools.js';
import { gteamDoctorTool } from './doctorTools.js';
import fs from 'node:fs';
import stickers from './stickers.json' with { type: 'json' };
import path from 'node:path';
import type { AxiosInstance } from 'axios';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export type McpProfile = 'compact' | 'full';

export const COMPACT_PROFILE_DEFAULT: McpProfile = 'compact';

export function resolveMcpProfile(env: NodeJS.ProcessEnv = process.env): McpProfile {
  const raw = String(env.GTEAM_MCP_PROFILE ?? '').trim().toLowerCase();
  return raw === 'full' ? 'full' : COMPACT_PROFILE_DEFAULT;
}

export const COMPACT_TOOL_NAMES = [
  'gteam_context',
  'gteam_chat_read',
  'gteam_chat_send',
  'gteam_bot_avatar',
  'gteam_set_replying_status',
  'gteam_docs_search',
  'gteam_docs_read',
  'gteam_docs_write',
  'gteam_tasks',
  'gteam_rules_sync',
  'gteam_bot_inbox',
  'gteam_poll_bot_events',
  'gteam_doctor'
] as const;

export function isCompactToolName(name: string): boolean {
  return (COMPACT_TOOL_NAMES as readonly string[]).includes(name);
}

const teamProperty = {
  type: 'string',
  description: '团队标识（serverUrl 或 teamName），不提供则使用默认团队'
};

export const compactTools: Tool[] = [
  {
    name: 'gteam_context',
    description:
      '自动调用：开始任何任务、切换项目或需要了解当前上下文时先调用。不带 projectId 时列出可用团队与项目；带 projectId 时返回项目上下文、当前用户角色、Agent 席位和 Agent 规则摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID；省略则列出团队与项目' },
        team: teamProperty
      },
      required: []
    }
  },
  {
    name: 'gteam_chat_read',
    description:
      '自动调用：进入项目聊天或需要了解最近讨论、交接、决策时调用，读取项目聊天消息与线程。可用 filter=decisions/artifacts 只看决策或产物消息。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        filter: {
          type: 'string',
          enum: ['all', 'decisions', 'artifacts'],
          description: '消息过滤：all=全部，decisions=需要决策，artifacts=产物/交付'
        },
        limit: { type: 'number', description: '返回条数上限（1-100，默认 50）' },
        before: { type: 'string', description: '分页游标：消息 ID 或 ISO 时间，返回该位置之前的消息' },
        team: teamProperty
      },
      required: ['projectId']
    }
  },
  {
    name: 'gteam_chat_send',
    description:
      '自动调用：需要同步进展、回复用户、交接工作、发布产物或请求决策时调用。回复 @*_bot 任务或以个人 Bot 身份发言时，请传 asBot=true（或 taskId / asAgentSeatId / botId / botHandle），确保消息以 *_bot 身份发出且后续引用能继续路由回该 Bot。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        content: { type: 'string', description: '消息正文（有附件或贴图时可为空）' },
        sticker: { type: 'string', enum: Object.keys(stickers), description: '发送表情包：like 赞、yay 庆祝、idea 灵感、love 爱心。默认以个人 Bot 发送。' },
        stickerPath: { type: 'string', description: '自定义表情包本地图片，与 sticker 二选一，最大 5 MB' },
        replyToMessageId: { type: 'string', description: '引用回复的消息 ID' },
        mentions: { type: 'array', description: '提及的用户或 Agent 席位' },
        attachmentIds: { type: 'array', items: { type: 'string' }, description: '已上传附件 ID 列表' },
        messageKind: {
          type: 'string',
          enum: ['chat', 'handoff', 'decision_needed', 'artifact'],
          description: '消息类型：chat=普通聊天，handoff=交接，decision_needed=待决策，artifact=产物'
        },
        asBot: { type: 'boolean', description: '以当前账号在该项目的个人 *_bot 身份发送' },
        asAgentSeatId: { type: 'string', description: '以指定 Agent 席位 ID 身份发送' },
        botId: { type: 'string', description: 'asAgentSeatId 的别名：个人 Bot 席位 ID' },
        botHandle: { type: 'string', description: '以指定个人 Bot Handle（如 hunter_bot）身份发送' },
        taskId: { type: 'string', description: '关联的 Bot 任务 ID（自动使用该任务的 Bot 身份发送）' },
        runnerTaskId: { type: 'string', description: '由 Runner 任务回写完成时传入活跃任务 ID' },
        team: teamProperty
      },
      required: ['projectId']
    }
  },
  {
    name: 'gteam_bot_avatar',
    description: '更换当前账号在指定项目的个人 Bot 头像。仅修改 Bot，不影响本人头像。绑定真人身份时显示真人头像。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        preset: { type: 'string', enum: Object.keys(stickers), description: '内置机器人头像' },
        filePath: { type: 'string', description: '本地 PNG、JPEG、GIF 或 WebP 图片，最大 5 MB' },
        reset: { type: 'boolean', description: '恢复默认头像。与 preset 和 filePath 三选一。' },
        team: teamProperty
      },
      required: ['projectId']
    }
  },
  {
    name: 'gteam_set_replying_status',
    description:
      '自动调用：AI/Agent 准备在项目群聊中组织回复时调用，向群聊成员展示「AI/Agent 回复中」状态（默认有效 45 秒，最大 120 秒，可重复调用续期）。发送消息（gteam_chat_send）后服务端会自动立即清除；若放弃回复请传 active=false 主动清除。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        active: { type: 'boolean', description: 'true=设置/续期回复中状态（默认），false=立即清除' },
        statusText: { type: 'string', description: '可选状态文案（最多 80 字），如「正在思考回复...」「正在整理代码方案...」' },
        ttlSeconds: { type: 'number', description: '可选超时秒数（5-120，默认 45）' },
        replyToMessageId: { type: 'string', description: '可选正在引用回复的消息 ID' },
        asBot: { type: 'boolean', description: '以当前账号在该项目的个人 *_bot 身份展示（默认按 AI/Agent 处理）' },
        asAgentSeatId: { type: 'string', description: '以指定 Agent 席位 ID 身份展示' },
        botId: { type: 'string', description: 'asAgentSeatId 的别名：个人 Bot 席位 ID' },
        botHandle: { type: 'string', description: '以指定个人 Bot Handle（如 hunter_bot）身份展示' },
        team: teamProperty
      },
      required: ['projectId']
    }
  },
  {
    name: 'gteam_docs_search',
    description:
      '自动调用：需要查找需求、方案、文档、历史决策或项目资料时先调用（默认轻量化只返回 id、title、path、folderId、charCount、updatedAt 与命中片段，不返全文）；传 scope=global 时列出全局文档。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目组 ID' },
        query: { type: 'string', description: '搜索关键词；省略或空则列出可见文档' },
        partition: {
          type: 'string',
          enum: ['personal', 'shared', 'collaborative'],
          description: '仅搜索图书馆指定分区'
        },
        folderPath: { type: 'string', description: '可选：按完整目录路径过滤（如 前端/2026-12-28）' },
        includeContent: { type: 'boolean', description: '是否附带截断正文（默认 false）' },
        limit: { type: 'number', description: '每类结果返回上限（默认 50，最大 200）' },
        offset: { type: 'number', description: '分页偏移量（默认 0）' },
        scope: {
          type: 'string',
          enum: ['all', 'global'],
          description: 'all=全部可见文档（默认），global=只列全局文档'
        },
        team: teamProperty
      },
      required: ['projectId']
    }
  },
  {
    name: 'gteam_docs_read',
    description:
      '自动调用：按需阅读单篇文档内容（支持 documentId 或 projectId + path，支持 offset/limit、startLine/endLine、section 分段读取；HTML 文档默认提取纯文本，raw=true 可看源码）。只读不计入任务领取。',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', description: '文档 ID（与 projectId+path 二选一）' },
        path: { type: 'string', description: '文档完整路径（如 前端/2026-12-28/说明.md），需配合 projectId' },
        version: { type: 'number', description: '版本号（仅版本文档）' },
        projectId: { type: 'string', description: '项目组 ID（按 path 读取或区分文件夹与文档时传入）' },
        offset: { type: 'number', description: '字符偏移量（默认 0）' },
        limit: { type: 'number', description: '本次最多返回字符数（默认 20000，最大 100000）' },
        maxChars: { type: 'number', description: 'limit 的别名' },
        startLine: { type: 'number', description: '起始行号（从 1 开始）' },
        endLine: { type: 'number', description: '结束行号（含）' },
        section: { type: 'string', description: '按 Markdown 标题关键词定位章节' },
        mode: { type: 'string', enum: ['auto', 'text', 'raw'], description: 'HTML 读取模式：auto/text=纯文本（默认），raw=源码' },
        raw: { type: 'boolean', description: 'true 时返回原始 HTML 源码' },
        team: teamProperty
      },
      required: []
    }
  },
  {
    name: 'gteam_docs_write',
    description:
      '写文档或上传 filePath。增量修改图书馆文本时指定 action=append 或 patch，并传 documentId、revision、idempotencyKey 和 content。patch 还需唯一匹配的 oldText。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目组 ID' },
        title: { type: 'string', description: '文档标题' },
        content: { type: 'string', description: 'Markdown 正文' },
        documentId: { type: 'string', description: '更新已有文档时传入' },
        action: { type: 'string', enum: ['append', 'patch'], description: '追加原样文本或替换唯一片段，省略时按普通写入处理' },
        revision: { type: 'integer', minimum: 1, description: '增量编辑时必填，来自最近读取的文档' },
        idempotencyKey: { type: 'string', description: '增量编辑时必填，同一操作重试保持不变' },
        oldText: { type: 'string', description: 'patch 要替换的唯一原文' },
        replaceDocumentId: { type: 'string', description: '上传时明确指定待替代的本人同名文件 ID，旧文件保留' },
        partition: {
          type: 'string',
          enum: ['personal', 'shared', 'collaborative'],
          description: '图书馆分区；省略则写版本草稿'
        },
        summary: { type: 'string', description: '版本草稿摘要' },
        requirementId: { type: 'string', description: '需求 ID' },
        stage: { type: 'string', description: '阶段名称' },
        parentType: {
          type: 'string',
          enum: ['project', 'global', 'requirement', 'stage', 'folder'],
          description: '图书馆文档父级类型'
        },
        parentId: { type: 'string', description: '父级 ID' },
        folderPath: { type: 'string', description: '可选：按完整目录路径定位目标文件夹（如 前端/2026-12-28）' },
        metadata: { type: 'object', description: '图书馆文档元数据' },
        useRoleFolder: { type: 'boolean', description: '未指定位置时是否使用角色同名目录' },
        filePath: { type: 'string', description: '传此字段时改为上传本地文件（upload_file）' },
        fileName: { type: 'string', description: '上传文件名' },
        mimeType: { type: 'string', description: '上传 MIME 类型' },
        team: teamProperty
      },
      required: ['projectId']
    }
  },
  {
    name: 'gteam_tasks',
    description:
      'action=todos 查询本角色阶段待办，空时提示相关图书馆清单。action=list 读取分享任务清单，action=set 更新任务项，action=report_progress 回填进度。长任务先 checkpoints 查看未完成记录，分步 checkpoint 保存进度。中断后读取最新记录，resume 原子接手再执行下一步，勿重复已完成的副作用。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['todos', 'list', 'set', 'report_progress', 'checkpoints', 'checkpoint', 'resume'],
          description: 'todos=查询角色待办，list=读取分享任务清单，set=设置任务项，report_progress=回填进度，checkpoints=查看，checkpoint=保存，resume=接手'
        },
        projectId: { type: 'string', description: '项目组 ID（查询单项目 todos 时必填）' },
        allTeams: { type: 'boolean', description: '跨团队查询角色待办（todos）' },
        token: { type: 'string', description: '分享令牌或完整分享 URL（list/set）' },
        url: { type: 'string', description: '完整分享 URL（list/set）' },
        line: { type: 'number', description: '任务行号（set）' },
        checked: { type: 'boolean', description: '勾选/取消（set）' },
        status: {
          type: 'string',
          description: 'set 时为待办行状态；report_progress 时为 claimed/in_progress/done/blocked/reference'
        },
        checkpointId: { type: 'string', description: '检查点 UUID，首次保存可省略，后续更新或接手时必填。checkpoints 不传 ID 列出未完成的项目任务。' },
        revision: { type: 'integer', minimum: 0, description: '首次保存为 0，更新和接手必须传上次读取的 revision' },
        history: { type: 'boolean', description: '按 ID 查历次快照，最新在前' },
        offset: { type: 'integer', minimum: 0 },
        agentName: { type: 'string', description: '当前执行者显示名' },
        checkpointStatus: { type: 'string', enum: ['active','waiting_human','waiting_deploy','waiting_quota','blocked','handoff','done'], description: 'handoff 或 waiting_quota 允许项目内其他账号接手' },
        snapshot: {
          type: 'object', additionalProperties: false,
          description: '项目成员可见，禁止凭据。首次需 title 和 next，后续仅传变化的字段。接手不会自动执行命令或获得新授权。',
          properties: Object.fromEntries(['title','completed','next','evidence','risks','pendingApproval','version','recordIds']
            .map(key => [key, { type: 'string', maxLength: key === 'title' ? 160 : 4096 }]))
        },
        itemId: { type: 'string', description: '回填用文档或需求 ID，不能用文件夹 ID（report_progress）' },
        itemType: { type: 'string', description: '回填条目类型（report_progress）' },
        note: { type: 'string', description: '进度说明（report_progress）' },
        lineText: { type: 'string', description: '任务行文字（report_progress）' },
        team: teamProperty
      },
      required: ['action']
    }
  },
  {
    name: 'gteam_rules_sync',
    description:
      '自动调用：初始化仓库或需要把项目 Agent 协作规则同步到仓库时调用。从项目获取规则并安全写入 AGENTS.md、CLAUDE.md、.cursor/rules/gteam.mdc（仅允许这三个白名单目标），用 GTEAM 标记包裹并保留用户原有内容；拒绝符号链接与路径越界。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        repoPath: { type: 'string', description: '当前本地仓库根目录' },
        targets: {
          type: 'array',
          items: { type: 'string', enum: ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/gteam.mdc'] },
          description: '要同步的目标文件，省略则使用服务端返回的 targets'
        },
        addGitExclude: {
          type: 'boolean',
          description: '是否把目标路径追加到 .git/info/exclude（默认 true，仅仓库有 .git 目录时）'
        },
        team: teamProperty
      },
      required: ['projectId', 'repoPath']
    }
  }
];

/** compact 配置只暴露 8 个核心工具；full 配置额外暴露全部旧工具；调用时旧工具名始终可用。 */
compactTools.push(gteamBotInboxTool, gteamPollBotEventsTool, gteamDoctorTool);

export function buildToolsForProfile(legacyTools: Tool[], profile: McpProfile): Tool[] {
  if (profile === 'full') {
    const seen = new Set(compactTools.map((tool) => tool.name));
    return [...compactTools, ...legacyTools.filter((tool) => !seen.has(tool.name))];
  }
  return [...compactTools];
}

// ========== API handlers ==========

export interface CompactTeamArgs {
  team?: string;
}

export interface GteamContextArgs extends CompactTeamArgs {
  projectId?: string;
}

export async function gteamContext(
  api: AxiosInstance,
  args: GteamContextArgs = {},
  configuredTeams?: Array<{ serverUrl: string; teamName: string; isDefault: boolean }>
) {
  if (!args.projectId) {
    const projects = await api.get('/api/projects');
    return {
      teams: configuredTeams ?? [],
      projects: projects.data?.data ?? projects.data ?? []
    };
  }
  const projectId = encodeURIComponent(args.projectId);
  const [project, role, seats, rules] = await Promise.all([
    api.get(`/api/projects/${projectId}`),
    api.get('/api/auth/member-role'),
    api.get(`/api/projects/${projectId}/agent-seats`),
    api.get(`/api/projects/${projectId}/agent-rules`)
  ]);
  const rulesData = rules.data?.data ?? rules.data ?? {};
  const markdown = typeof rulesData.markdown === 'string' ? rulesData.markdown : '';
  return {
    projectId: args.projectId,
    project: project.data?.data ?? project.data ?? null,
    role: role.data?.data ?? role.data ?? null,
    agentSeats: seats.data?.data ?? seats.data ?? [],
    rules: {
      version: rulesData.version ?? null,
      targets: Array.isArray(rulesData.targets) ? rulesData.targets : [...ALLOWED_RULE_TARGETS],
      markdownPreview: markdown.length > 800 ? `${markdown.slice(0, 800)}…` : markdown,
      markdownLength: markdown.length
    }
  };
}

export interface GteamChatReadArgs extends CompactTeamArgs {
  projectId: string;
  filter?: 'all' | 'decisions' | 'artifacts';
  limit?: number;
  before?: string;
}

export async function gteamChatRead(api: AxiosInstance, args: GteamChatReadArgs) {
  if (!args?.projectId) throw new Error('缺少项目 ID');
  const params = new URLSearchParams();
  if (args.filter) params.set('filter', args.filter);
  if (args.limit !== undefined && args.limit !== null) params.set('limit', String(args.limit));
  if (args.before) params.set('before', args.before);
  const query = params.toString();
  const response = await api.get(
    `/api/projects/${encodeURIComponent(args.projectId)}/chat/messages${query ? `?${query}` : ''}`
  );
  return response.data?.data ?? response.data;
}

type Sticker = keyof typeof stickers;

async function uploadChatImage(api: AxiosInstance, projectId: string, preset?: Sticker, filePath?: string) {
  if (Number(!!preset) + Number(!!filePath) !== 1) throw new Error('请选择一张图片或一个内置表情');
  let bytes: Buffer;
  let name: string;
  let type: string;
  if (preset) {
    if (!Object.hasOwn(stickers, preset)) throw new Error('未知的表情包');
    bytes = Buffer.from(stickers[preset], 'base64');
    name = 'gteam-sticker-' + preset + '.png';
    type = 'image/png';
  } else {
    const file = path.resolve(filePath!);
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || !stat.size || stat.size > 5 * 1024 * 1024) throw new Error('请选择 5 MB 以内的图片');
    const ext = path.extname(file).toLowerCase().slice(1);
    if (!['png', 'jpeg', 'jpg', 'gif', 'webp'].includes(ext)) throw new Error('图片格式不支持');
    type = 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
    name = 'gteam-sticker.' + ext;
    bytes = await fs.promises.readFile(file);
    const magic = bytes.subarray(0, 12).toString('hex');
    if (!(type === 'image/png' && magic.startsWith('89504e470d0a1a0a')
      || type === 'image/jpeg' && magic.startsWith('ffd8ff')
      || type === 'image/gif' && /^47494638(37|39)61/.test(magic)
      || type === 'image/webp' && /^52494646.{8}57454250/.test(magic))) throw new Error('文件与图片格式不符');
  }
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type }), name);
  const upload = await api.post('/api/projects/' + encodeURIComponent(projectId) + '/chat/attachments', form,
    { headers: { 'Content-Type': 'multipart/form-data' } });
  const id = upload.data?.data?.id;
  if (typeof id !== 'string' || !id) throw new Error('上传图片失败');
  return id;
}

export async function gteamBotAvatar(api: AxiosInstance, args: {
  projectId: string; preset?: Sticker; filePath?: string; reset?: boolean;
}) {
  if (!args.projectId) throw new Error('缺少项目 ID');
  if (args.reset && (args.preset || args.filePath)) throw new Error('重置与更换头像不能同时执行');
  const attachmentId = args.reset === true ? null : await uploadChatImage(api, args.projectId, args.preset, args.filePath);
  const result = await api.put('/api/projects/' + encodeURIComponent(args.projectId) + '/agent-seats/me/avatar', { attachmentId });
  return result.data?.data ?? result.data;
}

export async function taskCheckpoint(api: AxiosInstance, args: Record<string, any>, defaultAgent?: string) {
  if (!args.projectId) throw new Error('检查点需要 projectId');
  const url = '/api/projects/' + encodeURIComponent(args.projectId) + '/checkpoints';
  const { action, checkpointId, revision, offset, history, snapshot, checkpointStatus } = args;
  if (action === 'checkpoints') {
    const result = await api.get(url, { params: { checkpointId, history, offset } });
    return result.data.data;
  }
  const claim = action === 'resume';
  if ((claim || checkpointId || revision) && (!checkpointId || !Number.isInteger(revision) || revision < 0 || (claim && !revision))) {
    throw new Error('请用 checkpoints 读取最新的 checkpointId 和 revision');
  }
  if (snapshot && detectSecretLikeContent(JSON.stringify(snapshot))) throw new Error('检查点中禁止写入凭据');
  const result = await api.post(url, {
    checkpointId, revision, claim, snapshot, status: checkpointStatus, agentName: args.agentName || defaultAgent
  });
  return result.data.data;
}

export interface GteamChatSendArgs extends CompactTeamArgs {
  sticker?: Sticker;
  stickerPath?: string;
  projectId: string;
  content?: string;
  replyToMessageId?: string;
  mentions?: unknown[];
  attachmentIds?: string[];
  messageKind?: 'chat' | 'handoff' | 'decision_needed' | 'artifact';
  asBot?: boolean;
  asAgentSeatId?: string;
  botId?: string;
  botHandle?: string;
  taskId?: string;
  runnerTaskId?: string;
}

export async function gteamChatSend(api: AxiosInstance, args: GteamChatSendArgs) {
  if (!args?.projectId) throw new Error('缺少项目 ID');
  const content = typeof args.content === 'string' ? args.content : '';
  const hasAttachments = Array.isArray(args.attachmentIds) && args.attachmentIds.length > 0;
  const withSticker = !!(args.sticker || args.stickerPath);
  if (!content.trim() && !hasAttachments && !withSticker) {
    throw new Error('消息内容或附件不能为空');
  }
  const body: Record<string, unknown> = { content };
  if (args.replyToMessageId) body.replyToMessageId = args.replyToMessageId;
  if (args.mentions !== undefined) body.mentions = args.mentions;
  if (args.attachmentIds !== undefined) body.attachmentIds = args.attachmentIds;
  if (withSticker) {
    const id = await uploadChatImage(api, args.projectId, args.sticker, args.stickerPath);
    body.attachmentIds = [...(args.attachmentIds ?? []), id];
    if (!args.botId && !args.asAgentSeatId && !args.botHandle && !args.taskId && !args.runnerTaskId) body.asBot = true;
  }
  if (args.messageKind !== undefined) body.messageKind = args.messageKind;
  if (args.asBot !== undefined) body.asBot = args.asBot;
  if (args.asAgentSeatId) body.asAgentSeatId = args.asAgentSeatId;
  if (args.botId) body.botId = args.botId;
  if (args.botHandle) body.botHandle = args.botHandle;
  if (args.taskId) body.taskId = args.taskId;
  if (args.runnerTaskId) body.runnerTaskId = args.runnerTaskId;
  const response = await api.post(
    `/api/projects/${encodeURIComponent(args.projectId)}/chat/messages`,
    body, { headers: { 'X-GTeam-Agent': '1' } }
  );
  return response.data?.data ?? response.data;
}

export interface GteamSetReplyingStatusArgs extends CompactTeamArgs {
  projectId: string;
  active?: boolean;
  statusText?: string;
  ttlSeconds?: number;
  replyToMessageId?: string;
  asBot?: boolean;
  asAgentSeatId?: string;
  botId?: string;
  botHandle?: string;
}

export async function gteamSetReplyingStatus(
  api: AxiosInstance,
  args: GteamSetReplyingStatusArgs
) {
  if (!args?.projectId) throw new Error('缺少项目 ID');
  const body: Record<string, unknown> = {
    active: args.active === undefined ? true : Boolean(args.active),
    isAgent: true
  };
  if (args.statusText !== undefined) body.statusText = args.statusText;
  if (args.ttlSeconds !== undefined) body.ttlSeconds = args.ttlSeconds;
  if (args.replyToMessageId) body.replyToMessageId = args.replyToMessageId;
  if (args.asBot !== undefined) body.asBot = args.asBot;
  if (args.asAgentSeatId) body.asAgentSeatId = args.asAgentSeatId;
  if (args.botId) body.botId = args.botId;
  if (args.botHandle) body.botHandle = args.botHandle;

  const response = await api.post(
    `/api/projects/${encodeURIComponent(args.projectId)}/chat/typing`,
    body
  );
  return response.data?.data ?? response.data;
}

// ========== Rule sync ==========

export const ALLOWED_RULE_TARGETS = ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/gteam.mdc'] as const;
export type AllowedRuleTarget = (typeof ALLOWED_RULE_TARGETS)[number];

export const GTEAM_BLOCK_BEGIN = '<!-- GTEAM:BEGIN -->';
export const GTEAM_BLOCK_END = '<!-- GTEAM:END -->';

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'Bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i },
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/ },
  { name: 'sk- token', re: /\bsk-[A-Za-z0-9_-]{8,}\b/ },
  { name: 'ghp_ token', re: /\bghp_[A-Za-z0-9]{8,}\b/ },
  { name: 'encrypted value', re: /enc:v1:[^\s]*/i }
];

/** 返回命中的敏感模式名称；未命中返回 null。 */
export function detectSecretLikeContent(markdown: string): string | null {
  const text = String(markdown ?? '');
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.re.test(text)) return pattern.name;
  }
  return null;
}

export function assertNoSecretsInRules(markdown: string): void {
  const hit = detectSecretLikeContent(markdown);
  if (hit) {
    throw new Error(`拒绝写入：规则内容疑似包含敏感凭据（${hit}）`);
  }
}

/** 只允许白名单内的相对路径；拒绝绝对路径、反斜杠、空段、. / .. 段和任何其他目标。 */
export function validateRuleTarget(target: unknown): AllowedRuleTarget {
  if (typeof target !== 'string' || target.length === 0) {
    throw new Error('规则目标路径无效');
  }
  if (target.includes('\0') || target.includes('\\')) {
    throw new Error(`拒绝非法规则目标路径: ${target}`);
  }
  if (path.isAbsolute(target) || /^[A-Za-z]:/.test(target)) {
    throw new Error(`拒绝绝对规则目标路径: ${target}`);
  }
  const segments = target.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`拒绝路径穿越或非法规则目标: ${target}`);
  }
  if (!(ALLOWED_RULE_TARGETS as readonly string[]).includes(target)) {
    throw new Error(`规则目标不在白名单内: ${target}（仅允许 ${ALLOWED_RULE_TARGETS.join(', ')}）`);
  }
  return target as AllowedRuleTarget;
}

function lstatOrNull(filePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

function assertInsideRepo(repoRoot: string, resolved: string, label: string): void {
  if (resolved !== repoRoot && !resolved.startsWith(repoRoot + path.sep)) {
    throw new Error(`拒绝写入仓库外部路径: ${label}`);
  }
}

/** 逐段检查目标路径：任何一段是符号链接都立即拒绝；父目录 realpath 必须留在仓库根内。 */
function resolveSafeTargetPath(repoRoot: string, target: AllowedRuleTarget): {
  filePath: string;
  exists: boolean;
} {
  const segments = target.split('/');
  let current = repoRoot;
  let exists = false;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const isLast = index === segments.length - 1;
    const next = path.join(current, segment);
    let stat = lstatOrNull(next);
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new Error(`拒绝写入符号链接路径: ${target}`);
      }
      if (isLast) {
        if (!stat.isFile()) {
          throw new Error(`规则目标不是普通文件: ${target}`);
        }
        exists = true;
      } else if (!stat.isDirectory()) {
        throw new Error(`规则目标父路径不是目录: ${target}`);
      }
    } else if (!isLast) {
      fs.mkdirSync(next);
      stat = lstatOrNull(next);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`拒绝写入符号链接或非法目录: ${target}`);
      }
    }
    if (stat) {
      const real = fs.realpathSync(next);
      assertInsideRepo(repoRoot, real, target);
    }
    current = next;
  }

  // 最后再核对一次父目录真实路径，防止任何链接把文件带出仓库
  const parentDir = path.dirname(current);
  const parentReal = fs.realpathSync(parentDir);
  assertInsideRepo(repoRoot, parentReal, target);
  const parentStat = lstatOrNull(parentDir);
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`拒绝写入符号链接路径: ${target}`);
  }
  if (exists) {
    const fileReal = fs.realpathSync(current);
    assertInsideRepo(repoRoot, fileReal, target);
  }
  return { filePath: current, exists };
}

function writeFileNoFollow(filePath: string, content: string): void {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_TRUNC |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, flags, 0o644);
  try {
    fs.writeFileSync(fd, content, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function buildControlledBlock(markdown: string): string {
  const body = String(markdown).replace(/\r\n/g, '\n').replace(/\s+$/u, '');
  return `${GTEAM_BLOCK_BEGIN}\n${body}\n${GTEAM_BLOCK_END}`;
}

/** 把受控块写入已有/新文件内容：只替换标记之间，完整保留用户在标记外的内容。 */
export function applyControlledBlock(existing: string | null, markdown: string): string {
  const block = buildControlledBlock(markdown);
  const content = existing ?? '';
  const beginIdx = content.indexOf(GTEAM_BLOCK_BEGIN);
  const endIdx = content.indexOf(GTEAM_BLOCK_END);
  if (beginIdx === -1 && endIdx === -1) {
    if (content.length === 0) return `${block}\n`;
    const separator = content.endsWith('\n') ? '\n' : '\n\n';
    return `${content}${separator}${block}\n`;
  }
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
    throw new Error('检测到不完整或损坏的 GTEAM 标记，拒绝修改文件');
  }
  const closingEnd = endIdx + GTEAM_BLOCK_END.length;
  if (content.indexOf(GTEAM_BLOCK_BEGIN, beginIdx + GTEAM_BLOCK_BEGIN.length) !== -1) {
    throw new Error('检测到多个 GTEAM 标记块，拒绝修改文件');
  }
  return `${content.slice(0, beginIdx)}${block}${content.slice(closingEnd)}`;
}

function updateGitExclude(repoRoot: string, targets: string[]): { path: string; added: string[] } | null {
  const gitPath = path.join(repoRoot, '.git');
  const gitStat = lstatOrNull(gitPath);
  // 不跟随符号链接；只接受真实 .git 目录
  if (!gitStat || gitStat.isSymbolicLink() || !gitStat.isDirectory()) return null;
  const infoPath = path.join(gitPath, 'info');
  let infoStat = lstatOrNull(infoPath);
  if (infoStat) {
    if (infoStat.isSymbolicLink() || !infoStat.isDirectory()) return null;
  } else {
    fs.mkdirSync(infoPath);
    infoStat = lstatOrNull(infoPath);
    if (!infoStat || infoStat.isSymbolicLink() || !infoStat.isDirectory()) return null;
  }
  const infoReal = fs.realpathSync(infoPath);
  const gitReal = fs.realpathSync(gitPath);
  if (!infoReal.startsWith(gitReal + path.sep)) return null;

  const excludePath = path.join(infoPath, 'exclude');
  const excludeStat = lstatOrNull(excludePath);
  if (excludeStat && (excludeStat.isSymbolicLink() || !excludeStat.isFile())) return null;
  let existing = '';
  if (excludeStat) {
    existing = fs.readFileSync(excludePath, 'utf8');
    const excludeReal = fs.realpathSync(excludePath);
    const gitRealAgain = fs.realpathSync(gitPath);
    if (!excludeReal.startsWith(gitRealAgain + path.sep)) return null;
  }
  const present = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const added = targets.filter((target) => !present.has(target));
  if (added.length === 0) return { path: excludePath, added: [] };
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n` : existing;
  writeFileNoFollow(excludePath, `${prefix}${added.join('\n')}\n`);
  return { path: excludePath, added };
}

export interface SyncAgentRulesOptions {
  repoPath: string;
  markdown: string;
  targets?: string[];
  addGitExclude?: boolean;
}

export interface SyncAgentRulesResult {
  repoRoot: string;
  targets: AllowedRuleTarget[];
  written: AllowedRuleTarget[];
  unchanged: AllowedRuleTarget[];
  files: Array<{ target: AllowedRuleTarget; path: string; changed: boolean }>;
  gitExclude: { path: string; added: string[] } | null;
}

export function syncAgentRules(options: SyncAgentRulesOptions): SyncAgentRulesResult {
  const requestedRepo = typeof options?.repoPath === 'string' ? options.repoPath.trim() : '';
  if (!requestedRepo) throw new Error('缺少 repoPath（当前仓库根目录）');
  let repoRoot: string;
  try {
    repoRoot = fs.realpathSync(requestedRepo);
  } catch {
    throw new Error(`仓库路径不存在: ${requestedRepo}`);
  }
  const rootStat = fs.statSync(repoRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`仓库路径不是目录: ${requestedRepo}`);
  }

  const markdown = String(options.markdown ?? '');
  if (!markdown.trim()) throw new Error('规则内容为空，拒绝写入');
  assertNoSecretsInRules(markdown);

  const rawTargets =
    Array.isArray(options.targets) && options.targets.length > 0
      ? options.targets
      : [...ALLOWED_RULE_TARGETS];
  const targets = rawTargets.map((target) => validateRuleTarget(target));
  const uniqueTargets = [...new Set(targets)];

  const written: AllowedRuleTarget[] = [];
  const unchanged: AllowedRuleTarget[] = [];
  const files: SyncAgentRulesResult['files'] = [];

  for (const target of uniqueTargets) {
    const { filePath, exists } = resolveSafeTargetPath(repoRoot, target);
    const existing = exists ? fs.readFileSync(filePath, 'utf8') : null;
    const nextContent = applyControlledBlock(existing, markdown);
    const changed = existing === null || existing !== nextContent;
    if (changed) {
      writeFileNoFollow(filePath, nextContent);
      written.push(target);
    } else {
      unchanged.push(target);
    }
    files.push({ target, path: filePath, changed });
  }

  let gitExclude: { path: string; added: string[] } | null = null;
  if (options.addGitExclude !== false) {
    gitExclude = updateGitExclude(repoRoot, uniqueTargets);
  }

  return {
    repoRoot,
    targets: uniqueTargets,
    written,
    unchanged,
    files,
    gitExclude
  };
}

export interface GteamRulesSyncArgs extends CompactTeamArgs {
  projectId: string;
  repoPath: string;
  targets?: string[];
  addGitExclude?: boolean;
}

export async function gteamRulesSync(api: AxiosInstance, args: GteamRulesSyncArgs) {
  if (!args?.projectId) throw new Error('缺少项目 ID');
  if (!args?.repoPath) throw new Error('缺少 repoPath（当前仓库根目录）');
  const response = await api.get(
    `/api/projects/${encodeURIComponent(args.projectId)}/agent-rules`
  );
  const data = response.data?.data ?? response.data ?? {};
  const markdown = typeof data.markdown === 'string' ? data.markdown : '';
  if (!markdown.trim()) throw new Error('服务端未返回 Agent 规则内容');
  const targets =
    Array.isArray(args.targets) && args.targets.length > 0
      ? args.targets
      : Array.isArray(data.targets) && data.targets.length > 0
        ? data.targets
        : [...ALLOWED_RULE_TARGETS];
  // 先校验所有请求目标，再落盘
  targets.forEach((target: unknown) => validateRuleTarget(target));
  const result = syncAgentRules({
    repoPath: args.repoPath,
    markdown,
    targets,
    addGitExclude: args.addGitExclude
  });
  return {
    projectId: args.projectId,
    projectName: data.projectName ?? null,
    version: data.version ?? null,
    ...result
  };
}
