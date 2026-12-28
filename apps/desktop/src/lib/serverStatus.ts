/** 设置页「服务器状态」：登录失效时不能显示「在线」（实时通道可能还连着旧令牌）。 */
export type ServerStatusView = { label: string; color: string; showWs: boolean };

export function serverStatusView(input: { authFailed: boolean; serverOnline: boolean | null | undefined; ws: boolean }): ServerStatusView {
  if (input.authFailed) return { label: '● 登录已失效，请重新登录', color: '#d97706', showWs: false };
  if (input.serverOnline === true) return { label: '● 在线', color: '#0a0', showWs: input.ws };
  if (input.serverOnline === false) return { label: '● 离线', color: '#c00', showWs: false };
  return { label: '○ 检测中...', color: '#888', showWs: false };
}

/** 重新登录成功（authFailed 由 true 变 false）后，之前的失败提示应清掉。 */
export function shouldClearStaleTeamMessage(prevAuthFailed: boolean, authFailed: boolean, messageOk: boolean): boolean {
  return prevAuthFailed && !authFailed && !messageOk;
}
