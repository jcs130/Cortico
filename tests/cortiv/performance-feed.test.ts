import { afterEach, expect, it, vi } from 'vitest';
import type { World } from '../../src/core/types.ts';
import { performanceFeed } from '../../bots/cortiv/performance-feed.ts';

const world = (value: { id: string } & Record<string, unknown>) => value as unknown as World;
afterEach(() => vi.useRealTimers());

it('only reads the configured Minecraft source and sends transient facts to the stage', async () => {
  vi.useFakeTimers();
  const value = { source: 'minecraft', mode: 'idle', observedAt: 5_000, activityId: '1:idle' };
  const read = vi.fn().mockResolvedValue(value);
  const unrelated = vi.fn();
  const publish = vi.fn();
  let enabled = false;
  const feed = performanceFeed([
    world({ id: 'minecraft', readPerformanceActivity: read }),
    world({ id: 'other', readPerformanceActivity: unrelated, publishPerformanceActivity: unrelated }),
    world({ id: 'avatar-stage', publishPerformanceActivity: publish }),
  ], () => enabled);
  feed.start();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).not.toHaveBeenCalled();
  enabled = true;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledWith(value);
  expect(unrelated).not.toHaveBeenCalled();
  feed.stop();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledOnce();
});

it('does not queue slow reads and drops the old observation on teardown', async () => {
  vi.useFakeTimers();
  let resolve!: (value: unknown) => void;
  const read = vi.fn().mockReturnValue(new Promise(done => { resolve = done; }));
  const publish = vi.fn();
  const feed = performanceFeed([
    world({ id: 'minecraft', readPerformanceActivity: read }),
    world({ id: 'avatar-stage', publishPerformanceActivity: publish }),
  ], () => true);
  feed.start();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(read).toHaveBeenCalledOnce();
  feed.stop();
  resolve({ mode: 'travel' });
  await vi.advanceTimersByTimeAsync(1);
  expect(publish).not.toHaveBeenCalled();
});

it('invalidates a previous idle sample when the body query fails', async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockResolvedValueOnce({ mode: 'idle' }).mockRejectedValue(new Error('engine disconnected'));
  const publish = vi.fn();
  const feed = performanceFeed([
    world({ id: 'minecraft', readPerformanceActivity: read }),
    world({ id: 'avatar-stage', publishPerformanceActivity: publish }),
  ], () => true);
  feed.start();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(publish.mock.calls).toEqual([[{ mode: 'idle' }], [expect.objectContaining({ source: 'minecraft', mode: 'unavailable' })]]);
  feed.stop();
});
