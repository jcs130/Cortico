import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { UNKNOWN_TOOL } from '../../src/core/markers.ts';
import { readTextFile } from '../../src/core/util.ts';
import { logFiles } from '../log-files.ts';
import { digest, type Redactor } from './redaction.ts';
import {
  asText, checkExample, messages, object, plain, toolDefinitions, verifiedProgress, type Evidence, type Example, type ObjectRow, type Tool,
} from './messages.ts';

export type TraceSlice = {
  run?: string;
  providerModel?: string;
  thinkingEffort?: string;
  serverScope?: string;
  worldReleaseVersion?: string;
  systemPromptSha256?: string;
  toolSchemaSha256?: string;
  maxSystemChars?: number;
};
export function validateSlice(slice: TraceSlice) {
  for (const [key, value] of Object.entries(slice)) {
    if (value === undefined) continue;
    if (key === 'maxSystemChars') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw Error('bad system size limit');
      continue;
    }
    if (typeof value !== 'string' || !value.trim() || (key.endsWith('Sha256') && !/^[a-f0-9]{64}$/.test(value))
      || (key === 'run' && !/^r-\d{8}-\d{6}-[0-9a-f]{4}$/.test(value))) throw Error('bad request filter');
  }
}
type Log = (reason: string) => void;
export async function* lines(path: string, skip: Log): AsyncGenerator<ObjectRow | null> {
  if (!existsSync(path)) return;
  if (realpathSync(path) !== resolve(path)) throw Error('linked input');
  const stream = createReadStream(path, { encoding: 'utf8' });
  const input = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of input) {
      if (!line.trim()) continue;
      let row: unknown;
      try { row = JSON.parse(line); } catch { /* Count a torn line without copying its contents. */ }
      if (!object(row)) { skip('broken_line'); yield null; continue; }
      yield row;
    }
  } finally { input.close(); stream.destroy(); }
}

function unique(map: Map<string, ObjectRow | null>, key: string, row: ObjectRow) {
  map.set(key, map.has(key) ? null : row);
}
export function verifiedSnapshots(dir: string, redact: Redactor) {
  const memo = new Map<string, string>();
  const defs = new Map<string, Tool[]>();
  function read(path: unknown, sha: unknown, suffix: string) {
    if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha) || path !== 'snapshots/' + sha + suffix) throw Error('bad digest');
    const hit = memo.get(path);
    if (hit !== undefined) return hit;
    const file = join(dir, path);
    if (realpathSync(file) !== resolve(file)) throw Error('linked snapshot');
    const content = readTextFile(file);
    if (digest(content) !== sha) throw Error('changed snapshot');
    if (memo.size >= 64) memo.delete(memo.keys().next().value!);
    memo.set(path, content);
    return content;
  }
  return (meta: ObjectRow) => {
    const system = read(meta.systemPromptPath, meta.systemPromptSha256, '.txt');
    const key = asText(meta.toolSchemaSha256);
    const json = read(meta.toolSchemaPath, key, '.json');
    let tools = defs.get(key);
    if (!tools) {
      tools = toolDefinitions(JSON.parse(json), redact);
      if (defs.size >= 48) defs.delete(defs.keys().next().value!);
      defs.set(key, tools);
    }
    return { system, tools };
  };
}

