import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Aborted, SkillBlocked, type SkillContext } from '../../../src/worlds/minecraft/skill-context.ts';
import { skillCraft } from '../../../src/worlds/minecraft/skills-craft.ts';
import { gotoGoal } from '../../../src/worlds/minecraft/travel.ts';

vi.mock('../../../src/worlds/minecraft/travel.ts', async original => ({
  ...await original<typeof import('../../../src/worlds/minecraft/travel.ts')>(),
  gotoGoal: vi.fn(),
}));

const walk = vi.mocked(gotoGoal);
const target = new Vec3(-690, 46, 437);
const wet = new Vec3(-682, 49, 429);
const dry = new Vec3(-684, 49, 427);
const failed = () => new SkillBlocked('走不过去：10 秒未推进');
const stonePickaxe = { skill: 'craft', item: 'stone_pickaxe', count: 1 } as const;
const ids = {
  cobblestone: { id: 1, name: 'cobblestone' },
  stick: { id: 2, name: 'stick' },
  stone_pickaxe: { id: 3, name: 'stone_pickaxe' },
};

function rig(initiallyWet = true) {
  const entity = { position: (initiallyWet ? wet : dry).clone(), onGround: !initiallyWet };
  const station = { name: 'crafting_table', position: target };
  const items = [
    { name: 'cobblestone', type: 1, count: 3 },
    { name: 'stick', type: 2, count: 2 },
  ];
  const craft = vi.fn<Bot['craft']>(async () => { items.push({ name: 'stone_pickaxe', type: 3, count: 1 }); });
  const bot = {
    entity, craft, equip: vi.fn(),
    game: { dimension: 'overworld' },
    registry: {
      blocksByName: { crafting_table: { id: 164 } }, itemsByName: ids,
      items: Object.fromEntries(Object.values(ids).map(item => [item.id, item])),
    },
    inventory: { items: () => items },
    findBlocks: () => [target],
    blockAt: (position: Vec3) => position.equals(target) ? station : { name: 'air' },
    canSeeBlock: () => false,
    recipesAll: () => [{
      result: { id: 3, count: 1 }, requiresTable: true,
      ingredients: [{ id: 1 }, { id: 1 }, { id: 1 }, { id: 2 }, { id: 2 }],
    }],
  } as unknown as Bot;
  const swimToBank = vi.fn<NonNullable<SkillContext['swimToBank']>>().mockResolvedValue({
    outcome: 'arrived', reason: null,
  });
  const ctx = {
    aborted: () => false, escape: { active: false, waterRoute: false }, swimToBank,
    wetApproachPosition: () => entity.onGround ? null : entity.position.clone(),
    readWaterStatus: () => ({
      headWet: false, bodyWet: !entity.onGround, dryFooting: entity.onGround,
      oxygen: 20, oxygenFresh: true, progressingSwim: false,
    }),
  } as unknown as SkillContext;
  return { bot, ctx, entity, craft, station, swimToBank };
}

beforeEach(() => { walk.mockReset(); });

describe('working station approach from water', () => {
  it('only crafts after verified dry footing and one repeat of the original workplace approach', async () => {
    const { bot, ctx, entity, craft, station, swimToBank } = rig();
    walk.mockRejectedValueOnce(failed()).mockImplementationOnce(async () => {
      expect(entity.onGround).toBe(true);
      expect(ctx.escape.waterRoute).toBe(false);
    });
    swimToBank.mockImplementationOnce(async () => {
      expect(ctx.escape).toMatchObject({ active: true, waterRoute: true });
      expect(craft).not.toHaveBeenCalled();
      entity.onGround = true;
      entity.position = dry.clone();
      return { outcome: 'arrived', reason: null };
    });
    await expect(skillCraft(bot, stonePickaxe, ctx)).resolves.toContain('石镐×1');
    expect(walk).toHaveBeenCalledTimes(2);
    expect(walk.mock.calls[0][1]).toEqual(walk.mock.calls[1][1]);
    expect(swimToBank).toHaveBeenCalledTimes(1);
    expect(craft).toHaveBeenCalledTimes(1);
    expect(craft.mock.calls[0]?.[2]).toBe(station);
  });

  it('handles arrival into water during an approach and returns the original blocked route without crafting', async () => {
    const { bot, ctx, entity, craft, swimToBank } = rig(false);
    walk.mockImplementationOnce(async () => {
      entity.onGround = false;
      entity.position = wet.clone();
      throw failed();
    });
    swimToBank.mockResolvedValueOnce({ outcome: 'blocked', reason: 'no_loaded_bank_route' });
    await expect(skillCraft(bot, stonePickaxe, ctx)).rejects.toThrow(/no_loaded_bank_route.*surface.*10 秒/u);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(swimToBank).toHaveBeenCalledTimes(1);
    expect(craft).not.toHaveBeenCalled();
  });

  it('does not trust an arrived label while the body remains in water', async () => {
    const { bot, ctx, craft, swimToBank } = rig();
    walk.mockRejectedValueOnce(failed());
    await expect(skillCraft(bot, stonePickaxe, ctx)).rejects.toThrow('未确认干燥落脚');
    expect(swimToBank).toHaveBeenCalledTimes(1);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(craft).not.toHaveBeenCalled();
  });

  it('does not transit or retry the interaction after a world change during swim', async () => {
    const { bot, ctx, craft, swimToBank } = rig();
    walk.mockRejectedValueOnce(failed());
    swimToBank.mockImplementationOnce(async () => {
      bot.game.dimension = 'the_nether';
      return { outcome: 'arrived', reason: null };
    });
    await expect(skillCraft(bot, stonePickaxe, ctx)).rejects.toBeInstanceOf(Aborted);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(craft).not.toHaveBeenCalled();
  });

  it('does not reuse a station across a same-dimension realm revision', async () => {
    const { bot, ctx, entity, craft, swimToBank } = rig();
    let scope = '1:world_new:1';
    ctx.navigationScope = () => scope;
    walk.mockRejectedValueOnce(failed());
    swimToBank.mockImplementationOnce(async () => {
      scope = '1:world_north:2';
      entity.onGround = true;
      return { outcome: 'arrived', reason: null };
    });
    await expect(skillCraft(bot, stonePickaxe, ctx)).rejects.toBeInstanceOf(Aborted);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(craft).not.toHaveBeenCalled();
  });

  it('does not recover again when the retry is blocked', async () => {
    const { bot, ctx, entity, craft, swimToBank } = rig();
    walk.mockRejectedValue(failed());
    swimToBank.mockImplementationOnce(async () => {
      entity.onGround = true;
      return { outcome: 'arrived', reason: null };
    });
    await expect(skillCraft(bot, stonePickaxe, ctx)).rejects.toThrow('10 秒未推进');
    expect(swimToBank).toHaveBeenCalledTimes(1);
    expect(walk).toHaveBeenCalledTimes(2);
    expect(craft).not.toHaveBeenCalled();
  });
});
