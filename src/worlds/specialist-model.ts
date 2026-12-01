import type { LLMUsage } from '../core/types.ts';
import { usageCounters } from '../protocol/open-responses/context-helpers.ts';
import { responseMeters } from '../providers/transport/response-meters.ts';

export type SpecialistInput = { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string; detail: 'auto' };

export interface SpecialistResponse {
  text: string;
  usage?: LLMUsage;
}

interface SpecialistRequest {
  model: string;
  effort?: string;
  instruction: string;
  content: SpecialistInput[];
  timeoutMs: number;
  maxOutputTokens: number;
  maxTextChars: number;
  json?: boolean;
  reportIncompleteReason?: boolean;
}

function isLocalNetworkAddress(host: string): boolean {
  if (host === 'localhost' || host === '[::1]') return true;
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function normalizeSpecialistModel(value: string | undefined, name: string): string {
  const model = value?.trim() ?? '';
  if (!/^[a-zA-Z0-9_./:@-]{1,128}$/.test(model)) throw new Error(name + ' 需要有效的模型名');
  return model;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Send a bounded task through the configured gateway. Model aliases can route locally or to the cloud. */
export function createSpecialistGateway(env: NodeJS.ProcessEnv, urlName: string, keyEnvName: string, label: string) {
  const base = env[urlName]?.trim();
  let url: URL;
  try { url = new URL(base ?? ''); } catch {
    throw new Error(urlName + ' 需要有效的本机或局域网 HTTP(S) /v1 地址');
  }
  if (!['http:', 'https:'].includes(url.protocol) || !isLocalNetworkAddress(url.hostname)
    || url.username || url.password || url.search || url.hash || !/^\/v1\/?$/.test(url.pathname)) {
    throw new Error(urlName + ' 需要本机或局域网 HTTP(S) /v1 地址');
  }
  const endpoint = new URL('/v1/responses', url.origin).href;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const keyName = env[keyEnvName]?.trim();
  if (keyName) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyName)) throw new Error(keyEnvName + ' 需要环境变量名');
    const key = env[keyName];
    if (!key?.trim()) throw new Error('缺少 ' + label + '凭据');
    headers.Authorization = 'Bearer ' + key.trim();
  }
  return async (req: SpecialistRequest, signal?: AbortSignal): Promise<SpecialistResponse> => {
    const timeout = AbortSignal.timeout(req.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    requestSignal.throwIfAborted();
    const response = await fetch(endpoint, {
      method: 'POST', headers, redirect: 'error', signal: requestSignal,
      body: JSON.stringify({
        model: req.model, store: false, stream: false, max_output_tokens: req.maxOutputTokens,
        ...(req.effort ? { reasoning: { effort: req.effort } } : {}),
        ...(req.json ? { text: { format: { type: 'json_object' } } } : {}),
        input: [{ role: 'system', content: req.instruction }, { role: 'user', content: req.content }],
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(label + '请求失败，HTTP ' + response.status);
    }
    const data = asRecord(await response.json());
    requestSignal.throwIfAborted();
    if (data.status !== 'completed' || !Array.isArray(data.output)) {
      const reason = req.reportIncompleteReason && data.status === 'incomplete'
        ? asRecord(data.incomplete_details).reason : null;
      const detail = reason === 'max_output_tokens' ? '（已达到输出 token 上限）'
        : reason === 'content_filter' ? '（内容过滤）' : '';
      throw new Error(label + '没有完成' + detail);
    }
    const paragraphs: string[] = [];
    for (const item of data.output.map(asRecord)) {
      if (item.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) continue;
      for (const part of item.content.map(asRecord)) {
        if (part.type === 'output_text' && typeof part.text === 'string') paragraphs.push(part.text);
      }
    }
    const result = paragraphs.join('\n').trim();
    if (!result) throw new Error(label + '没有可用的文字结果');
    if (req.json && result.length > req.maxTextChars) throw new Error(label + '结果超长');
    const meters = responseMeters(asRecord(data.usage));
    return {
      text: result.length <= req.maxTextChars ? result : result.slice(0, req.maxTextChars) + '…',
      ...(meters.input !== null || meters.output !== null ? { usage: usageCounters(meters) } : {}),
    };
  };
}
