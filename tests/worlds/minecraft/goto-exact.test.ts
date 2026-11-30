import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pathfinder from 'mineflayer-pathfinder';
import { Executor, parseScoutSteps, parseSteps, type TaskReport } from '../../../src/worlds/minecraft/executor.ts';
import { minecraftSkillHelp } from '../../../src/worlds/minecraft/skills.ts';
import { combatBot, log, nextTaskId, V, waitUntil, type FakeGoal } from './executor-harness.ts';

describe('goto 的精确落脚格', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
  afterEach(() => vi.useRealTimers());

  const step = { skill: 'goto', at: [4, 65, 0], exact: true };

  function submit(exec: Executor, parsed: ReturnType<typeof parseSteps>) {
    if ('error' in parsed) throw new Error(parsed.error);
    exec.submit(parsed.steps);
  }

  it('动作和试算都接收 exact:true，二维坐标必须补完整脚格', () => {
    expect(parseSteps([step])).toEqual({ steps: [step] });
    expect(parseScoutSteps([step])).toEqual({ steps: [{ ...step, dryRun: true }] });
    expect(parseSteps([{ ...step, at: [4, 0] }])).toMatchObject({ error: expect.stringContaining('[x,y,z]') });
    expect(parseSteps([{ ...step, exact: 'true' }])).toMatchObject({ error: expect.stringContaining('布尔值') });
    expect(minecraftSkillHelp('goto', false)).toContain('exact:true');
  });

  function rig(landing: V) {
    const bot = combatBot({});
    const walked: FakeGoal[] = [];
    bot.pathfinder.goto = async goal => {
      walked.push(goal);
      bot.entity.position = landing;
    };
    const reports: TaskReport[] = [];
    const probed: Array<FakeGoal | undefined> = [];
    const exec = new Executor({
      getBot: () => bot as never,
      report: report => reports.push(report),
      log,
      nextId: nextTaskId(),
      probeRoutes: (_at, goal) => {
        probed.push(goal as FakeGoal | undefined);
        return [{ profile: 'style', status: 'complete', steps: 4, place: 0, breaks: 0, endDist: 0 }];
      },
    });
    return { bot, exec, probed, reports, walked };
  }

  it('试算与执行都以同一个目标脚格为准，试算保持原地', async () => {
    const { bot, exec, probed, reports, walked } = rig(new V(4.6, 65.1, 0.2));
    submit(exec, parseScoutSteps([step]));
    await waitUntil(() => reports.length === 1);
    expect(reports[0].kind).toBe('done');
    expect(bot.entity.position).toEqual(new V(0.5, 64, 0.5));
    expect(walked).toHaveLength(0);

    submit(exec, parseSteps([step]));
    await waitUntil(() => reports.length === 2);
    expect(reports[1].kind).toBe('done');
    expect(reports[1].text).toContain('到了 (4, 65, 0)');
    expect(walked[0]).toBeInstanceOf(pathfinder.goals.GoalBlock);
    expect(probed[0]).toEqual(walked[0]);
    expect(probed[1]).toBe(walked[0]);
  });

  it('走到目标下方一格时，精确落脚受阻，普通邻格目标可完成', async () => {
    const { exec, probed, reports, walked } = rig(new V(4.5, 64, 0.5));
    submit(exec, parseSteps([{ ...step, expect: { near: [4, 65, 0] } }]));
    await waitUntil(() => reports.length === 1);
    expect(reports[0].kind).toBe('blocked');
    expect(reports[0].text).toContain('实测脚格 (4, 64, 0)');
    expect(probed[1]).toBe(walked[0]);

    submit(exec, parseSteps([{ ...step, exact: false }]));
    await waitUntil(() => reports.length === 2);
    expect(reports[1].kind).toBe('done');
    expect(walked[1]).toBeInstanceOf(pathfinder.goals.GoalNear);
  });
});
