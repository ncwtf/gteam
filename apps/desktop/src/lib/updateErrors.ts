/**
 * 把 tauri-plugin-updater 抛出的错误翻成能看懂的原因。
 * 插件的错误是序列化后的字符串（见 plugin 的 error.rs），这里按文案特征归类；
 * 认不出来的原样带上原始信息，不再统一说「暂时无法检查更新」。
 */
export type UpdateErrorKind =
  | 'manifest-missing'
  | 'manifest-invalid'
  | 'release-incomplete'
  | 'signature-mismatch'
  | 'signature-key'
  | 'signature-format'
  | 'download-failed'
  | 'timeout'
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

type Rule = { kind: UpdateErrorKind; test: RegExp; message: string | ((match: RegExpMatchArray) => string) };

/** 自己加的超时（检查 40 秒、下载 60 秒无进度）抛出的错误，不走文案匹配。 */
export class UpdateTimeoutError extends Error {
  readonly stage: UpdateStage;
  readonly seconds: number;
  constructor(stage: UpdateStage, seconds: number) {
    super(`update ${stage} timed out after ${seconds}s`);
    this.name = 'UpdateTimeoutError';
    this.stage = stage;
    this.seconds = seconds;
  }
}

// 顺序有讲究：越具体的越靠前。
const RULES: Rule[] = [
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
    // latest.json 里缺 signature 字段：发布不完整，不是签名校验没过
    kind: 'release-incomplete',
    test: /missing field [`'"]?signature/i,
    message: '这个版本的发布不完整：更新信息（latest.json）里缺少签名（signature），无法校验，已拒绝安装。请稍后再试，或联系发布者补全',
  },
  {
    // 下载内容和签名对不上：包被改过 / 下载损坏。这里不能说「公钥不匹配」。
    kind: 'signature-mismatch',
    test: /signature verification failed/i,
    message: '签名校验失败：下载的更新包内容与签名对不上（包可能被改动或下载损坏），已拒绝安装，请重试或手动下载安装包',
  },
  {
    // 签名是另一把密钥签的：这才是「公钥不匹配」
    kind: 'signature-key',
    test: /created with a different key|key id/i,
    message: '签名校验失败：更新包是用另一把密钥签名的，与应用内置的公钥不一致，已拒绝安装',
  },
  {
    kind: 'signature-format',
    test: /minisign|could not be decoded|invalid base64|base64|unsupported .*algorithm|unexpected signature algorithm/i,
    message: '签名文件格式不对或已损坏，无法校验，已拒绝安装',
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
    // 拿到了响应但不是合法 JSON / 字段不对（含 reqwest 的「error decoding response body」）
    kind: 'manifest-invalid',
    test: /error decoding response body|missing field|expected value|eof while parsing|invalid type|expected .* at line|trailing characters|unknown variant|failed to deserialize/i,
    message: '更新信息（latest.json）格式不正确或内容不完整，无法解析。可能是发布出了问题，请稍后再试',
  },
  {
    // 下载更新包时服务器回了非 2xx：不显示插件原文
    kind: 'download-failed',
    test: /download request failed with status:?\s*(\d{3})/i,
    message: (m) =>
      m[1] === '404'
        ? '下载更新包失败：服务器上找不到更新包（404），这个版本的发布可能不完整，请稍后再试或手动下载安装包'
        : `下载更新包失败：服务器返回 ${m[1]}，请稍后再试或手动下载安装包`,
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
    test: /error sending request|dns|connect|timed out|timeout|tls|certificate|network|unreachable|reset by peer|offline|lookup|socket|ssl|proxy|request or response body/i,
    message: '网络错误：连不上更新服务器（github.com），请检查网络、代理或稍后再试',
  },
];

function timeoutMessage(error: UpdateTimeoutError): string {
  return error.stage === 'check'
    ? `检查更新超时：${error.seconds} 秒内没有收到更新服务器的响应，请检查网络或代理后重试`
    : `下载更新超时：${error.seconds} 秒没有任何下载进度，已放弃本次下载（不会安装，也不会替换当前版本），请检查网络后重试，或手动下载安装包`;
}

export function describeUpdateError(error: unknown, stage: UpdateStage = 'check'): UpdateErrorInfo {
  const detail = rawUpdateError(error).trim();
  if (error instanceof UpdateTimeoutError) {
    return { kind: 'timeout', message: timeoutMessage(error), detail };
  }
  for (const rule of RULES) {
    const match = detail.match(rule.test);
    if (match) {
      return { kind: rule.kind, message: typeof rule.message === 'function' ? rule.message(match) : rule.message, detail };
    }
  }
  const short = detail.length > 120 ? `${detail.slice(0, 120)}…` : detail;
  const head = stage === 'install' ? '更新安装失败' : '检查更新失败';
  return { kind: 'unknown', message: short ? `${head}：${short}` : head, detail };
}
