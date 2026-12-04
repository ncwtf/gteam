import { deflateRawSync } from 'zlib';
import { readZipArchive, safeZipSegments } from './zipArchive';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries: Array<{ name: string; data?: Buffer; method?: 'store' | 'deflate' }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.data ?? Buffer.alloc(0);
    const compressed = entry.method === 'deflate' ? deflateRawSync(data) : data;
    const method = entry.method === 'deflate' ? 8 : 0;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const localFull = Buffer.concat([local, name, compressed]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(localFull);
    centrals.push(Buffer.concat([central, name]));
    offset += localFull.length;
  }
  const localBuf = Buffer.concat(locals);
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  return Buffer.concat([localBuf, centralBuf, eocd]);
}

const limits = { maxFileBytes: 100, maxTotalBytes: 1000, maxEntries: 10 };

describe('readZipArchive', () => {
  it('读取存储和 deflate 条目，并拒绝路径穿越', () => {
    expect(safeZipSegments('../x')).toBeNull();
    expect(safeZipSegments('/abs/x')).toBeNull();
    expect(safeZipSegments('C:\\\\windows\\\\x')).toBeNull();
    expect(safeZipSegments('ok/file.txt')).toEqual(['ok', 'file.txt']);

    const empty = readZipArchive(buildZip([]), limits);
    expect(empty).toEqual({ ok: true, entries: [] });

    const ok = readZipArchive(buildZip([
      { name: 'a.txt', data: Buffer.from('aa') },
      { name: 'b.txt', data: Buffer.from('bbb'), method: 'deflate' }
    ]), limits);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.entries.map((entry) => [entry.path, entry.data?.toString()])).toEqual([
        ['a.txt', 'aa'],
        ['b.txt', 'bbb']
      ]);
    }

    const slip = readZipArchive(buildZip([{ name: '../escape.txt', data: Buffer.from('x') }]), limits);
    expect(slip).toEqual({ ok: false, error: '压缩包包含非法路径' });

    const tooBig = readZipArchive(buildZip([{ name: 'big.txt', data: Buffer.alloc(200) }]), limits);
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.error).toContain('超过大小限制');

    expect(readZipArchive(Buffer.from('not-a-zip'), limits)).toEqual({
      ok: false,
      error: '不是可解压的压缩包'
    });
  });
});
