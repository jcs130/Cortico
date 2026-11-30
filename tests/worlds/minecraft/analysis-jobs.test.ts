import { setImmediate as nextTick } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { MinecraftAnalysisJobs, type MinecraftAnalysisReceipt, type MinecraftAnalysisWork } from '../../../src/worlds/minecraft/analysis-jobs.ts';

function fixture(deadlineMs?: number) {
  const events: MinecraftAnalysisReceipt[] = [];
  const jobs = new MinecraftAnalysisJobs(receipt => { events.push(receipt); }, deadlineMs);
  const make = (over: Partial<MinecraftAnalysisWork> = {}): MinecraftAnalysisWork => ({
    kind: 'view', scope: 'world#1', subject: 'roof', current: () => true,
    run: async () => 'visible facts', ...over,
  });
  return { jobs, make, events };
}

describe('Minecraft read-only analysis jobs', () => {
  it('acknowledges immediately, deduplicates the same work, and allows a separate lane', async () => {
    const { jobs, make, events } = fixture();
    let finish!: (s: string) => void;
    const review = make({ run: vi.fn(() => new Promise<string>(resolve => { finish = resolve; })) });
    const started = jobs.submit(review);
    if ('error' in started) throw new Error(started.error);
    expect(started.receipt.status).toBe('accepted');
    expect(review.run).not.toHaveBeenCalled();
    expect(jobs.submit(review)).toMatchObject({ reused: true, receipt: { jobId: started.receipt.jobId } });
    expect(jobs.submit(make({ subject: 'another' }))).toHaveProperty('error');
    const other = jobs.submit(make({ kind: 'blueprint' }));
    expect(other).toMatchObject({ receipt: { status: 'accepted' } });
    await nextTick();
    expect(events.map(e => e.kind)).toEqual(['blueprint']);
    expect(jobs.read(started.receipt.jobId)).toMatchObject({ status: 'running' });
    finish('scoped result');
    await nextTick();
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ status: 'completed', text: 'scoped result', jobId: started.receipt.jobId });
  });

  it('does not leak stale observations after a world or blueprint revision changes', async () => {
    const { jobs, make, events } = fixture();
    let current = true;
    let finish!: (s: string) => void;
    const response = jobs.submit(make({
      current: () => current,
      run: () => new Promise<string>(resolve => { finish = resolve; }),
    }));
    await nextTick();
    current = false;
    finish('old room details');
    await nextTick();
    expect(events[0]).toMatchObject({ status: 'stale' });
    expect(events[0].text).not.toContain('old room details');
    if ('receipt' in response) expect(jobs.read(response.receipt.jobId)).toBeNull();
  });

  it('cancels the old connection without introducing an old job receipt into the new connection', async () => {
    const { jobs, make, events } = fixture();
    const old = jobs.submit(make({ run: () => new Promise(() => undefined) }));
    jobs.cancelAll();
    const next = jobs.submit(make({ scope: 'new world' }));
    expect(next).toHaveProperty('receipt');
    await nextTick();
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ status: 'cancelled' });
    if ('receipt' in old) expect(jobs.read(old.receipt.jobId)).toBeNull();
    expect(events[1]).toMatchObject({ status: 'completed' });
  });

  it('recovers a timed-out lane even when the dependency ignores abort', async () => {
    const { jobs, make, events } = fixture(15);
    let finish!: (s: string) => void;
    jobs.submit(make({ run: () => new Promise<string>(resolve => { finish = resolve; }) }));
    await vi.waitFor(() => expect(events[0]).toMatchObject({ status: 'timed_out' }));
    expect(jobs.submit(make())).toHaveProperty('receipt');
    finish('late duplicate');
    await nextTick();
    expect(events).toHaveLength(2);
    expect(events[1].text).not.toContain('late duplicate');
  });
});
