/**
 * 本地同步配置：一台客户端一个全局根目录；每个项目组只开关是否同步。
 * 启用后目录为 全局根/团队名/项目组名/。引擎 root 仍是「团队名」那一层，
 * 以便沿用现有 relativePath 以项目组名开头的约定。
 */
import {
  allowUserFsPath,
  formatLocalFsError,
  joinLocalPath,
  moveSyncRoot,
  pathsEqual,
  sanitizePathSegment,
  type LocalSyncRoots
} from './localSyncUi';

export type LocalSyncState = {
  version: 2;
  globalRoot: string | null;
  enabledProjectIds: string[];
  legacyRoots: Record<string, string>;
};

const STORAGE_KEY = 'gteam.localSync.state';
const LEGACY_KEY = 'gteam.localSync.roots';
const STORE_FILE = 'gteam-desktop.json';
const STATE_FIELD = 'localSyncState';
const LEGACY_FIELD = 'localSyncRoots';

const EMPTY: LocalSyncState = {
  version: 2,
  globalRoot: null,
  enabledProjectIds: [],
  legacyRoots: {}
};

function isPlainStringMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every((item) => typeof item === 'string');
}

export function normalizeSyncState(raw: unknown): LocalSyncState {
  if (!raw || typeof raw !== 'object') return { ...EMPTY, legacyRoots: {} };
  const obj = raw as Record<string, unknown>;
  if (obj.version === 2 || 'globalRoot' in obj || 'enabledProjectIds' in obj) {
    const globalRoot = typeof obj.globalRoot === 'string' && obj.globalRoot.trim() ? obj.globalRoot.trim() : null;
    const enabled = Array.isArray(obj.enabledProjectIds)
      ? Array.from(new Set(obj.enabledProjectIds.map(String).filter(Boolean)))
      : [];
    const legacyRoots: Record<string, string> = {};
    if (obj.legacyRoots && typeof obj.legacyRoots === 'object') {
      for (const [key, value] of Object.entries(obj.legacyRoots as Record<string, unknown>)) {
        if (typeof value === 'string' && value.trim()) legacyRoots[key] = value.trim();
      }
    }
    return { version: 2, globalRoot, enabledProjectIds: enabled, legacyRoots };
  }
  if (isPlainStringMap(raw) && !('version' in (raw as object))) {
    const legacyRoots: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value.trim()) legacyRoots[key] = value.trim();
    }
    return {
      version: 2,
      globalRoot: null,
      enabledProjectIds: Object.keys(legacyRoots),
      legacyRoots
    };
  }
  return { ...EMPTY, legacyRoots: {} };
}

