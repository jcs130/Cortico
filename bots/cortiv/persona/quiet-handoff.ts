import type { CoreApi, EventEnvelope } from 'cortico/core/types.ts';
import { MAIN } from '../../cormini/persona/persona.ts';

const SOURCE = 'mc-task-agent';
const MINUTE = 60_000;

function passiveUpdate(event: EventEnvelope): boolean {
  if (event.type === 'mc-task-agent.snapshot') return true;
  if (event.type === 'mc-task-agent.system') return event.meta?.systemState === true;
  return event.type === 'mc-task-agent.observation' && event.meta?.passiveAmbient === true
    && !event.meta.worldTransition && !event.meta.communicationKind;
}

/** Fallback for repeated silent exits under context pressure. The World verifies
 * the unavailable goals and empty queue. Only a normal context handoff is requested. */
export class QuietHandoffFallback {
  private cue?: { scope: string; bodyRun: string; atMs: number; exits: number };
  private lastCursor = -1;
  private cooldownUntilMs = 0;
  private heartbeat = false;
  private verified = false;

  reset(): void {
    this.cue = undefined;
    this.heartbeat = this.verified = false;
  }

  delivered(events: readonly EventEnvelope[]): void {
    if (this.heartbeat) this.reset();
    const cue = events.find(e => e.source === SOURCE && e.type === 'mc-task-agent.observation'
      && e.origin === 'external' && e.meta?.independentChoice === true && e.meta.idleReadinessCue === 'recheck');
    if (cue) {
      this.reset();
      const { contextScope, bodyRun } = cue.meta!;
      const now = Date.now(), atMs = Date.parse(cue.ts);
      if (!Number.isSafeInteger(cue.cursor) || cue.cursor <= this.lastCursor || now < this.cooldownUntilMs || !Number.isFinite(atMs)
        || now < atMs || now - atMs > 10_000 || typeof contextScope !== 'string' || !contextScope
        || typeof bodyRun !== 'string' || !bodyRun) return;
      this.lastCursor = cue.cursor;
      this.cue = { scope: contextScope, bodyRun, atMs, exits: 0 };
    }
    if (!this.cue) return;
    for (const event of events) {
      if (event.contextDelivery === 'archive-only' || event.ephemeral || event.blobs?.length) return this.reset();
      if (event === cue) continue;
      if (event.source === 'persona' && event.origin === 'internal' && event.type === 'tick') {
        this.heartbeat = events.length === 1;
        continue;
      }
      if (event.source !== SOURCE || !passiveUpdate(event)
        || event.meta?.contextScope !== this.cue.scope || event.meta.bodyRun !== this.cue.bodyRun) return this.reset();
    }
  }

  silentExit(): void {
    if (this.heartbeat) this.verified = true;
  }

  onIdle(core: CoreApi, softTokens: number): boolean {
    if (!this.cue || !this.heartbeat) return false;
    this.heartbeat = false;
    const now = Date.now(), age = now - this.cue.atMs;
    const state = core.visibleHandoffStates?.().get(SOURCE);
    if (!this.verified || age < 0 || age > 20 * MINUTE || state?.scope !== this.cue.scope
      || state.pending.length || state.blockers.length || core.deliveryGate.isBlocked()) {
      this.reset();
      return false;
    }
    this.verified = false;
    if (++this.cue.exits < 10 || age < 8 * MINUTE) return false;
    const { estTokens } = core.sessionInfo(MAIN);
    if (estTokens === null || !(estTokens >= softTokens * 0.7 && estTokens < softTokens)) return false;
    const { exits } = this.cue;
    this.reset();
    if (!core.requestContextHandoff()) return false;
    this.cooldownUntilMs = now + 30 * MINUTE;
    core.log.emit('info', '持续静默且上下文接近软阈值，已请求交接', {
      event: 'quiet-handoff-requested', data: { exits, estTokens, softTokens },
    });
    return true;
  }
}
