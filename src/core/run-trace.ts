import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Request } from '../protocol/open-responses/index.ts';
import type { EventEnvelope, World, WorldTraceIdentity } from './types.ts';
import { readTextFile } from './util.ts';
import type { RunInfo } from './run.ts';
import type { ToolCallEntry } from './tool-log.ts';

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function identities(worlds: readonly World[]): Record<string, WorldTraceIdentity> {
  const entries: [string, WorldTraceIdentity][] = [];
  for (const world of worlds) {
    try {
      const info = world.traceIdentity?.();
      if (info) entries.push([world.id, { worldReleaseVersion: info.worldReleaseVersion, serverScope: info.serverScope }]);
    } catch { /* A failed extension cannot disable other traces. */ }
  }
  return Object.fromEntries(entries);
}

function textOnly(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || !content.every(p => typeof p?.text === 'string')) return null;
  return content.map(p => p.text).join('');
}

// Record the declarative request only. Reasoning, credentials from provider config,
// binary attachments and transport headers have no place in the text dataset.
function textContext(request: Request) {
  const items: string[] = [];
  const prompts: string[] = [];
  let multimodal = false;
  let reasoningOmitted = false;
  const input = Array.isArray(request.input) ? request.input : [];
  for (const item of input) {
    if (item.type === 'reasoning') { reasoningOmitted = true; continue; }
    if (item.type === 'message' || item.type === 'function_call_output') {
      const plain = textOnly(item.type === 'message' ? item.content : item.output);
      if (plain === null) { multimodal = true; continue; }
      if (item.type === 'message' && item.role === 'system') prompts.push(plain);
    } else if (item.type !== 'function_call') { multimodal = true; continue; }
    items.push(JSON.stringify(item));
  }
  return { items, system: prompts.join('\n'), multimodal, reasoningOmitted };
}

const terminals = new Set(['done', 'blocked', 'failed', 'cancelled', 'partial']);
type Admission = { submittedCallId: string; submittedAt: string; skill?: string; operationId?: string; decisionId?: string };
type Completion = { terminalStatus: string; reason: string | null; durationMs: number | null; goalMilestoneAdvanced: boolean | null;
  finishedAt: string; cursor: number; skill?: string };
type Link = { source: string; taskId: string; admission?: Admission; completion?: Completion; recorded?: true };
type CompletedRequest = { responseId: string; status: string; model: string; inputTokens?: number | null };

/** A run-local index. Files are append-only except the initial run fingerprint. */
export class RunTrace {
  private previous: string[] = [];
  private seq = 0;
  private readonly seen = new Set<string>();
  private readonly links = new Map<string, Link>();
  private readonly run: RunInfo;
  private readonly report: (message: string) => void;
  private lastErrorAt = 0;
  private opening = false;
  private awaitingScope = false;

  constructor(run: RunInfo, report: (message: string) => void) {
    this.run = run;
    this.report = report;
  }

  private warn(error: unknown): void {
    if (Date.now() - this.lastErrorAt < 60_000) return;
    this.lastErrorAt = Date.now();
    this.report(error instanceof Error ? error.message : String(error));
  }

  private snapshot(content: string, suffix: string): [string, string] {
    const digest = hash(content);
    const path = 'snapshots/' + digest + suffix;
    if (!this.seen.has(path)) {
      if (this.seen.size === 0) mkdirSync(join(this.run.dir, 'snapshots'), { recursive: true });
      writeFileSync(join(this.run.dir, path), content, { mode: 0o600, flag: 'wx' });
      this.seen.add(path);
    }
    return [digest, path];
  }

  private header(request: Request, worlds: readonly World[], system: string) {
    const [systemPromptSha256, systemPromptPath] = this.snapshot(system, '.txt');
    const [toolSchemaSha256, toolSchemaPath] = this.snapshot(JSON.stringify(request.tools ?? []), '.json');
    const worldIdentities = identities(worlds);
    const list = Object.values(worldIdentities);
    const one = list.length === 1 ? list[0] : undefined;
    return {
      traceVersion: 1, systemPromptSha256, systemPromptPath, toolSchemaSha256, toolSchemaPath,
      providerModel: request.model, thinkingEffort: request.reasoning?.effort ?? 'default',
      worldReleaseVersion: one?.worldReleaseVersion ?? null, serverScope: one?.serverScope ?? null, worldIdentities,
    };
  }

  private setOpening(meta: object, provisional: boolean): void {
    if (this.opening) return;
    const file = join(this.run.dir, 'run.json');
    const base = JSON.parse(readTextFile(file));
    writeFileSync(file + '.tmp', JSON.stringify({ ...base, ...meta, provisional }, null, 2), { mode: 0o600 });
    renameSync(file + '.tmp', file);
    this.opening = !provisional;
  }

