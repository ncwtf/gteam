// 发布前离线校验 latest.json：每个平台的安装包都要能用 tauri.conf.json 里的公钥验过签名。
// 签名格式是 minisign（Tauri 用的 "ED" 预哈希：对文件做 BLAKE2b-512 后再 Ed25519）。
// 这样「装好更新包 → 重新 ad-hoc 签名 → 压缩包变了但 .sig 没重签」这类错配，在上传 latest.json 之前就会被拦下。
// 只用公钥，不碰私钥。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function b64(text) {
  return Buffer.from(text.replace(/\s+/g, ''), 'base64');
}

/** tauri.conf.json 里的 pubkey 是「整份 .pub 文件」再 base64 一次。 */
export function parsePublicKey(pubkeyConfig) {
  const text = b64(pubkeyConfig).toString('utf8');
  const lines = text.split(/\r?\n/).filter(Boolean);
  const keyLine = lines.find((line) => !line.startsWith('untrusted comment:'));
  if (!keyLine) throw new Error('公钥内容为空');
  const raw = b64(keyLine);
  if (raw.length !== 42 || raw.subarray(0, 2).toString() !== 'Ed') {
    throw new Error('公钥不是 minisign Ed25519 公钥（应为 42 字节，以 Ed 开头）');
  }
  return { keyId: raw.subarray(2, 10), publicKey: raw.subarray(10) };
}

/** latest.json 里的 signature 是 .sig 文件内容再 base64 一次。 */
export function parseSignature(signatureField) {
  const text = b64(signatureField).toString('utf8');
  const lines = text.split(/\r?\n/);
  const sigLine = lines[1];
  const trustedLine = lines.find((line) => line.startsWith('trusted comment:'));
  const globalLine = lines[lines.length - 1] === '' ? lines[lines.length - 2] : lines[lines.length - 1];
  if (!sigLine || !trustedLine || !globalLine) throw new Error('签名文件格式不对（缺签名行或 trusted comment）');
  const raw = b64(sigLine);
  if (raw.length !== 74) throw new Error('签名长度不对（应为 74 字节）');
  return {
    algorithm: raw.subarray(0, 2).toString(),
    keyId: raw.subarray(2, 10),
    signature: raw.subarray(10),
    trustedComment: trustedLine.slice('trusted comment: '.length),
    globalSignature: b64(globalLine),
  };
}

function verifyEd25519(publicKey, message, signature) {
  const key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]), format: 'der', type: 'spki' });
  return crypto.verify(null, message, key, signature);
}

export function verifyFile(pubkeyConfig, signatureField, fileBytes) {
  const pub = parsePublicKey(pubkeyConfig);
  const sig = parseSignature(signatureField);
  if (!pub.keyId.equals(sig.keyId)) {
    return { ok: false, reason: `签名密钥 ID ${sig.keyId.reverse().toString('hex').toUpperCase()} 与公钥 ${Buffer.from(pub.keyId).reverse().toString('hex').toUpperCase()} 不一致` };
  }
  const message = sig.algorithm === 'ED' ? crypto.createHash('blake2b512').update(fileBytes).digest() : fileBytes;
  if (sig.algorithm !== 'ED' && sig.algorithm !== 'Ed') return { ok: false, reason: `不支持的签名算法 ${sig.algorithm}` };
  if (!verifyEd25519(pub.publicKey, message, sig.signature)) {
    return { ok: false, reason: '文件内容与签名对不上（文件在签名之后被改动过？重新签名/重新打包后必须重新生成 .sig）' };
  }
  const globalMessage = Buffer.concat([sig.signature, Buffer.from(sig.trustedComment)]);
  if (!verifyEd25519(pub.publicKey, globalMessage, sig.globalSignature)) {
    return { ok: false, reason: 'trusted comment 校验失败' };
  }
  return { ok: true, trustedComment: sig.trustedComment };
}

function arg(name, required = true) {
  const index = process.argv.indexOf(name);
  if (index === -1 || !process.argv[index + 1]) {
    if (required) {
      console.error(`missing ${name}`);
      process.exit(1);
    }
    return null;
  }
  return process.argv[index + 1];
}

function main() {
  const latest = JSON.parse(fs.readFileSync(arg('--latest'), 'utf8'));
  const assets = arg('--assets');
  const conf = JSON.parse(fs.readFileSync(arg('--config'), 'utf8'));
  const pubkey = conf?.plugins?.updater?.pubkey;
  if (!pubkey) {
    console.error('tauri.conf.json 没有 plugins.updater.pubkey');
    process.exit(1);
  }
  const expectVersion = arg('--version', false);
  if (expectVersion && latest.version !== expectVersion.replace(/^v/, '')) {
    console.error(`latest.json 的版本 ${latest.version} 与期望的 ${expectVersion} 不一致`);
    process.exit(1);
  }
  const required = ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64', 'linux-x86_64'];
  let failed = false;
  for (const platform of required) {
    const entry = latest.platforms?.[platform];
    if (!entry) {
      console.error(`✗ ${platform}: latest.json 里没有`);
      failed = true;
      continue;
    }
    const name = decodeURIComponent(path.basename(new URL(entry.url).pathname));
    const file = path.join(assets, name);
    if (!fs.existsSync(file)) {
      console.error(`✗ ${platform}: 找不到安装包 ${name}`);
      failed = true;
      continue;
    }
    try {
      const result = verifyFile(pubkey, entry.signature, fs.readFileSync(file));
      if (result.ok) console.log(`✓ ${platform}: ${name}`);
      else {
        console.error(`✗ ${platform}: ${name}：${result.reason}`);
        failed = true;
      }
    } catch (error) {
      console.error(`✗ ${platform}: ${name}：${error instanceof Error ? error.message : error}`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
  console.log(`latest.json ${latest.version} 的 ${required.length} 个平台签名全部验过`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
