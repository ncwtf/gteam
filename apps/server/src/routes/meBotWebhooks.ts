import { Router } from 'express';
import { query } from '../db';
import { isUuid } from '../http';
import {
  buildSecretMask,
  encryptWebhookSecret,
  mapOutgoingWebhookRow,
  normalizeWebhookEvents,
  sendTestOutgoingWebhook,
  validateWebhookUrl
} from '../outgoingWebhooks';
import {
  normalizeBotDisplayIdentityMode,
  parseBotDisplayIdentityMode,
  personalBotHandleForName
} from '../personalBots';
import { avatarUrlForUser } from '../avatars';
import { broadcastUserUpdated } from '../userEvents';
import { authenticateToken } from './auth';
import { resolvePublicBaseUrl } from '../mcp/oauth';
import { revokeMcpEventSubscription } from '../mcp/events';

const router = Router();
router.use(authenticateToken);

async function resolveMyPersonalBot(userId: string) {
  const [userRes, seatRes] = await Promise.all([
    query(
      `SELECT id, name, email, avatar_storage_key, avatar_updated_at,
              COALESCE(bot_display_identity_mode, 'bot') AS bot_display_identity_mode
       FROM users WHERE id = $1`,
      [userId]
    ),
    query(
      `SELECT handle, display_name, COALESCE(display_identity_mode, 'bot') AS display_identity_mode
       FROM project_agent_seats
       WHERE owner_user_id = $1 AND is_personal_bot = TRUE
       ORDER BY updated_at DESC NULLS LAST, created_at ASC
       LIMIT 1`,
      [userId]
    )
  ]);
  const user = userRes.rows?.[0];
  const seat = seatRes.rows?.[0];
  const fallbackHandle = personalBotHandleForName(user?.name || user?.email || 'member');
  const handle = String(seat?.handle || fallbackHandle).trim() || fallbackHandle;
  const displayName = String(seat?.display_name || handle).trim() || handle;
  const displayIdentityMode = normalizeBotDisplayIdentityMode(
    user?.bot_display_identity_mode ?? seat?.display_identity_mode
  );
  const ownerAvatarUrl = user
    ? avatarUrlForUser(user.id, user.avatar_storage_key, user.avatar_updated_at)
    : null;
  return {
    handle,
    displayName,
    displayIdentityMode,
    ownerUserId: userId,
    ownerName: String(user?.name || user?.email || ''),
    ownerAvatarUrl
  };
}

