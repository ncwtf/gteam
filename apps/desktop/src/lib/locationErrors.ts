/**
 * 文件视图加载当前位置失败时，哪些错误不该弹顶部红条。
 * - 登录已失效：页面上已经有「重新登录」表单，再弹 401/「登录已过期」是重复噪音。
 * - 改服务器地址/换到另一台服务器后，旧的项目组 id 在新服务器上 404「项目组不存在」：
 *   这是本地残留的选中位置，应清掉选中，而不是报错。
 */
export type LocationErrorDecision = 'show' | 'hide' | 'reset-location';

export function classifyLocationError(
  err: unknown,
  ctx: { authFailed: boolean; projectId?: string | null; knownProjectIds: string[] }
): LocationErrorDecision {
  const status = (err as any)?.response?.status as number | undefined;
  if (ctx.authFailed && (status === 401 || status === 403 || !status)) return 'hide';
  if (status === 401) return 'hide'; // 401 会触发全局重新登录表单
  if (status === 404 && ctx.projectId && !ctx.knownProjectIds.includes(ctx.projectId)) return 'reset-location';
  const message = String((err as any)?.response?.data?.error || '');
  if (status === 404 && message === '项目组不存在' && ctx.projectId) return 'reset-location';
  return 'show';
}
