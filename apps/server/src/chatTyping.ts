import { ChatTypingActor, WSEventType } from '@gteam/shared';

export const HUMAN_TYPING_DEFAULT_TTL_MS = 7_000;
export const HUMAN_TYPING_MIN_TTL_MS = 3_000;
export const HUMAN_TYPING_MAX_TTL_MS = 15_000;

export const AGENT_TYPING_DEFAULT_TTL_MS = 45_000;
export const AGENT_TYPING_MIN_TTL_MS = 5_000;
export const AGENT_TYPING_MAX_TTL_MS = 120_000;

export const MAX_TYPING_STATUS_TEXT_LENGTH = 80;

export type TypingBroadcastFn = (event: {
  type: WSEventType;
  teamId: string;
  projectId: string;
  payload: { projectId: string; actors: ChatTypingActor[] };
  timestamp: Date;
}) => void;

interface InternalTypingEntry {
  actor: ChatTypingActor;
  teamId: string;
  expiresAtMs: number;
  socketIds: Set<number>;
  timer: ReturnType<typeof setTimeout>;
}

const projectTypingMap = new Map<string, Map<string, InternalTypingEntry>>();
let broadcastHook: TypingBroadcastFn | null = null;

export function setTypingBroadcastHook(fn: TypingBroadcastFn | null): void {
  broadcastHook = fn;
}

export function humanTypingActorKey(userId: string): string {
  return `user:${userId}`;
}

export function agentTypingActorKey(userId: string, agentSeatId?: string | null): string {
  return agentSeatId ? `agent:${agentSeatId}` : `agent_user:${userId}`;
}

export function sanitizeTypingStatusText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  return normalized.length > MAX_TYPING_STATUS_TEXT_LENGTH
    ? normalized.slice(0, MAX_TYPING_STATUS_TEXT_LENGTH)
    : normalized;
}

export function resolveTypingTtlMs(isAgent: boolean, ttlSeconds?: unknown): number {
  const minMs = isAgent ? AGENT_TYPING_MIN_TTL_MS : HUMAN_TYPING_MIN_TTL_MS;
  const maxMs = isAgent ? AGENT_TYPING_MAX_TTL_MS : HUMAN_TYPING_MAX_TTL_MS;
  const defaultMs = isAgent ? AGENT_TYPING_DEFAULT_TTL_MS : HUMAN_TYPING_DEFAULT_TTL_MS;

  if (ttlSeconds === undefined || ttlSeconds === null || ttlSeconds === '') {
    return defaultMs;
  }
  const num = Number(ttlSeconds);
  if (!Number.isFinite(num) || num <= 0) {
    return defaultMs;
  }
  const ms = Math.round(num * 1000);
  return Math.min(maxMs, Math.max(minMs, ms));
}

function emitTypingSnapshot(projectId: string, teamId: string): ChatTypingActor[] {
  const actors = getTypingActors(projectId);
  if (broadcastHook && teamId) {
    try {
      broadcastHook({
        type: WSEventType.ChatTypingUpdated,
        teamId,
        projectId,
        payload: { projectId, actors },
        timestamp: new Date()
      });
    } catch {
      // 忽略广播异常，避免影响主流程
    }
  }
  return actors;
}

function pruneExpired(projectId: string, nowMs: number): { removed: boolean; teamId: string } {
  const map = projectTypingMap.get(projectId);
  if (!map) return { removed: false, teamId: '' };
  let removed = false;
  let teamId = '';
  for (const [key, entry] of map) {
    if (entry.expiresAtMs <= nowMs) {
      clearTimeout(entry.timer);
      if (!teamId) teamId = entry.teamId;
      map.delete(key);
      removed = true;
    }
  }
  if (map.size === 0) {
    projectTypingMap.delete(projectId);
  }
  return { removed, teamId };
}

export function getTypingActors(projectId: string): ChatTypingActor[] {
  const nowMs = Date.now();
  pruneExpired(projectId, nowMs);
  const map = projectTypingMap.get(projectId);
  if (!map || map.size === 0) return [];
  return Array.from(map.values())
    .map((entry) => ({ ...entry.actor }))
    .sort((a, b) => {
      if (a.isAgent !== b.isAgent) return a.isAgent ? -1 : 1;
      return a.updatedAt.localeCompare(b.updatedAt);
    });
}

export interface SetTypingStateInput {
  projectId: string;
  teamId: string;
  userId: string;
  displayName: string;
  avatarUrl?: string | null;
  isAgent: boolean;
  agentSeatId?: string | null;
  statusText?: string | null;
  replyToMessageId?: string | null;
  ttlMs?: number;
  socketId?: number;
}