// PUT /api/me/personal-bot/identity
router.put('/personal-bot/identity', async (req: any, res) => {
  try {
    const userId = String(req.user?.userId || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: '未认证' });

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const rawMode =
      body.displayIdentityMode ??
      body.display_identity_mode ??
      body.useBoundAccountIdentity ??
      body.use_bound_account_identity;
    const mode = parseBotDisplayIdentityMode(rawMode);
    if (!mode) {
      return res.status(400).json({
        success: false,
        error: 'displayIdentityMode 无效，仅支持 bot 或 account'
      });
    }

    await query(
      `UPDATE users
       SET bot_display_identity_mode = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [mode, userId]
    );
    await query(
      `UPDATE project_agent_seats
       SET display_identity_mode = $1, updated_at = CURRENT_TIMESTAMP
       WHERE owner_user_id = $2 AND is_personal_bot = TRUE`,
      [mode, userId]
    );

    await broadcastUserUpdated(userId, 'personal_bot');
    const personalBot = await resolveMyPersonalBot(userId);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: personalBot });
  } catch (error) {
    console.error('更新个人 Bot 显示身份模式失败:', error);
    return res.status(500).json({ success: false, error: '更新个人 Bot 显示身份模式失败' });
  }
});

// GET /api/me/bot-webhooks
router.get('/bot-webhooks', async (req: any, res) => {
  try {
    const userId = String(req.user?.userId || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: '未认证' });

    const [personalBot, webhooksRes, projectsRes] = await Promise.all([
      resolveMyPersonalBot(userId),
      query(
        `SELECT w.*, u.name AS target_user_name, u.email AS target_user_email, p.name AS project_name
         FROM outgoing_webhooks w
         LEFT JOIN users u ON u.id = w.target_user_id
         LEFT JOIN projects p ON p.id = w.project_id
         WHERE w.target_user_id = $1 AND w.target_type = 'personal_bot'
         ORDER BY w.created_at DESC`,
        [userId]
      ),
      query(
        `SELECT DISTINCT p.id, p.name
         FROM projects p
         JOIN team_members tm ON tm.team_id = p.team_id
         WHERE tm.user_id = $1 AND p.archived_at IS NULL
         ORDER BY p.name ASC`,
        [userId]
      )
    ]);

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      data: {
        personalBot,
        webhooks: (webhooksRes.rows || []).map(mapOutgoingWebhookRow),
        projects: (projectsRes.rows || []).map((p: any) => ({
          id: String(p.id),
          name: String(p.name || '')
        }))
      }
    });
  } catch (error) {
    console.error('获取个人 Bot Webhook 列表失败:', error);
    return res.status(500).json({ success: false, error: '获取个人 Bot Webhook 失败' });
  }
});

// POST /api/me/bot-webhooks
router.post('/bot-webhooks', async (req: any, res) => {
  try {
    const userId = String(req.user?.userId || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: '未认证' });

    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 120) : '';
    const rawProjectId = req.body?.projectId ?? req.body?.project_id;
    const projectId =
      rawProjectId === undefined || rawProjectId === null || String(rawProjectId).trim() === ''
        ? null
        : String(rawProjectId).trim();
    const enabled = req.body?.enabled !== false;
    const secretRaw = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';

    if (projectId !== null && !isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }
    const urlCheck = validateWebhookUrl(req.body?.url);
    if (!urlCheck.ok) {
      return res.status(400).json({ success: false, error: urlCheck.error });
    }
    const eventsCheck = normalizeWebhookEvents(req.body?.events, [
      'bot_task.created',
      'chat.mention',
      'chat.reply'
    ]);
    if (!eventsCheck.ok) {
      return res.status(400).json({ success: false, error: eventsCheck.error });
    }

    let projectName: string | null = null;
    if (projectId) {
      const projRes = await query(
        `SELECT p.id, p.name
         FROM projects p
         JOIN team_members tm ON tm.team_id = p.team_id
         WHERE p.id = $1 AND tm.user_id = $2`,
        [projectId, userId]
      );
      if (projRes.rows.length === 0) {
        return res.status(403).json({ success: false, error: '无权为该项目组配置 Webhook' });
      }
      projectName = String(projRes.rows[0].name || '');
    }

    const personalBot = await resolveMyPersonalBot(userId);
    const secretEnc = secretRaw ? encryptWebhookSecret(secretRaw) : null;
    const secretMask = secretRaw ? buildSecretMask(secretRaw) : null;

    const inserted = await query(
      `INSERT INTO outgoing_webhooks (
         name, target_type, target_user_id, target_bot_handle, project_id, url, secret_enc, secret_mask, events, enabled, created_by
       ) VALUES ($1, 'personal_bot', $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        name || `${personalBot.handle} Webhook`,
        userId,
        personalBot.handle,
        projectId,
        urlCheck.url,
        secretEnc,
        secretMask,
        eventsCheck.events,
        enabled,
        userId
      ]
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.status(201).json({
      success: true,
      data: mapOutgoingWebhookRow({
        ...inserted.rows[0],
        target_user_name: personalBot.ownerName,
        project_name: projectName
      })
    });
  } catch (error) {
    console.error('创建个人 Bot Webhook 失败:', error);
    return res.status(500).json({ success: false, error: '创建个人 Bot Webhook 失败' });
  }
});

