import type { GeneratedToolArgumentsFailure } from '../../core/generated-tool-arguments.ts';

export class LLMError extends Error {
  status: number;
  body: string;
  constructor(message: string, status: number, body: string) {
    super(message);
    this.name = 'LLMError';
    this.status = status;
    this.body = body;
  }
}

const diagnosticLimit = 16_384;
const diagnosticPrefixes = [
  "The model generated arguments that do not match the tool's JSON Schema. Tool diagnostics ",
  'Tool diagnostics ',
];
const keywords = new Set([
  'type', 'required', 'additionalProperties', 'unevaluatedProperties',
  'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties',
  'enum', 'const', 'pattern', 'format', 'multipleOf', 'oneOf', 'anyOf', 'allOf', 'not',
  'dependentRequired', 'contains', 'minContains', 'maxContains', 'propertyNames',
]);

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parse(value: string): Record<string, unknown> | undefined {
  if (value.length > diagnosticLimit) return undefined;
  try { return object(JSON.parse(value)); } catch { return undefined; }
}

/** Read structured failure data or the machine-readable suffix carried by a standard error message. */
export function readGeneratedToolArgumentsFailure(body: string): GeneratedToolArgumentsFailure | undefined {
  const envelope = parse(body);
  if (!envelope) return undefined;
  const issue = object(envelope.error) ?? envelope;
  const message = issue.code === 'server_error' && typeof issue.message === 'string' ? issue.message : '';
  const prefix = diagnosticPrefixes.find(candidate => message.startsWith(candidate));
  const data = prefix ? parse(message.slice(prefix.length)) : issue;
  if (!data || (data.origin !== undefined && data.origin !== 'generated_output')
    || (data.kind !== undefined && data.kind !== 'arguments_schema')) return undefined;
  const name = data.tool_name;
  const path = data.instance_path;
  const keyword = data.keyword;
  const validName = typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(name);
  const validKeyword = typeof keyword === 'string' && keywords.has(keyword);
  const validPath = Array.isArray(path) && path.length <= 8 && path.every(part =>
    typeof part === 'string' ? /^[a-zA-Z0-9_.-]{1,24}$/u.test(part)
      : typeof part === 'number' && Number.isSafeInteger(part) && part >= 0 && part <= 99_999);
  if (data.kind !== 'arguments_schema' && (data.origin !== 'generated_output'
    || (!validName || (!validPath && !validKeyword)))) return undefined;
  return {
    ...(validName ? { toolName: name } : {}),
    ...(validPath ? { instancePath: path as (string | number)[] } : {}),
    ...(validKeyword ? { keyword } : {}),
  };
}

/** An `error` event in a stream: the upstream's own failure report, which the transport does not retry. */
export class StreamErrorEvent extends LLMError {
  constructor(body: string) {
    super(`Stream error event: ${upstreamText(body)}`, 0, body);
    this.name = 'StreamErrorEvent';
  }
}

/** The upstream's error text: `error.message` or `message` of a JSON body, else the body, on one line. */
export function upstreamText(body: string): string {
  let text = body;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown };
    const message = parsed.error?.message ?? parsed.message;
    if (typeof message === 'string') text = message;
  } catch { /* not JSON: the body as it came */ }
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Whether an upstream rejection says the input is too large for the model. A 413 always is: the
 * request body exceeds the service's size limit, whatever the body says. Status 0 (an in-stream
 * failure event) and 400 count when the body matches: the OpenAI `context_length_exceeded` code,
 * DeepSeek's "maximum context length" message and llama-server's "exceeds the available context size".
 */
export function isContextOverflow(error: { status: number; body: string }): boolean {
  if (error.status === 413) return true;
  if (error.status !== 0 && error.status !== 400) return false;
  return /context_length_exceeded|context length|context size|context window|maximum context|prompt is too long|input is too long|too many tokens/i.test(error.body);
}

/** 上游请求 id 拼进错误消息的固定形状(没有就什么都不拼)。 */
export function reqIdSuffix(requestId: string | null | undefined): string {
  return requestId ? ` [req=${requestId}]` : '';
}

export function abortError(signal: AbortSignal): LLMError {
  const reason = signal.reason;
  const detail = reason instanceof Error ? reason.message : String(reason ?? '调用方取消');
  return new LLMError(`LLM请求已取消: ${detail}`, 0, '');
}

export function retryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** `Retry-After` 头换算成毫秒:数字按秒,HTTP 日期按距今;缺失或不成形返回 null,过期为 0。 */
export function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}
