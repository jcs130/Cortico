import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CortiV } from '../../bots/cortiv/persona/persona.ts';
import type { EventEnvelope, WorldHandoffState } from '../../src/core/types.ts';
import { message } from '../../src/protocol/open-responses/context.ts';
import { makeFakeHarnessApi } from '../core/helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const source = 'mc-task-agent';
const meta = { independentChoice: true, idleReadinessCue: 'recheck', bodyRun: 'body', contextScope: 'scope' };
const idle = message('developer', '[STATE] busy_task=none', { ephemeral: true, requestStateSource: source });
const end = { name: 'end_turn', description: '', parameters: {}, tags: [], handler: async () => '' };

function fixture() {
  vi.useFakeTimers({ toFake: ['Date'] });
  const memoryDir = mkdtempSync(join(tmpdir(), 'quiet-handoff-'));
  dirs.push(memoryDir);
  const persona = new CortiV({ memoryDir,
    context: () => ({ maxTokens: 100_000, softRatio: 0.8, keepRatio: 0.2, firstTurn: false }),
  });
  const state: WorldHandoffState = { scope: 'scope', receipts: [], pending: [], blockers: [] };
  const counts = { requests: 0, tokens: 70_000 };
  persona.attach(makeFakeHarnessApi({
    visibleHandoffStates: () => new Map([[source, state]]),
    sessionInfo: id => ({ id, running: 0, snapshot: null, estTokens: counts.tokens, hardTokens: null, openingTokens: null }),
    requestContextHandoff: () => { counts.requests++; return true; },
  }));
  const guide = persona.createTurnGuidance();
  let cursor = 0;
  function deliver(overrides: Partial<EventEnvelope>) {
    const events: EventEnvelope[] = [{ source, type: 'mc-task-agent.observation', origin: 'external',
      cursor: ++cursor, ts: new Date().toISOString(), text: '', senderKey: source, meta, ...overrides }];
    persona.onDelivery({ events });
    guide.delivered(events);
  }
  function tick(n: number, state = [idle], sole = true) {
    for (let i = 0; i < n; i++) {
      vi.setSystemTime(Date.now() + 60_000);
      deliver({ source: 'persona', type: 'tick', origin: 'internal', meta: undefined });
      guide.wakeHint(state, []);
      if (sole) guide.canFoldSilentExit(state);
      guide.accepted(end, null, '');
      persona.onBatchEnd();
      persona.onIdle();
    }
  }
  return { persona, guide, counts, state, deliver, tick };
}

describe('quiet handoff fallback', () => {
  it('requests one ordinary handoff under pressure and cools down across new cues', () => {
    const { counts, deliver, tick } = fixture();
    deliver({});
    counts.tokens = 25_000;
    tick(11);
    expect(counts.requests).toBe(0);
    counts.tokens = 70_000;
    tick(2);
    expect(counts.requests).toBe(1);
    deliver({});
    tick(12);
    expect(counts.requests).toBe(1);
    vi.setSystemTime(Date.now() + 30 * 60_000);
    deliver({});
    tick(9);
    expect(counts.requests).toBe(1);
    tick(1);
    expect(counts.requests).toBe(2);
  });

  it('requires a new, live World recheck and a sole successful exit on every counted heartbeat', () => {
    const { counts, deliver, tick } = fixture();
    for (const event of [
      { source: 'other' }, { meta: { ...meta, independentChoice: false } },
      { meta: { ...meta, idleReadinessCue: 'retry' } }, { contextDelivery: 'archive-only' as const },
      { ts: new Date(Date.now() - 60_000).toISOString() },
    ]) {
      deliver(event);
      tick(12);
    }
    deliver({});
    tick(12, [idle], false);
    expect(counts.requests).toBe(0);
  });

  it('keeps the count across same-body ambient updates and requires fresh evidence after combat', () => {
    const { counts, deliver, tick } = fixture();
    const scoped = { contextScope: meta.contextScope, bodyRun: meta.bodyRun, nativeType: 'minecraft.event' };
    deliver({});
    tick(8);
    deliver({ meta: scoped, text: '附近发生战斗。' });
    tick(3);
    expect(counts.requests).toBe(0);
    deliver({});
    tick(5);
    deliver({ meta: { ...scoped, passiveAmbient: true } });
    deliver({ type: 'mc-task-agent.system', meta: { ...scoped, systemState: true } });
    deliver({ type: 'mc-task-agent.snapshot', meta: scoped });
    tick(4);
    expect(counts.requests).toBe(0);
    tick(1);
    expect(counts.requests).toBe(1);
  });

  it('revokes evidence on human input, a tool, scope changes, a busy or unknown body, and commitments', () => {
    const { persona, counts, state, deliver, guide, tick } = fixture();
    for (const interrupt of [
      () => deliver({ type: 'mc-task-agent.chat', meta: { communicationKind: 'incoming' } }),
      () => deliver({ type: 'mc-task-agent.snapshot', meta: { ...meta, bodyRun: 'next' } }),
      () => guide.accepted({ ...end, name: 'mc_stop' }, null, ''),
      () => persona.onWorldLifecycle({ kind: 'restarted', id: source, label: 'World' }),
      () => tick(1, []),
      () => tick(1, [message('developer', '[STATE] busy_task=none', { ephemeral: true, requestStateSource: 'minecraft' })]),
      () => tick(1, [message('developer', '[STATE] busy_task=task', { ephemeral: true, requestStateSource: source })]),
      () => { state.scope = 'other'; tick(1); state.scope = 'scope'; },
      () => { state.pending.push('waiting'); tick(1); state.pending.pop(); },
      () => { state.blockers.push('hold'); tick(1); state.blockers.pop(); },
    ]) {
      deliver({});
      tick(9);
      interrupt();
      tick(11);
      expect(counts.requests).toBe(0);
    }
  });
});
