/**
 * 已废弃：规则写入改为 MCP ensure_repo_rules 预览 + 对话确认后 apply_repo_rules，桌面不再弹「同意写入」。保留文件以免旧引用崩，勿再接线。
 * 读取 MCP 首次连接写入仓库前的待确认请求。
 * 状态文件在用户目录 ~/.gteam/mcp-bootstrap.json（与 MCP sidecar 约定同一路径），
 * 不在项目仓库里。同意或拒绝也只写这个文件；真正改仓库要等 sidecar 在已同意后执行，
 * 或由 apply 在已同意状态下一并执行。
 *
 * 关闭弹窗或没有选择：保持 pending，仓库完全不动。
 */
export const MCP_BOOTSTRAP_STATE_FILE = 'mcp-bootstrap.json';
export const MCP_BOOTSTRAP_DIR = '.gteam';

export type BootstrapChange = {
  path: string;
  action: 'create' | 'symlink' | 'append' | 'update';
  detail: string;
};

export type PendingBootstrap = {
  root: string;
  changes: BootstrapChange[];
  summary: string;
  updatedAt?: string;
};

type Store = {
  repos: Record<string, {
    status: 'granted' | 'denied' | 'pending';
    changes: BootstrapChange[];
    summary: string;
    updatedAt: string;
  }>;
};

async function stateFilePath(): Promise<string | null> {
  try {
    const { homeDir, join } = await import('@tauri-apps/api/path');
    const home = await homeDir();
    return await join(home, MCP_BOOTSTRAP_DIR, MCP_BOOTSTRAP_STATE_FILE);
  } catch {
    return null;
  }
}

async function readStore(): Promise<{ path: string; store: Store } | null> {
  const file = await stateFilePath();
  if (!file) return null;
  try {
    const { exists, readTextFile } = await import('@tauri-apps/plugin-fs');
    if (!(await exists(file))) return { path: file, store: { repos: {} } };
    const raw = await readTextFile(file);
    const parsed = JSON.parse(raw) as Store;
    if (!parsed || typeof parsed !== 'object' || !parsed.repos) return { path: file, store: { repos: {} } };
    return { path: file, store: parsed };
  } catch {
    return file ? { path: file, store: { repos: {} } } : null;
  }
}

export async function listPendingMcpBootstraps(): Promise<PendingBootstrap[]> {
  const loaded = await readStore();
  if (!loaded) return [];
  return Object.entries(loaded.store.repos)
    .filter(([, value]) => value.status === 'pending')
    .map(([root, value]) => ({
      root,
      changes: value.changes || [],
      summary: value.summary || '',
      updatedAt: value.updatedAt
    }));
}

export async function answerMcpBootstrap(root: string, status: 'granted' | 'denied'): Promise<void> {
  const loaded = await readStore();
  if (!loaded) throw new Error('无法写入本地同意记录');
  const current = loaded.store.repos[root];
  loaded.store.repos[root] = {
    status,
    changes: current?.changes || [],
    summary: current?.summary || '',
    updatedAt: new Date().toISOString()
  };
  const { mkdir, writeTextFile } = await import('@tauri-apps/plugin-fs');
  const dir = loaded.path.replace(/[\\/][^\\/]+$/, '');
  await mkdir(dir, { recursive: true }).catch(() => undefined);
  await writeTextFile(loaded.path, `${JSON.stringify(loaded.store, null, 2)}\n`);
}
