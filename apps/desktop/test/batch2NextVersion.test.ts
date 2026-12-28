import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shouldAutoOpenRoleOnboarding, nextRoleSortOrder } from '../src/lib/memberRole.ts';
import { ONBOARDING_IDE_OPTIONS, loadOnboardingIde, saveOnboardingIde } from '../src/lib/onboardingIde.ts';
import { SHORTCUTS, formatShortcut, matchShortcut, isTypingTarget, requestSettingsTab, consumeRequestedSettingsTab, peekRequestedSettingsTab } from '../src/lib/shortcuts.ts';
import { Window } from 'happy-dom';

// node 里没有 DOMParser：用 happy-dom 的
if (typeof (globalThis as any).DOMParser === 'undefined') (globalThis as any).DOMParser = new Window().DOMParser;
const { htmlPreviewDocument } = await import('../src/lib/sanitizeHtml.ts');

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('首次加入团队：没选角色或仍是加入时的占位角色就自动弹出角色教程，只弹一次', () => {
  assert.equal(shouldAutoOpenRoleOnboarding(false, null), true);
  assert.equal(shouldAutoOpenRoleOnboarding(false, '其他'), true);
  assert.equal(shouldAutoOpenRoleOnboarding(false, '管理员'), true);
  assert.equal(shouldAutoOpenRoleOnboarding(false, '前端'), false);
  assert.equal(shouldAutoOpenRoleOnboarding(true, null), false);
});

test('新角色排在最后', () => {
  assert.equal(nextRoleSortOrder([]), 0);
  assert.equal(nextRoleSortOrder([{ id: 'a', teamId: 't', name: 'x', sortOrder: 0 }, { id: 'b', teamId: 't', name: 'y', sortOrder: 5 }]), 6);
});