// A retained synthetic event can outlive the request that introduced it.
// Check all requests and scoped events before selecting any target.
function runScope(header: ObjectRow) {
  const { run, serverScope, worldReleaseVersion } = header;
  const identities = header.worldIdentities;
  const owner = object(identities) ? Object.keys(identities)[0] : undefined;
  function matches(row: ObjectRow) {
    const worlds = row.worldIdentities;
    if (!owner || !object(worlds) || Object.keys(worlds).length !== 1 || !Object.hasOwn(worlds, owner)) return false;
    const active = worlds[owner];
    return object(active) && row.run === run && row.traceVersion === 1 &&
      row.serverScope === serverScope && active.serverScope === serverScope &&
      row.worldReleaseVersion === worldReleaseVersion && active.worldReleaseVersion === worldReleaseVersion;
  }
  let valid = typeof serverScope === 'string' && !!serverScope.trim() &&
    typeof worldReleaseVersion === 'string' && !!worldReleaseVersion.trim() && matches(header);
  let count = 0;
  return {
    request(row: ObjectRow | null) {
      if (!row || row.seq !== ++count || !matches(row)) valid = false;
    },
    async confirmed(dir: string) {
      if (!valid || !count) return false;
      let evidence = false, world: string | undefined;
      for await (const row of lines(join(dir, 'events.jsonl'), () => {})) {
        if (!row || row.run !== run) return false;
        if (row.source !== owner || !object(row.meta)) continue;
        if (row.meta.contextScope == null && row.meta.world == null) continue;
        if (row.meta.contextScope !== serverScope) return false;
        const key = row.meta.world;
        if (key != null) {
          if (typeof key !== 'string' || !key.trim() || (world !== undefined && world !== key)) return false;
          world = key;
        }
        evidence = true;
      }
      return evidence && world !== undefined;
    },
  };
}

async function index(dir: string, skip: Log, strictTurns: boolean, scope?: ReturnType<typeof runScope>) {
  const runId = basename(dir);
  const calls = new Map<string, ObjectRow | null>(), receipts = new Map<string, ObjectRow | null>();
  const outcomes = new Map<string, ObjectRow | null>(), outputs = new Map<string, ObjectRow[]>();
  for await (const row of lines(join(dir, 'toolcalls.jsonl'), skip)) {
    if (row?.run !== runId || row.role !== 'main' || typeof row.call !== 'string') continue;
    unique(calls, row.call, row);
  }
  for await (const row of lines(join(dir, 'task_outcomes.jsonl'), skip)) {
    if (row?.run !== runId || typeof row.submittedCallId !== 'string') continue;
    unique(outcomes, row.submittedCallId, row);
  }
  for await (const row of lines(join(dir, 'transcript.jsonl'), skip)) {
    if (row?.run !== runId || row.kind !== 'item' || row.sess !== 'main' || !object(row.item)) continue;
    const item = row.item;
    if (item.type === 'function_call_output' && typeof item.call_id === 'string' && calls.has(item.call_id)) {
      unique(receipts, item.call_id, item);
    } else if (object(row.context) && typeof row.context.responseId === 'string' && row.context.responseStatus === 'completed') {
      if (item.type === 'reasoning') continue;
      const id = row.context.responseId;
      const list = outputs.get(id) ?? [];
      list.push(item);
      outputs.set(id, list);
    }
  }
  const ends = new Map<string, ObjectRow | null>();
  if (strictTurns) for (const file of logFiles(dir)) {
    for await (const row of lines(file, skip)) {
      if (row?.run !== runId || row.sess !== 'main' || row.event !== 'round' || typeof row.resp !== 'string') continue;
      unique(ends, row.resp, { round: row.round, ended: object(row.data) && row.data.outcome === 'ended' });
    }
  }
  // A duplicate response ID invalidates the first occurrence as well. Count
  // broken lines only in the replay pass, and keep no request bodies here.
  const seen = new Set<string>(), ambiguous = new Set<string>();
  for await (const m of lines(join(dir, 'request-context.jsonl'), () => {})) {
    scope?.request(m);
    if (m?.run !== runId || typeof m.responseId !== 'string') continue;
    if (seen.has(m.responseId)) ambiguous.add(m.responseId);
    seen.add(m.responseId);
  }
  return { calls, receipts, outcomes, outputs, ends, ambiguous };
}

