import express, { Router } from 'express';
import { getEffectiveAiConfig } from '../settings';
import { AiClientError, callAiChatCompletions } from '../aiClient';
import { createRateLimiter } from '../middleware/rateLimit';
import { authenticateToken, isAgentScopedToken } from './auth';

const router = Router();

const aiProxyRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  keyPrefix: 'ai:proxy',
  message: 'AI 请求过于频繁，请稍后再试',
  keyGenerator: (req) => {
    const userId = (req as any).user?.userId;
    return userId ? `user:${String(userId)}` : undefined;
  }
});

function validateMessages(messages: unknown): string | null {
  if (!Array.isArray(messages) || messages.length === 0) {
    return 'messages 必须为非空数组';
  }
  if (messages.length > 200) {
    return 'messages 数量过多';
  }
  for (const rawMessage of messages) {
    if (!rawMessage || typeof rawMessage !== 'object') {
      return 'messages 格式无效';
    }
    const message = rawMessage as any;
    if (typeof message.role !== 'string' || !message.role.trim()) {
      return 'messages.role 格式无效';
    }
    if (message.content === undefined || message.content === null || typeof message.content === 'string') {
      continue;
    }
    if (!Array.isArray(message.content)) {
      return 'messages.content 格式无效';
    }
    for (const rawPart of message.content) {
      if (!rawPart || typeof rawPart !== 'object') {
        return 'messages.content 格式无效';
      }
      const part = rawPart as any;
      if (part.type === 'image_url') {
        const url =
          part.image_url && typeof part.image_url === 'object'
            ? part.image_url.url
            : undefined;
        if (typeof url !== 'string' || !url.toLowerCase().startsWith('data:image/')) {
          return '仅支持 data:image/ 开头的图片数据，禁止引用外部图片 URL';
        }
      }
    }
  }
  return null;
}

function clampInt(value: unknown, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return max;
  return Math.min(max, Math.max(1, Math.floor(num)));
}

function clampNumber(value: unknown, min: number, max: number): number | null {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.min(max, Math.max(min, num));
}

router.use(authenticateToken);

// 仅允许已登录的人类用户令牌；AI MCP 令牌不能借用管理员配置的模型代理。
router.use((req, res, next) => {
  if (isAgentScopedToken((req as any).user)) {
    return res.status(403).json({ success: false, error: 'AI 令牌无权访问该接口' });
  }
  next();
});

router.use(aiProxyRateLimiter);
router.use(express.json({ limit: '10mb' }));

// POST /api/ai/chat/completions
// OpenAI 兼容代理：强制使用服务端保存的 baseUrl / apiKey / model，限制 max_tokens 并禁止外部图片 URL。
router.post('/chat/completions', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  let config;
  try {
    config = await getEffectiveAiConfig();
  } catch (error) {
    console.error('读取 AI 配置失败:', error instanceof Error ? error.name : 'unknown');
    return res.status(500).json({ success: false, error: '读取 AI 配置失败' });
  }
  if (!config || !config.baseUrl || !config.model) {
    return res.status(503).json({
      success: false,
      error: '尚未配置 AI 服务，请联系管理员',
      code: 'AI_NOT_CONFIGURED'
    });
  }

  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ success: false, error: '请求体必须为 JSON 对象' });
  }

  const messageError = validateMessages(body.messages);
  if (messageError) {
    return res.status(400).json({ success: false, error: messageError });
  }

  const forwarded: Record<string, any> = {
    model: config.model,
    messages: body.messages,
    stream: false
  };

  if (body.max_tokens !== undefined) {
    forwarded.max_tokens = clampInt(body.max_tokens, config.maxTokens);
  }
  if (body.max_completion_tokens !== undefined) {
    forwarded.max_completion_tokens = clampInt(body.max_completion_tokens, config.maxTokens);
  }
  if (body.max_tokens === undefined && body.max_completion_tokens === undefined) {
    forwarded.max_tokens = config.maxTokens;
  }
  if (Array.isArray(body.tools)) {
    forwarded.tools = body.tools;
  }
  if (body.tool_choice !== undefined) {
    const toolChoice = body.tool_choice;
    if (typeof toolChoice === 'string' || (toolChoice && typeof toolChoice === 'object')) {
      forwarded.tool_choice = toolChoice;
    }
  }
  if (body.temperature !== undefined) {
    const temperature = clampNumber(body.temperature, 0, 2);
    if (temperature !== null) forwarded.temperature = temperature;
  }
  if (body.top_p !== undefined) {
    const topP = clampNumber(body.top_p, 0, 1);
    if (topP !== null) forwarded.top_p = topP;
  }

  try {
    const upstream = await callAiChatCompletions(config, forwarded, 60_000);
    if (!upstream.json || typeof upstream.json !== 'object') {
      return res.status(502).json({
        success: false,
        error: 'AI 服务返回了无效的响应格式',
        code: 'AI_INVALID_RESPONSE'
      });
    }
    return res.status(200).json(upstream.json);
  } catch (error) {
    if (error instanceof AiClientError) {
      const status =
        error.code === 'AI_TIMEOUT'
          ? 504
          : error.code === 'AI_INVALID_RESPONSE'
            ? 502
            : 502;
      return res.status(status).json({
        success: false,
        error: error.message,
        code: error.code
      });
    }
    console.error('AI 代理请求失败:', error instanceof Error ? error.name : 'unknown');
    return res.status(502).json({ success: false, error: 'AI 请求失败' });
  }
});

router.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ success: false, error: '请求体过大' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, error: '请求体不是有效的 JSON' });
  }
  return next(err);
});

export default router;
