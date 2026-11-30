import { createRequire } from 'node:module';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canReachDig } from '../../../src/worlds/minecraft/dig-sight.ts';
import { combatBot, makeExecutorOn, waitUntil } from './executor-harness.ts';

const req = createRequire(createRequire(import.meta.url).resolve('mineflayer/package.json'));
const registry = req('prismarine-registry')('1.21.11');
const World = req('prismarine-world')(registry);
const Chunk = req('prismarine-chunk')(registry);
const stone = registry.blocksByName.stone.defaultState;
const air = registry.blocksByName.air.defaultState;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function spiralRock() {
  const world = new World(null).sync;
  for (const x of [-1, 0]) {
    for (const z of [-1, 0]) world.setColumn(x, z, new Chunk({ minY: -64, worldHeight: 384 }));
  }
  for (const x of [-1, 0, 1]) {
    for (const z of [-1, 0, 1]) world.setBlockStateId(new Vec3(x, 62, z), stone);
  }
  for (const y of [63, 64, 65]) world.setBlockStateId(new Vec3(1, y, 0), stone);
  const base = combatBot({});
  const dug: string[] = [];
  const pick = { type: registry.itemsByName.stone_pickaxe.id as number, count: 1, name: 'stone_pickaxe' };
  const bot = Object.assign(base, {
    registry, world,
    inventory: { items: () => [pick] },
    heldItem: pick,
    blockAt: (position: Vec3) => world.getBlock(position),
    canDigBlock: () => true,
    digTime: () => 10,
    stopDigging() {},
    async dig(block: NonNullable<ReturnType<Bot['blockAt']>>) {
      if (!canReachDig(bot as unknown as Bot, block)) throw Error('occluded');
      dug.push(block.position.toString());
      world.setBlockStateId(block.position, air);
    },
    cortiCanReachDig: (block: NonNullable<ReturnType<Bot['blockAt']>>) => canReachDig(bot as unknown as Bot, block),
  });
  return { bot, dug, world };
}

it('opens visible faces before the lower spiral step and keeps its supporting floor', async () => {
  const { bot, dug, world } = spiralRock();
  expect(bot.canDigBlock()).toBe(true);
  expect(bot.cortiCanReachDig(world.getBlock(new Vec3(1, 63, 0)))).toBe(false);
  expect(bot.cortiCanReachDig(world.getBlock(new Vec3(1, 65, 0)))).toBe(true);

  const { exec, reports } = makeExecutorOn(bot);
  exec.submit([{ skill: 'tunnel', at: [0, 63, 0], spiral: true }]);
  await waitUntil(() => reports.length === 1);

  expect(reports[0].kind, reports[0].text).toBe('done');
  expect(dug).toEqual(['(1, 65, 0)', '(1, 64, 0)', '(1, 63, 0)']);
  expect(bot.entity.position).toMatchObject({ x: 1, y: 63, z: 0 });
  expect(world.getBlock(new Vec3(1, 62, 0)).name).toBe('stone');
});

it('keeps the requested column when a previous near goal ends one block over', async () => {
  const { bot, dug } = spiralRock();
  const { exec, reports } = makeExecutorOn(bot);
  exec.submit([{ skill: 'tunnel', at: [0, 63, 1], spiral: true }]);
  await waitUntil(() => reports.length === 1);

  expect(reports[0].kind).toBe('blocked');
  expect(reports[0].text).toContain('人在 (0, 64, 0)');
  expect(reports[0].text).toContain('先确认站到 (0, 64, 1)');
  expect(reports[0].text).toContain('at:["~",63,"~"]');
  expect(dug).toEqual([]);
});

it('stops on water entering the stair before opening the lower foot or moving', async () => {
  const { bot, dug, world } = spiralRock();
  const dig = bot.dig;
  bot.dig = async block => {
    await dig(block);
    world.setBlockStateId(new Vec3(1, 64, 0), registry.blocksByName.water.defaultState);
  };
  const { exec, reports } = makeExecutorOn(bot);
  exec.submit([{ skill: 'tunnel', at: [0, 63, 0], spiral: true }]);
  await waitUntil(() => reports.length === 1);

  expect(reports[0].kind).toBe('blocked');
  expect(reports[0].text).toContain('碰上水');
  expect(dug).toEqual(['(1, 65, 0)']);
  expect(bot.entity.position).toMatchObject({ x: 0.5, y: 64, z: 0.5 });
  expect(world.getBlock(new Vec3(1, 63, 0)).name).toBe('stone');
});
