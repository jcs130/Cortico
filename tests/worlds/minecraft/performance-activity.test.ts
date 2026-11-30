import { afterEach, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { MINECRAFT_DEFAULTS, type MinecraftConfigSection } from '../../../src/worlds/minecraft/config.ts';
import type { SkillCall } from '../../../src/worlds/minecraft/skills.ts';
import { MinecraftWorldProxy } from '../../../src/worlds/minecraft/proxy.ts';
import { MinecraftWorld } from '../../../src/worlds/minecraft/world.ts';
import { FakeHost } from '../../helpers/fake-host.ts';

function setup() {
  const cfg = structuredClone(MINECRAFT_DEFAULTS) as MinecraftConfigSection;
  const world = new MinecraftWorld({ cfg });
  const host = new FakeHost();
  const bot = {
    entity: { position: new Vec3(-4, 60, 2), velocity: new Vec3(0, 0, 0), isInWater: false, isInLava: false },
    currentWindow: null as object | null, health: 20, isSleeping: false, usingHeldItem: false,
    pathfinder: { isMoving: vi.fn(() => false) },
    entities: {} as Record<number, { position: Vec3 }>,
  };
  const bridge = { bot, connected: true };
  const queue = { running: null as { id: number } | null, waiting: [] as object[], hold: null as string | null };
  const executor = { currentStep: null as SkillCall | null, status: () => queue };
  const combat = { active: false };
  const reflexes = { envActive: false };
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  Object.assign(world, { host, bridge, executor, combat, reflexes, connectionGeneration: 1 });
  cfg.performanceActivity = { enabled: true };
  return { cfg, world, clock, bot, bridge, queue, executor, host, combat, reflexes };
}

afterEach(() => vi.restoreAllMocks());

it('reads a compact fresh sample only when opted in and reflects reconnect immediately', () => {
  const { cfg, world, clock, bridge, host } = setup();
  cfg.performanceActivity!.enabled = false;
  expect(world.readPerformanceActivity()).toBeNull();
  cfg.performanceActivity!.enabled = true;
  expect(world.readPerformanceActivity()).toEqual({ source: 'minecraft', observedAt: 100_000, activityId: '1:0:idle', scopeId: '1:0', mode: 'idle' });
  clock.mockReturnValue(103_000);
  bridge.connected = false;
  expect(world.readPerformanceActivity()).toMatchObject({ mode: 'unavailable', observedAt: 103_000 });
  bridge.connected = true;
  Object.assign(world, { connectionGeneration: 2 });
  expect(world.readPerformanceActivity()).toMatchObject({ activityId: '2:0:idle', scopeId: '2:0' });
  Object.assign(world, { connectedServices: {
    profile: { host: cfg.host, port: cfg.port, username: cfg.username, version: cfg.version },
    sdk: { readWorldIdentity: () => ({ revision: 3 }) },
  } });
  expect(world.readPerformanceActivity()).toMatchObject({ activityId: '2:3:idle', scopeId: '2:3' });
  expect(host.events).toEqual([]);
});

it('reports travel only from a real moving native route, never from a stalled or dry-run task', () => {
  const { world, queue, executor, bot } = setup();
  queue.running = { id: 14 };
  const step = { skill: 'goto', at: [0, 60, 0] as [number, number, number] } as const;
  executor.currentStep = step;
  bot.pathfinder.isMoving.mockReturnValue(true);
  expect(world.readPerformanceActivity()?.mode).toBe('busy');
  bot.entity.velocity.x = 0.18;
  expect(world.readPerformanceActivity()).toMatchObject({ mode: 'travel', activityId: '1:0:14', scopeId: '1:0' });
  executor.currentStep = { ...step, dryRun: true };
  expect(world.readPerformanceActivity()?.mode).toBe('busy');
  executor.currentStep = { skill: 'probe', shape: 'line', anchors: [[0, 60, 0]] };
  expect(world.readPerformanceActivity()?.mode).toBe('busy');
});

it('prefers combat, rescue, nearby threats, chat and physical holds to an idle or moving path', () => {
  const { world, bot, queue, clock, combat, reflexes } = setup();
  queue.hold = 'deep fall';
  expect(world.readPerformanceActivity()?.mode).toBe('busy');
  queue.hold = null;
  bot.currentWindow = {};
  expect(world.readPerformanceActivity()?.mode).toBe('busy');
  bot.currentWindow = null;
  bot.isSleeping = true;
  expect(world.readPerformanceActivity()?.mode).toBe('busy');
  bot.isSleeping = false;
  combat.active = true;
  expect(world.readPerformanceActivity()?.mode).toBe('busy');
  combat.active = false;
  reflexes.envActive = true;
  expect(world.readPerformanceActivity()?.mode).toBe('busy');
  reflexes.envActive = false;
  bot.entities[77] = { position: new Vec3(0, 61, 2) };
  Object.assign(world, { proximityBot: bot, proximity: new Map([[77, { kind: 'hostile' }]]) });
  expect(world.readPerformanceActivity()?.mode).toBe('busy');
  bot.entities[77]!.position.x = 20;
  Object.assign(world, { lastPerformanceConversationAt: 100_000 });
  expect(world.readPerformanceActivity()?.mode).toBe('busy');
  clock.mockReturnValue(116_000);
  expect(world.readPerformanceActivity()?.mode).toBe('idle');
});

it('uses the bounded readonly IPC and drops rejected reads', async () => {
  const cfg = structuredClone(MINECRAFT_DEFAULTS) as MinecraftConfigSection;
  const proxy = new MinecraftWorldProxy({ cfg });
  const sample = { source: 'minecraft', observedAt: 100_000, activityId: '1:0:idle', scopeId: '1:0', mode: 'idle' };
  const rpc = vi.fn().mockResolvedValue(sample);
  Object.assign(proxy, { ready: true, rpc });
  expect(await proxy.readPerformanceActivity()).toBeNull();
  expect(rpc).not.toHaveBeenCalled();
  cfg.performanceActivity = { enabled: true };
  expect(await proxy.readPerformanceActivity()).toEqual(sample);
  expect(rpc).toHaveBeenCalledWith({ kind: 'performance-activity' }, 800);
  rpc.mockRejectedValueOnce(new Error('disconnected'));
  expect(await proxy.readPerformanceActivity()).toBeNull();
});
