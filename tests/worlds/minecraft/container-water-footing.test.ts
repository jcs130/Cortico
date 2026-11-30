import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openNearbyContainer } from '../../../src/worlds/minecraft/containers.ts';
import { Aborted, SkillBlocked, type SkillContext } from '../../../src/worlds/minecraft/skill-context.ts';
import { skillStow } from '../../../src/worlds/minecraft/skills-container.ts';
import { gotoGoal, reachCell } from '../../../src/worlds/minecraft/travel.ts';

vi.mock('../../../src/worlds/minecraft/travel.ts', async original => ({
  ...await original<typeof import('../../../src/worlds/minecraft/travel.ts')>(),
  gotoGoal: vi.fn(),
  reachCell: vi.fn(),
}));

const walk = vi.mocked(gotoGoal);
const reach = vi.mocked(reachCell);
const target = { x: 5, y: 64, z: 0, name: 'chest' };
const targets = [5, 6, 7].map(x => new Vec3(x, 64, 0));
const stuck = () => new SkillBlocked('十秒未推进');

function fixture() {
  const entity = { position: new Vec3(0.25, 64.25, 0.5), onGround: false };
  const opened = { id: 1 };
  const openContainer = vi.fn().mockResolvedValue(opened);
  const visible = vi.fn().mockReturnValue(false);
  const blockAt = (p: Vec3) => {
    const loc = p.floored();
    if (targets.some(candidate => candidate.equals(loc))) return { name: 'chest', position: loc };
    return { name: loc.y === 64 && loc.x < 4 ? 'water' : 'air' };
  };
  const bot = { entity, blockAt, canSeeBlock: visible, openContainer, currentWindow: null,
    game: { dimension: 'overworld' }, registry: { blocksByName: { chest: { id: 12 } }, itemsByName: {} },
    findBlocks: () => targets,
    inventory: { items: () => [{ name: 'cobblestone', count: 1 }] } } as unknown as Bot;
  const ctx = { aborted: () => false, escape: { active: false, waterRoute: false } } as SkillContext;
  return { bot, ctx, entity, opened, openContainer, visible };
}

beforeEach(() => { walk.mockReset(); reach.mockReset(); });

describe('native container approach from water', () => {
  it('recovers after the first stationary wet failure and retries the same target once before opening', async () => {
    const { bot, ctx, entity, opened, openContainer } = fixture();
    walk.mockRejectedValueOnce(stuck()).mockResolvedValueOnce(undefined);
    ctx.swimToBank = vi.fn(async () => {
      expect(ctx.escape).toMatchObject({ active: true, waterRoute: true });
      expect(openContainer).not.toHaveBeenCalled();
      entity.position = new Vec3(4.25, 64, 0.5);
      entity.onGround = true;
      return { outcome: 'arrived' as const, reason: null };
    });
    await expect(openNearbyContainer(bot, target, ctx)).resolves.toBe(opened);
    expect(walk.mock.calls.map(call => call[1])).toEqual([walk.mock.calls[0][1], walk.mock.calls[0][1]]);
    expect(ctx.swimToBank).toHaveBeenCalledTimes(1);
    expect(openContainer).toHaveBeenCalledTimes(1);
    expect(ctx.escape).toMatchObject({ active: false, waterRoute: false });
  });

  it('stops after the first chest if connected recovery is blocked and sends no click', async () => {
    const { bot, ctx, openContainer } = fixture();
    walk.mockRejectedValue(stuck());
    ctx.swimToBank = vi.fn(async () => ({ outcome: 'blocked' as const, reason: 'water_route_unknown' }));
    await expect(skillStow(bot, { skill: 'stow', item: 'cobblestone', count: 1 }, ctx)).rejects.toThrow(/water_route_unknown.*surface/u);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(ctx.swimToBank).toHaveBeenCalledTimes(1);
    expect(openContainer).not.toHaveBeenCalled();
  });

  it('keeps the native route failure and recovery error without trying another chest', async () => {
    const { bot, ctx, openContainer } = fixture();
    walk.mockRejectedValue(stuck());
    ctx.swimToBank = vi.fn(async () => { throw new Error('bank service failed'); });
    await expect(skillStow(bot, { skill: 'stow', item: 'cobblestone', count: 1 }, ctx)).rejects.toThrow(/bank service failed.*十秒未推进/u);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(ctx.swimToBank).toHaveBeenCalledTimes(1);
    expect(openContainer).not.toHaveBeenCalled();
  });

  it('does not recover when the known visible target can be reached directly', async () => {
    const { bot, ctx, opened, visible } = fixture();
    reach.mockResolvedValue(undefined);
    visible.mockReturnValue(true);
    ctx.swimToBank = vi.fn();
    await expect(openNearbyContainer(bot, target, ctx)).resolves.toBe(opened);
    expect(reach).toHaveBeenCalledTimes(1);
    expect(walk).not.toHaveBeenCalled();
    expect(ctx.swimToBank).not.toHaveBeenCalled();
  });

  it('retains dry navigation and unrelated window denials', async () => {
    const { bot, ctx, entity, openContainer } = fixture();
    entity.position = new Vec3(4.25, 64, 0.5);
    entity.onGround = true;
    ctx.swimToBank = vi.fn();
    walk.mockResolvedValue(undefined);
    openContainer.mockRejectedValue(new SkillBlocked('server window refused', [], 'server'));
    await expect(skillStow(bot, { skill: 'stow', item: 'cobblestone', count: 1 }, ctx)).rejects.toThrow('server window refused');
    expect(walk).toHaveBeenCalledTimes(3);
    expect(openContainer).toHaveBeenCalledTimes(3);
    expect(ctx.swimToBank).not.toHaveBeenCalled();
  });

  it('does not act on an old container coordinate if the world changes during recovery', async () => {
    const { bot, ctx, openContainer } = fixture();
    walk.mockRejectedValueOnce(stuck());
    ctx.swimToBank = vi.fn(async () => {
      bot.game.dimension = 'the_nether';
      return { outcome: 'arrived' as const, reason: null };
    });
    await expect(openNearbyContainer(bot, target, ctx)).rejects.toBeInstanceOf(Aborted);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(openContainer).not.toHaveBeenCalled();
  });
});
