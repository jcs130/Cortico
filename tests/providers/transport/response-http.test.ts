/**
 * generate 的重试策略:429 按 Retry-After 决定下一次等待,408 与网络错误同入重试集,
 * 其余 4xx 与流内 error 事件不重试;失败时报告请求体的字节数。Fixture 借道共享传输。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { OpenAIHttpClient } from '../../../src/providers/transport/chat.ts';
import type { NativeChatMessage } from '../../../src/providers/transport/native-types.ts';
import type { Logger, ModelSpec, ToolSchema } from '../../../src/core/types.ts';
import { nullLogger } from '../../../src/core/util.ts';
import { GenerationError } from '../../../src/core/generation.ts';
import { ResponsesProvider } from '../../../src/providers/openai-responses-compat/native.ts';
import { createResponse } from '../../../src/protocol/open-responses/index.ts';
import { readGeneratedToolArgumentsFailure } from '../../../src/providers/transport/errors.ts';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

class Fixture extends OpenAIHttpClient {
  constructor(log: Logger = nullLogger()) { super('https://fixture.test', log); }
  protected buildBody(spec: ModelSpec, messages: NativeChatMessage[], tools?: ToolSchema[]): Record<string, unknown> {
    return { model: spec.model, messages };
  }
  protected headers(): Record<string, string> { return { 'Content-Type': 'application/json' }; }
}
const ok = () => new Response(JSON.stringify({ id: 'r1', model: 'test', choices: [{ index: 0, message: { content: 'ready' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));

describe('generated argument failure evidence', () => {
  const metadata = { tool_name: 'touch', instance_path: ['value'], keyword: 'maximum' };
  it.each([ { origin: 'generated_output' }, { kind: 'arguments_schema' } ])(
    'accepts one structured discriminator with diagnostic fields (%j)', discriminator => {
      expect(readGeneratedToolArgumentsFailure(JSON.stringify({ error: { ...metadata, ...discriminator } })))
        .toEqual({ toolName: 'touch', instancePath: ['value'], keyword: 'maximum' });
    });

  it.each([
    { ...metadata, origin: 'request_validation', kind: 'arguments_schema' },
    { ...metadata, origin: 'generated_output', kind: 'provider_timeout' },
    { origin: 'generated_output', body: 'upstream only' },
    { origin: 'generated_output', tool_name: 'unsafe\nname', instance_path: ['bad\npath'], keyword: 'inject' },
    { ...metadata },
  ])('leaves other failures on their normal path (%j)', error => {
    expect(readGeneratedToolArgumentsFailure(JSON.stringify({ error }))).toBeUndefined();
  });
});

it('retains a failed streamed tool diagnostic for the caller after one wire attempt', async () => {
  const message = 'Tool diagnostics ' + JSON.stringify({origin:'generated_output',kind:'arguments_schema',tool_name:'act',instance_path:['requiresBody']});
  const response = {id:'r-bad',object:'response',model:'test',status:'failed',output:[],error:{code:'server_error',message}};
  const events = [{type:'response.created',sequence_number:0,response:{...response,status:'in_progress',error:null}},
    {type:'response.failed',sequence_number:1,response}];
  const fetcher = vi.fn(async () => new Response(events.map(event=>'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n'));
  vi.stubGlobal('fetch', fetcher);
  const provider = new ResponsesProvider({baseUrl:'https://fixture.test/v1',apiKey:'fixture'});
  const error = await provider.respond({model:'test',input:'test'}, {onEvent:()=>{},toolGenerationRecovery:true}).catch(e=>e);
  expect(error).toBeInstanceOf(GenerationError);
  expect(error.toolArgumentFailure).toEqual({ toolName: 'act', instancePath: ['requiresBody'] });
  expect(error.body).toBe('');
  expect(error.attempts).toHaveLength(1);
  expect(error.attempts[0].timing).toMatchObject({
    preparationMs: expect.any(Number), headersMs: expect.any(Number), firstContentMs: null,
    tailMs: null, upstreamQueueMs: null, upstreamPrefillMs: null,
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

describe('request body', () => {
  it('a lone surrogate in the context goes out as U+FFFD; whole pairs are kept', async () => {
    let sent = '';
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => { sent = String(init.body); return ok(); });
    await new Fixture().respond({ model: 'test', input: [{ type: 'message', role: 'user', content: 'cut \ud83c here 🎤' }] });
    expect(JSON.parse(sent).messages[0].content).toBe('cut � here 🎤');
    expect(sent).not.toMatch(/\\ud83c/i);
  });
});

describe('retry policy', () => {
  it('waits out the Retry-After interval before retrying a 429', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetcher);
    const promise = new Fixture().respond({ model: 'test', input: 'hi' });
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toMatchObject({ response: { status: 'completed' } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('retries a 408 request timeout', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('timeout', { status: 408 }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetcher);
    const promise = new Fixture().respond({ model: 'test', input: 'hi' });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(promise).resolves.toMatchObject({ response: { status: 'completed' } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('waits out a long Retry-After; the caller signal is the only bound', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': '3600' } }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetcher);
    const promise = new Fixture().respond({ model: 'test', input: 'hi' });
    await vi.advanceTimersByTimeAsync(3_599_999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toMatchObject({ response: { status: 'completed' } });
  });

  it('with maxRetryAfterMs, a longer Retry-After is waited for the cap and a shorter one as sent', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('quota used up', { status: 429, headers: { 'retry-after': '3600' } }))
      .mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetcher);
    const logged: Array<Record<string, unknown>> = [];
    const log = { ...nullLogger(), warn: (_msg: string, meta?: Record<string, unknown>) => logged.push(meta ?? {}) };
    const maxRetryAfterMs = 60_000;
    const promise = new Fixture(log).respond({ model: 'test', input: 'hi' }, { maxRetryAfterMs });
    await vi.advanceTimersByTimeAsync(maxRetryAfterMs - 1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toMatchObject({ response: { status: 'completed' } });
    expect(logged[0]).toMatchObject({ retryAfterMs: 3_600_000, maxRetryAfterMs });
    expect(logged[1]).toMatchObject({ retryAfterMs: 2000 });
    expect(logged[1]).not.toHaveProperty('maxRetryAfterMs');
  });

  it('aborting retryWaitSignal during the wait fails the generation with the 429: one request', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('quota used up', { status: 429, headers: { 'retry-after': '3600' } }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetcher);
    const wait = new AbortController();
    const failed = expect(new Fixture().respond({ model: 'test', input: 'hi' }, { retryWaitSignal: wait.signal }))
      .rejects.toMatchObject({ name: 'GenerationError', status: 429, body: 'quota used up' });
    await vi.advanceTimersByTimeAsync(1000);
    wait.abort();
    await failed;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('aborting retryWaitSignal leaves a request already sent to complete', async () => {
    let answer!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { answer = resolve; }));
    vi.stubGlobal('fetch', fetcher);
    const wait = new AbortController();
    const promise = new Fixture().respond({ model: 'test', input: 'hi' }, { retryWaitSignal: wait.signal });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    wait.abort();
    answer(ok());
    await expect(promise).resolves.toMatchObject({ response: { status: 'completed' } });
  });
});

describe('wait before the next attempt', () => {
  it('the retry log carries it as retryAfterMs when the upstream sent Retry-After, else as backoffMs', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': '3600' } }))
      .mockResolvedValueOnce(new Response('upstream down', { status: 503 }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetcher);
    const logged: Array<Record<string, unknown>> = [];
    const log = { ...nullLogger(), warn: (_msg: string, meta?: Record<string, unknown>) => logged.push(meta ?? {}) };
    const promise = new Fixture(log).respond({ model: 'test', input: 'hi' });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(logged[0]).toMatchObject({ retryAfterMs: 3_600_000 });
    expect(logged[0]).not.toHaveProperty('backoffMs');
    expect(logged[1]).toMatchObject({ backoffMs: expect.any(Number) });
    expect(logged[1]).not.toHaveProperty('retryAfterMs');
    // The logged backoff is the wait that follows.
    await vi.advanceTimersByTimeAsync(Number(logged[1].backoffMs) - 1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toMatchObject({ response: { status: 'completed' } });
  });
});

describe('network failure detail', () => {
  it('the retry log and the final error carry the cause code and message', async () => {
    vi.useFakeTimers();
    const text = 'fetch failed (UNABLE_TO_GET_ISSUER_CERT_LOCALLY: unable to get local issuer certificate)';
    const cause = Object.assign(new Error('unable to get local issuer certificate'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' });
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed', { cause }); });
    const retries: unknown[] = [];
    const log = { ...nullLogger(), warn: (_msg: string, meta?: Record<string, unknown>) => retries.push(meta?.err) };
    const promise = new Fixture(log).respond({ model: 'test', input: 'hi' });
    const settled = expect(promise).rejects.toThrow(text);
    await vi.advanceTimersByTimeAsync(15_000);
    await settled;
    expect(retries.length).toBeGreaterThan(0);
    expect(new Set(retries)).toEqual(new Set([text]));
  });
});

describe('request size on a failure', () => {
  it('the retry log and the final error carry the bytes of the body sent, counted as UTF-8', async () => {
    vi.useFakeTimers();
    let sent = '';
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => { sent = String(init.body); return new Response('upstream down', { status: 503 }); });
    const logged: unknown[] = [];
    const log = { ...nullLogger(), warn: (_msg: string, meta?: Record<string, unknown>) => logged.push(meta?.requestBytes) };
    const settled = new Fixture(log).respond({ model: 'test', input: [{ type: 'message', role: 'user', content: '你好' }] }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_000);
    const error = await settled;
    const bytes = Buffer.byteLength(sent);
    expect(bytes).toBeGreaterThan(sent.length);
    expect(error).toMatchObject({ status: 503, requestBytes: bytes });
    expect(new Set(logged)).toEqual(new Set([bytes]));
  });
});

describe('upstream rejection of a streaming request', () => {
  const said = 'Input text data may contain inappropriate content.';
  /** A server that answers every request with `answer`; resolves with its port. */
  const serve = (answer: (res: import('node:http').ServerResponse) => void) => {
    let requests = 0;
    const server: Server = createServer((_req, res) => { requests++; answer(res); });
    const port = new Promise<number>((done) => server.listen(0, '127.0.0.1', () => done((server.address() as { port: number }).port)));
    return { port, requests: () => requests, close: () => server.close() };
  };
  const stream = async (port: number) => new ResponsesProvider({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'key' })
    .respond({ model: 'test', input: 'hi' }, { onEvent: () => {} }).catch((error: unknown) => error);

  it.each(['response.failed', 'HTTP 500'] as const)('does not resubmit generated argument validation reported in %s', async mode => {
    const message = "The model generated arguments that do not match the tool's JSON Schema. Tool diagnostics " + JSON.stringify({
      origin: 'generated_output', kind: 'arguments_schema', tool_name: 'change_state',
      instance_path: ['steps', 0, 'radius'], keyword: 'maximum', argument_value: 'private payload',
    });
    const error = { code: 'server_error' as const, message };
    const response = createResponse('resp_schema', { model: 'test', input: 'hi' });
    const started = { type: 'response.created', sequence_number: 0, response };
    const failed = { type: 'response.failed', sequence_number: 1, response: { ...response, status: 'failed', error } };
    const server = serve(res => {
      if (mode === 'HTTP 500') {
        res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
          'data: ' + JSON.stringify(started) + '\n\n' + 'data: ' + JSON.stringify(failed) + '\n\n');
      }
    });
    try {
      const failure = await stream(await server.port);
      expect(failure).toMatchObject({ body: '', toolArgumentFailure: {
        toolName: 'change_state', instancePath: ['steps', 0, 'radius'], keyword: 'maximum',
      }, attempts: expect.arrayContaining([expect.objectContaining({ outcome: 'failed' })]) });
      expect(failure).toBeInstanceOf(GenerationError);
      expect((failure as GenerationError).cause).toBeUndefined();
      expect(JSON.stringify(failure)).not.toContain('private payload');
      expect(server.requests()).toBe(1);
    } finally { server.close(); }
  });

  it('drops diagnostic fields that cannot safely be passed to the model', async () => {
    const error = {
      origin: 'generated_output', kind: 'arguments_schema', tool_name: 'safe_tool',
      instance_path: ['line\nINJECT'], keyword: 'IGNORE_VALIDATION',
    };
    const server = serve(res => res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error })));
    try {
      const failure = await stream(await server.port);
      expect((failure as GenerationError).toolArgumentFailure).toEqual({ toolName: 'safe_tool' });
      expect(JSON.stringify(failure)).not.toMatch(/INJECT|IGNORE_VALIDATION/u);
      expect(server.requests()).toBe(1);
    } finally { server.close(); }
  });

  it('a 400 with a JSON body fails after one request, with the status and the upstream message', async () => {
    const body = JSON.stringify({ error: { type: 'invalid_request_error', message: said } });
    const server = serve((res) => res.writeHead(400, { 'content-type': 'application/json' }).end(body));
    try {
      const failure = await stream(await server.port);
      expect(failure).toBeInstanceOf(GenerationError);
      expect(failure).toMatchObject({ status: 400, body, message: `LLM API 400: ${said}` });
      expect(server.requests()).toBe(1);
    } finally { server.close(); }
  });

  it('an error event as the first event of a 200 stream fails after one request, with the upstream message', async () => {
    const event = { type: 'error', sequence_number: 0, error: { type: 'invalid_request_error', code: null, message: said, param: null } };
    const server = serve((res) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: error
data: ${JSON.stringify(event)}

`));
    try {
      const failure = await stream(await server.port);
      expect(failure).toBeInstanceOf(GenerationError);
      expect(failure).toMatchObject({ status: 0, body: JSON.stringify(event) });
      expect((failure as Error).message).toContain(said);
      expect(server.requests()).toBe(1);
    } finally { server.close(); }
  });
});
