/**
 * 把 tauri-plugin-updater 抛出的错误翻成能看懂的原因。
 * 插件的错误是序列化后的字符串（见 plugin 的 error.rs），这里按文案特征归类；
 * 认不出来的原样带上原始信息，不再统一说「暂时无法检查更新」。
 */
export type UpdateErrorKind =
  | 'manifest-missing'
  | 'manifest-invalid'
  | 'network'
  | 'platform-missing'
  | 'signature'
  | 'version-mismatch'
  | 'bad-package'
  | 'permission'
  | 'cancelled'
  | 'not-configured'
  | 'unknown';

export type UpdateErrorInfo = {
  kind: UpdateErrorKind;
  /** 给用户看的原因 */
  message: string;
  /** 插件给的原始文本，仅用于日志/排查 */
  detail: string;
};

export type UpdateStage = 'check' | 'install';

export function rawUpdateError(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message);
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

const RULES: Array<{ kind: UpdateErrorKind; test: RegExp; message: string }> = [
  {
    kind: 'not-configured',
    test: /does not have any endpoints|endpoints.*not set/i,
    message: '更新地址没有配置（安装包缺少 updater endpoints），请重新安装官方安装包',
  },
  {
    kind: 'version-mismatch',
    test: /signed for version|does not specify the version|requireSignedVersion/i,
    message: '签名校验失败：更新包签名的版本与更新信息里的版本对不上，已拒绝安装',
  },
  {
    kind: 'signature',
    test: /minisign|signature|could not be decoded|key id|public key|verification failed|invalid base64|base64/i,
    message: '签名校验失败：更新包与应用内置的公钥对不上（或签名文件损坏），已拒绝安装',
  },
  {
    kind: 'platform-missing',
    test: /was not found in the response .platforms|none of the fallback platforms/i,
    message: '更新信息里没有适用于本机系统的安装包（latest.json 的 platforms 缺当前平台）',
  },
  {
    kind: 'manifest-missing',
    test: /could not fetch a valid release json/i,
    message: '未找到更新信息（latest.json 不存在或打不开：最新发布里没有更新清单，或地址返回了非 2xx）',
  },
  {
    kind: 'manifest-invalid',
    test: /missing field|expected value|eof while parsing|invalid type|expected .* at line|trailing characters|unknown variant|failed to deserialize/i,
    message: '更新信息（latest.json）格式不正确，无法解析',
  },
  {
    kind: 'bad-package',
    test: /invalid updater binary format|binary for the current target|extract/i,
    message: '下载到的更新包格式不对，无法安装',
  },
  {
    kind: 'cancelled',
    test: /authentication failed|cancelled/i,
    message: '更新已取消：没有通过系统授权',
  },
  {
    kind: 'permission',
    test: /permission denied|access is denied|mount point|read-only|not permitted|failed to install the update/i,
    message: '没有权限写入安装目录，更新安装失败（可用管理员身份重新安装，或手动下载安装包）',
  },
  {
    kind: 'network',
    test: /error sending request|error decoding response|dns|connect|timed out|timeout|tls|certificate|network|unreachable|reset by peer|offline|lookup|socket|ssl|proxy|request or response body/i,
    message: '网络错误：连不上更新服务器（github.com），请检查网络、代理或稍后再试',
  },
];

export function describeUpdateError(error: unknown, stage: UpdateStage = 'check'): UpdateErrorInfo {
  const detail = rawUpdateError(error).trim();
  for (const rule of RULES) {
    if (rule.test.test(detail)) {
      return { kind: rule.kind, message: rule.message, detail };
    }
  }
  const short = detail.length > 120 ? `${detail.slice(0, 120)}…` : detail;
  const head = stage === 'install' ? '更新安装失败' : '检查更新失败';
  return { kind: 'unknown', message: short ? `${head}：${short}` : head, detail };
}
