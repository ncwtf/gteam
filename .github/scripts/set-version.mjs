// 发版前把桌面端的版本号写进源码（package.json / tauri.conf.json / Cargo.toml）。
//   - 手动触发（workflow_dispatch）：版本 = 最新的正式版 vX.Y.Z tag 的下一个补丁号（自动忽略 beta/rc 等预发布 tag）；
//   - 预发布模式（--prerelease 0.6.0 [--channel beta]）：生成 v0.6.0-beta.N 下一个序号；
//   - 推 v* tag（--tag v0.6.0-beta.1 或 v0.3.8）：版本 = 这个 tag，保证安装包、Release 标题与源码一致。
// 源码里已经是目标版本时视为通过（不需要改）；只有版本字段真的找不到才失败。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const STABLE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
export const SEMVER_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
export const SEMVER_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseSemver(input) {
  const raw = String(input ?? '').trim();
  const match = raw.startsWith('v') ? raw.match(SEMVER_TAG_RE) : raw.match(SEMVER_VERSION_RE);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

export function isPrereleaseVersion(input) {
  const parsed = parseSemver(input);
  return Boolean(parsed && parsed.prerelease);
}

export function parseTag(tag) {
  const parsed = parseSemver(tag);
  if (!parsed) throw new Error(`无效的版本 tag：${tag}`);
  return [parsed.major, parsed.minor, parsed.patch];
}

export function latestTag(tags) {
  const valid = tags.map((t) => t.trim()).filter((t) => STABLE_TAG_RE.test(t));
  if (valid.length === 0) return null;
  valid.sort((a, b) => {
    const pa = parseTag(a);
    const pb = parseTag(b);
    for (let i = 0; i < 3; i += 1) {
      if (pa[i] !== pb[i]) return pa[i] - pb[i];
    }
    return 0;
  });
  return valid[valid.length - 1];
}

export function nextPatchVersion(tags) {
  const latest = latestTag(tags);
  if (!latest) throw new Error('No vX.Y.Z tag found');
  const [major, minor, patch] = parseTag(latest);
  return { version: `${major}.${minor}.${patch + 1}`, from: latest };
}

export function latestPrereleaseTag(tags, baseVersion, channel = 'beta') {
  const base = String(baseVersion ?? '').trim().replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(base)) {
    throw new Error(`预发布基线版本必须是 X.Y.Z 形式：${baseVersion}`);
  }
  const safeChannel = String(channel ?? 'beta').trim();
  if (!/^[0-9A-Za-z-]+$/.test(safeChannel)) {
    throw new Error(`预发布通道名无效：${channel}`);
  }
  const escapedBase = base.replace(/\./g, '\\.');
  const re = new RegExp(`^v${escapedBase}-${safeChannel}\\.(\\d+)$`);
  let maxNum = -1;
  let best = null;
  for (const raw of tags) {
    const t = raw.trim();
    const m = t.match(re);
    if (!m) continue;
    const n = Number(m[1]);
    if (n > maxNum) {
      maxNum = n;
      best = t;
    }
  }
  return best ? { tag: best, number: maxNum } : null;
}

export function nextPrereleaseVersion(tags, baseVersion, channel = 'beta') {
  const base = String(baseVersion ?? '').trim().replace(/^v/, '');
  const safeChannel = String(channel ?? 'beta').trim();
  const latest = latestPrereleaseTag(tags, base, safeChannel);
  const nextNum = latest ? latest.number + 1 : 1;
  return {
    version: `${base}-${safeChannel}.${nextNum}`,
    from: latest ? latest.tag : null,
  };
}

