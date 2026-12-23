import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import axios, { AxiosInstance } from 'axios';
import {
  Project,
  Document,
  Requirement,
  Issue,
  WSEvent,
  WSEventType,
  TeamConnection
} from '@gteam/shared';
import { captureLegacyTokens, safeLocalStorage } from './lib/legacySession';
import { toWebSocketUrl } from './lib/serverUrl';
import { projectSourceChanged } from './lib/projectSource';
import { normalizeDocument, normalizeIssue, normalizeProject, normalizeRequirement, notificationSystemTitle } from './lib/normalize';
import { showTrayNotification } from './lib/trayNotifications';
import { forgetToken } from './lib/session';
import { isMemberAdminEvent } from './lib/memberAdmin';
import { parseServerHealthPayload, type ServerHealthInfo } from './lib/serverHealth';
import { CHAT_WS_EVENT_TYPES, isChatWsEventType, shouldNotifyChatMessage } from './lib/projectChat';

export type TokenRestoreStatus = 'ready' | 'missing';

/** 在 zustand 把令牌从 localStorage 清掉之前，先抄下旧存储里还在的 JWT。 */
export const legacyTokenSnapshot = captureLegacyTokens(safeLocalStorage());

interface TeamData {
  projects: Project[];
  documents: Document[];
  requirements: Requirement[];
  issues: Issue[];
  notifications: WSEvent[];
  /** 最近一次资料库/文档变更，供文件管理器刷新树与列表（不进未读角标） */
  lastContentEvent: WSEvent | null;
  /** 最近一次 AI 进度回填 / 待回填变化，供「待回填」标记刷新 */
  lastProgressEvent: WSEvent | null;
  /** 最近一次成员管理员身份变更（team:updated 且 reason=member-admin），供「成员」页刷新成员列表 */
  lastMembersEvent: WSEvent | null;
  /** 最近一次项目群聊天 / Agent 席位在线态 / Runner 任务状态变更事件 */
  lastChatEvent: WSEvent | null;
  ws: WebSocket | null;
  projectsLoaded: boolean;
  projectsError: string | null;
  realtimeError: string | null;
  serverOnline: boolean | null; // null = unknown, true = reachable, false = unreachable
  serverHealth?: ServerHealthInfo | null;
  lastProbeTime: number | null;
}

interface AppState {
  // 多团队连接
  connections: TeamConnection[];
  activeConnectionId: string | null;
  teamData: Record<string, TeamData>; // 按 connectionId 隔离数据
  
  // Actions
  addConnection: (connection: TeamConnection) => void;
  removeConnection: (connectionId: string) => void;
  setActiveConnection: (connectionId: string) => void;
  getActiveConnection: () => TeamConnection | null;
  updateConnection: (connectionId: string, updates: Partial<TeamConnection>) => void;
  
  // 团队数据操作
  setProjects: (connectionId: string, projects: Project[]) => void;
  setDocuments: (connectionId: string, documents: Document[]) => void;
  setRequirements: (connectionId: string, requirements: Requirement[]) => void;
  setIssues: (connectionId: string, issues: Issue[]) => void;
  addNotification: (connectionId: string, notification: WSEvent) => void;
  clearNotifications: (connectionId: string) => void;
  
  // WebSocket 管理
  connectWebSocket: (connectionId: string) => void;
  disconnectWebSocket: (connectionId: string) => void;
  disconnectAllWebSockets: () => void;
  
  // Server health probing
  probeServerHealth: (connectionId: string) => Promise<void>;
  startHealthProbes: () => void;
  stopHealthProbes: () => void;
  
  // 聚合查询
  getAllNotifications: () => (WSEvent & { connectionId: string })[];

  sessionNotice: string | null;
  setSessionNotice: (notice: string | null) => void;
  tokenRestore: Record<string, TokenRestoreStatus>;
  setTokenRestore: (connectionId: string, status: TokenRestoreStatus) => void;
  ensureTeamData: (connectionId: string) => void;
  setProjectsError: (connectionId: string, error: string) => void;
  setRealtimeError: (connectionId: string, error: string | null) => void;
  /** 令牌被服务端拒绝（HTTP 401 / 实时连接 auth_error）：需要重新登录 */
  authFailed: Record<string, boolean>;
  setAuthFailed: (connectionId: string, failed: boolean) => void;
}

