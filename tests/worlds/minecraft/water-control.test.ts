import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Vec3 } from 'vec3';
import { Executor, type TaskReport } from '../../../src/worlds/minecraft/executor.ts';
import type { SkillContext } from '../../../src/worlds/minecraft/skill-context.ts';
import { parseScoutSteps, parseSteps } from '../../../src/worlds/minecraft/skills.ts';
import { V, combatBot, log, nextTaskId, waitUntil } from './executor-harness.ts';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function rig(options: Partial<ConstructorParameters<typeof Executor>[0]> = {}) {
  const bot = combatBot({});
  const reports: TaskReport[] = [];
  const exec = new Executor({
    getBot: () => bot as never,
    report: row => reports.push(row),
    log,
    nextId: nextTaskId(),
    ...options,
  });
  return { bot, exec, reports };
}

it('passes the resolved underwater feet and oxygen reserve to the shared body controller', async () => {
  const { exec, reports, bot } = rig({
    swimToTarget: async (_bot, { at, reserveOxygen, maxDurationMs }) => {
      expect(at).toEqual([2, 60, 1]);
      expect(reserveOxygen).toBe(8);
      expect(maxDurationMs).toBe(9_000);
      expect(exec.waterRouteActive).toBe(false);
      bot.entity.position = new V(2.5, 60, 1.5);
      return { outcome: 'arrived', reason: null, position: bot.entity.position, plan: null };
    },
  });
  const parsed = parseSteps([{ skill: 'swim', at: ['~2', '~-4', '~1'], reserveOxygen: 8, maxDurationMs: 9_000 }]);
  if (!('steps' in parsed)) throw new Error(parsed.error);
  exec.submit(parsed.steps);
  await waitUntil(() => reports.length === 1);
  expect(reports[0]).toMatchObject({ kind: 'done', text: expect.stringContaining('沿水路游到 (2, 60, 1)') });
});

it('reports a failed scout preview truthfully and rejects cross-dimension swim before dispatch', async () => {
  const swim = vi.fn<NonNullable<SkillContext['swimToTarget']>>();
  swim.mockResolvedValue({ outcome: 'preview', reason: 'no_loaded_route', position: null,
    plan: { complete: false, waypoints: [], estimatedMs: null } });
  const { exec, reports, bot } = rig({ swimToTarget: swim });
  const parsed = parseScoutSteps([{ skill: 'swim', at: [1, 61, 0] }]);
  if (!('steps' in parsed)) throw new Error(parsed.error);
  exec.submit(parsed.steps);
  await waitUntil(() => reports.length === 1);
  expect(swim.mock.calls[0][1].dryRun).toBe(true);
  expect(reports[0]).toMatchObject({ kind: 'blocked', text: expect.stringContaining('no_loaded_route') });
  exec.submit([{ skill: 'swim', at: [1, 61, 0], dimension: 'the_nether',
    reserveOxygen: 6, maxDurationMs: 45_000 }]);
  await waitUntil(() => reports.length === 2);
  expect(reports[1]).toMatchObject({ kind: 'blocked', text: expect.stringContaining('当前在主世界') });
  expect(swim).toHaveBeenCalledTimes(1);
  expect(bot.entity.position).toEqual(new V(0.5, 64, 0.5));
});

it('a borrowed swim invalidated by a teleport ends the batch, leaves the new controls alone, and admits another job', async () => {
  let scope = 'before';
  const { bot, exec, reports } = rig({
    navigationScope: () => scope,
    swimToTarget: async (_bot, options) => {
      await Promise.resolve();
      scope = 'after';
      expect(options.aborted()).toBe(true);
      bot.setControlState('jump', true);
      return { outcome: 'aborted', reason: 'cancelled', position: null, plan: null };
    },
  });
  exec.submit([
    { skill: 'swim', at: [0, 60, 0], reserveOxygen: 6, maxDurationMs: 10_000 },
    { skill: 'chat', text: 'stale batch tail' },
  ]);
  await waitUntil(() => reports.length === 1);
  expect(reports[0]).toMatchObject({ kind: 'cancelled', text: expect.stringContaining('身体或世界发生变化') });
  expect(exec.bodyActive).toBe(false);
  expect(bot.controls.at(-1)).toEqual(['jump', true]);
  exec.submit([{ skill: 'chat', text: 'new task' }]);
  await waitUntil(() => reports.length === 2);
  expect(bot.said).toEqual(['new task']);
});

it('ends a bobbing path before the dry stall timer, recovers once, and resumes the original destination', async () => {
  let wet = true;
  const visits: unknown[] = [];
  const { exec, bot, reports } = rig({
    wetApproachPosition: () => wet
      ? new Vec3(bot.entity.position.x, bot.entity.position.y, bot.entity.position.z) : null,
    swimToBank: async () => {
      expect(visits).toHaveLength(1);
      expect(pathfinder.goal).toBeNull();
      wet = false;
      bot.entity.position = new V(2.5, 64, 0.5);
      return { outcome: 'arrived', reason: null };
    },
  });
  type Target = Parameters<typeof bot.pathfinder.goto>[0];
  let release: (() => void) | undefined;
  const pathfinder = {
    ...bot.pathfinder,
    goal: null as Target | null,
    setGoal(target: Target | null) {
      this.goal = target;
      if (!target) release?.();
    },
    goto(target: Target) {
      this.goal = target;
      visits.push(target);
      if (wet) return new Promise<void>(resolve => { release = resolve; });
      bot.entity.position = new V(20.5, 64, 0.5);
      return Promise.resolve();
    },
  };
  Object.assign(bot, { pathfinder });
  exec.submit([{ skill: 'goto', at: [20, 64, 0], exact: true }]);
  for (let tick = 0; tick < 13; tick++) {
    if (wet) bot.entity.position.y = tick % 2 === 0 ? 63.7 : 64;
    await vi.advanceTimersByTimeAsync(200);
  }
  expect(reports[0]).toMatchObject({ kind: 'done', text: expect.stringContaining('先从水中登岸') });
  expect(visits).toHaveLength(2);
  expect(visits[1]).toBe(visits[0]);
});
