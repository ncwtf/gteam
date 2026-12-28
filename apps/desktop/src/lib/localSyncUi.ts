/**
 * 本地同步的桌面 UI 接口：读写每个项目组的本地根路径、判断条目是否已出现在本地、打开对应文件夹。
 * 不负责实际上传下载或改路径后搬文件；同步引擎由服务端/桌面运行时另行实现。
 */

export type LocalSyncRoots = Record<string, string>;

const STORAGE_KEY = 'gteam.localSync.roots';
const STORE_FILE = 'gteam-desktop.json';
const STORE_FIELD = 'localSyncRoots';

export function pathSeparator(root: string): '\\' | '/' {
  return /\\/.test(root) && !/\//.test(root) ? '\\' : '/';
}

export function sanitizePathSegment(name: string): string {
  const text = name.replace(/[\\/:*?"<>|]/g, '_').trim();
  return text || '_';
}

export function joinLocalPath(root: string, ...segments: string[]): string {
  const sep = pathSeparator(root);
  const trimmedRoot = root.replace(/[\\/]+$/, '');
  const parts = segments
    .map((segment) => sanitizePathSegment(String(segment || '').replace(/[\\/]+/g, ' ')))
    .filter(Boolean);
  if (!trimmedRoot) return parts.join(sep);
  return [trimmedRoot, ...parts].join(sep);
}

export type SyncLocationKind = 'project' | 'global' | 'requirement' | 'stage' | 'folder';

export type FolderPathInfo = {
  id: string;
  name: string;
  parentType: string;
  parentId: string | null;
  stage?: string | null;
};

function folderChain(folder: FolderPathInfo, folders: FolderPathInfo[]): FolderPathInfo[] {
  const byId = new Map(folders.map((item) => [item.id, item]));
  const chain: FolderPathInfo[] = [];
  const seen = new Set<string>();
  let current: FolderPathInfo | undefined = folder;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current);
    if (current.parentType !== 'folder' || !current.parentId) break;
    current = byId.get(current.parentId);
  }
  return chain;
}

export function relativeSyncSegments(input: {
  projectName: string;
  locationType: SyncLocationKind;
  requirementTitle?: string | null;
  stageName?: string | null;
  folder?: FolderPathInfo | null;
  folders?: FolderPathInfo[];
  itemName?: string | null;
}): string[] {
  const segments: string[] = [sanitizePathSegment(input.projectName || '项目组')];
  const folders = input.folders || [];

  const appendFolderTail = (folder: FolderPathInfo | null | undefined) => {
    if (!folder) return;
    const chain = folderChain(folder, folders);
    const top = chain[0];
    if (top?.parentType === 'global') segments.push('全局文档');
    if (top?.parentType === 'requirement' || top?.parentType === 'stage') {
      if (input.requirementTitle) segments.push(sanitizePathSegment(input.requirementTitle));
    }
    if (top?.parentType === 'stage' && (top.stage || input.stageName)) {
      segments.push(sanitizePathSegment(top.stage || input.stageName || '阶段'));
    }
    for (const item of chain) segments.push(sanitizePathSegment(item.name));
  };

  if (input.locationType === 'global') segments.push('全局文档');
  if (input.locationType === 'requirement' && input.requirementTitle) {
    segments.push(sanitizePathSegment(input.requirementTitle));
  }
  if (input.locationType === 'stage') {
    if (input.requirementTitle) segments.push(sanitizePathSegment(input.requirementTitle));
    if (input.stageName) segments.push(sanitizePathSegment(input.stageName));
  }
  if (input.locationType === 'folder') appendFolderTail(input.folder);

  if (input.itemName) segments.push(sanitizePathSegment(input.itemName));
  return segments;
}

/** sync-tree 里没有「全局文档 / 需求 / 阶段」这些虚拟节点，路径要比对时补上。 */
export type VirtualPathRequirement = {
  id: string;
  title: string;
  stages?: Array<{ name: string }>;
};

export function virtualPrefixSegments(
  projectName: string,
  location: { parentType?: string | null; parentId?: string | null; stage?: string | null },
  requirements: VirtualPathRequirement[] = []
): string[] {
  const segments = [sanitizePathSegment(projectName || '项目组')];
  const parentType = location.parentType || '';
  if (parentType === 'global') {
    segments.push('全局文档');
    return segments;
  }
  if (parentType === 'requirement' || parentType === 'stage') {
    const title = requirements.find((item) => item.id === location.parentId)?.title;
    if (title) segments.push(sanitizePathSegment(title));
    if (parentType === 'stage' && location.stage) {
      segments.push(sanitizePathSegment(location.stage));
    }
  }
  return segments;
}

