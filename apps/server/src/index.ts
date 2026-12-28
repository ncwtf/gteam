import express, { Express } from 'express';
import path from 'path';
import cors from 'cors';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import dotenv from 'dotenv';
import {
  createCorsOptions,
  getGitCommit,
  getServerVersion,
  validateRuntimeConfig
} from './config';
import { checkDatabaseHealth, closeDatabase, initDatabase } from './db';
import { abandonStaleDrafts } from './drafts';
import { securityHeadersMiddleware } from './middleware/security';
import { setupRoutes } from './routes';
import { sweepExpiredUploadSessions } from './uploadSessions';
import { closeAllWebSockets, setupWebSocket } from './websocket';
import { sweepBackfillReminders } from './progress';
import mcpOAuthRoutes from './routes/mcpOAuth';
import mcpRemoteRoutes from './routes/mcpRemote';
import { processPendingMcpDeliveries } from './mcp/events';

dotenv.config();

export const SERVER_CAPABILITIES = {
  progress: true,
  shares: true,
  ws: true,
  remoteMcp: true,
  mcpEvents: true
} as const;

export interface HealthCheckDeps {
  checkDb?: () => Promise<{ ok: true; latencyMs: number } | { ok: false; error: string }>;
  env?: NodeJS.ProcessEnv;
}

export async function buildHealthResponse(deps?: HealthCheckDeps): Promise<{
  statusCode: number;
  body: Record<string, unknown>;
}> {
  const checkDb = deps?.checkDb ?? checkDatabaseHealth;
  const dbHealth = await checkDb();
  const commit = getGitCommit(deps?.env ?? process.env);
  const base = {
    timestamp: new Date().toISOString(),
    version: getServerVersion(),
    ...(commit ? { commit } : {}),
    capabilities: { ...SERVER_CAPABILITIES }
  };

  if (dbHealth.ok) {
    return {
      statusCode: 200,
      body: {
        status: 'ok',
        db: 'ok',
        dbLatencyMs: dbHealth.latencyMs,
        ...base
      }
    };
  }

  return {
    statusCode: 503,
    body: {
      status: 'degraded',
      db: 'error',
      error: dbHealth.error,
      ...base
    }
  };
}

export function createApp(options?: { env?: NodeJS.ProcessEnv; healthDeps?: HealthCheckDeps }): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);
  app.use(cors(createCorsOptions(options?.env ?? process.env)));
  // AI 代理需要接收多模态 base64 图片（最大 10mb），单独提前挂载解析器；
  // 已解析的请求体会被后面的全局默认解析器跳过，不影响全局默认大小限制。
  app.use('/api/ai', express.json({ limit: '10mb' }));
  app.use(express.json());

  const handleHealth = async (_req: express.Request, res: express.Response) => {
    const result = await buildHealthResponse(options?.healthDeps);
    res.status(result.statusCode).json(result.body);
  };
  app.get('/health', handleHealth);
  app.get('/api/health', handleHealth);

  // Remote MCP OAuth 2.0 discovery/endpoints & Streamable HTTP /mcp
  app.use('/', mcpOAuthRoutes);
  app.use('/mcp', mcpRemoteRoutes);

  setupRoutes(app);

  // 兜底未知 /api/* 路径，统一返回 JSON 404 而非 HTML 页面
  app.use('/api', (_req, res) => {
    res.status(404).json({ success: false, error: '接口不存在' });
  });

  // 托管轻量管理后台静态页面（apps/server/public/admin），并附加严格安全头
  const adminPublicDir = path.resolve(__dirname, '../public/admin');
  app.use('/admin', (_req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'"
    );
    next();
  });
  app.use('/admin', express.static(adminPublicDir));
  app.get('/admin', (_req, res) => {
    res.sendFile(path.join(adminPublicDir, 'index.html'));
  });

  return app;
}

async function start() {
  const PORT = process.env.PORT || 3000;
  const WS_PORT = process.env.WS_PORT || 3001;

  try {
    // 生产环境启动前强校验关键安全配置（如 JWT_SECRET）
    validateRuntimeConfig();

    const app = createApp();
    const server = createServer(app);
    const wss = new WebSocketServer({ port: Number(WS_PORT) });

    // Initialize database
    await initDatabase();
    console.log('✅ 数据库初始化完成');

    const timers: Array<ReturnType<typeof setInterval>> = [];
    const sweepDrafts = () => {
      abandonStaleDrafts().catch((error) => console.error('作废超时草稿失败:', error));
    };
    sweepDrafts();
    const draftsTimer = setInterval(sweepDrafts, 15 * 60 * 1000);
    draftsTimer.unref();
    timers.push(draftsTimer);

    const sweepUploads = () => {
      sweepExpiredUploadSessions().catch((error) => console.error('清理过期上传会话失败:', error));
    };
    sweepUploads();
    const uploadsTimer = setInterval(sweepUploads, 15 * 60 * 1000);
    uploadsTimer.unref();
    timers.push(uploadsTimer);

    // AI 读过/领过条目却没回填：默认 120 分钟后提醒一次（GTEAM_BACKFILL_REMIND_MINUTES 可改），每 5 分钟扫一次
    const sweepBackfill = () => {
      sweepBackfillReminders().catch((error) => console.error('待回填提醒失败:', error));
    };
    const sweepSeconds = Number(process.env.GTEAM_BACKFILL_SWEEP_SECONDS);
    const backfillTimer = setInterval(
      sweepBackfill,
      (Number.isFinite(sweepSeconds) && sweepSeconds >= 5 ? sweepSeconds : 300) * 1000
    );
    backfillTimer.unref();
    timers.push(backfillTimer);

    // 启动恢复并定时重试待投递的 MCP Events Webhook（不阻塞启动与群聊主链路）
    const sweepMcpDeliveries = () => {
      processPendingMcpDeliveries().catch((error) => console.error('MCP 事件投递重试失败:', error));
    };
    sweepMcpDeliveries();
    const mcpDeliveryTimer = setInterval(sweepMcpDeliveries, 10_000);
    mcpDeliveryTimer.unref();
    timers.push(mcpDeliveryTimer);

    // Setup WebSocket
    setupWebSocket(wss);
    // 同时在 HTTP 端口的 /ws 路径提供 WebSocket，客户端只需一个地址
    setupWebSocket(new WebSocketServer({ server, path: '/ws' }));
    console.log(`✅ WebSocket 服务器运行在端口 ${WS_PORT}`);

    // Start HTTP server
    server.listen(PORT, () => {
      console.log(`✅ HTTP 服务器运行在端口 ${PORT}`);
      console.log(`📡 环境: ${process.env.NODE_ENV || 'development'} | 版本: ${getServerVersion()}`);
    });

    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`🛑 收到 ${signal}，开始优雅停机...`);

      const forceExitTimer = setTimeout(() => {
        console.error('⚠️ 优雅停机超时，强制退出');
        process.exit(1);
      }, 10_000);
      forceExitTimer.unref();

      for (const timer of timers) {
        clearInterval(timer);
      }

      try {
        await closeAllWebSockets();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
        await closeDatabase();
        console.log('✅ 服务已优雅停止');
        process.exit(0);
      } catch (error) {
        console.error('❌ 优雅停机失败:', error);
        process.exit(1);
      }
    };

    process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
    process.once('SIGINT', () => { void shutdown('SIGINT'); });
  } catch (error) {
    console.error('❌ 启动失败:', error);
    process.exit(1);
  }
}

if (require.main === module) {
  start();
}
