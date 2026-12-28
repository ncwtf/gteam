// AI 进度回填：读条目时附回填提示（参数已预填），report_progress 一次调用写到共享可见位置并读回校验。
import { randomUUID } from 'node:crypto';
import type { AxiosInstance } from 'axios';
import { BACKFILL_RULE_SHORT, PROGRESS_STATUSES, type ProgressItemType, type ProgressStatus } from '@gteam/shared';

export const BACKFILL_RULE = BACKFILL_RULE_SHORT;

/** MCP initialize 返回的 instructions：IDE 会放进 AI 的系统提示 */
export const SERVER_INSTRUCTIONS = [
  'gteam 是团队协作空间。默认收工规则：领了任务、做完必须回填（report_progress 或 gteam_tasks action=report_progress）。',
  '1. 开工与查阅（只读不计入领取）：用 gteam_context / gteam_docs_search / gteam_docs_read（或旧别名 get_project_context / search_docs / read_doc / list_folders）查阅上下文与文档。只读参考材料不会触发「待回填」，也无需回填。',
  '2. 领取与开工：明确决定动手处理某条目时，调用 report_progress(status="claimed" 或 "in_progress")。',
  '3. 默认收尾（必须）：调用 report_progress(status="done", note="做了什么、改了哪些文件/提交")；做不下去用 status="blocked" 并写原因。create_draft / publish 仅用于正式需求阶段版本交接，不作为日常收工必需步骤。',
  '4. 连接或登录异常时先调用 gteam_doctor（别名 doctor）自检本机配置与各团队认证状态，绝不打印或写入任何 Token。'
].join('\n');

/** 仅会产生任务领取、状态回填或文档写入的工具保留简短回填提醒；只读工具不附加噪音。 */
export const BACKFILL_REMINDER_TOOLS = new Set<string>([
  'report_progress',
  'gteam_tasks',
  'set_shared_task_item'
]);

export function shouldAttachBackfillRule(toolName: string): boolean {
  return BACKFILL_REMINDER_TOOLS.has(toolName);
}

/** 给写入/回填类工具描述末尾带上简短回填规则（幂等，不重复叠加）。 */
export function withBackfillRule(description: string): string {
  if (description.includes(BACKFILL_RULE)) return description;
  return `${description.trim().replace(/[。.;；,，\s]+$/u, '')}。${BACKFILL_RULE}`;
}

export interface TaskLineHint {
  line: number;
  text: string;
}

/** 从 Markdown 里挑出未完成的任务行（行号从 0 开始，与 set_shared_task_item 一致） */
export function openTaskLines(markdown: string, limit = 8): TaskLineHint[] {
  const out: TaskLineHint[] = [];
  const lines = String(markdown || '').split(/\r?\n/);
  for (let i = 0; i < lines.length && out.length < limit; i += 1) {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+\[ \]\s+(.*)$/.exec(lines[i]);
    if (!m) continue;
    const text = m[1].replace(/<!--[\s\S]*?-->/g, '').trim();
    if (text) out.push({ line: i, text: text.length > 80 ? text.slice(0, 80) : text });
  }
  return out;
}

export interface BackfillHintInput {
  itemType: ProgressItemType;
  itemId: string;
  title?: string;
  team?: string;
  markdown?: string;
  /** 非成员只拿到了分享链接时：report_progress 不可用，退回 set_shared_task_item */
  shareOnly?: boolean;
}

function argsJson(args: Record<string, unknown>): string {
  return JSON.stringify(args);
}

export function buildBackfillHint(input: BackfillHintInput): string {
  const base: Record<string, unknown> = { itemId: input.itemId, itemType: input.itemType };
  if (input.team) base.team = input.team;
  const name = input.title ? `《${input.title}》` : '该条目';
  const lines: string[] = [
    '---',
    `【回填提示】${BACKFILL_RULE}。开工/收尾时对${name}调用（参数已预填，补上 note）：`,
    `- 开工：report_progress ${argsJson({ ...base, status: 'in_progress', note: '<准备做什么>' })}`,
    `- 完成：report_progress ${argsJson({ ...base, status: 'done', note: '<做了什么 / 提交号 / 改了哪些文件>' })}`,
    `- 受阻：report_progress ${argsJson({ ...base, status: 'blocked', note: '<卡在哪里>' })}`,
    `- 只是参考、没做事：report_progress ${argsJson({ ...base, status: 'reference' })}`
  ];
  const tasks = input.markdown ? openTaskLines(input.markdown) : [];
  if (tasks.length > 0) {
    lines.push('针对清单里某一行回填（会在该行下面插一条子项，不改别的行）：');
    for (const task of tasks) {
      lines.push(`- 第 ${task.line} 行「${task.text}」：report_progress ${argsJson({ ...base, line: task.line, lineText: task.text, status: 'done', note: '<…>' })}`);
    }
  }
  if (input.shareOnly) {
    lines.push('（你不是该项目组成员时 report_progress 会被拒绝：改用 set_shared_task_item 勾选该行。）');
  }
  lines.push('回填写进项目组共享的「AI 进度回填」协作文档，全队可见；不要写到私有草稿里。');
  return lines.join('\n');
}

