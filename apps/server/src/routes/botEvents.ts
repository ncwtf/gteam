import { Router } from 'express';
import { authenticateToken } from './auth';
import { asString, isUuid } from '../http';
import { MAX_WAIT_MS, waitForBotEvents } from '../botEvents';

const router = Router();
router.use(authenticateToken);

// GET /api/bots/events?since=&cursor=&botId=&botHandle=&projectId=&limit=20&waitMs=0
router.get('/events', async (req: any, res: any) => {
  try {
    const userId = String(req.user.userId);
    const since = asString(req.query.since) || asString(req.query.cursor) || null;
    const botId = asString(req.query.botId) || asString(req.query.seatId) || null;
    const botHandle = asString(req.query.botHandle) || null;
    const projectId = asString(req.query.projectId) || null;
    const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const waitMsRaw = req.query.waitMs !== undefined ? Number(req.query.waitMs) : 0;

    if (botId && !isUuid(botId)) {
      return res.status(400).json({ success: false, error: 'botId 无效' });
    }
    if (projectId && !isUuid(projectId)) {
      return res.status(400).json({ success: false, error: 'projectId 无效' });
    }
    if (limitRaw !== undefined && (!Number.isFinite(limitRaw) || limitRaw < 1)) {
      return res.status(400).json({ success: false, error: 'limit 无效' });
    }
    if (!Number.isFinite(waitMsRaw) || waitMsRaw < 0) {
      return res.status(400).json({ success: false, error: 'waitMs 无效' });
    }

    const abortController = new AbortController();
    const onClose = () => abortController.abort();
    req.on('close', onClose);
    try {
      const feed = await waitForBotEvents({
        ownerUserId: userId,
        since,
        botId,
        botHandle,
        projectId,
        limit: limitRaw,
        waitMs: Math.min(MAX_WAIT_MS, Math.floor(waitMsRaw)),
        signal: abortController.signal
      });
      if (!res.writableEnded) {
        return res.json({ success: true, data: feed });
      }
    } finally {
      req.off('close', onClose);
    }
  } catch (error) {
    console.error('拉取个人 Bot 事件失败:', error);
    if (!res.writableEnded) {
      return res.status(500).json({ success: false, error: '拉取个人 Bot 事件失败' });
    }
  }
});

export default router;
