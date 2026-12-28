import { gitUrlsMatch, normalizeGitUrl } from './gitUrl';

describe('normalizeGitUrl', () => {
  it('把 https、ssh 和末尾 .git / 斜杠当成同一仓库', () => {
    const canonical = 'github.com/ncwtf/gteam';
    expect(normalizeGitUrl('https://github.com/ncwtf/gteam.git')).toBe(canonical);
    expect(normalizeGitUrl('https://github.com/ncwtf/gteam/')).toBe(canonical);
    expect(normalizeGitUrl('https://GitHub.com/ncwtf/gteam')).toBe(canonical);
    expect(normalizeGitUrl('git@github.com:ncwtf/gteam.git')).toBe(canonical);
    expect(normalizeGitUrl('ssh://git@github.com/ncwtf/gteam.git')).toBe(canonical);
    expect(gitUrlsMatch('git@github.com:ncwtf/gteam.git', 'https://github.com/ncwtf/gteam')).toBe(true);
    expect(gitUrlsMatch('https://github.com/ncwtf/gteam', 'https://github.com/other/gteam')).toBe(false);
    expect(normalizeGitUrl('')).toBeNull();
    expect(normalizeGitUrl(null)).toBeNull();
  });
});