// PUT /api/me/bot-webhooks/:webhookId
router.put('/bot-webhooks/:webhookId', async (req: any, res) => {
  try {
    const userId = String(req.user?.userId || '').trim();
    const webhookId = String(req.params.webhookId || '').trim();
    if (!isUuid(webhookId)) {
      return res.status(400).json({ success: false, error: 'Webhook ID 无效' });
    }

    const existing = await query(
      `SELECT * FROM outgoing_webhooks WHERE id = $1 AND target_type = 'personal_bot'`,
      [webhookId]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Webhook 不存在' });
    }
    if (String(existing.rows[0].target_user_id) !== userId) {
      return res.status(403).json({ success: false, error: '仅个人 Bot 主人可修改该 Webhook' });
    }

    const sets: string[] = [];
    const params: any[] = [];

    if (req.body?.name !== undefined) {
      params.push(typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 120) : '');
      sets.push(`name = $${params.length}`);
    }
    if ('projectId' in (req.body || {}) || 'project_id' in (req.body || {})) {
      const rawProj = req.body?.projectId ?? req.body?.project_id;
      const projectId =
        rawProj === undefined || rawProj === null || String(rawProj).trim() === ''
          ? null
          : String(rawProj).trim();
      if (projectId !== null) {
        if (!isUuid(projectId)) {
          return res.status(400).json({ success: false, error: '项目组 ID 无效' });
        }
        const projRes = await query(
          `SELECT p.id FROM projects p JOIN team_members tm ON tm.team_id = p.team_id WHERE p.id = $1 AND tm.user_id = $2`,
          [projectId, userId]
        );
        if (projRes.rows.length === 0) {
          return res.status(403).json({ success: false, error: '无权为该项目组配置 Webhook' });
        }
      }
      params.push(projectId);
      sets.push(`project_id = $${params.length}`);
    }
    if (req.body?.url !== undefined) {
      const urlCheck = validateWebhookUrl(req.body.url);
      if (!urlCheck.ok) {
        return res.status(400).json({ success: false, error: urlCheck.error });
      }
      params.push(urlCheck.url);
      sets.push(`url = $${params.length}`);
    }
    if (req.body?.events !== undefined) {
      const eventsCheck = normalizeWebhookEvents(req.body.events);
      if (!eventsCheck.ok) {
        return res.status(400).json({ success: false, error: eventsCheck.error });
      }
      params.push(eventsCheck.events);
      sets.push(`events = $${params.length}`);
    }
    if (req.body?.enabled !== undefined) {
      params.push(Boolean(req.body.enabled));
      sets.push(`enabled = $${params.length}`);
    }
    if (req.body?.clearSecret === true) {
      params.push(null);
      sets.push(`secret_enc = $${params.length}`);
      params.push(null);
      sets.push(`secret_mask = $${params.length}`);
    } else if (typeof req.body?.secret === 'string' && req.body.secret.trim()) {
      const secretVal = req.body.secret.trim();
      params.push(encryptWebhookSecret(secretVal));
      sets.push(`secret_enc = $${params.length}`);
      params.push(buildSecretMask(secretVal));
      sets.push(`secret_mask = $${params.length}`);
    }

    if (sets.length === 0) {
      return res.status(400).json({ success: false, error: '没有可更新的字段' });
    }
    sets.push('updated_at = CURRENT_TIMESTAMP');
    params.push(webhookId);
    params.push(userId);

    const updated = await query(
      `UPDATE outgoing_webhooks SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND target_user_id = $${params.length} RETURNING *`,
      params
    );
    const detail = await query(
      `SELECT w.*, u.name AS target_user_name, u.email AS target_user_email, p.name AS project_name
       FROM outgoing_webhooks w
       LEFT JOIN users u ON u.id = w.target_user_id
       LEFT JOIN projects p ON p.id = w.project_id
       WHERE w.id = $1`,
      [webhookId]
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: mapOutgoingWebhookRow(detail.rows[0] || updated.rows[0]) });
  } catch (error) {
    console.error('更新个人 Bot Webhook 失败:', error);
    return res.status(500).json({ success: false, error: '更新个人 Bot Webhook 失败' });
  }
});

// DELETE /api/me/bot-webhooks/:webhookId
router.delete('/bot-webhooks/:webhookId', async (req: any, res) => {
  try {
    const userId = String(req.user?.userId || '').trim();
    const webhookId = String(req.params.webhookId || '').trim();
    if (!isUuid(webhookId)) {
      return res.status(400).json({ success: false, error: 'Webhook ID 无效' });
    }
    const existing = await query(
      `SELECT id, target_user_id FROM outgoing_webhooks WHERE id = $1 AND target_type = 'personal_bot'`,
      [webhookId]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Webhook 不存在' });
    }
    if (String(existing.rows[0].target_user_id) !== userId) {
      return res.status(403).json({ success: false, error: '仅个人 Bot 主人可删除该 Webhook' });
    }
    await query('DELETE FROM outgoing_webhooks WHERE id = $1 AND target_user_id = $2', [webhookId, userId]);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: { id: webhookId } });
  } catch (error) {
    console.error('删除个人 Bot Webhook 失败:', error);
    return res.status(500).json({ success: false, error: '删除个人 Bot Webhook 失败' });
  }
});

