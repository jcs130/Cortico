import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeferredEventSpec, WorldHandoffState } from '../../src/core/types.ts';
import { CortiV, DEFAULT_DREAM_POLICY } from '../../bots/cortiv/persona/persona.ts';
import { makeFakeHarnessApi } from '../core/helpers.ts';

const world = 'mc-task-agent';
const empty = { scope: null, pending: [], blockers: [], receipts: [] };
const waiting = { ...empty, connectionPending: true };
const ready = { ...empty, scope: 'server/world' };
const states = new Map<string, WorldHandoffState>();
const pending: DeferredEventSpec['render'][] = [];
let bot: CortiV;
let dir: string;

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'connection-tick-'));
  states.clear();
  states.set(world, waiting);
  pending.length = 0;
  bot = new CortiV({
    memoryDir: dir, tickDelayMs: () => 60_000, tickMaxBackoff: 1,
    dreamPolicy: () => ({ ...DEFAULT_DREAM_POLICY, enabled: false }),
  });
  bot.attach(makeFakeHarnessApi({
    injectDeferred: (kind, render) => { if (kind === 'tick') pending.push(render); },
    visibleHandoffStates: () => states,
  }));
  bot.startRhythm();
});

afterEach(() => {
  bot.stopRhythm();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function tick() {
  await vi.advanceTimersByTimeAsync(60_000);
  return pending.shift()!();
}

it('keeps three idle opportunities across a fourteen tick reconnect', async () => {
  const kept = [];
  for (let i = 0; i < 14; i++) if (await tick() !== null) kept.push(i);
  expect(kept).toEqual([0, 5, 10]);
});

it('takes a fresh reading when the tick is delivered after login', async () => {
  expect(await tick()).toContain('自动连接');
  expect(await tick()).toBeNull();
  await vi.advanceTimersByTimeAsync(60_000);
  states.set(world, ready);
  expect(await pending.shift()!()).toBe('[system] 已安静 3 分钟。');
  states.set(world, waiting);
  expect(await tick()).toContain('自动连接');
});

it('keeps normal pacing for missing and stale samples or another scoped activity', async () => {
  await tick();
  states.set(world, empty);
  expect(await tick()).toBeTruthy();
  expect(await tick()).toBeTruthy();
  states.set(world, waiting);
  states.set('other', ready);
  expect(await tick()).toBeTruthy();
  expect(await tick()).toBeTruthy();
  states.clear();
  expect(await tick()).toBeTruthy();
});

it('preserves external delivery and the next opportunity after a message', async () => {
  await tick();
  expect(await tick()).toBeNull();
  const e = { cursor: 1, type: 'chat.message', ts: new Date().toISOString(),
    source: 'chat', origin: 'external' as const, text: 'hi' };
  bot.onDelivery({ events: [e] });
  expect(await tick()).toContain('已安静 1 分钟');
  expect(await tick()).toBeNull();
  bot.onDelivery({ events: [{ ...e, type: 'console.message', source: 'console', origin: 'internal', cursor: 2 }] });
  expect(await tick()).toContain('自动连接');
});
