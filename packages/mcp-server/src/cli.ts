#!/usr/bin/env node

import { main } from './index.js';
import { syncWslCursor } from './wslCursor.js';

// The desktop launches this mode inside WSL, before any team credential lookup.
if (process.argv[2] === '--sync-wsl-cursor') {
  try {
    const result = syncWslCursor();
    process.stdout.write(result + '\n');
  } catch {
    // JSON parse errors may contain portions of other servers' credentials.
    process.exitCode = 1;
  }
} else main().catch((error) => {
  console.error('MCP Server 错误:', error);
  process.exit(1);
});
