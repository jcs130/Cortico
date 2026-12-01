import { afterEach, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import type { WorldHost } from '../../../src/core/types.ts';
import { MINECRAFT_DEFAULTS, type MinecraftConfigSection } from '../../../src/worlds/minecraft/config.ts';
import type { TaskReport } from '../../../src/worlds/minecraft/executor.ts';
import { countsAsGameplayWork } from '../../../src/worlds/minecraft/skills.ts';
import { MinecraftWorld } from '../../../src/worlds/minecraft/world.ts';
import { FakeHost } from '../../helpers/fake-host.ts';

function setup() {
  const cfg = structuredClone(MINECRAFT_DEFAULTS) as MinecraftConfigSection;
  cfg.idleInitiative = { enabled: true };
  const world = new MinecraftWorld({ cfg });
  const worldIdentity = { key: 'fixture:valley', revision: 1 };
  const bot = {
    health: 20, isSleeping: false, usingHeldItem: false, currentWindow: null as object | null,
    time: { timeOfDay: 0 }, game: { dimension: 'overworld' },
    findBlocks: vi.fn<() => Vec3[]>().mockReturnValue([]),
    blockAt: vi.fn(), canSeeBlock: vi.fn().mockReturnValue(true),
    world: { raycast: () => null },
    entity: { position: { x: -2.1, y: 64, z: 1.7 }, velocity: { x: 0, z: 0 }, isInWater: false, isInLava: false },
  };
  const bridge = { bot, connected: true };
  const queue = { running: null as object | null, waiting: [] as object[], hold: null as string | null };
  const executor = { hasGameplayWork: false, status: () => queue };
  const { host, port, username, version } = cfg;
  const deferred = vi.fn<WorldHost['pushDeferred']>();
  const mockHost = Object.assign(new FakeHost(), { pushDeferred: deferred });
  const policy = { sample: vi.fn().mockReturnValue('initial'), reset: vi.fn() };
  const sut = world as unknown as {
    offerIdleInitiative(now: number): void; connectionGeneration: number; onTaskReport(report: TaskReport): void;
  };
  Object.assign(world, {
    bridge, executor, connectionGeneration: 1, host: mockHost,
    connectedServices: { profile: { host, port, username, version }, sdk: {
      IdleReadinessWakePolicy: class { sample = policy.sample; reset = policy.reset; },
      readWorldIdentity: () => worldIdentity,
    } },
  });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(90_000);
  const tick = (now = Date.now()) => { clock.mockReturnValue(now); sut.offerIdleInitiative(now); };
  const render = () => deferred.mock.calls.at(-1)![0].render();
  return { bot, bridge, cfg, worldIdentity, queue, executor, policy, deferred, tick, render, mockHost, sut };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('posts one internal decision opportunity through the existing non-preempting World path', () => {
  const { bot, deferred, render, tick, policy, mockHost } = setup();
  tick();
  tick(91_000);
  expect(policy.sample).toHaveBeenCalledOnce();
  expect(policy.sample).toHaveBeenCalledWith({ nowMs: 90_000, ready: true, busy: false });
  expect(deferred).toHaveBeenCalledOnce();
  expect(deferred).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'minecraft.idle', origin: 'internal', senderKey: 'minecraft' }),
    { trigger: 'debounce' },
  );
  expect(mockHost.events).toEqual([]);
  bot.entity.position.x = 5.5;
  expect(render()).toContain('(5, 64, 1)');
  expect(render()).toBeNull();
  tick(100_000);
  expect(policy.sample).toHaveBeenCalledOnce();
});

it.each(['running', 'waiting', 'hold', 'container', 'sleeping', 'movement', 'liquid', 'death', 'disconnect', 'realm'])(
  'drops a queued initiative cue when %s changes before delivery', change => {
    const { bot, bridge, queue, worldIdentity, deferred, render, tick } = setup();
    tick();
    if (change === 'running') queue.running = {};
    if (change === 'waiting') queue.waiting.push({});
    if (change === 'hold') queue.hold = '反射';
    if (change === 'container') bot.currentWindow = {};
    if (change === 'sleeping') bot.isSleeping = true;
    if (change === 'movement') bot.entity.velocity.x = 0.2;
    if (change === 'liquid') bot.entity.isInWater = true;
    if (change === 'death') bot.health = 0;
    if (change === 'disconnect') bridge.connected = false;
    if (change === 'realm') worldIdentity.key = 'fixture:other';
    expect(deferred).toHaveBeenCalledOnce();
    expect(render()).toBeNull();
  },
);

it('does not start the clock before authentication, when disabled, or in worker mode', () => {
  const { bridge, cfg, sut, deferred, policy, tick } = setup();
  bridge.connected = false;
  tick();
  bridge.connected = true;
  sut.connectionGeneration = 0;
  tick();
  sut.connectionGeneration = 1;
  cfg.idleInitiative!.enabled = false;
  tick();
  cfg.idleInitiative!.enabled = true;
  cfg.controlMode = 'worker';
  tick();
  expect(policy.sample).not.toHaveBeenCalled();
  expect(deferred).not.toHaveBeenCalled();
});

