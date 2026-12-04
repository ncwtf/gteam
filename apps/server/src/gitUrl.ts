/** 去掉末尾斜杠和 .git，只比较主机大小写，方便判断是不是同一仓库地址。 */
function stripGitPath(value: string): string {
  return value.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
}

export function normalizeGitUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const scp = /^git@([^:]+):(.+)$/.exec(trimmed);
  if (scp) {
    const path = stripGitPath(scp[2]);
    return path ? `${scp[1].toLowerCase()}/${path}` : scp[1].toLowerCase();
  }

  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    if (!url.hostname) return null;
    const path = stripGitPath(url.pathname);
    return path ? `${url.hostname.toLowerCase()}/${path}` : url.hostname.toLowerCase();
  } catch {
    const path = stripGitPath(trimmed);
    return path || null;
  }
}

export function gitUrlsMatch(left: unknown, right: unknown): boolean {
  const a = normalizeGitUrl(left);
  const b = normalizeGitUrl(right);
  return !!a && !!b && a === b;
}
