jest.mock('pg', () => {
  const actual = jest.requireActual('pg');
  return { ...actual, Pool: jest.fn(() => ({ query: jest.fn(), connect: jest.fn() })) };
});

import { parseUtcTimestamp } from './index';
import { defaults, types } from 'pg';

describe('TIMESTAMP 按 UTC 解析', () => {
  it('不受 Node 进程本地时区影响', () => {
    expect(parseUtcTimestamp('2026-12-10 07:33:00.123')?.toISOString()).toBe('2026-12-10T07:33:00.123Z');
    expect(parseUtcTimestamp(null)).toBeNull();
  });

  it('传 Date 参数时按 UTC 序列化（写入不带时区的列不再差 8 小时）', () => {
    expect((defaults as any).parseInputDatesAsUTC).toBe(true);
    const { prepareValue } = jest.requireActual('pg/lib/utils');
    expect(prepareValue(new Date('2026-12-11T02:38:27.878Z'))).toBe('2026-12-11T02:38:27.878+00:00');
    expect(types.getTypeParser(1114)).toBe(parseUtcTimestamp);
  });
});
