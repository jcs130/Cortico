/**
 * 渐进式工具披露与场景路由测试：
 * - 验证默认关闭时完全向后兼容；
 * - 验证按可见 World 自动路由场景（mc-live / chat-stream）与显式场景（mc-building）；
 * - 验证非活跃 World 环境手册从 system 静态前缀下沉到 tool_catalog 按需加载；
 * - 验证 tool_catalog 查包/查单工具/查手册、call_deferred_tool 执行（含字符串 JSON 参数）、直接调用回退；
 * - 验证多轮 tool_catalog / call_deferred_tool 调用后 tools[] 字节级冻结（KV 缓存零击穿）；
 * - 验证 toolsTagged() 仍包含下沉工具以支持交接归类。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Core } from './fixture-core.ts';
import { restrictChoices } from '../../src/core/tool-disclosure.ts';
import type { LoadedConfig } from '../../src/core/config.ts';
import type { BotConfig } from '../../bots/corti-soulmate/assemble.ts';
import type { ToolCallContext, ToolDef } from '../../src/core/types.ts';
import { message } from '../../src/protocol/open-responses/context.ts';
import {
  CALL_DEFERRED_TOOL_NAME,
  DISCLOSURE_INDEX_START,
  SWITCH_SCENE_TOOL_NAME,
  TOOL_CATALOG_NAME,
  buildDisclosureMetaTools,
  normalizeDisclosureConfig,
  partitionToolsForScene,
  resolveDisclosureScene,
} from '../../src/core/tool-disclosure.ts';
import {
  FakeLLM,
  makeCfg,
  makeFakeIO,
  makeFakePersona,
  makeLoaded,
  makeTmpDir,
  sleep,
  textReply,
  toolReply,
} from './helpers.ts';

function heavyTool(name: string, tags: ToolDef['tags'] = ['act'], handlerImpl?: ToolDef['handler']): ToolDef {
  return {
    name,
    description: `${name} detailed description ${'x'.repeat(240)}`,
    tags,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Action to execute' },
        payload: { type: 'string', description: 'Optional payload' },
      },
    },
    handler: handlerImpl ?? (async (args) => `${name}:${JSON.stringify(args)}`),
  };
}

function makeTestLoaded(dir: string, disclosure?: BotConfig['tools']): LoadedConfig<BotConfig> {
  const config = makeCfg();
  config.worlds.qq.enabled = false;
  config.batching = { quietGapMs: 10, minBatchAgeMs: 0, maxBatchAgeMs: 50, maxBatchSize: 10 };
  if (disclosure) config.tools = disclosure;
  return makeLoaded({
    config,
    rootDir: dir,
    memoryDir: `${dir}/persona`,
    dataDir: `${dir}/data`,
  });
}

describe('Tool Disclosure · 渐进式工具披露与场景路由', () => {
  let tmp: ReturnType<typeof makeTmpDir> | null = null;
  afterEach(() => {
    tmp?.cleanup();
    tmp = null;
  });

  it('lists pack and search matches compactly and keeps focused schema and manual reads available', async () => {
    const manual = 'full manual '.repeat(300);
    const def = heavyTool('aigc_create');
    const config = normalizeDisclosureConfig({ enabled: true });
    const partition = partitionToolsForScene([def], new Map([[def.name, 'aigc']]), new Set(['mc-task-agent', 'aigc']), config);
    const catalog = buildDisclosureMetaTools({
      getPartition: () => partition,
      resolveWorldManual: async (id) => id === 'aigc' ? manual : null,
      executeDeferred: async () => ({ text: 'unused' }),
    }).find(tool => tool.name === TOOL_CATALOG_NAME)!;
    const inspect = async (args: Record<string, unknown>) => JSON.parse(String(await catalog.handler(args, {} as ToolCallContext)));
    const pack = await inspect({ pack: 'stage-media' });
    expect(pack.tools).toEqual([{ name: def.name, summary: expect.any(String) }]);
    expect(pack.deferredWorlds).toEqual(['aigc']);
    expect(pack.manuals).toBeUndefined();
    expect((await inspect({ query: 'aigc' })).matchedTools).toEqual(pack.tools);
    expect((await inspect({ name: def.name })).tool.parameters).toEqual(def.parameters);
    expect((await inspect({ world: 'aigc' })).manual).toBe(manual);
  });

  it('按可见 World 自动选择场景，显式 mc-building 提升建筑工具到 Layer 1', () => {
    const cfgAuto = normalizeDisclosureConfig({ enabled: true, scene: 'auto' });
    expect(resolveDisclosureScene(cfgAuto, new Set(['mc-task-agent', 'avatar-stage', 'bilibili']))).toBe('mc-live');
    expect(resolveDisclosureScene(cfgAuto, new Set(['avatar-stage', 'bilibili', 'aigc']))).toBe('chat-stream');

    const tools = [
      heavyTool('mc_do'),
      heavyTool('mc_worker'),
      heavyTool('mc_observe', ['read']),
      heavyTool('mc_review_view', ['read']),
      heavyTool('mc_policy'),
      heavyTool('mc_map'),
      heavyTool('mc_help', ['read']),
      heavyTool('mc_blueprint'),
      heavyTool('mc_goal'),
      heavyTool('avatar_voice', ['speak']),
      heavyTool('avatar_music', ['speak']),
      heavyTool('write_file', ['write']),
      heavyTool('append_file', ['write']),
      heavyTool('end_turn', ['flow']),
    ];
    const owners = new Map<string, string>([
      ['mc_do', 'mc-task-agent'],
      ['mc_worker', 'mc-task-agent'],
      ['mc_observe', 'mc-task-agent'],
      ['mc_review_view', 'mc-task-agent'],
      ['mc_policy', 'mc-task-agent'],
      ['mc_map', 'mc-task-agent'],
      ['mc_help', 'mc-task-agent'],
      ['mc_blueprint', 'mc-task-agent'],
      ['mc_goal', 'mc-task-agent'],
      ['avatar_voice', 'avatar-stage'],
      ['avatar_music', 'avatar-stage'],
    ]);

    const mcLive = partitionToolsForScene(tools, owners, new Set(['mc-task-agent', 'avatar-stage', 'aigc']), cfgAuto);
    expect(mcLive.scene).toBe('mc-live');
    expect(mcLive.active.map((t) => t.name)).toEqual(['mc_do', 'mc_worker', 'mc_observe', 'mc_review_view', 'mc_policy', 'mc_map', 'avatar_voice', 'end_turn']);
    expect(mcLive.deferred.map((t) => t.name)).toEqual(['mc_help', 'mc_blueprint', 'mc_goal', 'avatar_music', 'write_file', 'append_file']);
    expect(mcLive.packs.find((p) => p.id === 'stage-media')?.deferredWorlds).toContain('aigc');

    const cfgBuild = normalizeDisclosureConfig({ enabled: true, scene: 'mc-building' });
    const mcBuild = partitionToolsForScene(tools, owners, new Set(['mc-task-agent', 'avatar-stage']), cfgBuild);
    expect(mcBuild.scene).toBe('mc-building');
    expect(mcBuild.active.map((t) => t.name)).toContain('mc_blueprint');
    expect(mcBuild.active.map((t) => t.name)).toContain('mc_worker');
    expect(mcBuild.deferred.map((t) => t.name)).toContain('mc_goal');

    const chatOnly = partitionToolsForScene(tools, owners, new Set(['avatar-stage', 'bilibili']), cfgAuto);
    expect(chatOnly.scene).toBe('chat-stream');
    expect(chatOnly.active.map((t) => t.name)).toEqual(['avatar_voice', 'avatar_music', 'append_file', 'end_turn']);
  });

  it('未启用 disclosure 时完全保持原全量行为', async () => {
    tmp = makeTmpDir();
    const loaded = makeTestLoaded(tmp.dir);
    const mcWorld = makeFakeIO('mc-task-agent', [heavyTool('mc_do'), heavyTool('mc_goal')], 'MC MANUAL');
    const aigcWorld = makeFakeIO('aigc', [heavyTool('aigc_create')], 'AIGC SECRET MANUAL');
    const persona = makeFakePersona([heavyTool('read_file', ['read']), heavyTool('write_file', ['write'])], {
      cfg: loaded.config,
      worlds: [mcWorld, aigcWorld],
    });
    const llm = new FakeLLM();
    llm.script(textReply('done'));
    const core = new Core(loaded, { persona, worlds: [mcWorld, aigcWorld], llm });
    await core.start();
    core.bus.push({
      event: core.store.append({
        type: 'test.ping', ts: new Date().toISOString(), source: 'mc-task-agent', origin: 'external', text: 'ping',
      }),
    }, { trigger: 'flush' });
    await sleep(80);
    await core.stop();

    expect(llm.calls.length).toBeGreaterThanOrEqual(1);
    const sentNames = (llm.calls[0].tools ?? []).map((t) => t.name);
    expect(sentNames).toContain('mc_do');
    expect(sentNames).toContain('mc_goal');
    expect(sentNames).toContain('aigc_create');
    expect(sentNames).toContain('write_file');
    expect(sentNames).not.toContain(TOOL_CATALOG_NAME);
    expect(sentNames).not.toContain(CALL_DEFERRED_TOOL_NAME);
    const sysText = String(llm.calls[0].messages[0].content);
    expect(sysText).toContain('AIGC SECRET MANUAL');
  });

  it('启用 disclosure 后：裁剪静态前缀、按需加载手册并调用下沉工具、直接调用回退，且多轮 tools[] 冻结保 KV 缓存', async () => {
    tmp = makeTmpDir();
    const loaded = makeTestLoaded(tmp.dir, {
      disclosure: { enabled: true, scene: 'auto' },
    });

    const executed: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const mcWorld = makeFakeIO('mc-task-agent', [
      heavyTool('mc_do'),
      heavyTool('mc_observe', ['read']),
      heavyTool('mc_goal', ['act'], async (args) => {
        executed.push({ tool: 'mc_goal', args });
        return `goal-ok:${String(args.action ?? '')}`;
      }),
      heavyTool('mc_blueprint', ['act']),
      heavyTool('mc_script', ['act']),
    ], 'MC CORE GUIDE');
    const avatarWorld = makeFakeIO('avatar-stage', [
      heavyTool('avatar_voice', ['speak']),
      heavyTool('avatar_music', ['speak'], async (args) => {
        executed.push({ tool: 'avatar_music', args });
        return `music-ok:${String(args.action ?? '')}`;
      }),
    ], 'AVATAR STAGE GUIDE');
    const aigcWorld = makeFakeIO('aigc', [
      heavyTool('aigc_create', ['act']),
    ], 'AIGC FULL MANUAL CONTENT FOR MUSIC AND IMAGE');
    const petWorld = makeFakeIO('desktop-pet', [
      heavyTool('pet_say', ['speak']),
    ], 'DESKTOP PET MANUAL');

    const writeTool: ToolDef = {
      name: 'write_file',
      description: 'Write a workspace file',
      tags: ['write'],
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      handler: async (args) => {
        executed.push({ tool: 'write_file', args });
        return `wrote:${String(args.path ?? '')}`;
      },
    };
    const persona = makeFakePersona(
      [heavyTool('read_file', ['read']), writeTool],
      { cfg: loaded.config, worlds: [mcWorld, avatarWorld, aigcWorld, petWorld] },
    );

    const llm = new FakeLLM();
    llm.script(
      toolReply([{ name: TOOL_CATALOG_NAME, args: { pack: 'stage-media' }, id: 'c1' }]),
      toolReply([{ name: CALL_DEFERRED_TOOL_NAME, args: { name: 'avatar_music', arguments: { action: 'list' } }, id: 'c2' }]),
      toolReply([{ name: CALL_DEFERRED_TOOL_NAME, args: { name: 'mc_goal', arguments: '{"action":"status"}' }, id: 'c3' }]),
      toolReply([{ name: 'write_file', args: { path: 'notes.md' }, id: 'c4' }]),
      textReply('all done'),
    );

    const core = new Core(loaded, { persona, worlds: [mcWorld, avatarWorld, aigcWorld, petWorld], llm });
    await core.start();
    expect(core.loop.getToolsTagged('write').has('write_file')).toBe(true);
    expect(core.loop.getToolsTagged('speak').has('avatar_music')).toBe(true);

    core.bus.push({
      event: core.store.append({
        type: 'test.start', ts: new Date().toISOString(), source: 'mc-task-agent', origin: 'external', text: 'go',
      }),
    }, { trigger: 'flush' });
    await sleep(200);
    await core.stop();

    expect(llm.calls.length).toBe(5);

    const sentNames = (llm.calls[0].tools ?? []).map((t) => t.name);
    expect(sentNames).toContain('mc_do');
    expect(sentNames).toContain('mc_observe');
    expect(sentNames).toContain('avatar_voice');
    expect(sentNames).toContain('read_file');
    expect(sentNames).toContain(TOOL_CATALOG_NAME);
    expect(sentNames).toContain(CALL_DEFERRED_TOOL_NAME);
    expect(sentNames).not.toContain('mc_goal');
    expect(sentNames).not.toContain('mc_blueprint');
    expect(sentNames).not.toContain('avatar_music');
    expect(sentNames).not.toContain('aigc_create');
    expect(sentNames).not.toContain('pet_say');
    expect(sentNames).not.toContain('write_file');

    const sysText = String(llm.calls[0].messages[0].content);
    expect(sysText).toContain('MC CORE GUIDE');
    expect(sysText).toContain('AVATAR STAGE GUIDE');
    expect(sysText).not.toContain('AIGC FULL MANUAL CONTENT FOR MUSIC AND IMAGE');
    expect(sysText).not.toContain('DESKTOP PET MANUAL');
    expect(sysText).toContain('## 按需工具与场景手册（当前场景: mc-live）');
    expect(sysText).toContain('stage-media');
    expect(sysText).toContain('desktop-pet');

    const baselineWire = JSON.stringify(llm.calls[0].tools);
    for (let i = 1; i < llm.calls.length; i++) {
      expect(JSON.stringify(llm.calls[i].tools)).toBe(baselineWire);
    }

    const round2ToolOutputs = llm.calls[1].messages
      .filter((m) => m.role === 'tool')
      .map((m) => String(m.content))
      .join('\n');
    expect(round2ToolOutputs).toContain('AIGC FULL MANUAL CONTENT FOR MUSIC AND IMAGE');
    expect(round2ToolOutputs).toContain('avatar_music');
    expect(round2ToolOutputs).toContain('aigc_create');

    expect(executed).toEqual([
      { tool: 'avatar_music', args: { action: 'list' } },
      { tool: 'mc_goal', args: { action: 'status' } },
      { tool: 'write_file', args: { path: 'notes.md' } },
    ]);
  });

  it('将 mc_tool_help 纳入 mc-live 核心工具，并按 World 的 disclosureSceneHint 自动切换到 mc-building', () => {
    const cfgAuto = normalizeDisclosureConfig({ enabled: true, scene: 'auto' });
    const visibleWorlds = new Set(['mc-task-agent', 'avatar-stage']);
    const hint = new Map([['mc-task-agent', 'mc-building' as const]]);
    expect(resolveDisclosureScene(cfgAuto, visibleWorlds, { worldHints: hint })).toBe('mc-building');
    expect(resolveDisclosureScene(cfgAuto, visibleWorlds, { worldHints: new Map([['avatar-stage', 'mc-building']]) })).toBe('mc-live');

    const tools = [
      heavyTool('mc_do'),
      heavyTool('mc_tool_help', ['read']),
      heavyTool('mc_view_map', ['read']),
      heavyTool('mc_blueprint'),
      heavyTool('mc_blueprint_submit'),
      heavyTool('mc_check', ['read']),
      heavyTool('end_turn', ['flow']),
    ];
    const owners = new Map(tools.map((t) => [t.name, 'mc-task-agent']));
    const mcLive = partitionToolsForScene(tools, owners, visibleWorlds, cfgAuto);
    expect(mcLive.active.map((t) => t.name)).toContain('mc_tool_help');
    expect(mcLive.active.map((t) => t.name)).not.toContain('mc_blueprint');

    const mcBuilding = partitionToolsForScene(tools, owners, visibleWorlds, cfgAuto, { worldHints: hint });
    expect(mcBuilding.scene).toBe('mc-building');
    expect(mcBuilding.active.map((t) => t.name)).toContain('mc_blueprint');
    expect(mcBuilding.active.map((t) => t.name)).toContain('mc_blueprint_submit');
    expect(mcBuilding.active.map((t) => t.name)).toContain('mc_check');
    expect(mcLive.active.map((t) => t.name)).toContain('mc_view_map');
    expect(mcBuilding.active.map((t) => t.name)).not.toContain('mc_view_map');
    expect(mcBuilding.deferred.map((t) => t.name)).toContain('mc_view_map');
    const pinned = partitionToolsForScene(tools, owners, visibleWorlds, { ...cfgAuto, alwaysActive: ['mc_view_map'] },
      { worldHints: hint });
    expect(pinned.active.map((t) => t.name)).toContain('mc_view_map');
  });

  it('switch_scene 在批内冻结 tools[] 并在下一批边界自动将 mc_blueprint 升入 Layer 1', async () => {
    tmp = makeTmpDir();
    const loaded = makeTestLoaded(tmp.dir, {
      disclosure: { enabled: true, scene: 'auto' },
    });
    const mcWorld = {
      ...makeFakeIO('mc-task-agent', [
        heavyTool('mc_do'),
        heavyTool('mc_observe', ['read']),
        heavyTool('mc_tool_help', ['read']),
        heavyTool('mc_view_map', ['read']),
        heavyTool('mc_blueprint'),
        heavyTool('mc_blueprint_submit'),
        heavyTool('mc_check', ['read']),
      ], 'MC CORE GUIDE'),
      disclosureSceneHint: () => null,
    };
    const persona = makeFakePersona([heavyTool('read_file', ['read'])], {
      cfg: loaded.config,
      worlds: [mcWorld],
    });
    const llm = new FakeLLM();
    llm.script(
      toolReply([{ name: SWITCH_SCENE_TOOL_NAME, args: { scene: 'mc-building', reason: 'build house' }, id: 's1' }]),
      textReply('queued switch'),
      textReply('ready to build with blueprints'),
      toolReply([{ name: SWITCH_SCENE_TOOL_NAME, args: { scene: 'auto' }, id: 's2' }]),
      textReply('queued return'),
      textReply('returned'),
    );
    const core = new Core(loaded, { persona, worlds: [mcWorld], llm });
    await core.start();

    core.bus.push({
      event: core.store.append({
        type: 'test.b1', ts: new Date().toISOString(), source: 'mc-task-agent', origin: 'external', text: 'batch 1',
      }),
    }, { trigger: 'flush' });
    await sleep(120);

    // Batch 1 (2 LLM calls) kept tools[] frozen without mc_blueprint.
    expect(llm.calls.length).toBe(2);
    expect(JSON.stringify(llm.calls[0].tools)).toBe(JSON.stringify(llm.calls[1].tools));
    expect((llm.calls[0].tools ?? []).map((t) => t.name)).not.toContain('mc_blueprint');
    expect((llm.calls[0].tools ?? []).map((t) => t.name)).toContain('mc_view_map');

    core.bus.push({
      event: core.store.append({
        type: 'test.b2', ts: new Date().toISOString(), source: 'mc-task-agent', origin: 'external', text: 'batch 2',
      }),
    }, { trigger: 'flush' });
    await sleep(120);

    expect(llm.calls.length).toBe(3);
    const batch2Tools = (llm.calls[2].tools ?? []).map((t) => t.name);
    expect(batch2Tools).toContain('mc_blueprint');
    expect(batch2Tools).toContain('mc_blueprint_submit');
    expect(batch2Tools).toContain('mc_check');
    expect(batch2Tools).not.toContain('mc_view_map');
    expect(batch2Tools).toContain(SWITCH_SCENE_TOOL_NAME);
    expect(String(llm.calls[2].messages[0].content)).toContain('当前场景: mc-building');

    const send = (type: string) => core.bus.push({
      event: core.store.append({ type, ts: new Date().toISOString(), source: mcWorld.id, origin: 'external', text: type }),
    }, { trigger: 'flush' });
    send('test.restore');
    await sleep(120);
    expect(llm.calls.length).toBe(5);
    expect(JSON.stringify(llm.calls[3].tools)).toBe(JSON.stringify(llm.calls[4].tools));
    send('test.restored');
    await sleep(120);
    await core.stop();
    expect(llm.calls.length).toBe(6);
    expect(llm.calls[5].tools?.map((tool) => tool.name)).not.toContain('mc_blueprint');
    expect(llm.calls[5].tools?.map((tool) => tool.name)).toContain('mc_view_map');
  });

  it('恢复旧场景前缀后，在新批次采纳世界提示和操作员固定场景', async () => {
    tmp = makeTmpDir();
    const loaded = makeTestLoaded(tmp.dir, {
      disclosure: { enabled: true, scene: 'auto' },
    });
    let hint: 'mc-building' | null = null;
    const world = {
      ...makeFakeIO('mc-task-agent', [heavyTool('mc_do'), heavyTool('mc_blueprint')]),
      disclosureSceneHint: () => hint,
    };
    const persona = makeFakePersona([], { cfg: loaded.config, worlds: [world] });
    const llm = new FakeLLM();
    llm.script(textReply('walking'), textReply('building'), textReply('operator pinned scene'));
    const core = new Core(loaded, { persona, worlds: [world], llm });
    core.session.append(message('system', `outdated${DISCLOSURE_INDEX_START}mc-building）`));
    const send = (type: string) => core.bus.push({
      event: core.store.append({ type, ts: new Date().toISOString(), source: world.id, origin: 'external', text: type }),
    }, { trigger: 'flush' });

    try {
      await core.start();
      send('test.resume');
      await sleep(120);
      expect(llm.calls[0].tools?.map((tool) => tool.name)).not.toContain('mc_blueprint');
      expect(String(llm.calls[0].messages[0].content)).toContain('当前场景: mc-live');
      expect(String(llm.calls[0].messages[0].content)).not.toContain('outdated');

      hint = 'mc-building';
      send('test.build');
      await sleep(120);
      expect(llm.calls[1].tools?.map((tool) => tool.name)).toContain('mc_blueprint');
      expect(llm.calls[1].tools?.map((tool) => tool.name)).toContain(SWITCH_SCENE_TOOL_NAME);

      loaded.config.tools!.disclosure!.scene = 'mc-building';
      send('test.operator');
      await sleep(120);
      expect(llm.calls[2].tools?.map((tool) => tool.name)).toContain('mc_blueprint');
      expect(llm.calls[2].tools?.map((tool) => tool.name)).not.toContain(SWITCH_SCENE_TOOL_NAME);
      expect(String(llm.calls[2].messages[0].content)).not.toContain(SWITCH_SCENE_TOOL_NAME);
    } finally {
      await core.stop();
    }
  });
});

it('leaves unrelated, empty and conflicting request projections at their original contract', () => {
  const offer = (extra:Record<string,unknown> = {}) => ({name:'form',description:'form',
    parameters:{properties:{action:{type:'string',enum:['add','list'],...extra}}}});
  for (const [property,values,extra] of [
    ['action',['add','list'],{}], ['action',[],{}], ['__proto__',['add'],{}],
    ['action',['edit'],{}], ['action',['add'],{default:'add'}], ['action',['add'],{const:'add'}],
    ['action',['add'],{type:'array'}], ['action',['add'],{enum:['add',0]}], ['action',['add'],{pattern:'^add$'}],
  ] as const) {
    const schema = offer(extra);
    expect(restrictChoices(schema,{property,values})).toBe(schema);
  }
});
