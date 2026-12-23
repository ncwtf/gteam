import type { EffectiveAiConfig } from './settings';

export type AiClientErrorCode =
  | 'AI_TIMEOUT'
  | 'AI_NETWORK_ERROR'
  | 'AI_UPSTREAM_ERROR'
  | 'AI_INVALID_RESPONSE';

export class AiClientError extends Error {
  code: AiClientErrorCode;
  constructor(message: string, code: AiClientErrorCode) {
    super(message);
    this.name = 'AiClientError';
    this.code = code;
  }
}

export interface AiUpstreamResponse {
  status: number;
  text: string;
  json: any;
}

export function buildAiChatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
}

/**
 * 调用已配置的 OpenAI 兼容 /chat/completions 接口。
 * 错误信息统一脱敏，不包含 apiKey、请求体或上游返回正文。
 */
export async function callAiChatCompletions(
  config: EffectiveAiConfig,
  payload: unknown,
  timeoutMs: number
): Promise<AiUpstreamResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let response: Response;
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    };
    if (config.apiKey) {
      headers.Authorization = `Bearer ${config.apiKey}`;
    }
    response = await fetch(buildAiChatCompletionsUrl(config.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (controller.signal.aborted || name === 'AbortError' || name === 'TimeoutError') {
      throw new AiClientError('AI 服务请求超时，请检查网络或稍后重试', 'AI_TIMEOUT');
    }
    throw new AiClientError('无法连接 AI 服务，请检查 Base URL 与网络连通性', 'AI_NETWORK_ERROR');
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    // 不读取/透传上游正文，避免把可能的敏感信息返回给客户端。
    await response.text().catch(() => '');
    throw new AiClientError(`AI 服务返回错误（状态码 ${response.status}）`, 'AI_UPSTREAM_ERROR');
  }

  const text = await response.text().catch(() => '');
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, text, json };
}
