// AI 进度回填（report_progress）：服务端、MCP、桌面端共用的状态与文案。

export const PROGRESS_STATUSES = ['claimed', 'in_progress', 'done', 'blocked', 'reference'] as const;
export type ProgressStatus = (typeof PROGRESS_STATUSES)[number];
export type ProgressItemType = 'document' | 'requirement';

export const PROGRESS_STATUS_LABELS: Record<ProgressStatus, string> = {
  claimed: '已领取',
  in_progress: '进行中',
  done: '已完成',
  blocked: '受阻',
  reference: '仅参考'
};

export function isProgressStatus(value: unknown): value is ProgressStatus {
  return typeof value === 'string' && (PROGRESS_STATUSES as readonly string[]).includes(value);
}

/** 写进进度日志、文档子行里的说明：单行、去控制字符、限长，避免把文档结构撑坏或注入 HTML 注释 */
export function normalizeProgressNote(raw: unknown, max = 500): string {
  const text = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  const oneLine = text
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(/\r?\n+/g, ' / ')
    .replace(/<!--|-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/** 领了任务的 AI 读完不回填，多久后提醒（分钟）。服务端可用 GTEAM_BACKFILL_REMIND_MINUTES 覆盖。 */
export const DEFAULT_BACKFILL_REMIND_MINUTES = 120;

/** 读完又在这么短时间内再读（比如回填后自查），不重新标记为待回填 */
export const BACKFILL_REOPEN_GRACE_MINUTES = 10;

export const BACKFILL_RULE_SHORT = '领了任务、做完必须回填（report_progress）';
