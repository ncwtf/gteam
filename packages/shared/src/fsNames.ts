/**
 * Windows 保留设备名（不区分大小写，带扩展名也不行，如 CON.txt）。
 * 角色名、文件夹名会变成本地同步目录名，在 Windows 上这些名字建不出来。
 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const WINDOWS_BAD_CHARS = /[<>:"/\\|?*\u0000-\u001f]/;

/** 返回不能当作 Windows 目录/文件名的原因；可以用时返回 null。 */
export function windowsNameError(raw: string, label = '名称'): string | null {
  const name = String(raw ?? '').trim();
  if (!name) return null;
  if (WINDOWS_RESERVED.test(name)) return `${label}「${name}」是 Windows 保留名，在 Windows 上无法建成文件夹，请换一个`;
  if (WINDOWS_BAD_CHARS.test(name)) return `${label}不能包含 < > : " / \\ | ? * 或控制字符`;
  if (/[. ]$/.test(name)) return `${label}不能以句点或空格结尾（Windows 不支持）`;
  return null;
}
