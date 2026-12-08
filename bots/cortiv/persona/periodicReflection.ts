import type { CoreApi, EventEnvelope } from 'cortico/core/types.ts';
import { message } from 'cortico/protocol/open-responses/context.ts';

export const REFLECTION_SESSION = 'reflection';
export const REFLECTION_STATE = 'cortiv.periodicReflection';
const MAX_RECEIPTS = 12;
const MIN_RECEIPTS = 3;
const EFFECT_AREAS = ['target', 'inventory', 'position', 'window'] as const;
type ObservedChange = boolean | Partial<Record<(typeof EFFECT_AREAS)[number], boolean>>;

export interface ReflectionPolicy {
  provider: string | null;
  source: string;
  eventType: string;
  minIntervalMinutes: number;
}

export const DEFAULT_REFLECTION_POLICY: Readonly<ReflectionPolicy> = {
  provider: null, source: '', eventType: '', minIntervalMinutes: 90,
};

interface Receipt {
  cursor: number;
  id: string;
  phase: string;
  steps: Array<{ skill: string; outcome: string; code?: string; reason?: string; observedEffect?: { changed: ObservedChange } }>;
}

export interface ReflectionCandidateSummary {
  cursor: number;
  citations: Array<{ cursor: number; id: string }>;
  nextTest: string;
  expected: string;
}

interface Candidate extends ReflectionCandidateSummary {
  key: string;
  published?: true;
}

interface ReflectionState {
  startedAt: number;
  consumedCursor: number;
  candidate?: Candidate;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const id = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_.:@/-]{1,160}$/u.test(value);
const tag = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,60}$/u.test(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function observedChange(value: unknown): ObservedChange | undefined {
  if (typeof value === 'boolean') return value;
  const input = record(value);
  if (!input) return undefined;
  const change: Exclude<ObservedChange, boolean> = {};
  for (const area of EFFECT_AREAS) {
    const detail = input[area];
    if (typeof detail === 'boolean') change[area] = detail;
  }
  return Object.keys(change).length ? change : undefined;
}

function readReceipt(event: EventEnvelope, eventType: string): Receipt | null {
  if (event.type !== eventType || !positive(event.cursor)) return null;
  const execution = record(event.meta?.execution);
  if (!execution || execution.terminal !== true || !id(execution.id) || !tag(execution.phase)
    || !['completed', 'blocked', 'failed', 'partial', 'timed-out'].includes(execution.phase)) return null;
  const raw = record(execution.evidence)?.steps;
  if (!Array.isArray(raw)) return null;
  const steps = raw.slice(0, 8).flatMap(value => {
    const step = record(value);
    const changed = observedChange(record(step?.observedEffect)?.changed);
    return step && tag(step.skill) && tag(step.outcome)
      ? [{ skill: step.skill, outcome: step.outcome, ...(tag(step.code) ? { code: step.code } : {}),
        ...(tag(step.reason) ? { reason: step.reason } : {}),
        ...(changed === undefined ? {} : { observedEffect: { changed } }) }]
      : [];
  });
  return steps.length ? { cursor: event.cursor, id: execution.id, phase: execution.phase, steps } : null;
}

function selectEvidence(receipts: readonly Receipt[]): Receipt[] {
  if (receipts.length < MIN_RECEIPTS) return [];
  const bySkill = new Map<string, { failures: number; successes: number; last: number }>();
  for (const receipt of receipts) {
    const failures = new Set(receipt.steps.filter(step => step.outcome === 'fail' || step.outcome === 'partial').map(step => step.skill));
    const successes = new Set(receipt.steps.filter(step => step.outcome === 'ok').map(step => step.skill));
    for (const skill of new Set([...failures, ...successes])) {
      const counts = bySkill.get(skill) ?? { failures: 0, successes: 0, last: 0 };
      counts.failures += Number(failures.has(skill));
      counts.successes += Number(successes.has(skill));
      counts.last = Math.max(counts.last, receipt.cursor);
      bySkill.set(skill, counts);
    }
  }
  const selected = [...bySkill.entries()]
    .filter(([, counts]) => counts.failures >= 2 || (counts.failures >= 1 && counts.successes >= 1))
    .sort(([, a], [, b]) => b.failures - a.failures || b.last - a.last)[0]?.[0];
  if (!selected) return [];
  return receipts.flatMap(receipt => {
    const steps = receipt.steps.filter(step => step.skill === selected);
    return steps.length ? [{ ...receipt, steps }] : [];
  });
}

function proposal(text: string, key: string, cursor: number, receipts: readonly Receipt[]): Candidate | null {
  if (text.length > 1800) return null;
  try {
    const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu);
    const value = record(JSON.parse(fenced?.[1] ?? text));
    if (!value || !Array.isArray(value.sourceCursors)) return null;
    const sourceCursors = [...new Set(value.sourceCursors)];
    const nextTest = value.nextTest;
    const expected = value.expected;
    if (sourceCursors.length < 2 || sourceCursors.length > 4
      || typeof nextTest !== 'string' || !nextTest.trim() || nextTest.length > 260
      || typeof expected !== 'string' || !expected.trim() || expected.length > 180
      || /[\p{Cc}\p{Cf}]/u.test(nextTest + expected)) return null;
    const known = new Map(receipts.map(receipt => [receipt.cursor, receipt.id]));
    const citations = sourceCursors.flatMap(value => positive(value) && known.has(value)
      ? [{ cursor: value, id: known.get(value)! }] : []);
    if (citations.length !== sourceCursors.length) return null;
    return { key, cursor, citations, nextTest: nextTest.trim(), expected: expected.trim() };
  } catch {
    return null;
  }
}

