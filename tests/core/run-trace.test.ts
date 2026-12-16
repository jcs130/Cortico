import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { eventView } from '../../src/core/event-view.ts';
import { withAnchors } from '../../src/core/log-context.ts';
import { writeRunJson } from '../../src/core/run.ts';
import { RunTrace } from '../../src/core/run-trace.ts';
import { recordToolCall, ToolCallLog } from '../../src/core/tool-log.ts';
import type { EventEnvelope, World } from '../../src/core/types.ts';
import type { Request } from '../../src/protocol/open-responses/index.ts';

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const event = (cursor: number, source = 'one'): EventEnvelope => ({
  source, cursor, ts: new Date().toISOString(), origin: 'external', type: source + '.status', text: 'value-' + cursor,
  meta: { taskOutcome: { taskId: 'session:2', terminalStatus: 'done' } },
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'run-trace-'));
  temps.push(dir);
  const run = { id: 'run', dir, runsDir: dir, previousRun: null, startedAt: new Date().toISOString() };
  writeRunJson(run, { bot: 'test' });
  const warnings = vi.fn();
  const trace = new RunTrace(run, warnings);
  const log = new ToolCallLog(join(dir, 'toolcalls.jsonl'), { onEntry: e => trace.onTool(e), run: run.id });
  const read = (name: string) => readFileSync(join(dir, name), 'utf8');
  const rows = (name: string) => read(name).trim().split('\n').map(line => JSON.parse(line));
  return { dir, trace, log, read, rows, warnings };
}
it('keeps login provisional until a real scoped request and preserves its predecessor', () => {
  const { trace, read, rows } = setup();
  const request = { model: 'm', input: [], tools: [] } as Request;
  for (const serverScope of [null, null, 'first', 'next']) {
    const world = { id: 'one', traceIdentity: () => ({ worldReleaseVersion: 'v1', serverScope }) } as World;
    trace.prepare(request, [world])!({ responseId: 'id', status: 'completed', model: 'm' });
    expect(JSON.parse(read('run.json')).provisional).toBe(serverScope === null);
  }
  expect(JSON.parse(read('run.json')).serverScope).toBe('first');
  expect(rows('request-context.jsonl').map(row => row.serverScope)).toEqual([null, null, 'first', 'next']);
});

it('freezes exact declarations and input at dispatch and checkpoints across transfers', () => {
  const { trace, rows, read, warnings } = setup();
  let scope = 'first';
  const world = { id: 'one', traceIdentity: () => ({ worldReleaseVersion: 'v2', serverScope: scope }) } as World;
  const system = { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'hello' }] };
  const tools = [{ name: 'act', type: 'function', description: 'Use it', parameters: { type: 'object' } }];
  const req = { model: 'model', reasoning: { effort: 'none' }, input: [system], tools } as Request;
  trace.bootstrap({ ...req, tools: [] }, [world]);
  expect(JSON.parse(read('run.json')).provisional).toBe(true);
  const first = trace.prepare(req, [world])!;
  scope = 'next';
  first({ responseId: 'a', model: 'model-a', status: 'completed' });
  const run = JSON.parse(read('run.json'));
  expect(run).toMatchObject({ bot: 'test', provisional: false, systemPromptSha256: digest('hello'),
    toolSchemaSha256: digest(JSON.stringify(tools)), providerModel: 'model-a', thinkingEffort: 'none',
    serverScope: 'first', worldReleaseVersion: 'v2' });
  expect(read(run.systemPromptPath)).toBe('hello');
  expect(JSON.parse(read(run.toolSchemaPath))).toEqual(tools);
  const suffix = { type: 'message', role: 'developer', content: 'now' };
  trace.prepare({ ...req, tools: [], input: [system, suffix] } as Request, [world])!(
    { responseId: 'b', model: 'model-b', status: 'completed' });
  const [a, b] = rows('request-context.jsonl');
  expect(a.keep).toBe(0);
  expect(b).toMatchObject({ serverScope: 'next', providerModel: 'model-b', keep: 1, append: [suffix] });
  expect(digest(JSON.stringify([...a.append.slice(0, b.keep), ...b.append]))).toBe(b.inputSha256);
  expect(JSON.parse(read('run.json')).serverScope).toBe('first');
  expect(warnings).not.toHaveBeenCalled();
});
it('never copies encrypted reasoning or attachments', () => {
  const { trace, read, rows } = setup();
  const req = { model: 'a', input: [
    { type: 'reasoning', summary: [], encrypted_content: 'private-reasoning' },
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'secret-image' }] },
  ] } as Request;
  trace.prepare(req, [])!({ responseId: 'a', status: 'completed', model: 'a' });
  expect(read('request-context.jsonl')).not.toMatch(/private-reasoning|secret-image/);
  expect(rows('request-context.jsonl')[0]).toMatchObject({ reasoningOmitted: true, multimodal: true });
});
it.each([true, false])('joins only original admissions including fast completions (early=%s)', early => {
  const { trace, rows, log, dir } = setup();
  const submit = (id: string, admission: boolean, failed = false) => withAnchors({ call: id, resp: 'resp' }, () =>
    recordToolCall(log, 'main', 'act', {}, Date.now(), { text: 'body', ...(failed ? { failed: true } : {}),
      trace: { taskId: 'session:2', operationId: 'op', decisionId: 'd', skill: 'a',
        submitted: admission ? true : undefined, outcomeKind: 'ok' } }, 'one'));
  submit('poll', false);
  submit('blocked', true, true);
  trace.onEvent('one', event(1, 'other'));
  trace.onEvent('other', event(2, 'other'));
  if (early) trace.onEvent('one', event(3));
  expect(existsSync(join(dir, 'task_outcomes.jsonl'))).toBe(false);
  submit('original', true);
  submit('race', true);
  trace.onEvent('one', event(3));
  trace.onEvent('one', event(4));
  expect(rows('task_outcomes.jsonl')).toEqual([expect.objectContaining({
    submittedCallId: 'original', skill: 'a', taskId: 'session:2', operationId: 'op', decisionId: 'd',
    terminalStatus: 'done', goalMilestoneAdvanced: null, cursor: 3 })]);
  expect(rows('toolcalls.jsonl')[1]).toMatchObject({ outcomeKind: 'fail_exec', failed: true });
});
it('applies only the producer view without changing raw events, other sources, attachments or internal facts', () => {
  const events = [event(1), event(2), event(3, 'other'), { ...event(4), origin: 'internal' as const },
    { ...event(5), blobs: [{}] } as EventEnvelope];
  const world = { id: 'one', projectEventBatch: () => new Map([[1, null], [2, 'view'], [3, null], [4, null], [5, null]]) } as unknown as World;
  expect(eventView(events, [world], vi.fn()).map(e => e.text)).toEqual(['view', 'value-3', 'value-4', 'value-5']);
  expect(events[1].text).toBe('value-2');
  expect(eventView(events, [{ ...world, projectEventBatch() { throw new Error('offline'); } }], vi.fn())).toEqual(events);
});

it('keeps failed and cancelled streams available for joins without pinning the run opening to them', () => {
  const { trace, read, rows } = setup();
  const request = { model: 'm', input: [], tools: [] } as Request;
  trace.bootstrap(request, []);
  for (const status of ['failed', 'cancelled', 'completed']) {
    trace.prepare(request, [])!({ responseId: status, status, model: status + '-model' });
  }
  expect(rows('request-context.jsonl').map(row => row.status)).toEqual(['failed', 'cancelled', 'completed']);
  expect(JSON.parse(read('run.json'))).toMatchObject({ provisional: false, providerModel: 'completed-model' });
});
