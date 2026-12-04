import { execFileSync } from 'node:child_process';
import type { AxiosInstance } from 'axios';
import { gitUrlMatchesAny, normalizeGitUrl } from '@gteam/shared';
import { repoRoot } from './specTools.js';

export const REPO_ROOT_REQUIRED = '请传入当前仓库根目录 repoRoot，不能使用 MCP 进程的当前目录';
export const REPO_NOT_GIT = 'repoRoot 不是 Git 仓库';
export const REPO_NO_REMOTE = '仓库没有远程地址，无法核对是否已在项目组登记';
export const REPO_NOT_REGISTERED = '不是该项目组登记过的仓库';

export function localGitRemotes(cwd: string): string[] {
  try {
    const output = execFileSync('git', ['remote', '-v'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const found = new Set<string>();
    for (const line of output.split('\n')) {
      const match = line.trim().match(/^\S+\s+(\S+)/);
      if (!match) continue;
      const normalized = normalizeGitUrl(match[1]);
      if (normalized) found.add(match[1].replace(/\s+\((?:fetch|push)\)\s*$/i, '').trim());
    }
    return [...found];
  } catch {
    return [];
  }
}

export async function assertRegisteredRepo(
  api: AxiosInstance,
  projectId: string,
  repoRootPath: string | undefined
): Promise<string> {
  const requested = String(repoRootPath || '').trim();
  if (!requested) throw new Error(REPO_ROOT_REQUIRED);
  const root = repoRoot(requested);
  if (!root) throw new Error(REPO_NOT_GIT);
  const remotes = localGitRemotes(root);
  if (remotes.length === 0) throw new Error(REPO_NO_REMOTE);
  for (const gitUrl of remotes) {
    try {
      const response = await api.post(`/api/projects/${projectId}/repos/verify`, { gitUrl });
      if (response.data?.data?.matched) return root;
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status && status !== 404) throw error;
    }
  }
  throw new Error(REPO_NOT_REGISTERED);
}

export function remotesMatchRegistered(remotes: string[], registered: string[]): boolean {
  return remotes.some((item) => gitUrlMatchesAny(item, registered));
}
