export type CascadeFolder = {
  id: string;
  projectId: string;
  parentType: string;
  parentId: string | null;
};

export type CascadeDocument = {
  id: string;
  parentType?: string | null;
  parentId?: string | null;
};

export type FolderDeleteOp =
  | { type: 'document'; id: string }
  | { type: 'folder'; projectId: string; folderId: string };

export const FOLDER_NOT_EMPTY_ERROR = '文件夹不为空，请先移走或删除其中的内容';

export function isFolderNotEmptyError(message: string | null | undefined): boolean {
  return typeof message === 'string' && message.includes('文件夹不为空');
}

export function childFoldersOf(folders: CascadeFolder[], folderId: string): CascadeFolder[] {
  return folders.filter((folder) => folder.parentType === 'folder' && folder.parentId === folderId);
}

export function documentsInFolder(documents: CascadeDocument[], folderId: string): CascadeDocument[] {
  return documents.filter((doc) => (doc.parentType ?? null) === 'folder' && (doc.parentId ?? null) === folderId);
}

/** 先删子文件夹和其中文档，再删当前文件夹，供服务端仍拒绝非空删除时使用。 */
export function planFolderCascade(
  folder: CascadeFolder,
  folders: CascadeFolder[],
  documents: CascadeDocument[]
): FolderDeleteOp[] {
  const ops: FolderDeleteOp[] = [];
  const seenFolders = new Set<string>();

  const visit = (current: CascadeFolder) => {
    if (seenFolders.has(current.id)) return;
    seenFolders.add(current.id);
    for (const child of childFoldersOf(folders, current.id)) {
      visit(child);
    }
    for (const doc of documentsInFolder(documents, current.id)) {
      ops.push({ type: 'document', id: doc.id });
    }
    ops.push({ type: 'folder', projectId: current.projectId, folderId: current.id });
  };

  visit(folder);
  return ops;
}

export async function runFolderCascade(
  ops: FolderDeleteOp[],
  io: {
    deleteDocument: (id: string) => Promise<void>;
    deleteFolder: (projectId: string, folderId: string) => Promise<void>;
  }
): Promise<void> {
  for (const op of ops) {
    if (op.type === 'document') {
      try {
        await io.deleteDocument(op.id);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/不存在|404/.test(message)) throw err;
      }
    } else {
      try {
        await io.deleteFolder(op.projectId, op.folderId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/不存在|404/.test(message)) throw err;
      }
    }
  }
}
