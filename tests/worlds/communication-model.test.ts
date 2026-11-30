import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCommunicationModel } from '../../src/worlds/communication-model.ts';

const env = {
  CORTICO_COMMUNICATION_URL: 'http://192.168.3.163:4000/v1',
  CORTICO_COMMUNICATION_KEY_ENV: 'SYNTHETIC_KEY',
  SYNTHETIC_KEY: 'synthetic-key',
  CORTICO_MINECRAFT_COMMUNICATION_MODEL: 'tokenplan/qwen3.8-flash',
  CORTICO_MINECRAFT_COMMUNICATION_REASONING: 'low',
  CORTICO_BILIBILI_COMMUNICATION_MODEL: 'another-fixture',
  CORTICO_BILIBILI_COMMUNICATION_REASONING: 'medium',
};

const done = () => Response.json({
  status: 'completed',
  usage: { input_tokens: 97, output_tokens: 82, output_tokens_details: { reasoning_tokens: 50 } },
  output: [
    { type: 'reasoning', summary: [{type: 'summary_text', text: 'internal fixture text'}] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"reply":"收到"}' }] },
  ],
});
afterEach(() => vi.unstubAllGlobals());

describe('communication model routing', () => {
  it('selects cloud aliases and thinking independently with narrow stateless Responses inputs', async () => {
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) => done());
    vi.stubGlobal('fetch', fetcher);
    const input = { instruction: 'Return a JSON object', payload: 'one synthetic channel batch' };
    const result = await loadCommunicationModel('game', env)!.draft(input);
    await loadCommunicationModel('bilibili', env)!.draft(input);
    expect(result).toMatchObject({ text: '{"reply":"收到"}', usage: { reasoningTokens: 50 } });
    expect(fetcher.mock.calls.map(([url, request]) => ({ url, body: JSON.parse(String(request.body)) })))
      .toMatchObject([
        {url: 'http://192.168.3.163:4000/v1/responses', body: { model: env.CORTICO_MINECRAFT_COMMUNICATION_MODEL, reasoning: { effort: 'low' },
          store: false, text: { format: { type: 'json_object' } }, input: [
            { role: 'system', content: input.instruction },
            { role: 'user', content: [{ type: 'input_text', text: input.payload }] },
          ] } },
        {body: { model: env.CORTICO_BILIBILI_COMMUNICATION_MODEL, reasoning: { effort: 'medium' } }},
      ]);
    const sent = JSON.parse(String(fetcher.mock.calls[0][1].body));
    expect(sent).not.toHaveProperty('previous_response_id');
    expect(sent).not.toHaveProperty('tools');
    expect(result.text).not.toContain('internal fixture text');
  });

  it('requires opt-in and accepts only the configured gateway and bounded input', async () => {
    expect(loadCommunicationModel('game', {})).toBeNull();
    expect(() => loadCommunicationModel('game', { ...env, CORTICO_COMMUNICATION_URL: 'https://example.com/v1' })).toThrow();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const model = loadCommunicationModel('game', env)!;
    await expect(model.draft({ instruction: 'JSON', payload: 'x'.repeat(5001) })).rejects.toThrow(/预算/);
    await expect(model.draft({ instruction: 'JSON', payload: '{}' }, AbortSignal.abort())).rejects.toHaveProperty('name', 'AbortError');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
