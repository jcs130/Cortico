import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadMinecraftAnalysisModel } from '../../../src/worlds/minecraft/analysis-model.ts';

const settings = {
  CORTICO_MINECRAFT_ANALYSIS_URL: 'http://192.168.3.163:4000/v1',
  CORTICO_MINECRAFT_ANALYSIS_MODEL: 'vision-fixture',
};
const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 0);
const completed = (text: string, usage?: unknown) => Response.json({
  status: 'completed', usage,
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
});

afterEach(() => vi.unstubAllGlobals());

describe('isolated Minecraft analysis model', () => {
  it('requires an explicitly configured LAN endpoint, model, and any named credential', () => {
    expect(loadMinecraftAnalysisModel({})).toBeNull();
    for (const url of [
      'https://example.com/v1', 'http://derp@localhost/v1', 'http://127.0.0.1/v1?secret=redacted',
      'file:///v1', 'http://127.0.0.1/other',
    ]) {
      expect(() => loadMinecraftAnalysisModel({ ...settings, CORTICO_MINECRAFT_ANALYSIS_URL: url })).toThrow(/ANALYSIS_URL/);
    }
    expect(() => loadMinecraftAnalysisModel({
      ...settings, CORTICO_MINECRAFT_ANALYSIS_KEY_ENV: 'FIXTURE_MISSING_KEY',
    })).toThrow(/凭据/);
    expect(loadMinecraftAnalysisModel(settings)?.battleModel).toBe('vision-fixture');
  });

  it('sends one PNG and a short brief without conversation, tools, or provider-side state', async () => {
    const request = vi.fn(async (_url: string, _options: RequestInit) => completed('地面台阶较乱', {
      input_tokens: 127, output_tokens: 41, input_tokens_details: { cached_tokens: 4 },
      output_tokens_details: { reasoning_tokens: 3 },
    }));
    vi.stubGlobal('fetch', request);
    const model = loadMinecraftAnalysisModel({
      ...settings, CORTICO_MINECRAFT_ANALYSIS_KEY_ENV: 'FIXTURE_API_KEY', FIXTURE_API_KEY: 'fixture-only',
      CORTICO_MINECRAFT_ANALYSIS_REASONING: 'low',
    })!;
    const result = await model.reviewImage({ png, focus: '通道' });
    const [endpoint, options] = request.mock.calls[0];
    expect(endpoint).toBe('http://192.168.3.163:4000/v1/responses');
    expect(options.redirect).toBe('error');
    expect(options.headers).toMatchObject({ Authorization: 'Bearer fixture-only' });
    const body = JSON.parse(String(options.body));
    expect(body).toMatchObject({
      model: 'vision-fixture', store: false, stream: false, max_output_tokens: 1_200, reasoning: { effort: 'low' },
    });
    expect(body).not.toHaveProperty('previous_response_id');
    expect(body).not.toHaveProperty('tools');
    expect(body.input).toHaveLength(2);
    expect(body.input[1].content).toEqual([
      { type: 'input_text', text: expect.stringContaining('通道') },
      { type: 'input_image', image_url: 'data:image/png;base64,' + Buffer.from(png).toString('base64'), detail: 'auto' },
    ]);
    expect(result).toEqual({
      text: '地面台阶较乱',
      usage: { promptTokens: 127, completionTokens: 41, cacheHitTokens: 4, cacheMissTokens: 123, reasoningTokens: 3 },
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('independently selects a configured battle model and reasoning without adding images', async () => {
    const request = vi.fn(async (_url: string, _options: RequestInit) => completed('保持出口可用'));
    vi.stubGlobal('fetch', request);
    const model = loadMinecraftAnalysisModel({
      ...settings, CORTICO_MINECRAFT_BATTLE_ANALYSIS_MODEL: 'battle-fixture',
      CORTICO_MINECRAFT_ANALYSIS_REASONING: 'none', CORTICO_MINECRAFT_BATTLE_ANALYSIS_REASONING: 'high',
    })!;
    expect(model.battleModel).toBe('battle-fixture');
    await expect(model.reviewBattle({ facts: '听见烈焰声，未直接看见怪物。' })).resolves.toEqual({ text: '保持出口可用' });
    const body = JSON.parse(String(request.mock.calls[0][1].body));
    expect(body.model).toBe('battle-fixture');
    expect(body.max_output_tokens).toBe(1_000);
    expect(body.reasoning).toEqual({ effort: 'high' });
    expect(body.input[1].content).toEqual([{ type: 'input_text', text: expect.stringContaining('未直接看见怪物') }]);
    expect(body).not.toHaveProperty('tools');
  });

  it('rejects out-of-budget inputs before fetching and bounds the retained response', async () => {
    const request = vi.fn(async () => completed('长'.repeat(2_000)));
    vi.stubGlobal('fetch', request);
    const model = loadMinecraftAnalysisModel(settings)!;
    await expect(model.reviewImage({ png: png.slice(1) })).rejects.toThrow(/PNG/);
    await expect(model.reviewBattle({ facts: '长'.repeat(5_001) })).rejects.toThrow(/5000/);
    await expect(model.reviewImage({ png, focus: '长'.repeat(201) })).rejects.toThrow(/200/);
    expect(request).not.toHaveBeenCalled();
    const response = await model.reviewBattle({ facts: '有效事实' });
    expect(response.text).toHaveLength(1_201);
    expect(response.text.endsWith('…')).toBe(true);
  });

  it('propagates aborts and never retries HTTP or incomplete responses', async () => {
    const request = vi.fn(async (_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
    }));
    vi.stubGlobal('fetch', request);
    const model = loadMinecraftAnalysisModel(settings)!;
    const controller = new AbortController();
    const promise = model.reviewImage({ png }, controller.signal);
    controller.abort();
    await expect(promise).rejects.toHaveProperty('name', 'AbortError');
    await expect(model.reviewImage({ png }, controller.signal)).rejects.toHaveProperty('name', 'AbortError');
    expect(request).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce(new Response('fixture diagnostic contains a private token', { status: 503 }));
    await expect(model.reviewImage({ png })).rejects.toThrow(/^Minecraft 专项分析请求失败，HTTP 503$/);
    request.mockResolvedValueOnce(Response.json({
      status: 'incomplete', incomplete_details: { reason: 'private fixture detail' }, output: [],
    }));
    await expect(model.reviewImage({ png })).rejects.toThrow(/^Minecraft 专项分析没有完成$/);
    const outOfTokens = () => Response.json({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens', message: 'private fixture detail' },
      output: [{ type: 'reasoning', status: 'incomplete' }],
    });
    request.mockResolvedValueOnce(outOfTokens());
    await expect(model.reviewImage({ png })).rejects.toThrow(/^Minecraft 专项分析没有完成（已达到输出 token 上限）$/);
    request.mockResolvedValueOnce(outOfTokens());
    await expect(model.reviewBattle({ facts: '实际观察' })).rejects.toThrow(/^Minecraft 专项分析没有完成$/);
    expect(request).toHaveBeenCalledTimes(5);
  });
});
