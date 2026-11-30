import { afterEach, expect, it, vi } from 'vitest';
import type { WorldHost } from '../../../src/core/types.ts';
import { MINECRAFT_DEFAULTS, type MinecraftConfigSection } from '../../../src/worlds/minecraft/config.ts';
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
    entity: { position: { x: -2.1, y: 64, z: 1.7 }, velocity: { x: 0, z: 0 }, isInWater: false, isInLava: false },
  };
  const bridge = { bot, connected: true };
  const queue = { running: null as object | null, waiting: [] as object[], hold: null as string | null };
  const executor = { hasGameplayWork: false, status: () => queue };
  const { host, port, username, version } = cfg;
  const deferred = vi.fn<WorldHost['pushDeferred']>();
  const mockHost = Object.assign(new FakeHost(), { pushDeferred: deferred });
  const policy = { sample: vi.fn().mockReturnValue('initial'), reset: vi.fn() };
  const sut = world as unknown as { offerIdleInitiative(now: number): void; connectionGeneration: number };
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

afterEach(() => vi.restoreAllMocks());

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

it('distinguishes looking and chatting from observed actions and travel searches', () => {
  const at: [number, number, number] = [1, 2, 3];
  expect(countsAsGameplayWork({ skill: 'chat', text: 'hello' })).toBe(false);
  expect(countsAsGameplayWork({ skill: 'probe', shape: 'line', anchors: [at] })).toBe(false);
  expect(countsAsGameplayWork({ skill: 'goto', at, dryRun: true })).toBe(false);
  expect(countsAsGameplayWork({ skill: 'find', target: 'red_bed', distance: 8 })).toBe(false);
  expect(countsAsGameplayWork({ skill: 'find', target: 'red_bed', distance: 8, direction: 'west' })).toBe(true);
  expect(countsAsGameplayWork({ skill: 'goto', at })).toBe(true);
});