// POST /api/me/bot-webhooks/:webhookId/test
router.post('/bot-webhooks/:webhookId/test', async (req: any, res) => {
  try {
    const userId = String(req.user?.userId || '').trim();
    const webhookId = String(req.params.webhookId || '').trim();
    if (!isUuid(webhookId)) {
      return res.status(400).json({ success: false, error: 'Webhook ID 无效' });
    }
    const existing = await query(
      `SELECT * FROM outgoing_webhooks WHERE id = $1 AND target_type = 'personal_bot'`,
      [webhookId]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Webhook 不存在' });
    }
    if (String(existing.rows[0].target_user_id) !== userId) {
      return res.status(403).json({ success: false, error: '仅个人 Bot 主人可测试该 Webhook' });
    }
    const result = await sendTestOutgoingWebhook(existing.rows[0], userId);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: result });
  } catch (error) {
    console.error('测试个人 Bot Webhook 推送失败:', error);
    return res.status(500).json({ success: false, error: '测试推送失败' });
  }
});


// GET /api/me/mcp-events — 当前用户的 ChatGPT Dot / MCP Events 接入信息与订阅列表
router.get('/mcp-events', async (req: any, res) => {
  try {
    const userId = String(req.user?.userId || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: '未认证' });
    const baseUrl = await resolvePublicBaseUrl(req);
    const isHttps = baseUrl.startsWith('https://');
    const subsRes = await query(
      `SELECT s.subscription_id, s.project_id, s.bot_id, s.channel_id, s.event_name,
              s.callback_url, s.refresh_before, s.expires_at, s.enabled,
              s.last_status, s.last_error, s.last_delivered_at, s.created_at,
              p.name AS project_name, b.display_name AS bot_display_name, b.handle AS bot_handle
       FROM mcp_event_subscriptions s
       LEFT JOIN projects p ON p.id = s.project_id
       LEFT JOIN project_agent_seats b ON b.id = s.bot_id
       WHERE s.principal_id = $1
       ORDER BY s.updated_at DESC
       LIMIT 100`,
      [userId]
    ).catch(() => ({ rows: [] }));

    return res.json({
      success: true,
      data: {
        mcpUrl: isHttps ? `${baseUrl}/mcp` : null,
        isHttps,
        subscriptions: (subsRes.rows || []).map((r: any) => {
          let callbackHost = '';
          try {
            callbackHost = new URL(String(r.callback_url)).host;
          } catch {
            callbackHost = String(r.callback_url || '');
          }
          return {
            subscriptionId: String(r.subscription_id),
            projectId: String(r.project_id),
            projectName: r.project_name ? String(r.project_name) : null,
            botId: String(r.bot_id),
            botHandle: r.bot_handle ? String(r.bot_handle) : null,
            botDisplayName: r.bot_display_name ? String(r.bot_display_name) : null,
            channelId: r.channel_id ? String(r.channel_id) : null,
            eventName: String(r.event_name),
            callbackHost,
            enabled: Boolean(r.enabled),
            refreshBefore: r.refresh_before ? new Date(r.refresh_before).toISOString() : null,
            expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
            lastStatus: r.last_status !== null && r.last_status !== undefined ? Number(r.last_status) : null,
            lastError: r.last_error ? String(r.last_error) : null,
            lastDeliveredAt: r.last_delivered_at ? new Date(r.last_delivered_at).toISOString() : null,
            createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
          };
        })
      }
    });
  } catch (err) {
    console.error('获取个人 MCP Events 失败:', err);
    return res.status(500).json({ success: false, error: '获取个人 MCP Events 失败' });
  }
});

// POST /api/me/mcp-events/subscriptions/:subscriptionId/revoke — 用户撤销自己的订阅
router.post('/mcp-events/subscriptions/:subscriptionId/revoke', async (req: any, res) => {
  try {
    const userId = String(req.user?.userId || '').trim();
    if (!userId) return res.status(401).json({ success: false, error: '未认证' });
    const subscriptionId = String(req.params.subscriptionId || '').trim();
    if (!subscriptionId) return res.status(400).json({ success: false, error: '订阅 ID 不能为空' });
    const revoked = await revokeMcpEventSubscription(subscriptionId, {
      ownerUserId: userId,
      reason: 'revoked_by_user'
    });
    if (!revoked) return res.status(404).json({ success: false, error: '未找到对应订阅或无权操作' });
    return res.json({ success: true, data: { subscriptionId, revoked: true } });
  } catch (err) {
    console.error('撤销个人 MCP Events 订阅失败:', err);
    return res.status(500).json({ success: false, error: '撤销订阅失败' });
  }
});

export default router;
