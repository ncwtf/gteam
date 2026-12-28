// 根据发布 tag 判定发布通道（稳定版 vs 预发布版），隔离 beta/rc 发布与稳定版自动更新通道（latest.json）。
// 规则：
//   - 正式版（vX.Y.Z）：常规 Release，生成并上传 latest.json，触发稳定版客户端自动更新；
//   - 预发布版（vX.Y.Z-beta.N 等）：打 --prerelease 标记，不上传 latest.json，避免把 0.3.x 稳定版用户自动推送到 beta。
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isPrereleaseVersion, latestTag, parseSemver, SEMVER_TAG_RE } from './set-version.mjs';

export function resolveReleasePlan(tag, allTags = []) {
  const trimmed = String(tag ?? '').trim();
  if (!SEMVER_TAG_RE.test(trimmed)) {
    throw new Error(`无效的发布 tag：${tag}`);
  }
  const prerelease = isPrereleaseVersion(trimmed);
  const parsed = parseSemver(trimmed);
  const others = allTags.map((t) => String(t).trim()).filter((t) => t && t !== trimmed);

  let previousTag = '';
  if (!prerelease) {
    previousTag = latestTag(others) ?? '';
  } else {
    // 预发布版优先对比同基线同通道的上一个预发布 tag；若是首个 beta，则对比最新正式版 tag。
    const channel = parsed.prerelease.split('.')[0];
    const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
    const sameLineRe = new RegExp(`^v${base.replace(/\./g, '\\.')}-${channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(\\d+)$`);
    let maxNum = -1;
    let bestPre = '';
    for (const candidate of others) {
      const m = candidate.match(sameLineRe);
      if (!m) continue;
      const n = Number(m[1]);
      if (n > maxNum) {
        maxNum = n;
        bestPre = candidate;
      }
    }
    previousTag = bestPre || latestTag(others) || '';
  }

  return {
    tag: trimmed,
    version: trimmed.slice(1),
    isPrerelease: prerelease,
    channel: prerelease ? parsed.prerelease.split('.')[0] : 'stable',
    includeLatestJson: !prerelease,
    ghReleaseFlags: prerelease ? ['--prerelease'] : [],
    previousTag,
  };
}

function parseArgs(argv) {
  const args = { tag: '', tagsFile: '', githubOutput: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tag') args.tag = argv[++i] ?? '';
    else if (argv[i] === '--tags-file') args.tagsFile = argv[++i] ?? '';
    else if (argv[i] === '--github-output') args.githubOutput = argv[++i] ?? '';
  }
  return args;
}

function main() {
  const { tag, tagsFile, githubOutput } = parseArgs(process.argv.slice(2));
  const allTags = tagsFile ? fs.readFileSync(tagsFile, 'utf8').split(/\r?\n/) : [];
  const plan = resolveReleasePlan(tag, allTags);
  if (githubOutput) {
    const lines = [
      `is_prerelease=${plan.isPrerelease}`,
      `channel=${plan.channel}`,
      `include_latest_json=${plan.includeLatestJson}`,
      `previous_tag=${plan.previousTag}`,
      `gh_release_flags=${plan.ghReleaseFlags.join(' ')}`,
    ];
    fs.appendFileSync(githubOutput, `${lines.join('\n')}\n`);
  }
  console.log(JSON.stringify(plan, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