/** 由 sync-tree 祖先链（最顶层在前）拼出与本地约定一致的相对路径。 */
export function buildSyncTreeRelativePath(
  projectName: string,
  ancestorsRootFirst: Array<{
    name: string;
    parentType?: string | null;
    parentId?: string | null;
    stage?: string | null;
  }>,
  requirements: VirtualPathRequirement[] = []
): string {
  if (ancestorsRootFirst.length === 0) return sanitizePathSegment(projectName || '项目组');
  const prefix = virtualPrefixSegments(projectName, ancestorsRootFirst[0], requirements);
  const names = ancestorsRootFirst.map((node) => sanitizePathSegment(node.name));
  return [...prefix, ...names].join('/');
}

/** 「全局文档」、需求名、阶段名这些约定目录不应建成服务端文件夹。 */
export function reservedVirtualDirectoryPaths(
  projectName: string,
  requirements: VirtualPathRequirement[] = []
): string[] {
  const project = sanitizePathSegment(projectName || '项目组');
  const paths = [`${project}/全局文档`];
  for (const req of requirements) {
    const reqPath = `${project}/${sanitizePathSegment(req.title || '需求')}`;
    paths.push(reqPath);
    for (const stage of req.stages || []) {
      paths.push(`${reqPath}/${sanitizePathSegment(stage.name)}`);
    }
  }
  return paths;
}

/** 去掉约定的「全局文档 / 需求 / 阶段」虚拟层，得到补路径前的旧相对路径。 */
export function legacyPathWithoutVirtualPrefix(
  relativePath: string,
  projectName: string,
  requirements: VirtualPathRequirement[] = []
): string | null {
  const project = sanitizePathSegment(projectName || '项目组');
  const parts = relativePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts[0] !== project || parts.length < 2) return null;
  let drop = 0;
  if (parts[1] === '全局文档') {
    drop = 1;
  } else {
    const requirement = requirements.find((item) => sanitizePathSegment(item.title || '需求') === parts[1]);
    if (!requirement) return null;
    drop = 1;
    if (parts.length >= 3) {
      const stage = (requirement.stages || []).find((item) => sanitizePathSegment(item.name) === parts[2]);
      if (stage) drop = 2;
    }
  }
  const rest = parts.slice(1 + drop);
  if (rest.length === 0) return null;
  return [project, ...rest].join('/');
}

export const LEFTOVER_FOLDER_SUFFIX = '（重复，可手动删除）';

function samePathSegment(left: string, right: string): boolean {
  return left === right || sanitizePathSegment(left) === sanitizePathSegment(right);
}

/** 以前误建成的、与约定虚拟目录同名的服务端文件夹。 */
export function leftoverReservedFolderName(
  folder: { name: string; parentType?: string | null; parentId?: string | null; stage?: string | null },
  requirements: VirtualPathRequirement[] = []
): string | null {
  const name = (folder.name || '').trim();
  if (!name) return null;
  const parentType = folder.parentType || '';
  const parentId = folder.parentId ?? null;
  if (parentType === 'project' && !parentId) {
    if (samePathSegment(name, '全局文档')) return name;
    if (requirements.some((item) => samePathSegment(name, item.title || '需求'))) return name;
  }
  if (parentType === 'requirement' && parentId) {
    const requirement = requirements.find((item) => item.id === parentId);
    if (requirement?.stages?.some((stage) => samePathSegment(name, stage.name))) return name;
  }
  return null;
}

export function leftoverReservedFolderLabel(name: string): string {
  if (name.endsWith(LEFTOVER_FOLDER_SUFFIX)) return name;
  return `${name}${LEFTOVER_FOLDER_SUFFIX}`;
}

export function leftoverReservedFolderHint(hasLeftover: boolean): string | null {
  if (!hasLeftover) return null;
  return '左侧带「重复，可手动删除」的是以前误建成的文件夹，不是约定目录。请先打开它，把还要用的文件挪到同名的约定项里（或确认那边已经有了），再删除这个重复文件夹。新版本不会再自动生成这类文件夹，也不会自动删除已有的。';
}

