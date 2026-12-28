/**
 * macOS Gatekeeper 隔离标记（com.apple.quarantine）相关的纯逻辑，不依赖 Tauri，方便单测。
 *
 * 背景：gteam.app 是 ad-hoc 签名、没有公证，从网上下载后带隔离标记。Codex / Cursor 等 IDE 直接拉起
 * .app 里的 gteam-mcp 时，Gatekeeper 弹「未打开 gteam，Apple 无法验证……」，MCP 一直没响应直到超时。
 * 应用启动时会自动移除自己 .app 的标记（Rust 侧）；移除失败时这里负责提示和给出手动命令。
 * 前端永远不自己移除标记。
 */

export const DEFAULT_APP_PATH = '/Applications/gteam.app';

/** 与 Rust 的 quarantine::Status 一一对应（camelCase）。 */
export interface QuarantineStatus {
  applicable: boolean;
  appPath: string | null;
  mcpPath: string | null;
  appQuarantined: boolean;
  mcpQuarantined: boolean;
  command: string;
  /** removed / not_present / failed / not_in_app_bundle / not_mac；还没跑过则为空。 */
  startup: string | null;
  startupDetail: string | null;
}

export function shellQuote(value: string): string {
  if (value && /^[A-Za-z0-9_\-./:@%+=,]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** 手动移除隔离标记的命令。用实际安装路径；不知道就用默认的 /Applications/gteam.app。 */
export function xattrCommand(appPath?: string | null): string {
  const path = appPath && appPath.trim() ? appPath.trim() : DEFAULT_APP_PATH;
  return `xattr -dr com.apple.quarantine ${shellQuote(path)}`;
}

export function quarantineStillPresent(status: QuarantineStatus | null | undefined): boolean {
  return Boolean(status && status.applicable && (status.appQuarantined || status.mcpQuarantined));
}

export const FIRST_LAUNCH_NOTE =
  '第一次打开 gteam 时，需要在「系统设置 → 隐私与安全性」里点一次「仍要打开」。之后 gteam 会自动处理自己的隔离标记，MCP 就不会再被拦住。';

export interface QuarantineHint {
  show: boolean;
  /** 配置完成后检测到标记仍在，或启动时自动移除失败：用醒目样式。 */
  urgent: boolean;
  title: string;
  body: string;
  command: string;
}

/** MCP 配置页在 Mac 上显示的提示。其他平台 show=false。 */
export function quarantineHint(status: QuarantineStatus | null | undefined, os: string | null | undefined): QuarantineHint {
  const command = status?.command || xattrCommand(status?.appPath);
  if (os !== 'macos' || (status && !status.applicable)) {
    return { show: false, urgent: false, title: '', body: '', command };
  }
  const urgent = quarantineStillPresent(status) || status?.startup === 'failed';
  const title = urgent ? '⚠ macOS 仍在拦截 gteam 的 MCP 程序' : 'macOS 提示「无法验证」时';
  const detail = status?.startup === 'failed' && status.startupDetail ? `（自动清理失败：${status.startupDetail}）` : '';
  const body =
    (urgent
      ? 'gteam 自己的安装包里还带着隔离标记，IDE 启动 MCP 时会被 Gatekeeper 拦住（连接超时、弹出「无法验证」）。请在终端执行下面的命令，然后重启 IDE。'
      : '如果 MCP 连不上，或弹出「未打开 gteam，Apple 无法验证……」，请在终端执行下面的命令，然后重启 IDE。') +
    detail;
  return { show: true, urgent, title, body, command };
}

/** 一键配置之后追加到提示里的警告；没有问题返回 null。 */
export function postConfigureWarning(status: QuarantineStatus | null | undefined): string | null {
  if (!status || !quarantineStillPresent(status)) return null;
  const where = status.mcpQuarantined ? 'gteam-mcp' : 'gteam.app';
  return `⚠ ${where} 仍带 macOS 隔离标记，IDE 启动 MCP 时会被拦住。请在终端执行：${status.command}`;
}

export function appendQuarantineWarning(message: string, status: QuarantineStatus | null | undefined): string {
  const warning = postConfigureWarning(status);
  return warning ? `${message}；${warning}` : message;
}