// 默认团队数据
const createDefaultTeamData = (): TeamData => ({
  projects: [],
  documents: [],
  requirements: [],
  issues: [],
  notifications: [],
  lastContentEvent: null,
  lastProgressEvent: null,
  lastMembersEvent: null,
  lastChatEvent: null,
  ws: null,
  projectsLoaded: false,
  projectsError: null,
  realtimeError: null,
  serverOnline: null,
  serverHealth: null,
  lastProbeTime: null
});

function teamBucket(state: { teamData: Record<string, TeamData> }, connectionId: string): TeamData {
  return state.teamData[connectionId] || createDefaultTeamData();
}

export const useStore = create<AppState>()(
  persist(
    (set, get) => ({
      connections: [],
      activeConnectionId: null,
      teamData: {},
      sessionNotice: null,
      tokenRestore: {},
      authFailed: {},

      setAuthFailed: (connectionId, failed) => {
        set((state) => {
          if (Boolean(state.authFailed[connectionId]) === failed) return state;
          return { authFailed: { ...state.authFailed, [connectionId]: failed } };
        });
      },

      setSessionNotice: (notice) => set({ sessionNotice: notice }),

      setTokenRestore: (connectionId, status) => {
        set((state) => ({
          tokenRestore: { ...state.tokenRestore, [connectionId]: status }
        }));
      },

      ensureTeamData: (connectionId) => {
        set((state) => {
          if (state.teamData[connectionId]) return state;
          return {
            teamData: {
              ...state.teamData,
              [connectionId]: createDefaultTeamData()
            }
          };
        });
      },

      addConnection: (connection) => {
        set((state) => {
          const exists = state.connections.some((item) => item.id === connection.id);
          const connections = exists
            ? state.connections.map((item) => (
              item.id === connection.id
                ? { ...item, ...connection, isActive: true }
                : { ...item, isActive: false }
            ))
            : [...state.connections.map((item) => ({ ...item, isActive: false })), { ...connection, isActive: true }];
          return {
            connections,
            teamData: {
              ...state.teamData,
              [connection.id]: state.teamData[connection.id] || createDefaultTeamData()
            },
            activeConnectionId: connection.id
          };
        });

        get().connectWebSocket(connection.id);
      },

      removeConnection: (connectionId) => {
        const connection = get().connections.find((c) => c.id === connectionId);
        
        get().disconnectWebSocket(connectionId);
        
        // Clean up token from keychain (don't block on failure)
        if (connection?.serverUrl) {
          forgetToken(connection.serverUrl).catch((err) => {
            console.warn('清理 token 时出现错误:', err);
          });
        }
        
        set((state) => {
          const newTeamData = { ...state.teamData };
          delete newTeamData[connectionId];
          
          const tokenRestore = { ...state.tokenRestore };
          delete tokenRestore[connectionId];

          return {
            connections: state.connections.filter((c) => c.id !== connectionId),
            teamData: newTeamData,
            tokenRestore,
            activeConnectionId: state.activeConnectionId === connectionId 
              ? state.connections.find((c) => c.id !== connectionId)?.id || null
              : state.activeConnectionId
          };
        });
      },

      setActiveConnection: (connectionId) => {
        set((state) => ({
          connections: state.connections.map((c) => ({
            ...c,
            isActive: c.id === connectionId
          })),
          activeConnectionId: connectionId
        }));
      },

      getActiveConnection: () => {
        const state = get();
        return state.connections.find((c) => c.id === state.activeConnectionId) || null;
      },

      updateConnection: (connectionId, updates) => {
        set((state) => {
          const before = state.connections.find((c) => c.id === connectionId);
          const connections = state.connections.map((c) =>
            c.id === connectionId ? { ...c, ...updates } : c
          );
          // 换了服务器地址或空间：旧缓存的项目组属于另一台服务器/空间，先清掉并标记「加载中」，
          // 避免先显示旧列表或被新 teamId 过滤成「还没有项目组」，等重新拉取（App 按 connectionKey 触发）。
          if (before && projectSourceChanged(before, updates)) {
            return {
              connections,
              teamData: {
                ...state.teamData,
                [connectionId]: {
                  ...teamBucket(state, connectionId),
                  projects: [],
                  projectsLoaded: false,
                  projectsError: null
                }
              }
            };
          }
          return { connections };
        });
      },

      setProjects: (connectionId, projects) => {
        const list = (Array.isArray(projects) ? projects : []).map(normalizeProject);
        set((state) => ({
          teamData: {
            ...state.teamData,
            [connectionId]: {
              ...teamBucket(state, connectionId),
              projects: list,
              projectsLoaded: true,
              projectsError: null
            }
          }
        }));
      },

      setProjectsError: (connectionId, error) => {
        set((state) => ({
          teamData: {
            ...state.teamData,
            [connectionId]: {
              ...teamBucket(state, connectionId),
              projectsLoaded: true,
              projectsError: error
            }
          }
        }));
      },

      setRealtimeError: (connectionId, error) => {
        set((state) => ({
          teamData: {
            ...state.teamData,
            [connectionId]: {
              ...teamBucket(state, connectionId),
              realtimeError: error
            }
          }
        }));
      },

      setDocuments: (connectionId, documents) => {
        const list = (Array.isArray(documents) ? documents : []).map(normalizeDocument);
        set((state) => ({
          teamData: {
            ...state.teamData,
            [connectionId]: {
              ...teamBucket(state, connectionId),
              documents: list
            }
          }
        }));
      },

      setRequirements: (connectionId, requirements) => {
        const list = (Array.isArray(requirements) ? requirements : []).map(normalizeRequirement);
        set((state) => ({
          teamData: {
            ...state.teamData,
            [connectionId]: {
              ...teamBucket(state, connectionId),
              requirements: list
            }
          }
        }));
      },

      setIssues: (connectionId, issues) => {
        const list = (Array.isArray(issues) ? issues : []).map(normalizeIssue);
        set((state) => ({
          teamData: {
            ...state.teamData,
            [connectionId]: {
              ...teamBucket(state, connectionId),
              issues: list
            }
          }
        }));
      },

      addNotification: (connectionId, notification) => {
        set((state) => {
          const teamData = state.teamData[connectionId];
          if (!teamData) return state;

          return {
            teamData: {
              ...state.teamData,
              [connectionId]: {
                ...teamData,
                notifications: [notification, ...(teamData.notifications || [])].slice(0, 50)
              }
            }
          };
        });
      },

      clearNotifications: (connectionId) => {
        set((state) => ({
          teamData: {
            ...state.teamData,
            [connectionId]: {
              ...teamBucket(state, connectionId),
              notifications: []
            }
          }
        }));
      },

      connectWebSocket: (connectionId) => {
        const state = get();
        const connection = state.connections.find((c) => c.id === connectionId);
        if (!connection?.token) return;

        if (!state.teamData[connectionId]) {
          set((current) => ({
            teamData: {
              ...current.teamData,
              [connectionId]: current.teamData[connectionId] || createDefaultTeamData()
            }
          }));
        }

        const teamData = get().teamData[connectionId];
        if (!teamData || teamData.ws) return;

        const wsUrl = toWebSocketUrl(connection.serverUrl);
        const websocket = new WebSocket(wsUrl);

        let authFailed = false;

        websocket.onopen = () => {
          console.log(`WebSocket 已连接: ${connection.teamName}`);
          websocket.send(JSON.stringify({ type: 'auth', token: connection.token }));
        };

        websocket.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);

            if (data.type === 'auth_success') {
              console.log(`WebSocket 认证成功: ${connection.teamName}`);
              get().setRealtimeError(connectionId, null);
              // 断线期间可能有人改了我的管理员身份：连上后以服务端为准刷新一次
              const fresh = get().connections.find((item) => item.id === connectionId);
              if (fresh?.token) void import('./lib/teamData').then(({ refreshTeamInfo }) => refreshTeamInfo(fresh));
              return;
            }

            if (data.type === 'auth_error') {
              authFailed = true;
              const message = data.error || '实时连接认证失败';
              console.error(`WebSocket 认证失败: ${connection.teamName}`, message);
              get().setRealtimeError(connectionId, `${message}：登录状态已失效，请重新登录`);
              get().setAuthFailed(connectionId, true);
              websocket.close();
              return;
            }

            // 处理实时事件
            const wsEvent = data as WSEvent;
            wsEvent.serverUrl = connection.serverUrl;
            wsEvent.teamName = connection.teamName;
            
            if (wsEvent.type === WSEventType.TeamUpdated) {
              const name = typeof wsEvent.payload?.name === 'string' ? wsEvent.payload.name.trim() : '';
              const current = get().connections.find((item) => item.id === connectionId);
              if (name && current && current.teamName !== name) {
                get().updateConnection(connectionId, { teamName: name });
              }
              // 成员管理员身份变了：重新拉 team-info，拿到「我自己」的 isAdmin，管理员界面随之出现/消失，不用重新登录
              if (current && isMemberAdminEvent(wsEvent.payload)) {
                void import('./lib/teamData').then(({ refreshTeamInfo }) => refreshTeamInfo(current));
                set((state) => ({
                  teamData: {
                    ...state.teamData,
                    [connectionId]: {
                      ...teamBucket(state, connectionId),
                      lastMembersEvent: wsEvent
                    }
                  }
                }));
              }
              return;
            }

            if (isChatWsEventType(wsEvent.type)) {
              set((current) => ({
                teamData: {
                  ...current.teamData,
                  [connectionId]: {
                    ...teamBucket(current, connectionId),
                    lastChatEvent: wsEvent
                  }
                }
              }));
              if ((wsEvent.type as unknown) === CHAT_WS_EVENT_TYPES.MESSAGE_CREATED) {
                const notice = shouldNotifyChatMessage(wsEvent.payload, connection.userId);
                if (notice.notify) {
                  void showTrayNotification(notice.title, notice.body);
                }
              }
              return;
            }

            if (wsEvent.type === WSEventType.ProgressUpdated) {
              set((current) => ({
                teamData: {
                  ...current.teamData,
                  [connectionId]: {
                    ...teamBucket(current, connectionId),
                    lastProgressEvent: wsEvent
                  }
                }
              }));
              return;
            }

            const isContentEvent =
              wsEvent.type === WSEventType.DocumentCreated ||
              wsEvent.type === WSEventType.DocumentUpdated ||
              wsEvent.type === WSEventType.DocumentDeleted ||
              wsEvent.type === WSEventType.FolderCreated ||
              wsEvent.type === WSEventType.FolderUpdated ||
              wsEvent.type === WSEventType.FolderDeleted;
            if (isContentEvent) {
              set((current) => ({
                teamData: {
                  ...current.teamData,
                  [connectionId]: {
                    ...teamBucket(current, connectionId),
                    lastContentEvent: wsEvent
                  }
                }
              }));
            }

            // 通知铃铛只收真正的提醒/问题/发布完成；文档更新（含分享链接勾选、打开清单触发的 DocumentUpdated）不进通知，避免误报刷屏
            const isSelfPublish =
              (wsEvent.type === WSEventType.DocumentPublished && wsEvent.userId === connection.userId) ||
              (wsEvent.type === WSEventType.NotificationCreated &&
               wsEvent.payload?.kind === 'publish' &&
               wsEvent.userId === connection.userId);

            const isInboxEvent =
              wsEvent.type === WSEventType.NotificationCreated ||
              wsEvent.type === WSEventType.IssueCreated ||
              wsEvent.type === WSEventType.IssueReplied ||
              wsEvent.type === WSEventType.DocumentPublished;

            if (isInboxEvent && !isSelfPublish) {
              get().addNotification(connectionId, wsEvent);

              if (wsEvent.type === WSEventType.NotificationCreated) {
                const payload = wsEvent.payload || {};
                const title = notificationSystemTitle(payload);
                void showTrayNotification(title, payload.summary || title);
              }
            }

            if (wsEvent.type === WSEventType.IssueCreated) {
              const issue = wsEvent.payload as Issue;
              void showTrayNotification(`[${connection.teamName}] 新问题`, issue.title);
            }
          } catch (error) {
            console.error('WebSocket 消息处理错误:', error);
          }
        };

        websocket.onerror = (error) => {
          console.error(`WebSocket 错误 [${connection.teamName}]:`, error);
        };

        websocket.onclose = () => {
          console.log(`WebSocket 已断开: ${connection.teamName}`);

          set((current) => ({
            teamData: {
              ...current.teamData,
              [connectionId]: {
                ...teamBucket(current, connectionId),
                ws: null
              }
            }
          }));

          if (authFailed) return;
          setTimeout(() => {
            const current = get().connections.find((item) => item.id === connectionId);
            if (current?.token) get().connectWebSocket(connectionId);
          }, 5000);
        };

        set((current) => ({
          teamData: {
            ...current.teamData,
            [connectionId]: {
              ...teamBucket(current, connectionId),
              ws: websocket
            }
          }
        }));
      },

      disconnectWebSocket: (connectionId) => {
        const state = get();
        const teamData = state.teamData[connectionId];
        
        if (teamData?.ws) {
          teamData.ws.close();
        }
      },

      disconnectAllWebSockets: () => {
        const state = get();
        Object.keys(state.teamData).forEach((connectionId) => {
          get().disconnectWebSocket(connectionId);
        });
      },

      probeServerHealth: async (connectionId) => {
        const state = get();
        const connection = state.connections.find((c) => c.id === connectionId);
        if (!connection) return;
        const base = String(connection.serverUrl || '').replace(/\/+$/, '');
        const now = Date.now();
        
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 5000);
          
          const response = await fetch(`${base}/health`, {
            signal: controller.signal,
            method: 'GET'
          });
          
          clearTimeout(timeoutId);

          if (response.ok) {
            let parsed: ServerHealthInfo | null = null;
            try {
              const data = await response.json();
              parsed = parseServerHealthPayload(data, now);
            } catch {
              parsed = parseServerHealthPayload(null, now);
            }
            set((current) => ({
              teamData: {
                ...current.teamData,
                [connectionId]: {
                  ...teamBucket(current, connectionId),
                  serverOnline: true,
                  serverHealth: parsed,
                  lastProbeTime: now
                }
              }
            }));
            return;
          }

          // 老服务端没有 /health 时兼容回退到 /api/auth/setup-status
          if (response.status === 404) {
            const fallbackController = new AbortController();
            const fallbackTimer = setTimeout(() => fallbackController.abort(), 5000);
            const fallback = await fetch(`${base}/api/auth/setup-status`, {
              signal: fallbackController.signal,
              method: 'GET'
            });
            clearTimeout(fallbackTimer);
            set((current) => ({
              teamData: {
                ...current.teamData,
                [connectionId]: {
                  ...teamBucket(current, connectionId),
                  serverOnline: fallback.ok,
                  serverHealth: null,
                  lastProbeTime: Date.now()
                }
              }
            }));
            return;
          }

          set((current) => ({
            teamData: {
              ...current.teamData,
              [connectionId]: {
                ...teamBucket(current, connectionId),
                serverOnline: false,
                lastProbeTime: now
              }
            }
          }));
        } catch (error) {
          set((current) => ({
            teamData: {
              ...current.teamData,
              [connectionId]: {
                ...teamBucket(current, connectionId),
                serverOnline: false,
                lastProbeTime: Date.now()
              }
            }
          }));
        }
      },

      startHealthProbes: () => {
        // Initial probe for all connections
        const state = get();
        state.connections.forEach((conn) => {
          get().probeServerHealth(conn.id);
        });
        
        // Set up periodic probing (every 30 seconds)
        const interval = setInterval(() => {
          const state = get();
          state.connections.forEach((conn) => {
            get().probeServerHealth(conn.id);
          });
        }, 30000);
        
        // Store interval ID for cleanup (not in zustand state)
        if (typeof window !== 'undefined') {
          (window as any).__healthProbeInterval = interval;
        }
      },

      stopHealthProbes: () => {
        if (typeof window !== 'undefined' && (window as any).__healthProbeInterval) {
          clearInterval((window as any).__healthProbeInterval);
          delete (window as any).__healthProbeInterval;
        }
      },

      getAllNotifications: () => {
        const state = get();
        const allNotifications: (WSEvent & { connectionId: string })[] = [];

        Object.entries(state.teamData).forEach(([connectionId, data]) => {
          (data.notifications || []).forEach((notification) => {
            allNotifications.push({ ...notification, connectionId });
          });
        });

        // 按时间排序
        return allNotifications.sort(
          (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
        );
      }
    }),
    {
      name: 'gteam-storage',
      partialize: (state) => ({
        connections: state.connections.map((c) => ({
          ...c,
          // 令牌只放系统密钥链。邮箱可以留下，方便重新登录时填好。
          token: ''
        })),
        activeConnectionId: state.activeConnectionId
      })
    }
  )
);

// API 辅助函数 - 现在需要指定 connection
/** 401 且是令牌问题（未提供/无效/已作废）才算登录失效；其他 401/403 不处理。 */
export function isAuthRejection(status: number | undefined, message: unknown): boolean {
  if (status !== 401) return false;
  const text = typeof message === 'string' ? message : '';
  return !text || /令牌|token|认证/i.test(text);
}

export function createApiClient(connection: TeamConnection): AxiosInstance {
  const client = axios.create({
    baseURL: connection.serverUrl,
    headers: {
      Authorization: `Bearer ${connection.token}`,
      'Content-Type': 'application/json'
    }
  });
  client.interceptors?.response?.use(
    (response) => response,
    (error) => {
      const status = error?.response?.status as number | undefined;
      if (connection.token && isAuthRejection(status, error?.response?.data?.error)) {
        const state = useStore.getState();
        const current = state.connections.find((item) => item.id === connection.id);
        // 只在令牌没被换掉时标记（避免旧请求把刚重新登录的连接又标成失效）
        if (current && current.token === connection.token) state.setAuthFailed(connection.id, true);
      }
      return Promise.reject(error);
    }
  );
  return client;
}
