import type { LibraryParent } from './libraryFiles';

export type DroppedFile = {
  relativePath: string;
  file: File;
};

export type UploadTreePlan = {
  folders: Array<{ relativePath: string; name: string; parentRelativePath: string | null }>;
  files: Array<{ relativePath: string; name: string; parentRelativePath: string | null; file: File }>;
};

type FileSystemEntryLike = {
  isFile?: boolean;
  isDirectory?: boolean;
  name: string;
  file?: (ok: (file: File) => void, err?: (error: unknown) => void) => void;
  createReader?: () => { readEntries: (ok: (entries: FileSystemEntryLike[]) => void, err?: (error: unknown) => void) => void };
};

type DataTransferItemLike = {
  kind?: string;
  webkitGetAsEntry?: () => FileSystemEntryLike | null;
  getAsFile?: () => File | null;
};

/** 拒绝空路径、绝对路径和 ..，避免拖到父级之外。 */
export function sanitizeRelativePath(path: string): string | null {
  if (!path) return null;
  let normalized = path.replace(/\\/g, '/').trim();
  if (!normalized) return null;
  if (/^[a-zA-Z]:/.test(normalized) || normalized.startsWith('/')) return null;
  const parts = normalized.split('/').filter((part) => part && part !== '.');
  if (parts.length === 0) return null;
  if (parts.some((part) => part === '..')) return null;
  return parts.join('/');
}

export function parentRelativePath(relativePath: string): string | null {
  const idx = relativePath.lastIndexOf('/');
  return idx === -1 ? null : relativePath.slice(0, idx);
}

export function pathBaseName(relativePath: string): string {
  const idx = relativePath.lastIndexOf('/');
  return idx === -1 ? relativePath : relativePath.slice(idx + 1);
}

export function directoryPathsFor(relativeFiles: string[], emptyDirs: string[] = []): string[] {
  const dirs = new Set<string>();
  for (const dir of emptyDirs) {
    const clean = sanitizeRelativePath(dir.replace(/\/+$/, ''));
    if (clean) dirs.add(clean);
  }
  for (const filePath of relativeFiles) {
    let parent = parentRelativePath(filePath);
    while (parent) {
      dirs.add(parent);
      parent = parentRelativePath(parent);
    }
  }
  return [...dirs].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
}

export function planUploadTree(
  files: DroppedFile[],
  emptyDirs: string[] = []
): UploadTreePlan {
  const cleanedFiles: DroppedFile[] = [];
  for (const item of files) {
    const relativePath = sanitizeRelativePath(item.relativePath || item.file.name);
    if (!relativePath) continue;
    cleanedFiles.push({ relativePath, file: item.file });
  }
  const folders = directoryPathsFor(
    cleanedFiles.map((item) => item.relativePath),
    emptyDirs
  ).map((relativePath) => ({
    relativePath,
    name: pathBaseName(relativePath),
    parentRelativePath: parentRelativePath(relativePath)
  }));
  return {
    folders,
    files: cleanedFiles.map((item) => ({
      relativePath: item.relativePath,
      name: pathBaseName(item.relativePath),
      parentRelativePath: parentRelativePath(item.relativePath),
      file: item.file
    }))
  };
}

export function filesFromWebkitRelative(files: Array<File & { webkitRelativePath?: string }>): DroppedFile[] {
  return files.map((file) => ({
    relativePath: sanitizeRelativePath(file.webkitRelativePath || file.name) || file.name,
    file
  }));
}

async function readEntryFile(entry: FileSystemEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    if (!entry.file) {
      reject(new Error('无法读取文件'));
      return;
    }
    entry.file(resolve, reject);
  });
}

async function readAllEntries(reader: { readEntries: (ok: (entries: FileSystemEntryLike[]) => void, err?: (error: unknown) => void) => void }): Promise<FileSystemEntryLike[]> {
  const all: FileSystemEntryLike[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntryLike[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (!batch.length) break;
    all.push(...batch);
  }
  return all;
}

async function walkEntry(entry: FileSystemEntryLike, prefix: string, files: DroppedFile[], emptyDirs: string[]): Promise<void> {
  const relativePath = sanitizeRelativePath(prefix ? `${prefix}/${entry.name}` : entry.name);
  if (!relativePath) return;
  if (entry.isFile) {
    const file = await readEntryFile(entry);
    files.push({ relativePath, file });
    return;
  }
  if (!entry.isDirectory || !entry.createReader) return;
  const children = await readAllEntries(entry.createReader());
  if (children.length === 0) {
    emptyDirs.push(relativePath);
    return;
  }
  for (const child of children) {
    await walkEntry(child, relativePath, files, emptyDirs);
  }
}

export async function collectDataTransferTree(data: DataTransfer | null): Promise<{ files: DroppedFile[]; emptyDirs: string[]; usedEntries: boolean }> {
  if (!data) return { files: [], emptyDirs: [], usedEntries: false };
  const files: DroppedFile[] = [];
  const emptyDirs: string[] = [];
  const items = data.items ? Array.from(data.items) as DataTransferItemLike[] : [];
  let usedEntries = false;
  for (const item of items) {
    if (item.kind && item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (!entry) continue;
    usedEntries = true;
    await walkEntry(entry, '', files, emptyDirs);
  }
  if (usedEntries && (files.length > 0 || emptyDirs.length > 0)) {
    return { files, emptyDirs, usedEntries: true };
  }
  const fallback = filesFromWebkitRelative(Array.from(data.files || []) as Array<File & { webkitRelativePath?: string }>);
  return { files: fallback, emptyDirs: [], usedEntries };
}

export function treeNeedsFolders(plan: UploadTreePlan): boolean {
  return plan.folders.length > 0;
}

export function childParentFor(parentRelativePath: string | null, root: LibraryParent, created: Record<string, LibraryParent>): LibraryParent {
  if (!parentRelativePath) return root;
  const found = created[parentRelativePath];
  if (!found) return root;
  return found;
}
