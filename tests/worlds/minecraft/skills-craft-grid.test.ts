import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { gridCraftBot, makeExecutorOn, waitUntil } from './executor-harness.ts';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('reports the actual starter stock before opening an explicit crafting grid', async () => {
  const bot = gridCraftBot({ tableNearby: true });
  const findTable = vi.spyOn(bot, 'findBlocks');
  const { exec, reports } = makeExecutorOn(bot);
  exec.submit([{
    skill: 'craft', count: 1,
    grid: [['charcoal', 'charcoal', 'charcoal'], ['charcoal', 'charcoal', 'stick']],
  }]);
  await waitUntil(() => reports.length === 1);

  expect(reports[0].kind).toBe('blocked');
  expect(reports[0].text).toContain('木炭需 5、有 4');
  expect(reports[0].text).toContain('未动合成格');
  expect(bot.seen).toEqual([]);
  expect(findTable).not.toHaveBeenCalled();
});

it('leaves custom recipes to the server and points ordinary crafting at the item resolver when no output appears', async () => {
  const bot = gridCraftBot();
  const attempt = vi.spyOn(bot, 'craft');
  attempt.mockRejectedValueOnce(Object.assign(new Error('服务端没有给出产物'), { code: 'CRAFT_RESULT_MISSING' }));
  const { exec, reports } = makeExecutorOn(bot);
  const custom = { skill: 'craft' as const, count: 1, grid: [['charcoal'], ['stick']] };
  exec.submit([custom]);
  await waitUntil(() => reports.length === 1);

  expect(reports[0].kind).toBe('blocked');
  expect(reports[0].text).toContain('服务端没有给出产物');
  expect(reports[0].text).toContain('craft 的 item 指定产物');
  expect(attempt).toHaveBeenCalledTimes(1);

  exec.submit([custom]);
  await waitUntil(() => reports.length === 2);
  expect(reports[1].kind).toBe('done');
  expect(reports[1].text).toContain('合成出来:火把×4');
  expect(bot.seen).toHaveLength(1);
});