export function setTypingState(input: SetTypingStateInput): {
  actor: ChatTypingActor;
  actors: ChatTypingActor[];
} {
  const nowMs = Date.now();
  const ttlMs =
    typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
      ? Math.round(input.ttlMs)
      : input.isAgent
        ? AGENT_TYPING_DEFAULT_TTL_MS
        : HUMAN_TYPING_DEFAULT_TTL_MS;
  const expiresAtMs = nowMs + ttlMs;
  const actorKey = input.isAgent
    ? agentTypingActorKey(input.userId, input.agentSeatId)
    : humanTypingActorKey(input.userId);

  let map = projectTypingMap.get(input.projectId);
  if (!map) {
    map = new Map();
    projectTypingMap.set(input.projectId, map);
  }

  const existing = map.get(actorKey);
  const socketIds = existing ? new Set(existing.socketIds) : new Set<number>();
  if (existing) {
    clearTimeout(existing.timer);
  }
  if (typeof input.socketId === 'number') {
    socketIds.add(input.socketId);
  }

  const actor: ChatTypingActor = {
    actorKey,
    userId: input.userId,
    displayName: input.displayName.trim() || (input.isAgent ? 'AI 助手' : '成员'),
    avatarUrl: input.avatarUrl ?? null,
    isAgent: input.isAgent,
    agentSeatId: input.agentSeatId ?? null,
    statusText: sanitizeTypingStatusText(input.statusText),
    replyToMessageId: input.replyToMessageId ?? null,
    updatedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString()
  };

  const timer = setTimeout(() => {
    const currentMap = projectTypingMap.get(input.projectId);
    const current = currentMap?.get(actorKey);
    if (!current || current.timer !== timer) return;
    currentMap!.delete(actorKey);
    if (currentMap!.size === 0) {
      projectTypingMap.delete(input.projectId);
    }
    emitTypingSnapshot(input.projectId, current.teamId);
  }, ttlMs);
  timer.unref?.();

  map.set(actorKey, {
    actor,
    teamId: input.teamId,
    expiresAtMs,
    socketIds,
    timer
  });

  const actors = emitTypingSnapshot(input.projectId, input.teamId);
  return { actor, actors };
}

export interface ClearTypingStateInput {
  projectId: string;
  teamId?: string;
  actorKey: string;
  socketId?: number;
}

export function clearTypingState(input: ClearTypingStateInput): ChatTypingActor[] {
  const map = projectTypingMap.get(input.projectId);
  if (!map) return [];
  const existing = map.get(input.actorKey);
  if (!existing) return getTypingActors(input.projectId);

  if (typeof input.socketId === 'number' && existing.socketIds.size > 1) {
    existing.socketIds.delete(input.socketId);
    if (existing.socketIds.size > 0) {
      return getTypingActors(input.projectId);
    }
  }

  clearTimeout(existing.timer);
  const teamId = input.teamId || existing.teamId;
  map.delete(input.actorKey);
  if (map.size === 0) {
    projectTypingMap.delete(input.projectId);
  }
  return emitTypingSnapshot(input.projectId, teamId);
}

export function clearTypingOnMessageSent(input: {
  projectId: string;
  teamId: string;
  userId?: string | null;
  senderType: 'user' | 'agent' | 'agent_seat' | string;
  agentSeatId?: string | null;
}): void {
  const map = projectTypingMap.get(input.projectId);
  if (!map || map.size === 0) return;

  const keysToClear: string[] = [];
  const normalizedType = String(input.senderType || 'user').toLowerCase();
  if (normalizedType === 'user') {
    if (input.userId) keysToClear.push(humanTypingActorKey(input.userId));
  } else {
    if (input.agentSeatId) keysToClear.push(agentTypingActorKey(input.userId || '', input.agentSeatId));
    if (input.userId) keysToClear.push(agentTypingActorKey(input.userId, null));
  }

  let changed = false;
  let teamId = input.teamId;
  for (const key of keysToClear) {
    const existing = map.get(key);
    if (!existing) continue;
    clearTimeout(existing.timer);
    if (!teamId) teamId = existing.teamId;
    map.delete(key);
    changed = true;
  }

  if (map.size === 0) {
    projectTypingMap.delete(input.projectId);
  }
  if (changed) {
    emitTypingSnapshot(input.projectId, teamId);
  }
}

export function clearTypingForSocket(socketId: number): void {
  const affectedProjects: Array<{ projectId: string; teamId: string }> = [];

  for (const [projectId, map] of projectTypingMap) {
    let projectChanged = false;
    let projectTeamId = '';
    for (const [actorKey, entry] of map) {
      if (!entry.socketIds.has(socketId)) continue;
      entry.socketIds.delete(socketId);
      if (entry.socketIds.size === 0) {
        clearTimeout(entry.timer);
        if (!projectTeamId) projectTeamId = entry.teamId;
        map.delete(actorKey);
        projectChanged = true;
      }
    }
    if (map.size === 0) {
      projectTypingMap.delete(projectId);
    }
    if (projectChanged) {
      affectedProjects.push({ projectId, teamId: projectTeamId });
    }
  }

  for (const item of affectedProjects) {
    emitTypingSnapshot(item.projectId, item.teamId);
  }
}

export function resetTypingState(): void {
  for (const map of projectTypingMap.values()) {
    for (const entry of map.values()) {
      clearTimeout(entry.timer);
    }
  }
  projectTypingMap.clear();
}