/** 在约定虚拟目录所在层级，禁止再新建同名文件夹。返回拒绝原因，允许时返回 null。 */
export function reservedFolderCreateError(
  name: string,
  location: { type: string; requirement?: { id: string; title: string; stages?: Array<{ name: string }> } },
  requirements: VirtualPathRequirement[] = []
): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (location.type === 'project') {
    if (samePathSegment(trimmed, '全局文档') || requirements.some((item) => samePathSegment(trimmed, item.title || '需求'))) {
      return `「${trimmed}」是约定目录，不能再建成文件夹。请使用左侧已有的「${trimmed}」。`;
    }
  }
  if (location.type === 'requirement' && location.requirement?.stages?.some((stage) => samePathSegment(trimmed, stage.name))) {
    return `「${trimmed}」是约定的阶段目录，不能再建成文件夹。请使用左侧已有的「${trimmed}」。`;
  }
  return null;
}

export type SyncLibraryParent =
  | { type: 'project' }
  | { type: 'global' }
  | { type: 'requirement'; requirementId: string }
  | { type: 'stage'; requirementId: string; stage: string }
  | { type: 'folder'; folderId: string };

/** 根据本地相对路径找出应写入的服务端父级；约定的需求、阶段、全局文档目录不能落到项目组根。 */
export function parentForRelativePath(
  relativePath: string,
  projectName: string,
  remote: Array<{ id: string; kind: string; relativePath: string }> = [],
  requirements: VirtualPathRequirement[] = []
): SyncLibraryParent {
  const project = sanitizePathSegment(projectName || '项目组');
  const parts = relativePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts[0] === project) parts.shift();
  parts.pop();
  if (parts.length === 0) return { type: 'project' };

  const folderPath = [project, ...parts].join('/');
  const folder = remote.find((node) => node.kind === 'folder' && node.relativePath.replace(/\\/g, '/') === folderPath);
  if (folder) return { type: 'folder', folderId: folder.id };

  if (parts[0] === '全局文档') return { type: 'global' };

  const requirement = requirements.find((item) => sanitizePathSegment(item.title || '需求') === parts[0]);
  if (!requirement) return { type: 'project' };
  if (parts.length >= 2) {
    const stage = (requirement.stages || []).find((item) => sanitizePathSegment(item.name) === parts[1]);
    if (stage) return { type: 'stage', requirementId: requirement.id, stage: stage.name };
  }
  return { type: 'requirement', requirementId: requirement.id };
}

export function localItemPath(root: string, segments: string[]): string {
  return joinLocalPath(root, ...segments);
}

export function parentPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (idx <= 0) return trimmed;
  return trimmed.slice(0, idx);
}

/** 文件打开其父文件夹；文件夹打开自身路径。 */
export function localFolderToOpen(root: string, segments: string[], isFile: boolean): string {
  if (!isFile) return localItemPath(root, segments);
  if (segments.length <= 1) return joinLocalPath(root, ...segments.slice(0, 1)) || root;
  return localItemPath(root, segments.slice(0, -1));
}

function readLocalStorage(): LocalSyncRoots {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const roots: LocalSyncRoots = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim()) roots[key] = value;
    }
    return roots;
  } catch {
    return {};
  }
}

function writeLocalStorage(roots: LocalSyncRoots) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(roots));
  } catch {
    // 测试环境或隐私模式可能没有 localStorage。
  }
}

async function tauriStore(): Promise<{
  get: (key: string) => Promise<LocalSyncRoots | undefined>;
  set: (key: string, value: LocalSyncRoots) => Promise<void>;
  save: () => Promise<void>;
} | null> {
  try {
    const mod = await import('@tauri-apps/plugin-store');
    return await mod.Store.load(STORE_FILE, { autoSave: true });
  } catch {
    return null;
  }
}

export async function loadSyncRoots(): Promise<LocalSyncRoots> {
  const store = await tauriStore();
  if (store) {
    const fromStore = await store.get(STORE_FIELD);
    if (fromStore && typeof fromStore === 'object') {
      writeLocalStorage(fromStore);
      return fromStore;
    }
  }
  return readLocalStorage();
}

export async function getProjectSyncRoot(projectId: string): Promise<string | null> {
  const roots = await loadSyncRoots();
  const path = roots[projectId];
  return path && path.trim() ? path : null;
}

export async function setProjectSyncRoot(projectId: string, path: string | null): Promise<LocalSyncRoots> {
  const roots = await loadSyncRoots();
  if (path && path.trim()) roots[projectId] = path.trim();
  else delete roots[projectId];
  const store = await tauriStore();
  if (store) {
    await store.set(STORE_FIELD, roots);
    await store.save();
  }
  writeLocalStorage(roots);
  return roots;
}