export class PeriodicReflection {
  private key: string | null = null;
  private generation = 0;
  private scopeCursor = 0;
  private receipts: Receipt[] = [];
  private running = false;

  constructor(
    private readonly policy: () => Readonly<ReflectionPolicy>,
    private readonly core: () => CoreApi | null,
  ) {}

  reset(): void {
    this.generation++;
    this.key = null;
    this.scopeCursor = 0;
    this.receipts = [];
  }

  /** 返回当前持久化的最新复盘候选（只读），供后台整理按游标去重吸收。 */
  latestCandidate(): ReflectionCandidateSummary | null {
    const core = this.core();
    if (!core) return null;
    const candidate = this.state(core).candidate;
    if (!candidate || !positive(candidate.cursor) || !candidate.nextTest || !candidate.expected) return null;
    return {
      cursor: candidate.cursor,
      citations: candidate.citations.map((ref) => ({ cursor: ref.cursor, id: ref.id })),
      nextTest: candidate.nextTest,
      expected: candidate.expected,
    };
  }

  private state(core: CoreApi): ReflectionState {
    const raw = record(core.personaState()[REFLECTION_STATE]);
    if (!raw || !positive(raw.startedAt) || !positive(raw.consumedCursor)) return { startedAt: 0, consumedCursor: 0 };
    return raw as unknown as ReflectionState;
  }

  private save(core: CoreApi, next: ReflectionState): boolean {
    const state = core.personaState();
    const previous = state[REFLECTION_STATE];
    state[REFLECTION_STATE] = next;
    try {
      core.savePersonaState();
      return true;
    } catch (error) {
      if (previous === undefined) delete state[REFLECTION_STATE];
      else state[REFLECTION_STATE] = previous;
      core.log.warn('无法保存后台复盘状态', { err: error });
      return false;
    }
  }

