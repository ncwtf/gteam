/**
 * 二进制文件替换：现有 POST /api/documents/upload（及分片会话）不能原地覆盖，
 * 同名标题也会 409。因此先用临时标题上传新文件，成功后再删除旧文档，最后把标题改回原名。
 * 上传失败或中止时绝不能先删旧文件。
 */

export type ReplacedDocument = {
  id: string;
  title?: string;
  fileName?: string | null;
  updatedAt?: string | null;
  size?: number | null;
};

export function syncReplaceTempTitle(originalTitle: string, nonce: string): string {
  const base = originalTitle.trim() || 'file';
  return `${base}.gteam-sync-${nonce}`;
}

function newNonce(): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}${random}`;
}

export async function replaceBinaryDocument(input: {
  oldDocumentId: string;
  finalTitle: string;
  upload: (tempTitle: string) => Promise<ReplacedDocument>;
  deleteDocument: (id: string) => Promise<void>;
  renameDocument: (id: string, title: string) => Promise<ReplacedDocument | void>;
  nonce?: string;
}): Promise<ReplacedDocument> {
  const tempTitle = syncReplaceTempTitle(input.finalTitle, input.nonce || newNonce());
  const uploaded = await input.upload(tempTitle);
  if (!uploaded?.id) {
    throw new Error('上传成功但未得到新文档');
  }
  if (uploaded.id === input.oldDocumentId) {
    throw new Error('上传未产生新文档，已保留原文件');
  }
  await input.deleteDocument(input.oldDocumentId);
  try {
    const renamed = await input.renameDocument(uploaded.id, input.finalTitle);
    if (renamed && renamed.id) return renamed;
    return { ...uploaded, title: input.finalTitle };
  } catch {
    // 旧文件已删、新文件还在；即使改名失败也要返回新 id，避免同步清单仍指向已删除的旧文档。
    return uploaded;
  }
}