export const reportProgressTool = {
  name: 'report_progress',
  description:
    '回填进度（一次调用）：把「已领取/进行中/完成/受阻/仅参考」和说明写到项目组共享的「AI 进度回填」协作文档；带 line 时还会在该条目那一行下面插入一条子项（只插入、不覆盖别人内容），并读回校验、失败自动重试。读 read_doc / get_requirement / get_shared_task_list 结果末尾的回填提示里参数已预填。',
  inputProperties: {
    itemId: { type: 'string', description: '条目 ID：文档 ID 或需求 ID（回填提示里已给出）' },
    itemType: { type: 'string', enum: ['document', 'requirement'], description: '条目类型，可省略（服务端自动识别）' },
    status: { type: 'string', enum: [...PROGRESS_STATUSES], description: 'claimed=已领取, in_progress=进行中, done=完成, blocked=受阻, reference=仅参考' },
    note: { type: 'string', description: '说明：做了什么 / 提交号 / 卡在哪里。done 和 blocked 必填' },
    line: { type: 'number', description: '可选：清单里的行号（从 0 开始，与 set_shared_task_item 一致）' },
    lineText: { type: 'string', description: '可选：该行文字，用于核对；别人插了行导致行号偏移时按文字找到原行' },
    team: { type: 'string', description: '团队标识（serverUrl 或 teamName），不提供则使用默认团队' }
  },
  required: ['itemId', 'status'] as string[]
};

export interface ReportProgressArgs {
  itemId: string;
  itemType?: ProgressItemType;
  status: ProgressStatus;
  note?: string;
  line?: number;
  lineText?: string;
  team?: string;
}

function httpStatus(error: unknown): number | null {
  const status = (error as { response?: { status?: number } })?.response?.status;
  return typeof status === 'number' ? status : null;
}

function serverError(error: unknown): string {
  const data = (error as { response?: { data?: { error?: string } } })?.response?.data;
  if (data && typeof data.error === 'string') return data.error;
  return error instanceof Error ? error.message : String(error);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface ReportProgressOptions {
  agentName?: string;
  attempts?: number;
  backoffMs?: number;
  clientKey?: string;
}

/**
 * POST /api/progress（clientKey 幂等）→ GET 读回校验；网络错误/5xx/校验失败按同一个 clientKey 重试，
 * 不会写出重复的行。4xx（参数/权限）直接报错不重试。
 */
export async function reportProgress(api: AxiosInstance, args: ReportProgressArgs, options: ReportProgressOptions = {}) {
  if (!args?.itemId) throw new Error('缺少 itemId');
  if (!PROGRESS_STATUSES.includes(args.status)) throw new Error(`status 只能是 ${PROGRESS_STATUSES.join(' / ')}`);
  if ((args.status === 'done' || args.status === 'blocked') && !String(args.note ?? '').trim()) {
    throw new Error('done / blocked 必须写 note（做了什么 / 卡在哪里）');
  }
  const clientKey = options.clientKey ?? `mcp-${randomUUID()}`;
  const attempts = Math.max(1, options.attempts ?? 3);
  const backoff = options.backoffMs ?? 500;
  const body: Record<string, unknown> = {
    itemId: args.itemId,
    status: args.status,
    note: args.note ?? '',
    clientKey
  };
  if (args.itemType) body.itemType = args.itemType;
  if (typeof args.line === 'number') body.line = args.line;
  if (args.lineText) body.lineText = args.lineText;
  if (options.agentName) body.agentName = options.agentName;

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const posted = await api.post('/api/progress', body);
      const data = posted.data?.data;
      const params: Record<string, string> = { itemId: args.itemId, clientKey };
      if (args.itemType) params.itemType = args.itemType;
      const readBack = await api.get('/api/progress', { params });
      const verify = readBack.data?.data?.verify;
      const ok =
        verify?.recorded === true &&
        (verify.logContains === true || (args.status === 'reference' && verify.logContains === null)) &&
        (data?.inline?.written ? verify.inlineContains === true : true);
      if (ok) {
        return {
          ok: true,
          attempts: attempt,
          clientKey,
          progressId: data?.progress?.id,
          item: data?.itemTitle,
          status: args.status,
          writtenTo: args.status === 'reference'
            ? '只记录（仅参考不写进共享文档），条目的「待回填」已清除'
            : `项目组协作文档「AI 进度回填」${data?.inline?.written ? `，并在条目第 ${data.inline.line} 行插入了子项` : ''}`,
          inlineSkipped: data?.inline?.written ? undefined : data?.inline?.reason,
          verified: verify
        };
      }
      lastError = new Error('读回校验没找到刚写的回填，正在重试');
    } catch (error) {
      const status = httpStatus(error);
      if (status !== null && status >= 400 && status < 500) {
        throw new Error(`回填失败：${serverError(error)}`);
      }
      lastError = error;
    }
    if (attempt < attempts) await sleep(backoff * attempt);
  }
  throw new Error(`回填失败（已重试 ${attempts} 次）：${serverError(lastError)}`);
}

/** 读条目后登记「待回填」；失败（旧服务端没有该接口等）不影响读取本身 */
export async function watchItem(api: AxiosInstance, itemId: string, itemType: ProgressItemType, agentName?: string): Promise<boolean> {
  try {
    await api.post('/api/progress/watch', { itemId, itemType, ...(agentName ? { agentName } : {}) });
    return true;
  } catch {
    return false;
  }
}