type Index = Awaited<ReturnType<typeof index>>;
type Frame = { meta: ObjectRow; items: ObjectRow[]; tools: Tool[]; answer: ObjectRow[]; feedback: ObjectRow[]; log: ObjectRow[] };
// Only a retained action needs a witness. If its old input contained a bad call
// which has since left the window, that alone does not taint every later frame.
function historyMenus(ix: Index, snapshots: ReturnType<typeof verifiedSnapshots>) {
  const scopes = new Map<string, string>();
  return (items: ObjectRow[], meta: ObjectRow) => {
    const scope = asText(meta.serverScope);
    let missingTerminal = false;
    const valid = items.every(item => {
      if (item.type !== 'function_call') return true;
      const id = item.call_id;
      if (typeof id !== 'string' || !id) return false;
      // Synthetic event frames have no tool invocation in the main session.
      if (item.name === 'external_event_frame' && !ix.calls.has(id)) return true;
      const entry = ix.calls.get(id);
      if (!entry || scopes.get(id) !== scope || entry.tool !== item.name) return false;
      // An admission can still be live here. Only require a unique eventual
      // outcome in this run. Never add it to the model's historical input.
      if (entry.submitted === true && !verifiedOutcome(entry, ix)) missingTerminal = true;
      return true;
    });
    const reason = !valid ? 'unverified_history_menu' : missingTerminal ? 'unverified_history_outcome' : undefined;
    const response = asText(meta.responseId);
    const calls = ix.outputs.get(response)?.filter(c => c.type === 'function_call');
    if (calls?.length) {
      // A pinned slice may omit the origin, so check its own menu before the
      // version filter. A missing or damaged snapshot can't certify a call.
      let tools: Tool[];
      try { tools = snapshots(meta).tools; } catch { return reason; }
      for (const call of calls) {
        const id = call.call_id;
        if (typeof id !== 'string') continue;
        const entry = ix.calls.get(id);
        if (entry?.resp === response && entry.tool === call.name && tools.some(t => t.function.name === call.name)) {
          scopes.set(id, scope);
        }
      }
    }
    return reason;
  };
}

