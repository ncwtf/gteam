#!/usr/bin/env node
/**
 * Build the gteam-cred helper that reads the OS credential store,
 * and place it next to the MCP sidecar for Tauri externalBin.
 *
 *   node scripts/bundle-cred-helper.mjs
 *   node scripts/bundle-cred-helper.mjs --if-missing
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauriDir = path.join(repoRoot, 'apps/desktop/src-tauri');
const binariesDir = path.join(tauriDir, 'binaries');
const sourceFiles = [
  path.join(tauriDir, 'src/bin/gteam-cred.rs'),
  path.join(tauriDir, 'src/keyring_store.rs'),
];

function hostTriple() {
  if (process.platform === 'win32') {
    return process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  }
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  }
  return process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
}

function triplesToBuild(env = process.env) {
  const requested = env.TAURI_ENV_TARGET_TRIPLE;
  if (requested) return [requested];
  return [hostTriple()];
}

function outputName(triple) {
  const ext = triple.includes('windows') ? '.exe' : '';
  return `gteam-cred-${triple}${ext}`;
}

function cargoBinName(triple) {
  return triple.includes('windows') ? 'gteam-cred.exe' : 'gteam-cred';
}

function isUpToDate(outfile) {
  if (!existsSync(outfile)) return false;
  const built = statSync(outfile).mtimeMs;
  return sourceFiles.every((file) => existsSync(file) && statSync(file).mtimeMs <= built);
}

function buildOne(triple) {
  mkdirSync(binariesDir, { recursive: true });
  const result = spawnSync(
    'cargo',
    ['build', '--release', '--bin', 'gteam-cred', '--target', triple, '--manifest-path', path.join(tauriDir, 'Cargo.toml')],
    { stdio: 'inherit', env: { ...process.env, GTEAM_SKIP_TAURI_BUILD: '1' }, cwd: tauriDir },
  );
  if (result.status !== 0) {
    throw new Error(`cargo build --bin gteam-cred --target ${triple} failed`);
  }
  const built = path.join(tauriDir, 'target', triple, 'release', cargoBinName(triple));
  const fallback = path.join(tauriDir, 'target', 'release', cargoBinName(triple));
  const source = existsSync(built) ? built : fallback;
  if (!existsSync(source)) {
    throw new Error(`gteam-cred binary not found at ${built}`);
  }
  const outfile = path.join(binariesDir, outputName(triple));
  copyFileSync(source, outfile);
  if (!triple.includes('windows')) chmodSync(outfile, 0o755);
  console.log(`已生成 ${outfile}`);
  return outfile;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const ifMissing = process.argv.includes('--if-missing');
  try {
    const outputs = [];
    for (const triple of triplesToBuild()) {
      const outfile = path.join(binariesDir, outputName(triple));
      if (ifMissing && isUpToDate(outfile)) {
        console.log(`gteam-cred sidecar 已是最新，跳过构建 (${triple})`);
        continue;
      }
      outputs.push(buildOne(triple));
    }
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