/** 把用户选定的绝对路径加入运行时 FS 权限（只加这一条，不开放整盘）。预览窗口不能调用。 */
/** kind=repo：代码仓库目录，额外放开 .cursor/rules（unix 上 `目录/**` 不匹配点目录） */
export async function allowUserFsPath(path: string, kind: 'dir' | 'file' | 'repo' = 'dir'): Promise<void> {
  const target = path?.trim();
  if (!target) return;
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  if (getCurrentWindow().label !== 'main') {
    throw new Error('只能由主窗口授权路径');
  }
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('allow_user_fs_path', { path: target, kind });
}

/** 把 Tauri FS/shell 错误说成人能看懂的权限/路径问题。 */
export function formatLocalFsError(err: unknown, path: string, action: '创建' | '写入' | '读取' | '打开' = '写入'): string {
  const raw = err instanceof Error ? err.message : String(err || '');
  const text = raw.toLowerCase();
  if (
    text.includes('scope') ||
    text.includes('not allowed') ||
    text.includes('forbidden') ||
    text.includes('denied') ||
    text.includes('permission') ||
    text.includes('未授权') ||
    text.includes('没有权限') ||
    text.includes('os error 5')
  ) {
    return `没有权限${action}「${path}」。请确认应用有权访问该盘符/目录（例如 D:\\DATA\\gteam），或换到有写权限的位置。`;
  }
  if (
    text.includes('not found') ||
    text.includes('no such file') ||
    text.includes('os error 2') ||
    text.includes('enoent')
  ) {
    return `找不到路径「${path}」，请检查目录是否存在。`;
  }
  if (raw.trim()) return `${action}「${path}」失败：${raw}`;
  return `${action}本地目录失败`;
}

export async function localPathExists(path: string): Promise<boolean> {
  if (!path) return false;
  try {
    const { exists } = await import('@tauri-apps/plugin-fs');
    return Boolean(await exists(path));
  } catch (err) {
    // 权限不足时 exists 也会抛错；对外当作「不可用」并让上层用 formatLocalFsError。
    const message = err instanceof Error ? err.message.toLowerCase() : '';
    if (message.includes('scope') || message.includes('not allowed') || message.includes('forbidden')) {
      throw new Error(formatLocalFsError(err, path, '读取'));
    }
    return false;
  }
}

export async function ensureLocalDirectory(path: string): Promise<void> {
  if (!path?.trim()) throw new Error('未设置本地路径');
  try {
    await allowUserFsPath(path, 'dir');
    const { mkdir } = await import('@tauri-apps/plugin-fs');
    await mkdir(path, { recursive: true });
  } catch (err) {
    throw new Error(formatLocalFsError(err, path, '创建'));
  }
}

export async function chooseLocalDirectory(title = '选择本地同步目录'): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({ directory: true, multiple: false, title });
  if (typeof selected !== 'string' || !selected.trim()) return null;
  const path = selected.trim();
  await allowUserFsPath(path, 'dir');
  return path;
}

/** 打开本地文件夹；若目录还不存在，先按路径递归创建再建。
 *  不使用 shell.open：它默认只允许 http/mailto/tel，本地路径会被拦下并误报成权限错误。
 */
export async function openLocalFolder(path: string): Promise<void> {
  if (!path) throw new Error('未设置本地路径');
  await ensureLocalDirectory(path);
  try {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    if (getCurrentWindow().label !== 'main') {
      throw new Error('只能由主窗口打开本地路径');
    }
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('open_user_fs_path', { path });
  } catch (err) {
    throw new Error(formatLocalFsError(err, path, '打开'));
  }
}


export function pathsEqual(a: string, b: string): boolean {
  const norm = (value: string) => value.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
  return norm(a.trim()) === norm(b.trim());
}

/** child 是否位于 parent 之内（含相等时返回 false）。 */
export function isNestedPath(parent: string, child: string): boolean {
  const sep = '/';
  const norm = (value: string) => value.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
  const from = norm(parent);
  const to = norm(child);
  if (!from || !to || from === to) return false;
  return to.startsWith(from + sep);
}

export function conflictCopyName(name: string, existing: Set<string>): string {
  const suffix = '（来自旧目录）';
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let candidate = `${stem}${suffix}${ext}`;
  let n = 2;
  while (existing.has(candidate)) {
    candidate = `${stem}${suffix}${n}${ext}`;
    n += 1;
  }
  return candidate;
}

