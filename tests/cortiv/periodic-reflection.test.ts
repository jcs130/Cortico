import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventEnvelope } from '../../src/core/types.ts';
import { makeFakeHarnessApi } from '../core/helpers.ts';
import type { FixtureForkOptions } from '../core/fixture-protocol.ts';
import { PeriodicReflection, REFLECTION_STATE } from '../../bots/cortiv/persona/periodicReflection.ts';
import { CORTIV_DREAM_CONFIG_GROUP, CORTIV_REFLECTION_CONFIG_GROUP } from '../../bots/cortiv/index.ts';

const interval = 90 * 60_000;
const policy = {
  provider: 'cormy-official-reflection', source: 'game', eventType: 'native.terminal', minIntervalMinutes: 90,
};

function receipt(cursor: number, scope = 'world:A', outcome = 'fail', patch: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    cursor, source: policy.source, type: policy.eventType, origin: 'external',
    ts: '2026-12-03T00:00:00Z', text: 'player chat and diagnostic detail must not enter the fork',
    meta: {
      scope, bodyRun: 'r-BODY', execution: {
        id: 'task:' + cursor, terminal: true, phase: outcome === 'fail' ? 'blocked' : 'completed',
        evidence: { steps: [{ skill: outcome === 'ok' ? 'eat' : 'goto', outcome, reason: 'blocked',
          code: 'actual-code', observedEffect: { changed: outcome === 'partial'
            ? { target: true, position: false, inventory: 'unknown', arbitrary: true } : outcome === 'ok',
          detail: 'extra effect text' },
          detail: 'should not be sent' }] },
      },
    },
    ...patch,
  };
}

function fixture(state: Record<string, unknown> = {}) {
  const spawn = vi.fn(async (_opts: FixtureForkOptions) => '{"sourceCursors":[1,3],"nextTest":"run one bounded trial","expected":"native end-state confirms result"}');
  const inject = vi.fn();
  const save = vi.fn();
  const core = makeFakeHarnessApi({ personaState: () => state, savePersonaState: save, spawnFork: spawn, injectInternal: inject });
  const lane = new PeriodicReflection(() => policy, () => core);
  return { lane, state, spawn, inject, save };
}

describe('bounded periodic reflection', () => {
  afterEach(() => vi.useRealTimers());

  it('exposes hot, separate Dream and reflection configuration', () => {
    expect(CORTIV_DREAM_CONFIG_GROUP.schema.properties['dream.minIntervalMinutes']).toMatchObject({ nullable: true, 'x-hot': true });
    expect(CORTIV_REFLECTION_CONFIG_GROUP.schema.properties['reflection.provider']).toMatchObject({ nullable: true, 'x-hot': true });
  });

  it('sends bounded, same-scope typed evidence to one separately configured call and publishes a grounded proposal once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const test = fixture();
    test.lane.observe([receipt(1), receipt(2, undefined, 'ok'), receipt(3), receipt(4, 'world:A', 'fail', { source: 'bilibili' })]);
    expect(test.spawn).toHaveBeenCalledTimes(1);
    const request = test.spawn.mock.calls[0][0];
    expect(request).toMatchObject({ id: 'reflection', provider: 'cormy-official-reflection', tools: [] });
    const wire = JSON.stringify(request.messages);
    expect(wire).toContain('task:3');
    expect(wire).not.toContain('task:2');
    expect(wire).toContain('actual-code');
    expect(wire).toContain('observedEffect');
    expect(wire).not.toMatch(/player chat|diagnostic detail|should not be sent|extra effect text|task:4/);
    expect(test.state[REFLECTION_STATE]).toMatchObject({ consumedCursor: 3 });
    await Promise.resolve();
    expect(test.state[REFLECTION_STATE]).toMatchObject({ candidate: {
      citations: [{ cursor: 1, id: 'task:1' }, { cursor: 3, id: 'task:3' }],
    } });
    expect(test.inject).not.toHaveBeenCalled();
    test.lane.observe([receipt(4)]);
    test.lane.observe([receipt(5)]);
    expect(test.inject).toHaveBeenCalledOnce();
    expect(test.inject).toHaveBeenCalledWith(expect.stringContaining('task:3'), 'reflection', undefined, { ephemeral: true });
  });

  it('shares the persisted cadence and consumed cursor across restart, and requires fresh evidence for a second call', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const first = fixture();
    first.lane.observe([receipt(1), receipt(2), receipt(3)]);
    await Promise.resolve();
    const second = fixture(first.state);
    second.lane.observe([receipt(1), receipt(2), receipt(3)]);
    expect(second.spawn).not.toHaveBeenCalled();
    expect(second.inject).toHaveBeenCalledOnce();
    vi.setSystemTime(start + interval - 1);
    second.lane.observe([receipt(4), receipt(5), receipt(6)]);
    expect(second.spawn).not.toHaveBeenCalled();
    vi.setSystemTime(start + interval);
    second.lane.observe([receipt(7)]);
    expect(second.spawn).toHaveBeenCalledOnce();
    expect(first.state[REFLECTION_STATE]).toMatchObject({ consumedCursor: 7 });
  });

  it('rejects wrong origin, unscoped, ungrounded proposals and cross-connection results', async () => {
    const test = fixture();
    test.lane.observe([receipt(1), receipt(2, undefined, 'fail', { origin: 'internal' }),
      receipt(3, undefined, 'ok', { meta: {} })]);
    expect(test.spawn).not.toHaveBeenCalled();
    test.spawn.mockResolvedValueOnce('{"sourceCursors":[1,999],"nextTest":"test","expected":"result"}');
    test.lane.observe([receipt(4), receipt(5)]);
    await Promise.resolve();
    expect(test.state[REFLECTION_STATE]).not.toHaveProperty('candidate');

    const switched = fixture();
    switched.lane.observe([receipt(1), receipt(2), receipt(3)]);
    switched.lane.observe([receipt(4, 'world:B'), receipt(2)]);
    await Promise.resolve();
    expect(switched.state[REFLECTION_STATE]).not.toHaveProperty('candidate');
    expect(switched.inject).not.toHaveBeenCalled();
  });

  it('preserves partial outcomes and only typed, allowlisted observed-change facets', async () => {
    const test = fixture();
    test.lane.observe([receipt(1), receipt(2, undefined, 'partial'), receipt(3, undefined, 'ok')]);
    const sent = JSON.parse(test.spawn.mock.calls[0][0].messages.at(-1)!.content);
    expect(sent[1]).toMatchObject({ phase: 'completed', steps: [{ skill: 'goto', outcome: 'partial',
      code: 'actual-code', observedEffect: { changed: { target: true, position: false } } }] });
    expect(sent[1].steps[0].observedEffect.changed).toEqual({ target: true, position: false });
    expect(sent[0].steps[0].observedEffect.changed).toBe(false);
  });

  it('does not run on all-success or repeated same execution as multiple events', () => {
    const test = fixture();
    test.lane.observe([receipt(1, undefined, 'ok'), receipt(2, undefined, 'ok'), receipt(3, undefined, 'ok')]);
    expect(test.spawn).not.toHaveBeenCalled();
    const single = fixture();
    const event = receipt(1);
    single.lane.observe([event, { ...event, cursor: 2 }, { ...event, cursor: 3 }]);
    expect(single.spawn).not.toHaveBeenCalled();
  });
});