  bootstrap(request: Request, worlds: readonly World[]): void {
    try { this.setOpening(this.header(request, worlds, textContext(request).system), true); }
    catch (error) { this.warn(error); }
  }

  /** Freeze before dispatch, even if a World changes scope while the response is streaming. */
  prepare(request: Request, worlds: readonly World[]): ((response: CompletedRequest) => void) | undefined {
    try {
      const requestedAt = new Date().toISOString();
      const { items, system, multimodal, reasoningOmitted } = textContext(request);
      const meta = this.header(request, worlds, system);
      const inputSha256 = hash('[' + items.join(',') + ']');
      const toolChoice = request.tool_choice;
      return ({ responseId, status, model, inputTokens }) => {
        try {
          const current = { ...meta, providerModel: model || meta.providerModel };
          // Login can finish after the first response. Never label the whole run
          // unscoped when a single tracked World subsequently acquires its identity.
          const waiting = Object.keys(current.worldIdentities).length === 1 && !current.serverScope;
          if (status !== 'failed' && status !== 'cancelled') {
            if (!waiting || !this.awaitingScope) this.setOpening(current, waiting);
            this.awaitingScope = waiting;
          }
          let keep = 0;
          // Periodic checkpoints allow independent recovery after a torn line.
          if (this.seq % 128 !== 0) {
            while (keep < items.length && items[keep] === this.previous[keep]) keep++;
          }
          const row = { ...current, run: this.run.id, seq: this.seq + 1, requestedAt, responseId, status,
            requestedModel: meta.providerModel, inputTokens, toolChoice, multimodal, reasoningOmitted,
            inputSha256, keep, append: items.slice(keep).map(s => JSON.parse(s)) };
          appendFileSync(join(this.run.dir, 'request-context.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
          this.previous = items;
          this.seq++;
        } catch (error) { this.warn(error); }
      };
    } catch (error) { this.warn(error); return undefined; }
  }

  private correlate(source: string, taskId: string, change: Partial<Link>): void {
    const key = JSON.stringify([source, taskId]);
    const link = this.links.get(key) ?? { source, taskId };
    if (link.recorded || (change.admission && link.admission) || (change.completion && link.completion)) return;
    Object.assign(link, change);
    this.links.set(key, link);
    if (this.links.size > 4096) this.links.delete(this.links.keys().next().value!);
    if (!link.admission || !link.completion) return;
    const elapsed = Date.parse(link.completion.finishedAt) - Date.parse(link.admission.submittedAt);
    const durationMs = link.completion.durationMs ?? (elapsed >= 0 ? elapsed : null);
    const row = { run: this.run.id, source, taskId, ...link.admission, ...link.completion,
      durationMs, skill: link.completion.skill ?? link.admission.skill ?? null };
    try {
      appendFileSync(join(this.run.dir, 'task_outcomes.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
      link.recorded = true;
    } catch (error) { this.warn(error); }
  }

  onTool(entry: ToolCallEntry): void {
    if (!entry.submitted || entry.failed || !entry.call || !entry.taskId || !entry.mod) return;
    this.correlate(entry.mod, entry.taskId, { admission: {
      submittedCallId: entry.call, submittedAt: new Date(Date.parse(entry.ts) - entry.durMs).toISOString(),
      skill: entry.skill, operationId: entry.operationId, decisionId: entry.decisionId,
    } });
  }

  onEvent(source: string, event: EventEnvelope): void {
    const raw = event.meta?.taskOutcome;
    if (event.source !== source || !raw || typeof raw !== 'object') return;
    const data = raw as Record<string, unknown>;
    if (typeof data.taskId !== 'string' || !data.taskId || data.taskId.length > 256 ||
      typeof data.terminalStatus !== 'string' || !terminals.has(data.terminalStatus)) return;
    this.correlate(source, data.taskId, { completion: {
      terminalStatus: data.terminalStatus, finishedAt: event.ts, cursor: event.cursor,
      skill: typeof data.skill === 'string' ? data.skill.slice(0, 160) : undefined,
      reason: typeof data.reason === 'string' ? data.reason.slice(0, 512) : null,
      durationMs: typeof data.durationMs === 'number' && Number.isFinite(data.durationMs) && data.durationMs >= 0 ? data.durationMs : null,
      goalMilestoneAdvanced: typeof data.goalMilestoneAdvanced === 'boolean' ? data.goalMilestoneAdvanced : null,
    } });
  }
}