async function* frames(dir: string, ix: Index, snapshots: ReturnType<typeof verifiedSnapshots>, skip: Log, slice: TraceSlice,
    unavailable: Set<string>, singleRunHistory: boolean): AsyncGenerator<Frame> {
  const checkHistory = singleRunHistory ? historyMenus(ix, snapshots) : undefined;
  const completed = new Set<string>();
  let last: ObjectRow[] | null = null, expected = 1;
  for await (const meta of lines(join(dir, 'request-context.jsonl'), skip)) {
    if (!meta || meta.run !== basename(dir) || meta.traceVersion !== 1 || typeof meta.seq !== 'number' || !Number.isSafeInteger(meta.seq) || meta.seq < expected ||
        typeof meta.keep !== 'number' || !Number.isSafeInteger(meta.keep) || meta.keep < 0 ||
        (meta.keep !== 0 && (meta.seq !== expected || !last || meta.keep > last.length)) ||
        !Array.isArray(meta.append) || !meta.append.every(object)) {
      last = null; skip('missing_checkpoint'); continue;
    }
    const items: ObjectRow[] = [...(last ?? []).slice(0, meta.keep), ...meta.append];
    expected = meta.seq + 1;
    if (digest(JSON.stringify(items)) !== meta.inputSha256) { last = null; skip('input_hash'); continue; }
    last = items;
    if (meta.status !== 'completed' || typeof meta.responseId !== 'string' || !meta.responseId ||
        ![meta.providerModel, meta.thinkingEffort, meta.worldReleaseVersion, meta.serverScope].every(s => typeof s === 'string' && !!s)) {
      skip('unsupported_request'); continue;
    }
    if (ix.ambiguous.has(meta.responseId)) { skip('ambiguous_response'); continue; }
    // Eager calls can outlive the stream that issued them. Check actual
    // retained history before applying a menu filter. Synthetic events and
    // carried IDs outside the indexed runs have no local call record.
    const brokenHistory = items.some(item => {
      const id = item.call_id;
      if (typeof id !== 'string') return false;
      if (!ix.calls.has(id)) return unavailable.has(id);
      const origin = ix.calls.get(id)?.resp;
      return typeof origin !== 'string' || !completed.has(origin);
    });
    const historyIssue = checkHistory?.(items, meta);
    completed.add(meta.responseId);
    if (brokenHistory) { skip('unverified_history'); continue; }
    if (historyIssue) { skip(historyIssue); continue; }
    if (meta.multimodal !== false) { skip('unsupported_request'); continue; }
    // Preserve the delta chain even when the active prompt changes mid-run.
    if (fingerprint.some(k => slice[k] !== undefined && meta[k] !== slice[k])) { skip('other_version'); continue; }
    let tools: Tool[];
    try {
      const snap = snapshots(meta);
      if (slice.maxSystemChars !== undefined && snap.system.length > slice.maxSystemChars) { skip('long_system'); continue; }
      tools = snap.tools;
      const text = items.filter(m => m.type === 'message' && m.role === 'system').map(m => plain(m.content)).join('\n');
      if (!text || text !== snap.system) throw Error('system mismatch');
    } catch { skip('snapshot'); continue; }
    const answer = ix.outputs.get(meta.responseId) ?? [];
    const issued = answer.filter(m => m.type === 'function_call');
    if (!issued.length) { skip('no_calls'); continue; }
    if (issued.some(call => !tools.some(tool => tool.function.name === call.name))) {
      skip('outside_request_menu');
      continue;
    }
    const log: ObjectRow[] = [], feedback: ObjectRow[] = [];
    try {
      for (const call of issued) {
        const id = asText(call.call_id);
        const entry = ix.calls.get(id), receipt = ix.receipts.get(id);
        if (!entry || !receipt || entry.resp !== meta.responseId || entry.tool !== call.name ||
            !isDeepStrictEqual(JSON.parse(asText(call.arguments)), entry.args) ||
            typeof entry.outcomeKind !== 'string' || !entry.outcomeKind ||
            receipt.status === 'failed' || !plain(receipt.output).trim()) throw Error('receipt mismatch');
        feedback.push(receipt);
        log.push(entry);
      }
    } catch { skip('call_mismatch'); continue; }
    yield { meta, items, tools, answer, feedback, log };
  }
  for (const [id, call] of ix.calls) {
    if (typeof call?.resp !== 'string' || !completed.has(call.resp)) unavailable.add(id);
  }
}

const terminalKinds = new Set(['done', 'blocked', 'failed', 'cancelled', 'partial']);
function verifiedOutcome(row: ObjectRow, ix: Index) {
  const done = ix.outcomes.get(asText(row.call));
  if (row.submitted !== true || typeof row.taskId !== 'string' || !row.taskId ||
      typeof row.mod !== 'string' || !row.mod || !done || done.source !== row.mod || done.taskId !== row.taskId ||
      done.operationId !== row.operationId || done.decisionId !== row.decisionId ||
      typeof done.terminalStatus !== 'string' || !terminalKinds.has(done.terminalStatus)) return undefined;
  return done;
}

function proof(row: ObjectRow, ix: Index, redact: Redactor): Evidence {
  const call = asText(row.call);
  const done = verifiedOutcome(row, ix);
  return {
    id: redact.text(call), tool: asText(row.tool), kind: asText(row.outcomeKind),
    ...(typeof row.taskId === 'string' && { taskId: redact.text(row.taskId) }),
    ...(typeof row.operationId === 'string' && { operationId: redact.text(row.operationId) }),
    ...(typeof row.decisionId === 'string' && { decisionId: redact.text(row.decisionId) }),
    ...(done && { terminalStatus: asText(done.terminalStatus),
      ...(typeof done.skill === 'string' && /^[\w,.-]{1,160}$/u.test(done.skill) && { skill: redact.text(done.skill) }),
      milestone: typeof done.goalMilestoneAdvanced === 'boolean' ? done.goalMilestoneAdvanced : null }),
  };
}

