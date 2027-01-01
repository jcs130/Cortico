import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeferredEventSpec } from '../../src/core/types.ts';
import { Cormini } from '../../bots/cormini/persona/persona.ts';
import { makeFakeHarnessApi } from '../core/helpers.ts';

it('checks a deferred tick at delivery and continues scheduling after a skipped tick', async () => {
  class Persona extends Cormini {
    paused = false;
    protected override renderTick(seconds: number) {
      return this.paused ? null : super.renderTick(seconds);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'deferred-tick-'));
  vi.useFakeTimers();
  const pending: DeferredEventSpec['render'][] = [];
  const persona = new Persona({ memoryDir: dir, tickDelayMs: () => 60_000, tickMaxBackoff: 1 });
  persona.attach(makeFakeHarnessApi({ injectDeferred: (_, render) => pending.push(render) }));
  try {
    persona.startRhythm();
    await vi.advanceTimersByTimeAsync(60_000);
    persona.paused = true;
    expect(await pending.shift()!()).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    persona.paused = false;
    expect(await pending.shift()!()).toContain('2 分钟');
  } finally {
    persona.stopRhythm();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});