it('defers briefly for queued observation without restarting the idle clock', () => {
  const { queue, executor, policy, deferred, tick } = setup();
  queue.running = {};
  tick();
  expect(policy.reset).toHaveBeenCalledOnce(); // New connection and world identity.
  tick(91_000);
  expect(policy.reset).toHaveBeenCalledOnce();
  expect(deferred).not.toHaveBeenCalled();
  executor.hasGameplayWork = true;
  tick(92_000);
  expect(policy.reset).toHaveBeenCalledTimes(2);
});

it('rearms exhausted idle cues at stable dawn without reacting to a brief time reset', () => {
  vi.stubEnv('CORTICO_MINECRAFT_SHORT_IDLE_CUE', '1');
  const { bot, policy, deferred, render, tick } = setup();
  let used = 0;
  policy.sample.mockImplementation(() => ['initial', 'retry'][used++]);
  policy.reset.mockImplementation(() => { used = 0; });

  bot.time.timeOfDay = 15000;
  tick(90_000);
  expect(render()).toContain('身体清醒');
  tick(180_000);
  expect(render()).toContain('夜晚');
  tick(280_000);
  expect(deferred).toHaveBeenCalledTimes(2);

  bot.time.timeOfDay = 600;
  tick(300_000);
  tick(312_000);
  bot.time.timeOfDay = 14000;
  tick(313_000);
  expect(deferred).toHaveBeenCalledTimes(2);

  bot.time.timeOfDay = 800;
  tick(400_000);
  tick(414_999);
  expect(deferred).toHaveBeenCalledTimes(2);
  tick(415_000);
  expect(deferred).toHaveBeenCalledTimes(3);
  expect(render()).toContain('白天');
  tick(416_000);
  expect(deferred).toHaveBeenCalledTimes(3);
});

it('suggests only a currently visible overworld bed and uses the real sleep action shape', () => {
  const { bot, render, tick } = setup();
  bot.time.timeOfDay = 14000;
  bot.findBlocks.mockReturnValue([new Vec3(-4, 64, 2)]);
  bot.blockAt.mockReturnValue({ name: 'white_bed', position: new Vec3(-4, 64, 2) });
  tick();
  const cue = String(render());
  expect(cue).toContain('身体清醒');
  expect(cue).toContain('{"skill":"use","at":[-4,64,2]}');
  expect(cue).toContain('以躺下回执为准');
});

it.each(['blocked', 'nether'])('offers grounded alternatives when the bed is %s', (reason) => {
  const { bot, render, tick } = setup();
  bot.time.timeOfDay = 15000;
  const target = new Vec3(10, 64, 2);
  bot.findBlocks.mockReturnValue([target]);
  bot.blockAt.mockReturnValue({ name: 'white_bed', position: target });
  if (reason === 'blocked') bot.canSeeBlock.mockReturnValue(false);
  else bot.game.dimension = 'the_nether';
  tick();
  const cue = String(render());
  expect(cue).toContain('安全落脚点补给');
  expect(cue).not.toContain('{"skill":"use"');
});

it('a superseded deferred cue cannot hold up fresh readiness after scope changes', () => {
  const { worldIdentity, deferred, render, tick } = setup();
  tick();
  const previous = deferred.mock.calls[0][0];
  worldIdentity.key = 'fixture:hill';
  tick(91_000);
  expect(deferred).toHaveBeenCalledTimes(2);
  expect(previous.render()).toBeNull();
  expect(render()).toContain('身体和动作队列空闲');
});

it('offers a fresh choice with the native failure rather than repeating the failed plan', () => {
  const { sut, policy, tick, render } = setup();
  sut.onTaskReport({
    kind: 'blocked', taskId: 22, text: '挖通道并采集小麦\n步骤失败',
    blockingReason: '脚下悬空，背包没有适用垫脚材料',
  });
  policy.sample.mockReturnValue('recheck');
  tick();
  expect(policy.sample).toHaveBeenCalledWith({ nowMs: 90_000, ready: true, busy: false, recheck: true });
  const cue = render();
  expect(cue).toContain('脚下悬空，背包没有适用垫脚材料');
  expect(cue).toContain('换站位、路线、材料');
  expect(cue).not.toContain('挖通道并采集小麦');
});

it.each(['work completed', 'scope changed'])('drops a blocked recheck after %s', (change) => {
  const { sut, worldIdentity, policy, tick, render } = setup();
  sut.onTaskReport({ kind: 'blocked', text: '动作没完成', blockingReason: '路径受阻' });
  policy.sample.mockReturnValue('recheck');
  tick();
  if (change === 'work completed') sut.onTaskReport({ kind: 'done', text: '补给已完成' });
  else worldIdentity.revision++;
  expect(render()).toBeNull();
});

it('distinguishes looking and chatting from observed actions and travel searches', () => {
  const at: [number, number, number] = [1, 2, 3];
  expect(countsAsGameplayWork({ skill: 'chat', text: 'hello' })).toBe(false);
  expect(countsAsGameplayWork({ skill: 'probe', shape: 'line', anchors: [at] })).toBe(false);
  expect(countsAsGameplayWork({ skill: 'goto', at, dryRun: true })).toBe(false);
  expect(countsAsGameplayWork({ skill: 'find', target: 'red_bed', distance: 8 })).toBe(false);
  expect(countsAsGameplayWork({ skill: 'find', target: 'red_bed', distance: 8, direction: 'west' })).toBe(true);
  expect(countsAsGameplayWork({ skill: 'goto', at })).toBe(true);
});
