/** 把常见 Git 远程地址收成可比较的 host/path，忽略协议、.git 和用户名。 */
export function normalizeGitUrl(raw: string): string {
  let value = String(raw || '').trim();
  value = value.replace(/\s+\((?:fetch|push)\)\s*$/i, '').trim();
  if (!value) return '';

  const scp = value.match(/^git@([^:]+):(.+)$/i);
  if (scp) {
    value = `https://${scp[1]}/${scp[2]}`;
  } else {
    const ssh = value.match(/^ssh:\/\/(?:git@)?([^/]+)\/(.+)$/i);
    if (ssh) value = `https://${ssh[1]}/${ssh[2]}`;
  }

  const http = value.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^@/]+@)?([^/]+)(\/[^?]*)?/);
  if (http) {
    const host = http[1].toLowerCase();
    const pathName = (http[2] || '').replace(/\/+$/, '').replace(/\.git$/i, '');
    return `${host}${pathName}`.toLowerCase();
  }
  return value.replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
}

export function gitUrlsEquivalent(left: string, right: string): boolean {
  const a = normalizeGitUrl(left);
  const b = normalizeGitUrl(right);
  return Boolean(a) && a === b;
}

export function gitUrlMatchesAny(candidate: string, registered: string[]): boolean {
  return registered.some((item) => gitUrlsEquivalent(candidate, item));
}
