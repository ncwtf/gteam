jest.mock('pg', () => {
  const actual = jest.requireActual('pg');
  return { ...actual, Pool: jest.fn(() => ({ query: jest.fn(), connect: jest.fn() })) };
});

import { parseUtcTimestamp } from './index';

describe('TIMESTAMP 按 UTC 解析', () => {
  it('不受 Node 进程本地时区影响', () => {
    expect(parseUtcTimestamp('2026-12-10 07:33:00.123')?.toISOString()).toBe('2026-12-10T07:33:00.123Z');
    expect(parseUtcTimestamp(null)).toBeNull();
  });
});
