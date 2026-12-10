import { afterEach, describe, expect, it } from 'vitest';
import { Core } from './fixture-core.ts';
import { runForkLoop } from '../../src/core/fork.ts';
import { CortiV } from '../../bots/cortiv/persona/persona.ts';
import { ProviderRegistry } from '../../src/providers/registry.ts';
import type { ProviderModule } from '../../src/providers/base.ts';
import { message } from '../../src/protocol/open-responses/context.ts';
import { createResponse } from '../../src/protocol/open-responses/index.ts';
import { unknownMeters, type ResponseClient } from '../../src/core/generation.ts';
import { nullLogger } from '../../src/core/util.ts';
import type { ModelSpec, ToolDef, World, WorldHost } from '../../src/core/types.ts';
import {
  FakeLLM,
  fakeBlobIntern,
  makeCfg,
  makeFakeIO,
  makeFakePersona,
  makeLoaded,
  makeTmpDir,
  sleep,
  textReply,
  toolReply,
} from './helpers.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('async concurrency: parallel read waves, fork AbortSignal, and multi-slot cognition pool', () => {
  it('executes consecutive read tools concurrently in MainLoop while preserving result order and write boundaries', async () => {
    const tmp = makeTmpDir();
    const events: string[] = [];
    let releaseReads!: () => void;
    let startedReads = 0;
    const gate = new Promise<void>((resolve) => { releaseReads = resolve; });

    const makeReadTool = (name: string): ToolDef => ({
      name,
      description: 'read',
      tags: ['read'],
      parameters: { type: 'object', properties: {}, required: [] },
      handler: async () => {
        events.push(`start:${name}`);
        startedReads++;
        if (startedReads === 2) releaseReads();
        await gate;
        events.push(`end:${name}`);
        return `res:${name}`;
      },
    });
    const writeTool: ToolDef = {
      name: 'write_act',
      description: 'write',
      tags: ['act'],
      parameters: { type: 'object', properties: {}, required: [] },
      handler: async () => {
        events.push('run:write_act');
        return 'res:write_act';
      },
    };

    const probe = makeFakeIO('probe', [makeReadTool('read_a'), makeReadTool('read_b'), writeTool]);
    let host!: WorldHost;
    const mod: World = { ...probe, start: async (h) => { host = h; await probe.start(h); } };

    const llm = new FakeLLM();
    llm.script(
      toolReply([
        { id: 'c1', name: 'read_a', args: {} },
        { id: 'c2', name: 'read_b', args: {} },
        { id: 'c3', name: 'write_act', args: {} },
      ]),
      textReply('done'),
    );

    const config = makeCfg();
    config.worlds.qq.enabled = false;
    const loaded = makeLoaded({
      config,
      rootDir: tmp.dir,
      memoryDir: `${tmp.dir}/persona`,
      dataDir: `${tmp.dir}/data`,
    });
    const persona = makeFakePersona([], { cfg: config, silent: true, worlds: [mod] });
    const core = new Core(loaded, { persona, worlds: [mod], llm });
    cleanups.push(async () => { await core.stop(); tmp.cleanup(); });
    await core.start();

    host.pushEvent({ type: 'probe.ping', source: 'probe', ts: new Date().toISOString(), text: 'go' }, { trigger: 'flush' });
    const deadline = Date.now() + 3000;
    while (llm.calls.length < 2 && Date.now() < deadline) await sleep(20);

    expect(llm.calls.length).toBe(2);
    // Both read tools MUST start concurrently before either finishes (otherwise `gate` would deadlock!)
    expect(events.slice(0, 2)).toEqual(['start:read_a', 'start:read_b']);
    expect(events.at(-1)).toBe('run:write_act');
    // Result messages must preserve original call order: c1 -> c2 -> c3
    const seenToolMsgs = llm.calls[1].messages.filter((m) => m.role === 'tool').slice(-3);
    expect(seenToolMsgs.map((m) => m.content)).toEqual(['res:read_a', 'res:read_b', 'res:write_act']);
  });

  it('forwards AbortSignal through runForkLoop to llm.respond and tool handlers', async () => {
    const controller = new AbortController();
    let seenLlmSignal: AbortSignal | undefined;
    const spec: ModelSpec = { model: 'test', thinking: false };
    const origin = { instance: 'test', module: 'test', model: 'test', compatibilityDomain: 'test' };
    const llm: ResponseClient = {
      async respond(request, opts) {
        seenLlmSignal = opts?.signal;
        controller.abort(new Error('cancel-now'));
        const response = createResponse('resp_abort_1', request);
        response.output = [{
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'never_run',
          arguments: '{}',
          status: 'completed',
        }];
        return {
          response,
          origin,
          attempts: [{
            id: response.id, generationId: response.id, ordinal: 0, origin,
            startedAt: new Date().toISOString(), elapsedMs: 0, requestId: null, responseId: response.id,
            outcome: 'completed' as const, status: 200, serviceTier: null, charges: [], meters: unknownMeters(),
          }],
        };
      },
    };
    let toolCalled = false;
    const tool: ToolDef = {
      name: 'never_run',
      description: 't',
      tags: ['read'],
      parameters: { type: 'object', properties: {}, required: [] },
      handler: async () => { toolCalled = true; return 'ran'; },
    };
    await runForkLoop({
      id: 'cognition',
      llm,
      spec,
      messages: [message('user', 'hi')],
      tools: [tool],
      maxRounds: 3,
      log: nullLogger(),
      blobs: fakeBlobIntern(),
      signal: controller.signal,
    });
    expect(seenLlmSignal).toBe(controller.signal);
    expect(controller.signal.aborted).toBe(true);
    expect(toolCalled).toBe(true);
  });

  it('allows concurrent CortiV cognition slots and queues overflow requests FIFO', async () => {
    const tmp = makeTmpDir();
    const probe = makeFakeIO('mc', []);
    let host!: WorldHost;
    const mod: World = { ...probe, start: async (h) => { host = h; await probe.start(h); } };

    const persona = new CortiV({
      memoryDir: `${tmp.dir}/persona`,
      context: () => ({ maxTokens: 56000, softRatio: 0.8, keepRatio: 0.15, firstTurn: false }),
      rounds: { soft: 4, hard: 6 },
      seedConstitution: 'test',
      worlds: [mod],
      cognitionEnabled: () => true,
      cognitionPolicy: () => ({ contextMode: 'task', maxConcurrent: 2, maxQueued: 1 }),
    });

    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const llm = new FakeLLM();
    const origChat = llm.chat.bind(llm);
    llm.chat = async (spec, messages, tools, opts) => {
      if (opts?.role !== 'cognition') return { message: textReply('') };
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => { releases.push(resolve); });
      active--;
      return origChat(spec, messages, tools, opts);
    };
    llm.script(textReply('done-1'), textReply('done-2'), textReply('done-3'));

    const config = makeCfg();
    config.worlds.qq.enabled = false;
    const loaded = makeLoaded({
      config,
      rootDir: tmp.dir,
      memoryDir: `${tmp.dir}/persona`,
      dataDir: `${tmp.dir}/data`,
    });
    const core = new Core(loaded, { persona, worlds: [mod], llm });
    cleanups.push(async () => { await core.stop(); tmp.cleanup(); });
    await core.start();

    const p1 = host.cognition!.request({ brief: 'task 1' });
    const p2 = host.cognition!.request({ brief: 'task 2' });
    const p3 = host.cognition!.request({ brief: 'task 3 queued' });
    const p4 = host.cognition!.request({ brief: 'task 4 rejected' });

    const r4 = await p4;
    expect('error' in r4 && r4.error).toContain('并发已满');

    const waitTwo = Date.now() + 2000;
    while (releases.length < 2 && Date.now() < waitTwo) await sleep(10);
    expect(maxActive).toBe(2);

    // Release first slot -> queued p3 starts
    releases[0]();
    const waitThree = Date.now() + 2000;
    while (releases.length < 3 && Date.now() < waitThree) await sleep(10);
    expect(releases.length).toBe(3);

    releases[1]();
    releases[2]();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect('text' in r1 && r1.text).toBeTruthy();
    expect('text' in r2 && r2.text).toBeTruthy();
    expect('text' in r3 && r3.text).toBeTruthy();
  });

  it('honors per-provider options.keepPastThinking override over global keepThinking', () => {
    const tmp = makeTmpDir();
    cleanups.push(async () => { tmp.cleanup(); });
    const observed: Record<string, () => boolean> = {};
    const fakeModule: ProviderModule = {
      id: 'fake-compat',
      title: 'Fake',
      description: 'Fake',
      describe: { protocols: ['openai-responses'], auth: ['api-key'], local: true, input: ['text'] },
      reasoningTiers: [],
      serviceTiers: [],
      create(name, _entry, host) {
        observed[name] = host.keepThinking;
        return {
          client: {
            bind() { return this; },
            async respond() { throw new Error('unused'); },
          },
        };
      },
    };
    const registry = new ProviderRegistry(
      () => ({
        fast: { kind: 'fake-compat', baseUrl: 'http://127.0.0.1:4000/v1', spec: { model: 'qwen4', thinking: true }, options: {} },
        deep: { kind: 'fake-compat', baseUrl: 'http://127.0.0.1:4000/v1', spec: { model: 'qwen4', thinking: true }, options: { keepPastThinking: true } },
        forceOff: { kind: 'fake-compat', baseUrl: 'http://127.0.0.1:4000/v1', spec: { model: 'qwen4', thinking: true }, options: { keepPastThinking: false } },
      }),
      {
        stateRoot: tmp.dir,
        log: nullLogger(),
        readBlob: () => null,
        keepThinking: () => false,
      },
      [fakeModule],
    );
    registry.resolve('fast');
    registry.resolve('deep');
    registry.resolve('forceOff');
    expect(observed.fast()).toBe(false);
    expect(observed.deep()).toBe(true);
    expect(observed.forceOff()).toBe(false);
  });

  it('accepts expanded CognitionPolicy maxBriefChars and maxRounds for local deep models', async () => {
    const tmp = makeTmpDir();
    const probe = makeFakeIO('mc', []);
    let host!: WorldHost;
    const mod: World = { ...probe, start: async (h) => { host = h; await probe.start(h); } };

    const persona = new CortiV({
      memoryDir: `${tmp.dir}/persona`,
      context: () => ({ maxTokens: 56000, softRatio: 0.8, keepRatio: 0.15, firstTurn: false }),
      rounds: { soft: 4, hard: 6 },
      seedConstitution: 'test',
      worlds: [mod],
      cognitionEnabled: () => true,
      cognitionPolicy: () => ({ contextMode: 'task', maxBriefChars: 64_000, maxRounds: 12 }),
    });
    const llm = new FakeLLM();
    llm.script(textReply('deep-ok'));
    const config = makeCfg();
    config.worlds.qq.enabled = false;
    const loaded = makeLoaded({
      config, rootDir: tmp.dir, memoryDir: `${tmp.dir}/persona`, dataDir: `${tmp.dir}/data`,
    });
    const core = new Core(loaded, { persona, worlds: [mod], llm });
    cleanups.push(async () => { await core.stop(); tmp.cleanup(); });
    await core.start();

    const longBrief = 'A'.repeat(30_000);
    const res = await host.cognition!.request({ brief: longBrief });
    expect('text' in res && res.text).toBe('deep-ok');
  });
});