type FsApi = {
  exists: (path: string) => Promise<boolean>;
  mkdir: (path: string, opts?: { recursive?: boolean }) => Promise<void>;
  readDir: (path: string) => Promise<Array<{ name: string; isDirectory: boolean }>>;
  rename: (from: string, to: string) => Promise<void>;
  copyFile: (from: string, to: string) => Promise<void>;
  remove: (path: string, opts?: { recursive?: boolean }) => Promise<void>;
};

async function listNames(fs: FsApi, dir: string): Promise<Set<string>> {
  try {
    const entries = await fs.readDir(dir);
    return new Set(entries.map((entry) => entry.name).filter(Boolean));
  } catch {
    return new Set();
  }
}

async function isDirectory(fs: FsApi, path: string): Promise<boolean> {
  try {
    await fs.readDir(path);
    return true;
  } catch {
    return false;
  }
}

async function moveEntry(fs: FsApi, from: string, to: string): Promise<string[]> {
  const warnings: string[] = [];
  const destExists = await fs.exists(to);
  if (!destExists) {
    try {
      await fs.rename(from, to);
      return warnings;
    } catch {
      const parent = parentPath(to);
      if (parent && parent !== to) await fs.mkdir(parent, { recursive: true }).catch(() => undefined);
      try {
        await fs.rename(from, to);
        return warnings;
      } catch {
        // 跨盘时 rename 可能失败，后面按目录或文件复制。
      }
    }
  }

  const fromIsDir = await isDirectory(fs, from);
  if (fromIsDir) {
    if (!destExists) await fs.mkdir(to, { recursive: true });
    const destIsDir = await isDirectory(fs, to);
    if (!destIsDir) {
      const existing = await listNames(fs, parentPath(to));
      const renamed = joinLocalPath(parentPath(to), conflictCopyName(to.split(/[\\/]/).pop() || 'folder', existing));
      warnings.push(`目标处已有同名文件，目录改名为 ${renamed}`);
      await moveEntry(fs, from, renamed);
      return warnings;
    }
    const entries = await fs.readDir(from);
    for (const entry of entries) {
      if (!entry.name) continue;
      warnings.push(...await moveEntry(fs, joinLocalPath(from, entry.name), joinLocalPath(to, entry.name)));
    }
    try {
      const leftover = await fs.readDir(from);
      if (leftover.length === 0) await fs.remove(from, { recursive: true });
    } catch {
      // 原目录不必强行删干净。
    }
    return warnings;
  }

  if (destExists) {
    const parent = parentPath(to);
    const existing = await listNames(fs, parent);
    const name = conflictCopyName(to.split(/[\\/]/).pop() || 'file', existing);
    const renamed = joinLocalPath(parent, name);
    warnings.push(`未覆盖已有文件，改为保存为 ${name}`);
    await moveFile(fs, from, renamed);
    return warnings;
  }

  await moveFile(fs, from, to);
  return warnings;
}

async function moveFile(fs: FsApi, from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
    return;
  } catch {
    await fs.copyFile(from, to);
    await fs.remove(from);
  }
}

export async function moveSyncRoot(oldPath: string, newPath: string, fs?: FsApi): Promise<{ moved: boolean; warning?: string }> {
  const from = oldPath.trim();
  const to = newPath.trim();
  if (!from || !to || pathsEqual(from, to)) return { moved: false };
  if (isNestedPath(from, to) || isNestedPath(to, from)) {
    throw new Error('新路径不能位于原路径之内，原路径也不能位于新路径之内');
  }
  const api = fs || await import('@tauri-apps/plugin-fs') as unknown as FsApi;
  if (!(await api.exists(from))) return { moved: false, warning: '原路径不存在，已保存新路径' };
  const warnings = await moveEntry(api, from, to);
  return { moved: true, warning: warnings.length ? warnings.join('；') : undefined };
}

/** 修改项目组本地根路径。若原目录里已有同步文件，先搬到新路径，再保存设置。冲突时不覆盖已有文件。 */
export async function changeProjectSyncRoot(projectId: string, nextPath: string): Promise<{
  roots: LocalSyncRoots;
  moved: boolean;
  warning?: string;
}> {
  const previous = await getProjectSyncRoot(projectId);
  const target = nextPath.trim();
  if (!target) throw new Error('请选择本地路径');
  let moved = false;
  let warning: string | undefined;
  if (previous && !pathsEqual(previous, target)) {
    const result = await moveSyncRoot(previous, target);
    moved = result.moved;
    warning = result.warning;
  }
  const roots = await setProjectSyncRoot(projectId, target);
  return { roots, moved, warning };
}
