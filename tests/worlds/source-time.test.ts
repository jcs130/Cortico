import { describe, expect, it } from 'vitest';
import { delayedSourceText, sourceTimeRange } from '../../src/worlds/source-time.ts';

describe('delayed event source times', () => {
  it('keeps original dates over midnight and a late-cursor source with an earlier clock', () => {
    const yesterday = '2026-11-30T23:59:57.251+08:00';
    const today = '2026-12-01T00:00:01.391+08:00';
    const observed = sourceTimeRange([today, 'invalid', yesterday]);
    expect(observed).toEqual({ from: yesterday, to: today });
    expect(delayedSourceText('留言', observed, Date.parse('2026-12-01T00:00:17+08:00')))
      .toBe('[较早收到：2026-11-30T23:59:57+08:00 至 2026-12-01T00:00:01+08:00] 留言');
  });
  it('leaves immediately delivered and unknown-time text exactly as before', () => {
    const time = '2026-12-01T00:00:12+08:00';
    expect(delayedSourceText('留言', sourceTimeRange([time]), Date.parse(time) + 800)).toBe('留言');
    expect(delayedSourceText('留言', sourceTimeRange(['?']), Date.now())).toBe('留言');
  });
});
