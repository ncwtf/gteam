import { toIso } from './serialize';

export type SyncTreeNode = {
  id: string;
  name: string;
  updatedAt: string | null;
  kind: 'folder' | 'file' | 'text';
  type: 'folder' | 'file' | 'text';
  parent: string | null;
  parentId: string | null;
  parentType: string | null;
  stage: string | null;
  size?: number | null;
};

function parentIdOf(row: any): string | null {
  return row.parentId ?? row.parent_id ?? null;
}

export function mapSyncFolderNode(row: any): SyncTreeNode {
  const parentId = parentIdOf(row);
  return {
    id: row.id,
    name: row.name,
    updatedAt: toIso(row.updatedAt ?? row.updated_at),
    kind: 'folder',
    type: 'folder',
    parent: parentId,
    parentId,
    parentType: row.parentType ?? row.parent_type ?? null,
    stage: row.stage ?? null
  };
}

export function mapSyncDocumentNode(row: any): SyncTreeNode {
  const kind = row.kind === 'file' ? 'file' : 'text';
  const parentId = parentIdOf(row);
  const rawSize = row.file_size ?? row.fileSize ?? row.size;
  const title = row.title;
  const fileName = row.fileName ?? row.file_name ?? null;
  return {
    id: row.id,
    name: kind === 'file' ? (fileName || title) : title,
    updatedAt: toIso(row.updatedAt ?? row.updated_at),
    size: rawSize == null || rawSize === '' ? null : Number(rawSize),
    kind,
    type: kind,
    parent: parentId,
    parentId,
    parentType: row.parentType ?? row.parent_type ?? null,
    stage: row.parentStage ?? row.parent_stage ?? row.stage ?? null
  };
}
