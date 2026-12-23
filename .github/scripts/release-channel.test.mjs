import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveReleasePlan } from './release-channel.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'release-channel.mjs');

test('稳定版 tag：不打 prerelease，生成并上传 latest.json', () => {
  const plan = resolveReleasePlan('v0.3.9', ['v0.3.7', 'v0.3.8', 'v0.6.0-beta.1', 'v0.3.9']);
  assert.deepEqual(plan, {
    tag: 'v0.3.9',
    version: '0.3.9',
    isPrerelease: false,
    channel: 'stable',
    includeLatestJson: true,
    ghReleaseFlags: [],
    previousTag: 'v0.3.8',
  });
});

test('首个 0.6.0-beta.1：打 --prerelease，禁止写入 latest.json，previousTag 回退到最新稳定版', () => {
  const plan = resolveReleasePlan('v0.6.0-beta.1', ['v0.3.7', 'v0.3.8', 'v0.6.0-beta.1']);
  assert.deepEqual(plan, {
    tag: 'v0.6.0-beta.1',
    version: '0.6.0-beta.1',
    isPrerelease: true,
    channel: 'beta',
    includeLatestJson: false,
    ghReleaseFlags: ['--prerelease'],
    previousTag: 'v0.3.8',
  });
});

test('后续 0.6.0-beta.3：previousTag 对比同通道上一个 beta.2，且仍不写 latest.json', () => {
  const plan = resolveReleasePlan('v0.6.0-beta.3', ['v0.3.8', 'v0.6.0-beta.1', 'v0.6.0-beta.2', 'v0.6.0-beta.3']);
  assert.equal(plan.isPrerelease, true);
  assert.equal(plan.includeLatestJson, false);
  assert.deepEqual(plan.ghReleaseFlags, ['--prerelease']);
  assert.equal(plan.previousTag, 'v0.6.0-beta.2');
});

test('CLI 输出可写入 GITHUB_OUTPUT', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-relchan-'));
  const tagsFile = path.join(dir, 'tags.txt');
  const outFile = path.join(dir, 'github_output.txt');
  fs.writeFileSync(tagsFile, 'v0.3.8\nv0.6.0-beta.1\n');
  const r = spawnSync('node', [script, '--tag', 'v0.6.0-beta.2', '--tags-file', tagsFile, '--github-output', outFile], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const output = fs.readFileSync(outFile, 'utf8');
  assert.match(output, /is_prerelease=true/);
  assert.match(output, /include_latest_json=false/);
  assert.match(output, /previous_tag=v0\.6\.0-beta\.1/);
  assert.match(output, /gh_release_flags=--prerelease/);
});

test('非法 tag 抛错', () => {
  assert.throws(() => resolveReleasePlan('latest', []), /无效的发布 tag/);
});
