import type { PreviewPayload } from './previewWindow';

export type PreviewWindowIssue = {
  kind: 'missing-payload' | 'missing-connection' | 'missing-token' | 'missing-document';
  title: string;
  message: string;
  canRetry: boolean;
};

export function resolvePreviewWindowIssue(input: {
  payload: PreviewPayload | null;
  hydrated: boolean;
  hasConnection: boolean;
  hasToken: boolean;
  tokenMissing: boolean;
}): PreviewWindowIssue | null {
  const { payload, hydrated, hasConnection, hasToken, tokenMissing } = input;
  if (!payload) {
    return {
      kind: 'missing-payload',
      title: '预览内容已失效',
      message: '未找到对应的预览目标，请在主窗口重新打开该文档。',
      canRetry: false
    };
  }
  if (payload.documentId) {
    if (!payload.connectionId) {
      return {
        kind: 'missing-connection',
        title: '缺少团队连接信息',
        message: '预览参数缺少团队连接标识，请在主窗口重新打开该文档。',
        canRetry: false
      };
    }
    if (hydrated && !hasConnection) {
      return {
        kind: 'missing-connection',
        title: '找不到对应的团队连接',
        message: '该团队可能已退出或被移除，请重新登录后再打开预览。',
        canRetry: false
      };
    }
    if (hydrated && hasConnection && tokenMissing && !hasToken) {
      return {
        kind: 'missing-token',
        title: '未能读取登录令牌',
        message: '新窗口未能从系统密钥链读取登录令牌，请在主窗口确认已登录后点击重试。',
        canRetry: true
      };
    }
    return null;
  }
  if (typeof payload.text !== 'string') {
    return {
      kind: 'missing-document',
      title: '缺少预览内容',
      message: '当前预览缺少文档标识与正文内容，请在主窗口重新打开该文档。',
      canRetry: false
    };
  }
  return null;
}