const rejected = new Set(['fail_schema', 'fail_busy', 'fail_cooldown', 'fail_duplicate']);
const fingerprint = ['providerModel', 'thinkingEffort', 'serverScope', 'worldReleaseVersion', 'systemPromptSha256', 'toolSchemaSha256'] as const;
function immediateEnd(frame: Frame, next: Frame | undefined): ObjectRow[] | null {
  if (!next || next.meta.seq !== Number(frame.meta.seq) + 1 || next.log.length !== 1 ||
    next.log[0].tool !== 'end_turn' || next.log[0].outcomeKind !== 'ok' || next.log[0].failed ||
    fingerprint.some(k => k !== 'toolSchemaSha256' && next.meta[k] !== frame.meta[k])) return null;
  const end = frame.tools.find(t => t.function.name === 'end_turn');
  if (!end || !isDeepStrictEqual(end, next.tools.find(t => t.function.name === 'end_turn'))) return null;
  let last = next.items.length - 1;
  while (last >= 0 && next.items[last].type !== 'function_call_output') last--;
  if (last < frame.feedback.length - 1) return null;
  const tail = next.items.slice(last - frame.feedback.length + 1, last + 1);
  if (frame.feedback.some((f, i) => tail[i].type !== 'function_call_output' || f.call_id !== tail[i].call_id ||
    plain(f.output) !== plain(tail[i].output))) return null;
  const gap = next.items.slice(last + 1);
  if (gap.some(item => item.role !== 'developer' || !plain(item.content).startsWith('[STATE]'))) return null;
  return [...gap, ...next.answer, ...next.feedback];
}

export function partition(key: string, val: number): 'train' | 'val' {
  return parseInt(digest('v1:' + key).slice(0, 8), 16) / 0x100000000 < val ? 'val' : 'train';
}

export type RejectionRule = { tool: string; label: string; code: string };

export type CurationOptions = {
  /** Positive rows are not affected. Do not infer cause from the receipt's natural language. */
  rejectionRules?: readonly RejectionRule[];
  declaredTargetFields?: boolean; strictTurns?: boolean; dedupRejectionsSeconds?: number;
  maxInputTokens?: number; excludeUnknownHistory?: boolean; singleRunHistory?: boolean; singleScopeRun?: boolean;
};
export function validateCuration(options: CurationOptions) {
  if (options.declaredTargetFields !== undefined && typeof options.declaredTargetFields !== 'boolean') {
    throw Error('expected boolean declaredTargetFields');
  }
  if (options.singleRunHistory !== undefined && typeof options.singleRunHistory !== 'boolean') {
    throw Error('expected boolean singleRunHistory');
  }
  if (options.singleScopeRun !== undefined && typeof options.singleScopeRun !== 'boolean') {
    throw Error('expected boolean singleScopeRun');
  }
  const rules = options.rejectionRules;
  if (rules !== undefined) {
    const token = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,99}$/.test(v);
    if (!Array.isArray(rules) || rules.length < 1 || rules.length > 1024) throw Error('expected 1..1024 rejection rules');
    for (const r of rules) {
      if (!object(r) || Object.keys(r).sort().join() !== 'code,label,tool' ||
          !token(r.tool) || !token(r.code) || typeof r.label !== 'string' ||
          !(rejected.has(r.label) || r.label === 'redundant_poll')) throw Error('invalid rejection rule');
    }
  }
  if (options.strictTurns !== undefined && typeof options.strictTurns !== 'boolean') throw Error('expected boolean strictTurns');
  if (options.excludeUnknownHistory !== undefined && typeof options.excludeUnknownHistory !== 'boolean') {
    throw Error('expected boolean excludeUnknownHistory');
  }
  if (options.maxInputTokens !== undefined && (!Number.isSafeInteger(options.maxInputTokens) || options.maxInputTokens < 1)) {
    throw Error('expected positive max input tokens');
  }
  const n = options.dedupRejectionsSeconds ?? 0;
  if (!Number.isSafeInteger(n) || n < 0 || n > 3600) throw Error('expected 0..3600 dedup seconds');
}