test('角色教程三块同页、没有先后顺序；可选 IDE；管理员可维护完整角色列表', () => {
  const src = read('../src/components/RoleOnboardingModal.tsx');
  assert.doesNotMatch(src, /下一步|上一步|role-onboarding-rail/);
  for (const title of ['选角色', '配置 MCP 到 IDE', '生成项目规则文件']) assert.match(src, new RegExp(title));
  assert.match(src, /ONBOARDING_IDE_OPTIONS\.map/);
  assert.doesNotMatch(src, /configureIde\('cursor'/);
  assert.match(src, /materializeTeamWorkRoles/);
  assert.match(src, /selectableNames\.map\(\(name\) => \(\s*<li/);
  const app = read('../src/components/FileManagerApp.tsx') + read('../src/components/file-manager/FileManagerToolbar.tsx');
  assert.match(app, /shouldAutoOpenRoleOnboarding\(false, role\)/);
  assert.match(app, />\s*角色教程\s*</);
});

test('IDE 选项覆盖已支持的 IDE + 其他（复制 JSON），并记住上次选择', () => {
  assert.deepEqual(ONBOARDING_IDE_OPTIONS.map((o) => o.id), ['cursor', 'claude-code', 'codex', 'codebuddy', 'other']);
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  assert.equal(loadOnboardingIde(storage), 'cursor');
  saveOnboardingIde('codex', storage);
  assert.equal(loadOnboardingIde(storage), 'codex');
  store.set('gteam.onboarding.ide', 'bogus');
  assert.equal(loadOnboardingIde(storage), 'cursor');
});

test('快捷键：Win/Linux 用 Ctrl，mac 用 ⌘；设置页列出说明', () => {
  const ev = (key: string, extra: Record<string, unknown> = {}) => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...extra }) as any;
  assert.equal(matchShortcut(ev('1', { ctrlKey: true }), 'other'), 'view-files');
  assert.equal(matchShortcut(ev('1', { metaKey: true }), 'other'), null);
  assert.equal(matchShortcut(ev('1', { metaKey: true }), 'mac'), 'view-files');
  assert.equal(matchShortcut(ev('K', { ctrlKey: true }), 'other'), 'focus-search');
  assert.equal(matchShortcut(ev('M', { ctrlKey: true, shiftKey: true }), 'other'), 'role-onboarding');
  assert.equal(matchShortcut(ev('m', { ctrlKey: true }), 'other'), null);
  assert.equal(matchShortcut(ev('?', { ctrlKey: true, code: 'Slash' }), 'other'), 'shortcut-help');
  assert.equal(matchShortcut(ev('a', { ctrlKey: true }), 'other'), null, 'Ctrl+A 留给文件列表/输入框');
  assert.equal(formatShortcut({ key: 'm', mod: true, shift: true }, 'other'), 'Ctrl+Shift+M');
  assert.equal(formatShortcut({ key: 'm', mod: true, shift: true }, 'mac'), '⌘ ⇧ M');
  assert.ok(SHORTCUTS.some((s) => s.action === 'global-toggle'));
  assert.equal(isTypingTarget({ tagName: 'input' } as any), true);
  assert.equal(isTypingTarget({ tagName: 'DIV' } as any), false);
  requestSettingsTab('shortcuts');
  assert.equal(peekRequestedSettingsTab(), 'shortcuts');
  assert.equal(peekRequestedSettingsTab(), 'shortcuts', '严格模式下初始化跑两次也拿得到');
  assert.equal(consumeRequestedSettingsTab(), 'shortcuts');
  assert.equal(consumeRequestedSettingsTab(), null);
  const settings = read('../src/components/SettingsView.tsx');
  const shortcutsTab = read('../src/components/settings/SettingsShortcutsTab.tsx');
  assert.match(settings, /tabBtn\('shortcuts', '快捷键'\)/);
  assert.match(shortcutsTab, /SHORTCUTS\.map/);
});

test('HTML 预览保留样式与 SVG，去掉脚本/事件/跳转并加 CSP', () => {
  const doc = htmlPreviewDocument(`<!doctype html><html><head><title>t</title><style>.a{color:red}</style><meta http-equiv="refresh" content="0;url=https://x"><base href="https://evil/"><script>alert(1)</script></head>
<body><div class="a" style="display:flex" onclick="alert(1)">你好</div><svg width="10"><rect width="10" height="10"/></svg><script>x()</script>
<a href="javascript:alert(1)">坏</a><iframe src="https://evil"></iframe><form action="https://evil"><button formaction="https://evil">b</button></form><link rel="stylesheet" href="https://cdn/x.css"><link rel="prefetch" href="https://track"></body></html>`);
  assert.match(doc, /<style>\.a\{color:red\}<\/style>/);
  assert.match(doc, /style="display:flex"/);
  assert.match(doc, /<svg width="10"><rect/);
  assert.match(doc, /Content-Security-Policy/);
  assert.match(doc, /default-src 'none'/);
  assert.match(doc, /rel="stylesheet"/);
  for (const bad of [/<script/i, /onclick/i, /javascript:/i, /<iframe/i, /http-equiv="refresh"/i, /<base/i, /formaction|action=/i, /prefetch/]) {
    assert.doesNotMatch(doc, bad);
  }
  const frag = htmlPreviewDocument('<p>片段</p>');
  assert.match(frag, /^<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"/);
  for (const file of ['DocumentPreview', 'StoredFilePreview', 'PreviewWindowApp']) {
    const src = read(`../src/components/${file}.tsx`);
    assert.match(src, /sandbox=""/);
    assert.match(src, /srcDoc=\{htmlPreviewDocument\(/);
  }
});

test('mac/Linux 下 IDE 配置文件是点开头路径：能力文件必须显式放行（$HOME/** 不匹配点文件）', () => {
  const cap = JSON.parse(read('../src-tauri/capabilities/default.json'));
  const fsPerms = cap.permissions.filter((p: any) => typeof p === 'object' && String(p.identifier).startsWith('fs:'));
  const need = ['$HOME/.cursor/**', '$HOME/.claude.json', '$HOME/.codex/**', '$HOME/.codebuddy/**', '$HOME/.codebuddy/.mcp.json', '$HOME/.codebuddy.json', '$HOME/.gteam/**'];
  for (const perm of fsPerms) {
    const paths = perm.allow.map((a: any) => a.path);
    for (const p of need) assert.ok(paths.includes(p), `${perm.identifier} 缺 ${p}`);
    assert.ok(!paths.includes('$HOME/.ssh/**'));
  }
  const mkdir = fsPerms.find((p: any) => p.identifier === 'fs:allow-mkdir');
  assert.ok(mkdir.allow.some((a: any) => a.path === '$HOME'), 'mkdir 父目录为 $HOME（~/.claude.json）');
});

test('能力文件不再静态放行整个家目录：用户选的同步目录/另存路径走运行时 allow_user_fs_path；预览窗口没有任何 fs 路径', () => {
  const cap = JSON.parse(read('../src-tauri/capabilities/default.json'));
  const fsPerms = cap.permissions.filter((p: any) => typeof p === 'object' && String(p.identifier).startsWith('fs:'));
  assert.ok(fsPerms.length >= 10);
  for (const perm of fsPerms) {
    const paths: string[] = perm.allow.map((a: any) => a.path);
    assert.ok(!paths.includes('$HOME/**'), `${perm.identifier} 仍放行 $HOME/**`);
    for (const path of paths) {
      assert.ok(path === '$HOME' || path === '$APPDATA/**' || /^\$HOME\/\.(cursor|claude\.json|codex|codebuddy|gteam)/.test(path), `${perm.identifier} 多出 ${path}`);
    }
    // $HOME 本身只能用于 exists/mkdir（mkdir -p 的父目录），不能读写
    if (!['fs:allow-exists', 'fs:allow-mkdir'].includes(perm.identifier)) assert.ok(!paths.includes('$HOME'));
  }
  const preview = JSON.parse(read('../src-tauri/capabilities/preview.json'));
  const previewFs = preview.permissions.filter((p: any) => typeof p === 'object' && String(p.identifier).startsWith('fs:'));
  assert.deepEqual(previewFs, []);
});
