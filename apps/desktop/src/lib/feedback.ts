import axios from 'axios';
import type { TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';

export const FEEDBACK_LABEL = 'user-feedback';

export type FeedbackSubmitResult = {
  issueNumber: number;
  issueUrl: string;
};

export function feedbackErrorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const server = getApiErrorMessage(err, '');
    if (status === 503) return server || '意见反馈暂不可用';
    if (status === 400) return server || '请检查标题和内容';
    if (status === 502) return server || '提交反馈失败，请稍后再试';
    if (server) return server;
  }
  return getApiErrorMessage(err, '提交反馈失败');
}

/** 提交意见反馈。服务端在私有仓库开 Issue；客户端不持有 GitHub 令牌。 */
export async function submitFeedback(
  connection: TeamConnection,
  input: { title: string; body: string }
): Promise<FeedbackSubmitResult> {
  const title = input.title.trim();
  const body = input.body.trim();
  if (!title) throw new Error('请填写标题');
  if (!body) throw new Error('请填写建议内容');
  const base = connection.serverUrl.replace(/\/$/, '');
  try {
    const response = await axios.post(
      `${base}/api/feedback`,
      { title, body },
      { headers: { Authorization: `Bearer ${connection.token}` } }
    );
    if (response.data?.success === false) {
      throw new Error(response.data.error || '提交反馈失败');
    }
    const data = response.data?.data;
    if (!data?.issueUrl) throw new Error('提交成功但未返回 Issue 链接');
    return {
      issueNumber: Number(data.issueNumber) || 0,
      issueUrl: String(data.issueUrl)
    };
  } catch (err) {
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(feedbackErrorMessage(err));
  }
}