// An end_turn call and a successfully ended turn are different facts. Only
// request the optional round log for the strict offline verifier.
function confirmedEnd(frame: Frame | undefined, ix: Index): boolean {
  if (!frame || typeof frame.meta.responseId !== 'string') return false;
  const ack = ix.ends.get(frame.meta.responseId);
  return !!ack && ack.ended === true && frame.log.every(t => Number.isSafeInteger(t.round) && t.round === ack.round);
}

/** Bound repeated denials within a run and an exact prompt/menu. Only explicit
 * cooldowns with matching machine codes can group paraphrases of the same op.
 * Other denials must have identical arguments. Never reuse an anchor across
 * a successful call to that tool. Never modify the recorded prompt or log. */
function rejectionWindow(seconds: number) {
  const seen = new Map<string, { at: number; tool: string }>();
  return (frame: Frame, row?: Example) => {
    if (!seconds) return false;
    for (const call of frame.log) {
      if (call.failed || call.outcomeKind !== 'ok') continue;
      for (const [key, value] of seen) if (value.tool === call.tool) seen.delete(key);
    }
    if (row?.kind !== 'dpo_rejected') return false;
    const first = frame.log[0], tool = asText(first.tool);
    const at = typeof first.ts === 'string' ? Date.parse(first.ts) : NaN;
    if (!Number.isFinite(at)) return false;
    const args = first.args;
    const discriminator = object(args) ? [args.action, args.op] : [];
    const group = first.outcomeKind === 'fail_cooldown' && typeof first.code === 'string' && first.code
      && discriminator.some(name => typeof name === 'string' && name.length > 0);
    const key = digest(JSON.stringify([fingerprint.map(k => frame.meta[k]), first.mod, tool, row.label, first.code,
      group && object(args) ? [discriminator, Object.keys(args).sort()] : args]));
    const previous = seen.get(key);
    if (previous && at >= previous.at && at - previous.at < seconds * 1000) return true;
    if (seen.size >= 2048) seen.clear();
    seen.set(key, { at, tool });
    return false;
  };
}

function candidate(frame: Frame, next: Frame | undefined, ix: Index, redact: Redactor, episode: string, val: number, skip: Log, strict: boolean) {
  const { meta, log, answer, feedback, items, tools } = frame;
  const evidence = log.map(e => proof(e, ix, redact));
  const first = log[0];
  const label = first.redundantPoll === true && !first.failed && first.outcomeKind === 'ok_reused' ? 'redundant_poll'
    : first.failed && rejected.has(asText(first.outcomeKind)) ? asText(first.outcomeKind) : '';
  const negative = !!label && log.length === 1;
  const follow: ObjectRow[] = [];
  if (!negative) {
    const hasEnd = log.at(-1)?.tool === 'end_turn';
    const work = hasEnd ? log.slice(0, -1) : log;
    if (!work.length || work.length > 3 || log.some(e => e.outcomeKind !== 'ok' || e.failed || e.redundantPoll) ||
        work.some(e => e.submitted !== true || !e.taskId)) { skip('not_single_decision'); return; }
    // A tool may drop or rewrite arguments and still finish successfully.
    // That proves an effect, but leaves the original model output unverified.
    if (work.some(call => call.code === 'arguments.adjusted')) {
      skip('adjusted_arguments'); return;
    }
    if (work.some((_, i) => !verifiedProgress(evidence[i]))) {
      skip('not_verified'); return;
    }
    if (!hasEnd) {
      const tail = immediateEnd(frame, next);
      if (!tail || !next) { skip('not_immediate_end'); return; }
      follow.push(...tail);
      evidence.push(proof(next.log[0], ix, redact));
    }
    if (strict && !confirmedEnd(hasEnd ? frame : next, ix)) { skip('unconfirmed_end'); return; }
  }

  const target = messages([...answer, ...feedback, ...follow], redact);
  if (target.filter(m => m.role === 'assistant').some(m => m.content && m.content.length > 480)) {
    skip('verbose_target'); return;
  }
  const context = messages(items, redact);
  const row: Example = {
    version: 1, runId: asText(meta.run), episode, split: partition(episode, val),
    kind: negative ? 'dpo_rejected' : 'sft', label: negative ? label : 'verified_end_turn', seq: Number(meta.seq),
    prompt: Object.fromEntries([...fingerprint, 'inputSha256'].map(k => [k, redact.text(asText(meta[k]))])),
    inputTokens: typeof meta.inputTokens === 'number' && meta.inputTokens > 0 ? meta.inputTokens : null,
    messages: negative ? context : [...context, ...target], tools, targetStart: context.length, evidence,
    ...(negative && { rejected: target.filter(m => m.role === 'assistant'), receipts: target.filter(m => m.role === 'tool') }),
  };
  if (follow.length && next) row.prompt.endTurnToolSchemaSha256 = asText(next.meta.toolSchemaSha256);
  checkExample(row);
  return row;
}