  observe(events: readonly EventEnvelope[]): void {
    const policy = this.policy();
    const core = this.core();
    if (!core || !policy.provider || !policy.source || !policy.eventType) {
      this.reset();
      return;
    }
    const state = this.state(core);
    // Higher framework cursors supersede earlier connections regardless of batch order.
    const scoped = events.filter(event => event.source === policy.source && event.contextDelivery !== 'archive-only'
      && positive(event.cursor) && id(event.meta?.scope) && id(event.meta?.bodyRun));
    if (!scoped.length) return;
    const keyOf = (event: EventEnvelope): string =>
      JSON.stringify([policy.provider, policy.source, policy.eventType, event.meta!.scope, event.meta!.bodyRun]);
    const newest = scoped.reduce((a, b) => a.cursor >= b.cursor ? a : b);
    if (newest.cursor >= this.scopeCursor) {
      const key = keyOf(newest);
      if (key !== this.key) {
        this.generation++;
        this.receipts = [];
      }
      this.scopeCursor = newest.cursor;
      this.key = key;
    }
    if (this.key !== keyOf(newest)) return;
    const key = this.key;
    const pendingCandidate = state.candidate;
    if (pendingCandidate?.key === key && !pendingCandidate.published
      && this.save(core, { ...state, candidate: { ...pendingCandidate, published: true } })) {
      const refs = pendingCandidate.citations.map(ref => '#' + ref.cursor + ' / ' + ref.id).join('；');
      core.injectInternal(
        '[reflection] 当前场景复盘候选，仍需验证。证据 ' + refs + '。可测试：' + pendingCandidate.nextTest
          + '。验收：' + pendingCandidate.expected + '。可用现有学习工具核对回执并决定是否采用。',
        REFLECTION_SESSION, undefined, { ephemeral: true },
      );
    }

    const seen = new Set(this.receipts.map(receipt => receipt.id));
    const added = scoped.filter(event => keyOf(event) === key && event.origin === 'external'
      && event.cursor > state.consumedCursor).sort((a, b) => a.cursor - b.cursor);
    for (const event of added) {
      const receipt = readReceipt(event, policy.eventType);
      if (!receipt || seen.has(receipt.id)) continue;
      seen.add(receipt.id);
      this.receipts.push(receipt);
    }
    this.receipts = this.receipts.slice(-MAX_RECEIPTS);
    const now = Date.now();
    if (this.running || (state.startedAt > 0 && now - state.startedAt < Math.max(90, policy.minIntervalMinutes || 90) * 60_000)) return;
    const receipts = selectEvidence(this.receipts);
    if (!receipts.length) return;
    const cursor = Math.max(...this.receipts.map(receipt => receipt.cursor));
    const started = { ...this.state(core), startedAt: now, consumedCursor: cursor };
    if (!this.save(core, started)) return;
    this.receipts = [];
    this.running = true;
    void this.run(core, policy.provider, key, cursor, receipts, this.generation).finally(() => { this.running = false; });
  }

  private async run(core: CoreApi, provider: string, key: string, cursor: number, receipts: Receipt[], generation: number): Promise<void> {
    core.log.emit('info', '后台复盘已开始', { event: 'reflection-started', data: { cursor, count: receipts.length } });
    try {
      const text = await core.spawnFork({
        id: REFLECTION_SESSION,
        provider,
        tools: [],
        messages: [
          message('system', '只分析本次结构化实测回执的可重复失败或成败差异。区分已观测与待验证。'
            + '提出一个可检验的改法和验收条件，不发指令、不写已完成。只返 JSON：'
            + '{"sourceCursors":[两个以上原始游标],"nextTest":"要验证的改法","expected":"可观察的验收条件"}。'
            + 'nextTest 最多 150 字，expected 最多 100 字；只引用 2 至 4 个原游标。证据不足返 null。'),
          message('user', JSON.stringify(receipts)),
        ],
      });
      if (generation !== this.generation || this.key !== key || this.policy().provider !== provider) return;
      const candidate = proposal(text, key, cursor, receipts);
      if (!candidate || !this.save(core, { ...this.state(core), candidate })) return;
      core.log.emit('info', '后台复盘候选已保存', { event: 'reflection-candidate', data: {
        cursor, citations: candidate.citations.map(ref => ref.cursor),
      } });
    } catch (error) {
      core.log.warn('后台复盘本次未产出候选', { err: error });
    }
  }
}
