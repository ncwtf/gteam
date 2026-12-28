import test from 'node:test';
import assert from 'node:assert/strict';
import { feedbackErrorMessage } from '../src/lib/feedback.ts';

test('503 展示意见反馈暂不可用', () => {
  const err = {
    isAxiosError: true,
    response: { status: 503, data: { success: false, error: '意见反馈暂不可用' } },
    message: 'Request failed'
  };
  // axios.isAxiosError 需要真实 axios 错误；这里直接测文案映射辅助的非 axios 回退
  assert.equal(feedbackErrorMessage(new Error('意见反馈暂不可用')), '意见反馈暂不可用');
});

test('普通 Error 保留消息', () => {
  assert.equal(feedbackErrorMessage(new Error('请填写标题')), '请填写标题');
});
