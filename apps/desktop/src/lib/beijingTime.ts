/**
 * 客户端所有时间显示统一用中国大陆时间（Asia/Shanghai，UTC+8，无夏令时）、24 小时制，
 * 不跟随电脑系统时区，也不出现「上午/下午」。存储与接口仍是 UTC（ISO，Z 结尾）。
 * 今天/昨天、归档日期前缀也按上海日历日计算。
 */
export const DISPLAY_TIME_ZONE = 'Asia/Shanghai';
const OFFSET_MS = 8 * 60 * 60 * 1000;

export type BeijingParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

export function toDate(value: unknown): Date | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 上海墙钟各字段（与进程/系统时区无关）。 */
export function beijingParts(date: Date): BeijingParts {
  const shifted = new Date(date.getTime() + OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds()
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 上海日历日序号（自 1970-01-01 起的天数），用于今天/昨天/N 天前。 */
export function beijingDayNumber(date: Date): number {
  return Math.floor((date.getTime() + OFFSET_MS) / 86400000);
}

/** 2026/12/17 10:14:48 */
export function formatBeijingDateTime(value: unknown, empty = '—'): string {
  const date = toDate(value);
  if (!date) return empty;
  const p = beijingParts(date);
  return `${p.year}/${p.month}/${p.day} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

/** 10:14:48 */
export function formatBeijingClock(value: unknown, empty = '—'): string {
  const date = toDate(value);
  if (!date) return empty;
  const p = beijingParts(date);
  return `${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

/** 2026-12-07（归档前缀等） */
export function formatBeijingYmd(value: unknown, empty = ''): string {
  const date = toDate(value);
  if (!date) return empty;
  const p = beijingParts(date);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** 列表「修改时间」：今天 HH:mm / 昨天 HH:mm / N 天前 HH:mm / Y/M/D HH:mm（均按上海日历日）。 */
export function formatBeijingRelative(value: unknown, now: Date = new Date(), empty = '-'): string {
  const date = toDate(value);
  if (!date) return empty;
  const p = beijingParts(date);
  const hhmm = `${pad(p.hour)}:${pad(p.minute)}`;
  const days = beijingDayNumber(now) - beijingDayNumber(date);
  if (days === 0) return `今天 ${hhmm}`;
  if (days === 1) return `昨天 ${hhmm}`;
  if (days > 1 && days < 7) return `${days} 天前 ${hhmm}`;
  return `${p.year}/${p.month}/${p.day} ${hhmm}`;
}
