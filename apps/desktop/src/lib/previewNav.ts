import type { PreviewPayload } from './previewWindow';
import { linkContextFromLibraryDoc, linkContextFromVersionedDoc } from './markdownLinkResolve';
import { basenamePath } from './simpleMarkdown';
import { canOpenPreviewWindow, storedPreviewKind } from './storedPreview';

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 4;
export const ZOOM_STEP = 0.25;

export type PreviewSibling = { id: string } & Omit<PreviewPayload, 'siblings'>;

export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));
}

export function stepZoom(current: number, direction: 1 | -1): number {
  return clampZoom(current + direction * ZOOM_STEP);
}

export function neighborIndex(length: number, index: number, delta: number): number | null {
  if (length <= 0 || index < 0 || index >= length || delta === 0) return null;
  const next = index + delta;
  if (next < 0 || next >= length) return null;
  return next;
}

export function neighborSibling(
  siblings: PreviewSibling[],
  currentId: string,
  delta: number
): PreviewSibling | null {
  const index = siblings.findIndex((item) => item.id === currentId);
  const next = neighborIndex(siblings.length, index, delta);
  return next == null ? null : siblings[next];
}

export function payloadFromSibling(sibling: PreviewSibling, siblings: PreviewSibling[]): PreviewPayload {
  const { id: _id, ...payload } = sibling;
  return { ...payload, siblings };
}

type FolderPreviewItem = {
  id?: string;
  itemType?: string;
  name?: string;
  relativePath?: string;
  data?: {
    id?: string;
    title?: string;
    fileName?: string | null;
    mimeType?: string | null;
    size?: number | null;
    content?: string;
    projectId?: string;
    parentType?: string | null;
    parentId?: string | null;
    requirementId?: string | null;
    stage?: string | null;
    version?: { body?: string } | null;
    draft?: { body?: string } | null;
  };
};

function folderItemText(data: NonNullable<FolderPreviewItem['data']>): string | null {
  if (typeof data.content === 'string') return data.content;
  if (typeof data.version?.body === 'string') return data.version.body;
  if (typeof data.draft?.body === 'string') return data.draft.body;
  return null;
}

function siblingRelativePath(item: FolderPreviewItem, data: NonNullable<FolderPreviewItem['data']>): string {
  if (item.relativePath) return item.relativePath.replace(/\\/g, '/');
  return basenamePath(String(data.fileName || data.title || item.name || ''));
}

export function previewSiblingsFromFolderItems(
  items: FolderPreviewItem[],
  connectionId: string
): PreviewSibling[] {
  const siblings: PreviewSibling[] = [];
  for (const item of items) {
    const data = item.data;
    if (!data) continue;
    if (item.itemType === 'library') {
      const documentId = data.id;
      if (!documentId) continue;
      const kind = storedPreviewKind({
        fileName: data.fileName,
        mimeType: data.mimeType,
        title: data.title
      });
      if (!canOpenPreviewWindow(kind)) continue;
      const relativePath = siblingRelativePath(item, data);
      siblings.push({
        id: documentId,
        title: data.fileName || data.title || item.name || '预览',
        kind,
        connectionId,
        documentId,
        fileName: data.fileName,
        mimeType: data.mimeType,
        size: typeof data.size === 'number' ? data.size : null,
        itemType: 'library',
        relativePath,
        linkContext: linkContextFromLibraryDoc(data)
      });
      continue;
    }
    if (item.itemType === 'completed' || item.itemType === 'draft') {
      const title = data.title || item.name || '预览';
      const kind = storedPreviewKind({ title, fileName: data.fileName });
      if (kind !== 'text' && kind !== 'markdown' && kind !== 'html') continue;
      const body = folderItemText(data);
      if (body == null) continue;
      const id = data.id || item.id;
      if (!id) continue;
      const relativePath = siblingRelativePath(item, data);
      siblings.push({
        id,
        title,
        kind,
        connectionId,
        text: body,
        fileName: data.fileName || title,
        itemType: item.itemType,
        relativePath,
        linkContext: linkContextFromVersionedDoc(data)
      });
    }
  }
  return siblings;
}
