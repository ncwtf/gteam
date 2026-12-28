import { Router } from 'express';
import { query } from '../db';
import { field } from '../http';
import { authenticateToken } from './auth';

const router = Router();

export const FEEDBACK_LABEL = 'user-feedback';
const TITLE_MAX = 120;
const BODY_MAX = 8000;
const GITHUB_API = 'https://api.github.com';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function feedbackGithubToken(): string {
  return (process.env.GTEAM_FEEDBACK_GITHUB_TOKEN || '').trim();
}

export function feedbackRepo(): string | null {
  const raw = (process.env.GTEAM_FEEDBACK_REPO || '').trim();
  if (!REPO_RE.test(raw)) return null;
  return raw;
}

export function isPublicGithubRepo(json: any): boolean {
  if (!json || typeof json !== 'object') return true;
  if (json.private === true) return false;
  const visibility = typeof json.visibility === 'string' ? json.visibility.toLowerCase() : '';
  return visibility !== 'private' && visibility !== 'internal';
}

function asTrimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function githubRequest(
  token: string,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; json: any; text: string }> {
  const response = await fetch(`${GITHUB_API}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gteam-feedback',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  const text = await response.text();
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text };
}

export async function ensureFeedbackLabel(token: string, repo: string): Promise<void> {
  const created = await githubRequest(token, 'POST', `/repos/${repo}/labels`, {
    name: FEEDBACK_LABEL,
    color: '0E8A16',
    description: 'GTeam 客户端意见反馈'
  });
  if (created.status === 201 || created.status === 200) return;
  if (created.status === 422) return;
  throw new Error(`创建标签失败: ${created.status}`);
}

export function buildIssueBody(input: {
  body: string;
  name?: string;
  email?: string;
  userId: string;
}): string {
  const who = [input.name, input.email].filter(Boolean).join(' · ') || '未知用户';
  return [
    input.body,
    '',
    '---',
    '此 issue 由 GTeam 客户端意见反馈自动创建。',
    '',
    `- 提交人：${who}`,
    `- 用户 ID：${input.userId}`
  ].join('\n');
}

router.post('/', authenticateToken, async (req, res) => {
  const title = asTrimmed(field(req.body, 'title'));
  const body = asTrimmed(field(req.body, 'body', 'content'));

  if (!title) {
    return res.status(400).json({ success: false, error: '请填写标题' });
  }
  if (title.length > TITLE_MAX) {
    return res.status(400).json({ success: false, error: `标题不能超过 ${TITLE_MAX} 个字` });
  }
  if (!body) {
    return res.status(400).json({ success: false, error: '请填写建议内容' });
  }
  if (body.length > BODY_MAX) {
    return res.status(400).json({ success: false, error: `建议内容不能超过 ${BODY_MAX} 个字` });
  }

  const token = feedbackGithubToken();
  const repo = feedbackRepo();
  if (!token || !repo) {
    return res.status(503).json({ success: false, error: '意见反馈暂不可用' });
  }

  const userId = String((req as any).user?.userId || '');
  const jwtEmail = asTrimmed((req as any).user?.email);
  let name: string | undefined;
  let email = jwtEmail || undefined;

  if (userId) {
    try {
      const result = await query('SELECT email, name FROM users WHERE id = $1', [userId]);
      const row = result.rows[0] as { email?: string; name?: string } | undefined;
      if (row) {
        name = asTrimmed(row.name) || undefined;
        email = asTrimmed(row.email) || email;
      }
    } catch (error) {
      console.error('查询反馈用户失败:', error);
    }
  }

  try {
    const repoInfo = await githubRequest(token, 'GET', `/repos/${repo}`);
    if (repoInfo.status !== 200 || isPublicGithubRepo(repoInfo.json)) {
      console.error('反馈仓库不可用或不是私有仓库:', repoInfo.status);
      return res.status(503).json({ success: false, error: '意见反馈暂不可用' });
    }
    await ensureFeedbackLabel(token, repo);
    const created = await githubRequest(token, 'POST', `/repos/${repo}/issues`, {
      title,
      body: buildIssueBody({ body, name, email, userId }),
      labels: [FEEDBACK_LABEL]
    });
    if (created.status !== 201 || !created.json?.html_url) {
      console.error('创建反馈 issue 失败:', created.status);
      return res.status(502).json({ success: false, error: '提交反馈失败，请稍后再试' });
    }
    return res.json({
      success: true,
      data: {
        issueNumber: created.json.number,
        issueUrl: created.json.html_url
      }
    });
  } catch (error) {
    console.error('提交反馈错误:', error);
    return res.status(502).json({ success: false, error: '提交反馈失败，请稍后再试' });
  }
});

export default router;
