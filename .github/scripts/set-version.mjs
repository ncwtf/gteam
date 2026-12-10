// 发版前把桌面端的版本号写进源码（package.json / tauri.conf.json / Cargo.toml）。
//   - 手动触发（workflow_dispatch）：版本 = 最新的 vX.Y.Z tag 的下一个补丁号；
//   - 推 v* tag：版本 = 这个 tag，保证安装包、latest.json、Release 标题三者一致。
// 源码里已经是目标版本时视为通过（不需要改）；只有版本字段真的找不到才失败。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TAG_RE = /^v\d+\.\d+\.\d+$/;

export function parseTag(tag) {
  return tag.slice(1).split('.').map(Number);
}

export function latestTag(tags) {
  const valid = tags.map((t) => t.trim()).filter((t) => TAG_RE.test(t));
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
}

function parseArgs(argv) {
  const args = { tag: '', root: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tag') args.tag = argv[++i] ?? '';
    else if (argv[i] === '--root') args.root = path.resolve(argv[++i] ?? '.');
  }
  return args;
}

function main() {
  const { tag, root } = parseArgs(process.argv.slice(2));
  let version;
  if (tag) {
    if (!TAG_RE.test(tag)) throw new Error(`不是 vX.Y.Z 形式的 tag：${tag}`);
    version = tag.slice(1);
    console.log(`Version v${version} (from pushed tag)`);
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
