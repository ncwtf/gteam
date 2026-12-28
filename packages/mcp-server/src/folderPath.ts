import type { AxiosInstance } from 'axios';

export interface FolderLike {
  id: string;
  name: string;
  path?: string | null;
  parentType?: string | null;
  parent_type?: string | null;
  parentId?: string | null;
  parent_id?: string | null;
  stage?: string | null;
}

export function normalizePathSegments(raw: string): string[] {
  return String(raw ?? '')
    .split(/[\\/]/)
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0);
}

export function normalizePathString(raw: string): string {
  return normalizePathSegments(raw).join('/');
}

/** 计算项目组全部文件夹的完整路径（以 `/` 分隔，带环路保护）。 */
export function buildFolderPathMap(folders: FolderLike[]): Map<string, string> {
  const byId = new Map<string, FolderLike>();
  for (const folder of folders) {
    if (folder?.id) byId.set(String(folder.id), folder);
  }
  const cache = new Map<string, string>();
  const resolve = (id: string, visiting: Set<string>): string => {
    const cached = cache.get(id);
    if (cached !== undefined) return cached;
    const node = byId.get(id);
    if (!node) return '';
    if (typeof node.path === 'string' && node.path.trim()) {
      const normalized = normalizePathString(node.path);
      cache.set(id, normalized);
      return normalized;
    }
    const name = String(node.name ?? '').trim();
    const pType = node.parentType ?? node.parent_type ?? 'project';
    const pId = node.parentId ?? node.parent_id ?? null;
    let full = name;
    if (pType === 'folder' && pId && byId.has(String(pId)) && !visiting.has(String(pId))) {
      visiting.add(id);
      const parentPath = resolve(String(pId), visiting);
      visiting.delete(id);
      full = parentPath ? `${parentPath}/${name}` : name;
    } else if (pType === 'global') {
      full = `全局/${name}`;
    } else if (pType === 'stage' && node.stage) {
      full = `${String(node.stage).trim()}/${name}`;
    }
    cache.set(id, full);
    return full;
  };
  for (const id of byId.keys()) {
    resolve(id, new Set());
  }
  return cache;
}

export function enrichFoldersWithPath<T extends FolderLike>(folders: T[]): Array<T & { path: string }> {
  const pathMap = buildFolderPathMap(folders);
  return folders.map((folder) => ({
    ...folder,
    path: pathMap.get(String(folder.id)) ?? String(folder.name ?? '')
  }));
}

export function computeDocPath(
  doc: Record<string, unknown>,
  folderPaths: Map<string, string>
): { path: string; folderPath: string | null } {
  if (typeof doc.path === 'string' && doc.path.trim()) {
    const p = normalizePathString(doc.path);
    const fp = typeof doc.folderPath === 'string' && doc.folderPath.trim()
      ? normalizePathString(doc.folderPath)
      : p.includes('/')
        ? p.slice(0, p.lastIndexOf('/'))
        : null;
    return { path: p, folderPath: fp };
  }
  const title = String(doc.title ?? doc.fileName ?? doc.file_name ?? '').trim() || '未命名文档';
  const pType = String(doc.parentType ?? doc.parent_type ?? '');
  const pId = doc.parentId ?? doc.parent_id;
  const stage = doc.stage ?? doc.parentStage ?? doc.parent_stage;
  if (pType === 'folder' && pId) {
    const fp = folderPaths.get(String(pId)) ?? null;
    return { path: fp ? `${fp}/${title}` : title, folderPath: fp };
  }
  if (pType === 'global') {
    return { path: `全局/${title}`, folderPath: '全局' };
  }
  if (pType === 'stage' && stage) {
    const s = String(stage).trim();
    return { path: s ? `${s}/${title}` : title, folderPath: s || null };
  }
  if (doc.requirementId || doc.requirement_id) {
    const s = stage ? String(stage).trim() : '需求';
    return { path: `${s}/${title}`, folderPath: s };
  }
  return { path: title, folderPath: null };
}

export async function fetchProjectFoldersWithPaths(
  api: AxiosInstance,
  projectId: string
): Promise<Array<FolderLike & { path: string }>> {
  const response = await api.get(`/api/projects/${encodeURIComponent(projectId)}/folders`);
  const raw = Array.isArray(response.data?.data) ? (response.data.data as FolderLike[]) : [];
  return enrichFoldersWithPath(raw);
}