/** 把文本里的版本字段改成 version。返回 { text, status }：status 为 'changed' | 'unchanged'（本来就是目标版本）；找不到字段抛错。 */
export function setVersionInText(text, version, kind, label = kind) {
  const re = kind === 'json' ? /"version": "([^"]+)"/ : /^version = "([^"]+)"/m;
  const match = text.match(re);
  if (!match) throw new Error(`version field not found in ${label}`);
  if (match[1] === version) return { text, status: 'unchanged', from: match[1] };
  const replacement = kind === 'json' ? `"version": "${version}"` : `version = "${version}"`;
  return { text: text.replace(re, () => replacement), status: 'changed', from: match[1] };
}

export const VERSION_FILES = [
  ['apps/desktop/package.json', 'json'],
  ['apps/desktop/src-tauri/tauri.conf.json', 'json'],
  ['apps/desktop/src-tauri/Cargo.toml', 'toml'],
  // v0.6 CPUI 原生客户端（独立 Cargo workspace，GPL-3.0-or-later）：版本号与桌面端保持一致。
  ['apps/desktop-cpui/Cargo.toml', 'toml'],
];

export function applyVersion(root, version, log = console.log) {
  for (const [rel, kind] of VERSION_FILES) {
    const file = path.join(root, rel);
    const text = fs.readFileSync(file, 'utf8');
    const result = setVersionInText(text, version, kind, rel);
    if (result.status === 'unchanged') {
      log(`${rel}: 已经是 ${version}，无需改动`);
    } else {
      fs.writeFileSync(file, result.text);
      log(`${rel}: ${result.from} -> ${version}`);
    }
  }
  applyCpuiLock(root, version, log);
}

// CPUI 的 Cargo.lock 里记录了自身包版本；CI 用 --locked 构建，所以这里要同步改，否则会报 lock 文件需要更新。
export const CPUI_LOCK_FILE = 'apps/desktop-cpui/Cargo.lock';
export const CPUI_PACKAGE_NAME = 'gteam-desktop-cpui';

/** 改 Cargo.lock 里指定包自身的版本。返回 { text, status, from }；找不到该包抛错。 */
export function setCargoLockPackageVersion(text, packageName, version, label = 'Cargo.lock') {
  const re = new RegExp('(\\[\\[package\\]\\]\\r?\\nname = "' + packageName + '"\\r?\\nversion = ")([^"]+)(")');
  const match = text.match(re);
  if (!match) throw new Error('package ' + packageName + ' not found in ' + label);
  if (match[2] === version) return { text, status: 'unchanged', from: match[2] };
  return { text: text.replace(re, (_m, a, _old, c) => a + version + c), status: 'changed', from: match[2] };
}

export function applyCpuiLock(root, version, log = console.log) {
  const file = path.join(root, CPUI_LOCK_FILE);
  if (!fs.existsSync(file)) return;
  const result = setCargoLockPackageVersion(fs.readFileSync(file, 'utf8'), CPUI_PACKAGE_NAME, version, CPUI_LOCK_FILE);
  if (result.status === 'unchanged') {
    log(CPUI_LOCK_FILE + ': 已经是 ' + version + '，无需改动');
  } else {
    fs.writeFileSync(file, result.text);
    log(CPUI_LOCK_FILE + ': ' + result.from + ' -> ' + version);
  }
}

function parseArgs(argv) {
  const args = { tag: '', prerelease: '', channel: 'beta', root: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tag') args.tag = argv[++i] ?? '';
    else if (argv[i] === '--prerelease') args.prerelease = argv[++i] ?? '';
    else if (argv[i] === '--channel') args.channel = argv[++i] ?? 'beta';
    else if (argv[i] === '--root') args.root = path.resolve(argv[++i] ?? '.');
  }
  return args;
}

function main() {
  const { tag, prerelease, channel, root } = parseArgs(process.argv.slice(2));
  let version;
  if (tag) {
    if (!SEMVER_TAG_RE.test(tag)) throw new Error(`不是 vX.Y.Z 或 vX.Y.Z-prerelease 形式的 tag：${tag}`);
    version = tag.slice(1);
    console.log(`Version v${version} (from pushed tag${isPrereleaseVersion(tag) ? ', prerelease' : ''})`);
  } else if (prerelease) {
    const tags = execFileSync('git', ['tag', '-l'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/);
    const next = nextPrereleaseVersion(tags, prerelease, channel);
    version = next.version;
    console.log(`Next prerelease version v${version} (${next.from ? `from ${next.from}` : 'initial'})`);
  } else {
    const tags = execFileSync('git', ['tag', '-l'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/);
    const next = nextPatchVersion(tags);
    version = next.version;
    console.log(`Next version v${version} (from ${next.from})`);
  }
  applyVersion(root, version);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
