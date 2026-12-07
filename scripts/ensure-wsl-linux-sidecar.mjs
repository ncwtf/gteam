#!/usr/bin/env node
/**
 * Ensure binaries/gteam-mcp-x86_64-unknown-linux-gnu exists for Tauri
 * bundle.resources (Windows installs ship this as the WSL MCP binary).
 * Safe to run on Linux too — rebuilds the same host sidecar when missing.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(
  repoRoot,
  'apps/desktop/src-tauri/binaries/gteam-mcp-x86_64-unknown-linux-gnu',
);
const ifMissing = process.argv.includes('--if-missing');

if (ifMissing && existsSync(out) && statSync(out).size > 1_000_000) {
  console.log(`[ensure-wsl-linux-sidecar] keep existing ${out}`);
  process.exit(0);
}

console.log('[ensure-wsl-linux-sidecar] building x86_64-unknown-linux-gnu MCP sidecar…');
const result = spawnSync(
  process.execPath,
  [path.join(repoRoot, 'scripts/bundle-mcp-sidecar.mjs')],
  {
    cwd: repoRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      TAURI_ENV_TARGET_TRIPLE: 'x86_64-unknown-linux-gnu',
    },
  },
);
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
if (!existsSync(out)) {
  console.error(`[ensure-wsl-linux-sidecar] missing output: ${out}`);
  process.exit(1);
}
console.log(`[ensure-wsl-linux-sidecar] ok ${out} (${statSync(out).size} bytes)`);
