/** 发布状态只存在于 document_versions。未发布的修改记录不能当成已完成版本。 */

export interface VersionRow {
  status: string;
  version: number | string;
}

export function latestCompleted<T extends VersionRow>(versions: T[]): T | null {
  let best: T | null = null;
  for (const version of versions) {
    if (version.status !== 'completed') continue;
    if (!best || Number(version.version) > Number(best.version)) best = version;
  }
  return best;
}

export function currentDraft<T extends VersionRow>(versions: T[]): T | null {
  return versions.find((version) => version.status === 'drafting') ?? null;
}

export function maySeeUnpublished(includeDrafts: boolean, isAdmin: boolean, authorId: string | null, userId: string) {
  return includeDrafts && (isAdmin || (!!authorId && authorId === userId));
}

/** 不带 includeDrafts 时，读者只能拿到已完成和已被替换的历史版本。 */
export function isPublicStatus(status: string) {
  return status === 'completed' || status === 'superseded';
}
