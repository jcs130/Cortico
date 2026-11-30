import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFastReplyStage } from '../../../src/worlds/bilibili/fast-reply.ts';

describe('Bilibili reply presentation', () => {
  afterEach(() => vi.restoreAllMocks());

  const idle = {
    protocol: 'avatar-stage/1',
    audioOwner: 'broadcast-audio',
    audioRevision: 14,
    foreground: null,
    waitingSpeech: null,
  };

  it('only admits an endpoint on a literal loopback address', () => {
    const request = vi.fn<typeof fetch>();
    for (const url of [
      'https://127.0.0.1:18431', 'http://example.com:18431',
      'http://localhost:18431', 'http://127.0.0.1:18431/api',
      'http://user@127.0.0.1:18431', 'http://127.0.0.1:18431/?test',
    ]) {
      expect(createFastReplyStage(url, request)).toBeNull();
    }
    expect(createFastReplyStage('http://127.0.0.1:18431', request)).toBeTypeOf('function');
    expect(createFastReplyStage('http://[::1]:18431', request)).toBeTypeOf('function');
  });

  it('returns the action ID only after the stage acknowledges admission', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(idle))
      .mockImplementationOnce(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const accepted = body.args.ifIdleRevision === idle.audioRevision && body.args.text === '晚上好呀。';
        return Response.json({ protocol: idle.protocol, result: { accepted, id: 'speech-42' } });
      });
    const submit = createFastReplyStage('http://127.0.0.1:18431', request)!;
    await expect(submit('晚上好呀。', 'fast-reply-42', new AbortController().signal))
      .resolves.toEqual({ status: 'submitted', stageActionId: 'speech-42' });
  });

  it('never submits over active audio and does not retry an ambiguous POST', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...idle, foreground: 'playing-song' }))
      .mockResolvedValueOnce(Response.json(idle))
      .mockRejectedValueOnce(new Error('connection lost after submission'));
    const submit = createFastReplyStage('http://127.0.0.1:18431', request)!;
    const signal = new AbortController().signal;
    await expect(submit('晚上好呀。', 'fast-reply-1', signal)).resolves.toEqual({ status: 'fallback' });
    expect(request).toHaveBeenCalledTimes(1);
    await expect(submit('晚上好呀。', 'fast-reply-2', signal)).resolves.toEqual({ status: 'unknown' });
    expect(request).toHaveBeenCalledTimes(3);
  });
});
