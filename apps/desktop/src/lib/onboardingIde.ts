/** 角色教程里「配置 MCP 到 IDE」可选的 IDE；other = 复制通用 JSON 自己粘贴。 */
export type OnboardingIdeChoice = 'cursor' | 'claude-code' | 'codex' | 'codebuddy' | 'other';

export const ONBOARDING_IDE_OPTIONS: { id: OnboardingIdeChoice; name: string; hint: string }[] = [
  { id: 'cursor', name: 'Cursor', hint: '~/.cursor/mcp.json' },
  { id: 'claude-code', name: 'Claude Code', hint: '~/.claude.json' },
  { id: 'codex', name: 'Codex', hint: '~/.codex/config.toml' },
  { id: 'codebuddy', name: 'CodeBuddy', hint: '~/.codebuddy/.mcp.json' },
  { id: 'other', name: '其他 IDE', hint: '复制 mcpServers JSON，粘贴到 Windsurf/Trae/VS Code 等的 MCP 设置' }
];

const STORAGE_KEY = 'gteam.onboarding.ide';

export function isOnboardingIde(value: unknown): value is OnboardingIdeChoice {
  return ONBOARDING_IDE_OPTIONS.some((option) => option.id === value);
}

export function loadOnboardingIde(storage: Pick<Storage, 'getItem'> | null = typeof localStorage === 'undefined' ? null : localStorage): OnboardingIdeChoice {
  try {
    const value = storage?.getItem(STORAGE_KEY);
    return isOnboardingIde(value) ? value : 'cursor';
  } catch {
    return 'cursor';
  }
}

export function saveOnboardingIde(value: OnboardingIdeChoice, storage: Pick<Storage, 'setItem'> | null = typeof localStorage === 'undefined' ? null : localStorage): void {
  try {
    storage?.setItem(STORAGE_KEY, value);
  } catch {
    // 存不了就下次默认 Cursor
  }
}