/**
 * 按完整路径定位项目组文件夹（如 `前端/2026-12-28` 或 `全局 / 后端 / 2026-12-28`）。
 * 先做完整路径精确匹配；若未命中再尝试唯一后缀匹配；多处命中时明确列出全部候选路径报错，避免写错目录。
 */
export async function resolveFolderByPath(
  api: AxiosInstance,
  projectId: string,
  folderPath: string
): Promise<FolderLike & { path: string }> {
  const wanted = normalizePathString(folderPath);
  if (!wanted) throw new Error('folderPath 不能为空');
  const folders = await fetchProjectFoldersWithPaths(api, projectId);
  const wantedLower = wanted.toLowerCase();

  const exact = folders.filter((f) => f.path.toLowerCase() === wantedLower);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new Error(`路径「${wanted}」命中多个同名目录，请改用 parentId：${exact.map((f) => `${f.path} (id=${f.id})`).join('、')}`);
  }

  const suffixMatches = folders.filter((f) => f.path.toLowerCase().endsWith(`/${wantedLower}`));
  if (suffixMatches.length === 1) return suffixMatches[0];
  if (suffixMatches.length > 1) {
    throw new Error(
      `目录路径「${wanted}」存在歧义，匹配到多个目录，请传入完整路径：${suffixMatches.map((f) => f.path).join('、')}`
    );
  }

  const sample = folders.slice(0, 10).map((f) => f.path).join('、');
  throw new Error(
    `未找到目录「${wanted}」${sample ? `。该项目组已有目录包括：${sample}` : '（该项目组暂无文件夹）'}`
  );
}

/** 按路径定位文档（返回文档 ID 与来源），支持 `前端/2026-12-28/说明.md` 等完整路径。 */
export async function resolveDocumentByPath(
  api: AxiosInstance,
  projectId: string,
  docPath: string
): Promise<{ documentId: string; source: 'library' | 'versioned'; path: string; title: string }> {
  const wanted = normalizePathString(docPath);
  if (!wanted) throw new Error('path 不能为空');
  const wantedLower = wanted.toLowerCase();

  const [folders, libRes, verRes] = await Promise.all([
    fetchProjectFoldersWithPaths(api, projectId).catch(() => [] as Array<FolderLike & { path: string }>),
    api.get(`/api/documents?${new URLSearchParams({ projectId, includeContent: 'false' })}`),
    api.get(`/api/projects/${encodeURIComponent(projectId)}/docs?scope=all&includeContent=false`).catch(() => ({ data: { data: [] } }))
  ]);

  const folderPaths = buildFolderPathMap(folders);
  const candidates: Array<{ documentId: string; source: 'library' | 'versioned'; path: string; title: string }> = [];

  const libDocs = Array.isArray(libRes.data?.data) ? (libRes.data.data as Record<string, unknown>[]) : [];
  for (const doc of libDocs) {
    if (!doc?.id) continue;
    const { path: p } = computeDocPath(doc, folderPaths);
    candidates.push({
      documentId: String(doc.id),
      source: 'library',
      path: p,
      title: String(doc.title ?? doc.fileName ?? '')
    });
  }

  const verDocs = Array.isArray(verRes.data?.data) ? (verRes.data.data as Record<string, unknown>[]) : [];
  for (const doc of verDocs) {
    if (!doc?.id) continue;
    const { path: p } = computeDocPath(doc, folderPaths);
    candidates.push({
      documentId: String(doc.id),
      source: 'versioned',
      path: p,
      title: String(doc.title ?? '')
    });
  }

  const exact = candidates.filter((c) => c.path.toLowerCase() === wantedLower);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new Error(`路径「${wanted}」命中多篇文档，请改用 documentId：${exact.map((c) => `${c.path} (id=${c.documentId})`).join('、')}`);
  }

  const suffix = candidates.filter((c) => c.path.toLowerCase().endsWith(`/${wantedLower}`) || c.title.toLowerCase() === wantedLower);
  if (suffix.length === 1) return suffix[0];
  if (suffix.length > 1) {
    throw new Error(`文档路径「${wanted}」存在歧义，匹配到多篇文档，请传入完整路径或 documentId：${suffix.map((c) => `${c.path} (id=${c.documentId})`).join('、')}`);
  }

  throw new Error(`未找到路径为「${wanted}」的文档`);
}