export async function* replay(dir: string, header: ObjectRow, redact: Redactor, val: number, skip: Log, slice: TraceSlice = {}, options: CurationOptions = {}, unavailable = new Set<string>()) {
  validateCuration(options);
  const repeated = rejectionWindow(options.dedupRejectionsSeconds ?? 0);
  const snapshots = verifiedSnapshots(dir, redact);
  try { snapshots(header); } catch { skip('bad_run_fingerprint'); return; }
  const scope = options.singleScopeRun ? runScope(header) : undefined;
  const ix = await index(dir, skip, !!options.strictTurns, scope);
  if (scope && !(await scope.confirmed(dir))) { skip('unverified_run_scope'); return; }
  // A supplied episode key may span several runs. Never split inside one run.
  const episode = typeof header.episode === 'string' && header.episode ? digest(header.episode) : basename(dir);
  let previous: Frame | undefined;
  function make(f: Frame, next?: Frame) {
    try {
      const row = candidate(f, next, ix, redact, episode, val, skip, !!options.strictTurns);
      if (row && options.maxInputTokens !== undefined) {
        // Both actual requests must fit. Never trim a prefix or split a call/receipt pair.
        const sizes = [row.inputTokens];
        if (row.prompt.endTurnToolSchemaSha256) {
          const size = next?.meta.inputTokens;
          sizes.push(typeof size === 'number' ? size : null);
        }
        if (sizes.some(n => !n || !Number.isSafeInteger(n) || n < 0)) { skip('missing_input_size'); return; }
        if (Math.max(...sizes.map(n => n ?? 0)) > options.maxInputTokens) { skip('input_limit'); return; }
      }
      if (row && options.excludeUnknownHistory && row.messages.slice(0, row.targetStart).some(
        m => m.role === 'tool' && m.content?.startsWith(UNKNOWN_TOOL))) { skip('unknown_history'); return; }
      if (row?.kind === 'dpo_rejected' && options.rejectionRules) {
        const call = f.log[0];
        // A transport may have historically assigned a broad rejection category to
        // repeated failures with unrelated causes. Be strict even for a known tool.
        if (!options.rejectionRules.some(rule => rule.tool === call.tool &&
          rule.label === row.label && rule.code === call.code)) {
          skip('unverified_rejection'); return;
        }
      }
      if (repeated(f, row)) { skip('repeated_rejection'); return; }
      return row;
    }
    catch { skip('invalid_sample'); return; }
  }
  for await (const frame of frames(dir, ix, snapshots, skip, slice, unavailable, !!options.singleRunHistory)) {
    if (previous) {
      const row = make(previous, frame);
      if (row) yield row;
    }
    previous = frame;
  }
  if (previous) {
    const row = make(previous);
    if (row) yield row;
  }
}
