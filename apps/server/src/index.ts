import express from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import dotenv from 'dotenv';
import { initDatabase } from './db';
import { abandonStaleDrafts } from './drafts';
import { setupRoutes } from './routes';
import { sweepExpiredUploadSessions } from './uploadSessions';
import { setupWebSocket } from './websocket';
import { sweepBackfillReminders } from './progress';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const WS_PORT = process.env.WS_PORT || 3001;

// Middleware
app.use(cors({
  origin: process.env.CORS_ORIGIN || '*',
  credentials: true
}));
app.use(express.json());

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Setup routes
setupRoutes(app);

// HTTP Server
const server = createServer(app);

// WebSocket Server
const wss = new WebSocketServer({ port: Number(WS_PORT) });

async function start() {
  try {
    // Initialize database
    await initDatabase();
    console.log('✅ 数据库初始化完成');
    const sweepDrafts = () => {
      abandonStaleDrafts().catch((error) => console.error('作废超时草稿失败:', error));
    };
    sweepDrafts();
    setInterval(sweepDrafts, 15 * 60 * 1000).unref();
    const sweepUploads = () => {
      sweepExpiredUploadSessions().catch((error) => console.error('清理过期上传会话失败:', error));
    };
    sweepUploads();
    setInterval(sweepUploads, 15 * 60 * 1000).unref();
    // AI 读过/领过条目却没回填：默认 120 分钟后提醒一次（GTEAM_BACKFILL_REMIND_MINUTES 可改），每 5 分钟扫一次
    const sweepBackfill = () => {
      sweepBackfillReminders().catch((error) => console.error('待回填提醒失败:', error));
    };
    const sweepSeconds = Number(process.env.GTEAM_BACKFILL_SWEEP_SECONDS);
    setInterval(sweepBackfill, (Number.isFinite(sweepSeconds) && sweepSeconds >= 5 ? sweepSeconds : 300) * 1000).unref();

    // Setup WebSocket
    setupWebSocket(wss);
    // 同时在 HTTP 端口的 /ws 路径提供 WebSocket，客户端只需一个地址
    setupWebSocket(new WebSocketServer({ server, path: '/ws' }));
    console.log(`✅ WebSocket 服务器运行在端口 ${WS_PORT}`);

    // Start HTTP server
    server.listen(PORT, () => {
      console.log(`✅ HTTP 服务器运行在端口 ${PORT}`);
      console.log(`📡 环境: ${process.env.NODE_ENV || 'development'}`);
    });
  } catch (error) {
    console.error('❌ 启动失败:', error);
    process.exit(1);
  }
}

start();
