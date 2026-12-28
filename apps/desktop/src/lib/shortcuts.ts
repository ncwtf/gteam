/**
 * 应用内快捷键（窗口获得焦点时生效）+ 全局快捷键说明。
 * 纯函数便于测试；FileManagerApp 负责把动作落到界面上，设置页「快捷键」列出全部说明。
 */
export type ShortcutAction =
  | 'view-files'
  | 'view-messages'
  | 'view-issues'
  | 'view-settings'
  | 'focus-search'
  | 'role-onboarding'
  | 'share-manager'
  | 'shortcut-help';

export type ShortcutPlatform = 'mac' | 'other';

export interface ShortcutDef {
  action: ShortcutAction | 'global-toggle' | 'select-all' | 'close-dialog';
  /** 主键（KeyboardEvent.key 小写；数字直接写） */
  key: string;
  mod: boolean;
  shift?: boolean;
  label: string;
  /** 在输入框里也生效 */
  allowInInput?: boolean;
  /** 只做说明，由别处实现（全局快捷键、列表全选、Esc） */
  infoOnly?: boolean;
}

export const SHORTCUTS: ShortcutDef[] = [
  { action: 'global-toggle', key: 'g', mod: true, shift: true, label: '显示/隐藏主窗口（全局，软件在后台也有效；Linux Wayland 下可能无效，可用托盘）', infoOnly: true },
  { action: 'view-files', key: '1', mod: true, label: '切到「文件」', allowInInput: true },
  { action: 'view-messages', key: '2', mod: true, label: '切到「消息」', allowInInput: true },
  { action: 'view-issues', key: '3', mod: true, label: '切到「问题」', allowInInput: true },
  { action: 'view-settings', key: ',', mod: true, label: '打开「设置」', allowInInput: true },
  { action: 'focus-search', key: 'k', mod: true, label: '聚焦顶部搜索框', allowInInput: true },
  { action: 'role-onboarding', key: 'm', mod: true, shift: true, label: '打开「角色教程」（选角色 / 配置 MCP / 生成项目规则文件）', allowInInput: true },
  { action: 'share-manager', key: 'l', mod: true, shift: true, label: '打开/关闭「我的分享」', allowInInput: true },
  { action: 'shortcut-help', key: '/', mod: true, label: '查看快捷键说明（设置 → 快捷键）', allowInInput: true },
  { action: 'select-all', key: 'a', mod: true, label: '文件列表获得焦点时全选', infoOnly: true },
  { action: 'close-dialog', key: 'escape', mod: false, label: '关闭弹框 / 角色教程', infoOnly: true }
];

export const SHORTCUT_EVENT = 'gteam:shortcut';

export function shortcutPlatform(platformName?: string | null): ShortcutPlatform {
  const value = String(platformName ?? (typeof navigator === 'undefined' ? '' : navigator.platform || navigator.userAgent)).toLowerCase();
  return value.includes('mac') || value === 'macos' || value.includes('darwin') ? 'mac' : 'other';
}

export function formatShortcut(def: Pick<ShortcutDef, 'key' | 'mod' | 'shift'>, platform: ShortcutPlatform): string {
  const parts: string[] = [];
  if (def.mod) parts.push(platform === 'mac' ? '⌘' : 'Ctrl');
  if (def.shift) parts.push(platform === 'mac' ? '⇧' : 'Shift');
  const key = def.key === 'escape' ? 'Esc' : def.key.length === 1 ? def.key.toUpperCase() : def.key;
  parts.push(key);
  return parts.join(platform === 'mac' ? ' ' : '+');
}

type KeyLike = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'> & { code?: string };

/** 把按键事件映射成动作；mac 用 ⌘，其他平台用 Ctrl。 */
export function matchShortcut(event: KeyLike, platform: ShortcutPlatform, typing = false): ShortcutAction | null {
  const mod = platform === 'mac' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || event.altKey) return null;
  let key = String(event.key || '').toLowerCase();
  // Shift+数字/符号在不同键盘布局下 key 会变，用 code 兜底
  if (event.code && /^Digit\d$/.test(event.code)) key = event.code.slice(5);
  if (event.code === 'Slash') key = '/';
  if (event.code === 'Comma') key = ',';
  for (const def of SHORTCUTS) {
    if (def.infoOnly || !def.mod) continue;
    if (def.key !== key) continue;
    if (Boolean(def.shift) !== Boolean(event.shiftKey)) continue;
    if (typing && !def.allowInInput) continue;
    return def.action as ShortcutAction;
  }
  return null;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
}

/** 快捷键要求打开设置的某个分页；设置页挂载时读取一次。 */
let pendingSettingsTab: string | null = null;
export function requestSettingsTab(tab: string): void {
  pendingSettingsTab = tab;
}
/** 只看不清（React 严格模式下 useState 初始化会跑两次，不能在里面清掉）。 */
export function peekRequestedSettingsTab(): string | null {
  return pendingSettingsTab;
}
export function consumeRequestedSettingsTab(): string | null {
  const tab = pendingSettingsTab;
  pendingSettingsTab = null;
  return tab;
}

export const SHORTCUTS_ENABLED_KEY = 'gteam.shortcuts.enabled';
export const SHORTCUTS_CHANGED_EVENT = 'gteam:shortcuts-changed';

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export function isInAppShortcutsEnabled(storage?: StorageLike | null): boolean {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return true;
    return store.getItem(SHORTCUTS_ENABLED_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setInAppShortcutsEnabled(enabled: boolean, storage?: StorageLike | null): void {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (store) {
      store.setItem(SHORTCUTS_ENABLED_KEY, enabled ? 'true' : 'false');
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(SHORTCUTS_CHANGED_EVENT, { detail: enabled }));
    }
  } catch {
    // 忽略受限环境存储错误
  }
}
