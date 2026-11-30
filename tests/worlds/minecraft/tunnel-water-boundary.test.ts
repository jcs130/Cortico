import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Executor, type SkillCall, type TaskReport } from '../../../src/worlds/minecraft/executor.ts';
import { type SkillContext } from '../../../src/worlds/minecraft/skill-context.ts';
import { combatBot, log, nextTaskId, V, waitUntil } from './executor-harness.ts';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function rig(options: { wet: boolean | null; liquid?: 'water' | 'lava'; hasSdk?: boolean }) {
  const bot = combatBot({});
  const { liquid = 'water', hasSdk = true } = options;
  let bodyWet = options.wet;
  const dig = vi.fn();
  const originalGoto = vi.spyOn(bot.pathfinder, 'goto');
  Object.assign(bot, {
    dig,
    blockAt: (at: V) => ({
      name: at.x === 1 && at.y === 63 && at.z === 0 ? liquid : 'stone',
      position: at.clone(),
      boundingBox: at.x === 1 && at.y === 63 && at.z === 0 ? 'empty' : 'block',
    }),
  });
  const swimToBank = vi.fn<NonNullable<SkillContext['swimToBank']>>();
  const reports: TaskReport[] = [];
  const exec = new Executor({
    getBot: () => bot as never,
    report: row => reports.push(row),
    log,
    nextId: nextTaskId(),
    ...(hasSdk ? {
      swimToBank,
      readWaterStatus: () => ({
        headWet: bodyWet, bodyWet, dryFooting: bodyWet === false,
        oxygen: 18, oxygenFresh: true, progressingSwim: false,
      }),
    } : {}),
  });
  function land() {
    bodyWet = false;
    bot.entity.position = new V(.5, 64, 1.5);
  }
  async function run(expectation?: SkillCall['expect']) {
    exec.submit([
      { skill: 'tunnel', at: [2, 64, 0], ...(expectation ? { expect: expectation } : {}) },
      { skill: 'chat', text: 'tunnel finished', needs: [1] },
    ]);
    await waitUntil(() => reports.length === 1);
    return reports[0];
  }
  return { bot, dig, exec, land, originalGoto, run, swimToBank };
}

it.each([false, true])('recovers once without completing the flooded tunnel (explicit expectation: %s)', async explicit => {
  const r = rig({ wet: true });
  r.swimToBank.mockImplementationOnce(async (_bot, options) => {
    expect(options.maxDurationMs).toBe(8_000);
    expect(options.aborted()).toBe(false);
    expect(r.exec.waterRouteActive).toBe(true);
    expect(r.dig).not.toHaveBeenCalled();
    r.land();
    return { outcome: 'arrived', reason: null };
  });

  const report = await r.run(explicit ? { near: [2, 64, 0], within: 3 } : undefined);

  expect(report.kind).toBe('blocked');
  expect(report.text).toContain('通道挖了 0/2 步,人在 (0, 64, 0)');
  expect(report.text).toContain('已经登岸并在 (0, 64, 1) 干燥落脚，原挖掘仍受阻');
  if (explicit) expect(report.text).toContain('这个条件现在本来就是满足的');
  expect(r.swimToBank).toHaveBeenCalledTimes(1);
  expect(r.exec.waterRouteActive).toBe(false);
  expect(r.originalGoto).not.toHaveBeenCalled();
  expect(r.dig).not.toHaveBeenCalled();
  expect(r.bot.said).toEqual([]);
});

it('keeps a failed swim honest and does not retry the flooded work', async () => {
  const r = rig({ wet: true });
  r.swimToBank.mockResolvedValueOnce({ outcome: 'blocked', reason: 'no_loaded_bank_route' });

  const report = await r.run();

  expect(report.kind).toBe('blocked');
  expect(report.text).toContain('停止挖掘，未确认登岸（no_loaded_bank_route）');
  expect(r.swimToBank).toHaveBeenCalledTimes(1);
  expect(r.exec.waterRouteActive).toBe(false);
  expect(r.bot.said).toEqual([]);
});

it('requires fresh physical footing after the SDK returns arrived', async () => {
  const r = rig({ wet: true });
  r.swimToBank.mockResolvedValueOnce({ outcome: 'arrived', reason: null });

  const report = await r.run();

  expect(report.kind).toBe('blocked');
  expect(report.text).toContain('未确认登岸');
  expect(report.text).not.toContain('已经登岸');
  expect(r.swimToBank).toHaveBeenCalledTimes(1);
  expect(r.bot.said).toEqual([]);
});

it.each([
  { wet: false },
  { wet: null },
  { wet: true, liquid: 'lava' as const },
  { wet: true, hasSdk: false },
])('preserves the native stop when recovery is inapplicable %j', async options => {
  const r = rig(options);

  const report = await r.run();

  expect(report.kind).toBe('blocked');
  expect(r.swimToBank).not.toHaveBeenCalled();
  expect(r.originalGoto).not.toHaveBeenCalled();
  expect(r.dig).not.toHaveBeenCalled();
  expect(r.bot.said).toEqual([]);
});
