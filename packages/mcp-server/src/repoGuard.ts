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

export function defaultRepoNameFromGitUrl(gitUrl: string): string {
  const cleaned = gitUrl
    .trim()
    .replace(/\.git$/i, '')
    .replace(/\/$/, '');
  const parts = cleaned.split(/[:/]/).filter(Boolean);
  return parts[parts.length - 1] || 'repo';
}

export type RegisterProjectRepoResult = {
  root: string;
  gitUrl: string;
  repo: unknown;
  alreadyRegistered: boolean;
};

/**
 * 从本地 git remote 读取地址，核对或登记到指定项目组。
 * https / ssh 归一化后相同即视为同一仓库。
 */
export async function registerProjectRepo(
  api: AxiosInstance,
  projectId: string,
  repoRootPath: string | undefined,
  name?: string
): Promise<RegisterProjectRepoResult> {
  const requested = String(repoRootPath || '').trim();
  if (!requested) throw new Error(REPO_ROOT_REQUIRED);
  const root = repoRoot(requested);
  if (!root) throw new Error(REPO_NOT_GIT);
  const remotes = localGitRemotes(root);
  if (remotes.length === 0) throw new Error(REPO_NO_REMOTE);

  let matched: { repo: unknown; gitUrl: string } | null = null;
  for (const gitUrl of remotes) {
    try {
      const response = await api.post(`/api/projects/${projectId}/repos/verify`, { gitUrl });
      if (response.data?.data?.matched) {
        matched = { repo: response.data.data.repo, gitUrl };
        break;
      }
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status && status !== 404) throw error;
    }
  }
  if (matched) {
    return {
      root,
      gitUrl: matched.gitUrl,
      repo: matched.repo,
      alreadyRegistered: true
    };
  }

  const gitUrl = remotes[0];
  const response = await api.post(`/api/projects/${projectId}/repos`, {
    name: String(name || '').trim() || defaultRepoNameFromGitUrl(gitUrl),
    gitUrl
  });
  return {
    root,
    gitUrl,
    repo: response.data?.data,
    alreadyRegistered: Boolean(response.data?.meta?.alreadyRegistered)
  };
}
