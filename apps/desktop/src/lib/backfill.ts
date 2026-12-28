// 「待回填」：AI（MCP）读过/领过、还没 report_progress 的条目
import type { TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';

export interface PendingBackfill {
  id: string;
  itemType: 'document' | 'requirement';
  itemId: string;
  itemTitle: string | null;
  readerId: string;
  readerName: string | null;
  agentName: string | null;
  firstReadAt: string;
  remindedAt: string | null;
}

export async function fetchPendingBackfill(
  connection: TeamConnection,
  projectId: string
): Promise<{ items: PendingBackfill[]; remindAfterMinutes: number } | null> {
  if (!connection.token || !projectId) return null;
  try {
    const res = await createApiClient(connection).get('/api/progress/pending', { params: { projectId } });
    const data = res.data?.data;
    if (!data || !Array.isArray(data.items)) return null;
    return { items: data.items, remindAfterMinutes: Number(data.remindAfterMinutes) || 120 };
  } catch {
    // 旧服务端没有这个接口：不显示标记
    return null;
  }
}

export function groupPendingByItem(items: PendingBackfill[]): Record<string, PendingBackfill[]> {
  const out: Record<string, PendingBackfill[]> = {};
  for (const item of items) {
    (out[item.itemId] ||= []).push(item);
  }
  return out;
}

function hhmm(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function pendingBackfillTitle(entries: PendingBackfill[], remindAfterMinutes: number): string {
  const who = entries
    .map((entry) => `${entry.readerName || '成员'}${entry.agentName ? ` 的 AI（${entry.agentName}）` : ' 的 AI'}于 ${hhmm(entry.firstReadAt)} 读取/领取${entry.remindedAt ? '（已提醒负责人）' : ''}`)
    .join('；');
  const span = remindAfterMinutes % 60 === 0 ? `${remindAfterMinutes / 60} 小时` : `${remindAfterMinutes} 分钟`;
  const tail = entries.every((entry) => entry.remindedAt) ? '' : `超过 ${span}没回填会提醒负责人。`;
  return `待回填：${who}，还没回填进度（report_progress）。${tail}`;
}
