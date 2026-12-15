import type { Redactor } from './redaction.ts';

export type ObjectRow = Record<string, unknown>;
export function object(value: unknown): value is ObjectRow {
  return !!value && !Array.isArray(value) && typeof value === 'object';
}
export function asText(value: unknown): string {
  if (typeof value !== 'string') throw Error('not text');
  return value;
}
export function plain(value: unknown): string {
  if (!Array.isArray(value)) return asText(value);
  return value.map(part => {
    if (!object(part)) throw Error('not a text part');
    return asText(part.text);
  }).join('');
}

export type FunctionCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export interface Message {
  role: 'system' | 'user' | 'developer' | 'assistant' | 'tool';
  content: string | null;
  phase?: 'commentary' | 'final_answer';
  tool_calls?: FunctionCall[];
  tool_call_id?: string;
}
export interface Tool { type: 'function'; function: ObjectRow & {name: string} }

function identifier(value: unknown, redact: Redactor): string {
  const s = asText(value);
  if (!s || s.length > 512 || /\s/.test(s)) throw Error('bad identifier');
  return redact.text(s);
}

export function toolDefinitions(raw: unknown, redact: Redactor): Tool[] {
  if (!Array.isArray(raw)) throw Error('missing tools');
  const seen = new Set<string>();
  return raw.map(item => {
    if (!object(item) || item.type !== 'function') throw Error('unsupported tool');
    const {type, ...rest} = item;
    const fields = redact.clean(rest, true);
    if (!object(fields)) throw Error('bad schema');
    const name = identifier(fields.name, redact);
    if (seen.has(name) || name !== item.name || !object(fields.parameters)) throw Error('bad definition');
    seen.add(name);
    return { type, function: { ...fields, name } };
  });
}

/** Keep assistant commentary with its own function calls. Preserve user and developer barriers. */
export function messages(items: ObjectRow[], redact: Redactor): Message[] {
  const result: Message[] = [];
  for (const item of items) {
    if (item.type === 'message') {
      const role = item.role;
      if (role !== 'system' && role !== 'user' && role !== 'developer' && role !== 'assistant') throw Error('unknown role');
      const phase = role === 'assistant' && (item.phase === 'commentary' || item.phase === 'final_answer') ? item.phase : undefined;
      result.push({ role, content: redact.payload(plain(item.content)), ...(phase && {phase}) });
    } else if (item.type === 'function_call') {
      const call: FunctionCall = {
        id: identifier(item.call_id, redact), type: 'function',
        function: { name: identifier(item.name, redact), arguments: redact.args(asText(item.arguments)) },
      };
      const last = result.at(-1);
      if (last?.role === 'assistant' && (last.tool_calls || last.phase === 'commentary')) {
        (last.tool_calls ??= []).push(call);
      } else result.push({ role: 'assistant', content: null, tool_calls: [call] });
    } else if (item.type === 'function_call_output') {
      result.push({ role: 'tool', tool_call_id: identifier(item.call_id, redact), content: redact.payload(plain(item.output)) });
    } else throw Error('unsupported item');
  }
  assertPaired(result);
  return result;
}

export function assertPaired(list: Message[]): void {
  const pending = new Set<string>(), seen = new Set<string>();
  for (const m of list) {
    if (m.role === 'tool') {
      if (!m.tool_call_id || !pending.delete(m.tool_call_id) || typeof m.content !== 'string') throw Error('orphan receipt');
      continue;
    }
    if (pending.size) throw Error('missing receipt');
    if (m.role !== 'assistant' && m.tool_calls) throw Error('invalid caller');
    if (m.content === null && !m.tool_calls?.length) throw Error('empty message');
    for (const c of m.tool_calls ?? []) {
      if (seen.has(c.id)) throw Error('duplicate call');
      seen.add(c.id); pending.add(c.id);
      if (!object(JSON.parse(c.function.arguments))) throw Error('invalid arguments');
    }
  }
  if (pending.size) throw Error('unfinished context');
}

export interface Evidence {
  id: string;
  tool: string;
  kind: string;
  taskId?: string;
  terminalStatus?: string;
  skill?: string;
  milestone?: boolean | null;
  operationId?: string;
  decisionId?: string;
}
export function verifiedProgress(e: Evidence): boolean {
  return e.terminalStatus === 'done' || (e.terminalStatus === 'partial' && e.milestone === true);
}

export interface Example {
  version: 1;
  runId: string;
  episode: string;
  split: 'train' | 'val';
  kind: 'sft' | 'dpo_rejected';
  label: string;
  seq: number;
  prompt: ObjectRow;
  inputTokens: number | null;
  messages: Message[];
  tools: Tool[];
  targetStart: number;
  rejected?: Message[];
  receipts?: Message[];
  evidence: Evidence[];
}
export function checkExample(row: Example): void {
  if (row.version !== 1 || (row.kind !== 'sft' && row.kind !== 'dpo_rejected') ||
      (row.split !== 'train' && row.split !== 'val') || !row.episode ||
      !Number.isSafeInteger(row.seq) || row.seq <= 0 || !/^r-\d{8}-\d{6}-[0-9a-f]{4}$/.test(row.runId)) throw Error('bad identity');
  for (const key of ['systemPromptSha256','toolSchemaSha256','inputSha256']) {
    if (!/^[0-9a-f]{64}$/.test(asText(row.prompt[key]))) throw Error('invalid hash');
  }
  if (!row.messages.length || row.messages[0].role !== 'system' || !row.tools.length) throw Error('missing prefix');
  if (!Number.isInteger(row.targetStart) || row.targetStart <= 0 || row.targetStart > row.messages.length) throw Error('bad target start');
  assertPaired(row.messages.slice(0, row.targetStart));
  const target = row.kind === 'sft' ? row.messages.slice(row.targetStart) : [...(row.rejected ?? []), ...(row.receipts ?? [])];
  assertPaired([...row.messages.slice(0, row.targetStart), ...target]);
  const available = new Set(row.tools.map(t => t.function.name));
  if (available.size !== row.tools.length || row.tools.some(t => t.type !== 'function' ||
    !t.function.name || !object(t.function.parameters))) throw Error('invalid tool definition');
  const calls = target.flatMap(m => m.tool_calls ?? []);
  if (!calls.length || calls.length !== row.evidence.length || calls.some((c, i) =>
    !available.has(c.function.name) || row.evidence[i].id !== c.id || row.evidence[i].tool !== c.function.name)) {
    throw Error('trace mismatch');
  }
  if (row.kind === 'sft') {
    const work = row.evidence.slice(0, -1);
    if (!work.length || work.length > 3 || row.label !== 'verified_end_turn' || work.some(e =>
      !e.taskId || e.tool === 'end_turn' || !verifiedProgress(e)) ||
      row.evidence.some(e => e.kind !== 'ok') || row.evidence.at(-1)?.tool !== 'end_turn' ||
      row.rejected || row.receipts) throw Error('invalid positive');
  } else if (row.messages.length !== row.targetStart || !row.rejected?.every(m => m.role === 'assistant') ||
    !row.receipts?.every(m => m.role === 'tool') || calls.length !== 1 ||
    row.evidence[0].kind !== (row.label === 'redundant_poll' ? 'ok_reused' : row.label) ||
    !['fail_schema', 'fail_busy', 'fail_cooldown', 'fail_duplicate', 'redundant_poll'].includes(row.label)) throw Error('invalid negative');
}