export function syncDirName(name: string, id?: string | null, used?: Set<string>): string {
  let base = sanitizePathSegment(name || '未命名');
  if (!used) return base;
  const lower = base.toLowerCase();
  if (!used.has(lower)) {
    used.add(lower);
    return base;
  }
  const suffix = String(id || '').replace(/-/g, '').slice(0, 8) || 'dup';
  let candidate = `${base}_${suffix}`;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base}_${suffix}_${n}`;
    n += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export function projectSyncDirectory(
  globalRoot: string,
  teamName: string,
  projectName: string,
  options?: { teamId?: string | null; projectId?: string | null }
): string {
  return joinLocalPath(
    globalRoot,
    syncDirName(teamName || '团队', options?.teamId),
    syncDirName(projectName || '项目组', options?.projectId)
  );
}

export function engineRootForProject(
  state: LocalSyncState,
  input: { projectId: string; projectName: string; teamName: string; teamId?: string | null }
): string | null {
  if (!state.enabledProjectIds.includes(input.projectId)) return null;
  if (state.globalRoot?.trim()) {
    return joinLocalPath(state.globalRoot.trim(), syncDirName(input.teamName || '团队', input.teamId));
  }
  const legacy = state.legacyRoots[input.projectId];
  return legacy?.trim() || null;
}

export function projectSyncPathFromState(
  state: LocalSyncState,
  input: { projectId: string; projectName: string; teamName: string; teamId?: string | null }
): string | null {
  if (!state.enabledProjectIds.includes(input.projectId)) return null;
  if (state.globalRoot?.trim()) {
    return projectSyncDirectory(state.globalRoot.trim(), input.teamName, input.projectName, {
      teamId: input.teamId,
      projectId: input.projectId
    });
  }
  const legacy = state.legacyRoots[input.projectId];
  if (!legacy) return null;
  return joinLocalPath(legacy, sanitizePathSegment(input.projectName || '项目组'));
}

async function tauriStore(): Promise<{
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: unknown) => Promise<void>;
  save: () => Promise<void>;
} | null> {
  try {
    const mod = await import('@tauri-apps/plugin-store');
    return await mod.Store.load(STORE_FILE, { autoSave: true });
  } catch {
    return null;
  }
}

function readLocal(): LocalSyncState {
  try {
    if (typeof localStorage === 'undefined') return { ...EMPTY, legacyRoots: {} };
    const rawState = localStorage.getItem(STORAGE_KEY);
    if (rawState) return normalizeSyncState(JSON.parse(rawState));
    const rawRoots = localStorage.getItem(LEGACY_KEY);
    if (rawRoots) return normalizeSyncState(JSON.parse(rawRoots));
  } catch {
    // ignore
  }
  return { ...EMPTY, legacyRoots: {} };
}

function writeLocal(state: LocalSyncState) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    const projection: LocalSyncRoots = { ...state.legacyRoots };
    if (state.globalRoot) {
      for (const id of state.enabledProjectIds) {
        if (!projection[id]) projection[id] = state.globalRoot;
      }
    }
    localStorage.setItem(LEGACY_KEY, JSON.stringify(projection));
  } catch {
    // ignore
  }
}


async function grantSavedSyncPaths(state: LocalSyncState): Promise<void> {
  const paths = new Set<string>();
  if (state.globalRoot?.trim()) paths.add(state.globalRoot.trim());
  for (const value of Object.values(state.legacyRoots)) {
    if (value?.trim()) paths.add(value.trim());
  }
  for (const path of paths) {
    try {
      await allowUserFsPath(path, 'dir');
    } catch {
      // 授权失败时，后续创建目录或同步会给出明确错误。
    }
  }
}

export async function loadSyncState(): Promise<LocalSyncState> {
  const store = await tauriStore();
  let loaded: LocalSyncState;
  if (store) {
    const fromState = await store.get(STATE_FIELD);
    if (fromState) {
      const normalized = normalizeSyncState(fromState);
      writeLocal(normalized);
      loaded = normalized;
    } else {
      const fromRoots = await store.get(LEGACY_FIELD);
      if (fromRoots) {
        const normalized = normalizeSyncState(fromRoots);
        loaded = await saveSyncState(normalized);
      } else {
        loaded = readLocal();
      }
    }
  } else {
    loaded = readLocal();
  }
  await grantSavedSyncPaths(loaded);
  return loaded;
}

export async function saveSyncState(state: LocalSyncState): Promise<LocalSyncState> {
  const normalized = normalizeSyncState(state);
  const store = await tauriStore();
  if (store) {
    await store.set(STATE_FIELD, normalized);
    const projection: LocalSyncRoots = { ...normalized.legacyRoots };
    if (normalized.globalRoot) {
      for (const id of normalized.enabledProjectIds) {
        if (!projection[id]) projection[id] = normalized.globalRoot;
      }
    }
    await store.set(LEGACY_FIELD, projection);
    await store.save();
  }
  writeLocal(normalized);
  return normalized;
}

export async function changeGlobalSyncRoot(
  nextRoot: string,
  projects: Array<{ id: string; name: string; teamName: string; teamId?: string | null }>
): Promise<{ state: LocalSyncState; moved: number; warnings: string[] }> {
  const target = nextRoot.trim();
  if (!target) throw new Error('请选择全局同步根目录');
  const state = await loadSyncState();
  const previous = state.globalRoot;
  const warnings: string[] = [];
  let moved = 0;

  try {
    await allowUserFsPath(target, 'dir');
    const { mkdir } = await import('@tauri-apps/plugin-fs');
    await mkdir(target, { recursive: true });
  } catch (error) {
    throw new Error(formatLocalFsError(error, target, '创建'));
  }

  const enabled = projects.filter((project) => state.enabledProjectIds.includes(project.id));
  for (const project of enabled) {
    const newPath = projectSyncDirectory(target, project.teamName, project.name, {
      teamId: project.teamId,
      projectId: project.id
    });
    let oldPath: string | null = null;
    if (previous) {
      oldPath = projectSyncDirectory(previous, project.teamName, project.name, {
        teamId: project.teamId,
        projectId: project.id
      });
    } else if (state.legacyRoots[project.id]) {
      oldPath = joinLocalPath(state.legacyRoots[project.id], sanitizePathSegment(project.name || '项目组'));
    }
    if (oldPath && !pathsEqual(oldPath, newPath)) {
      try {
        const result = await moveSyncRoot(oldPath, newPath);
        if (result.moved) moved += 1;
        if (result.warning) warnings.push(`「${project.name}」：${result.warning}`);
      } catch (error) {
        warnings.push(`「${project.name}」：${error instanceof Error ? error.message : '搬家失败'}`);
      }
    } else {
      try {
        const { mkdir } = await import('@tauri-apps/plugin-fs');
        await mkdir(newPath, { recursive: true });
      } catch (error) {
        warnings.push(`「${project.name}」：${error instanceof Error ? error.message : '创建目录失败'}`);
      }
    }
  }

  const legacyRoots = { ...state.legacyRoots };
  for (const project of enabled) delete legacyRoots[project.id];
  const saved = await saveSyncState({
    ...state,
    globalRoot: target,
    legacyRoots
  });
  return { state: saved, moved, warnings };
}

export async function setProjectSyncEnabled(
  projectId: string,
  enabled: boolean,
  context?: { projectName: string; teamName: string; teamId?: string | null }
): Promise<{ state: LocalSyncState; projectPath: string | null; warning?: string }> {
  const state = await loadSyncState();
  const enabledIds = new Set(state.enabledProjectIds);
  if (enabled) enabledIds.add(projectId);
  else enabledIds.delete(projectId);

  let next: LocalSyncState = {
    ...state,
    enabledProjectIds: Array.from(enabledIds)
  };
  let warning: string | undefined;
  let projectPath: string | null = null;

  if (enabled && context) {
    if (!next.globalRoot) {
      warning = '请先在设置里选择全局同步根目录';
    } else {
      projectPath = projectSyncDirectory(next.globalRoot, context.teamName, context.projectName, {
        teamId: context.teamId,
        projectId
      });
      try {
        await allowUserFsPath(projectPath, 'dir');
        const { mkdir } = await import('@tauri-apps/plugin-fs');
        await mkdir(projectPath, { recursive: true });
      } catch (error) {
        warning = formatLocalFsError(error, projectPath, '创建');
      }
      const legacy = next.legacyRoots[projectId];
      if (legacy) {
        const oldProjectDir = joinLocalPath(legacy, sanitizePathSegment(context.projectName || '项目组'));
        try {
          if (!pathsEqual(oldProjectDir, projectPath)) {
            const moved = await moveSyncRoot(oldProjectDir, projectPath);
            if (moved.warning) warning = [warning, moved.warning].filter(Boolean).join('；');
          }
          const { [projectId]: _drop, ...rest } = next.legacyRoots;
          next = { ...next, legacyRoots: rest };
        } catch (error) {
          warning = [warning, error instanceof Error ? error.message : '搬迁旧同步目录失败'].filter(Boolean).join('；');
        }
      }
    }
  }

  const saved = await saveSyncState(next);
  if (!projectPath && context) {
    projectPath = projectSyncPathFromState(saved, { projectId, ...context });
  }
  return { state: saved, projectPath, warning };
}
