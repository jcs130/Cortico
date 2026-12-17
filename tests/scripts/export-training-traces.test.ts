import { afterEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportTraces } from '../../scripts/export-training-traces.ts';
import { checkExample, type Example } from '../../scripts/training/messages.ts';
import { hasUndeclaredFields } from '../../scripts/training/target-validator.ts';
import { redactor } from '../../scripts/training/redaction.ts';
import { RunTrace } from '../../src/core/run-trace.ts';
import { writeRunJson } from '../../src/core/run.ts';
import type { World, EventEnvelope } from '../../src/core/types.ts';
import type { ToolCallEntry } from '../../src/core/tool-log.ts';
import type { Request } from '../../src/protocol/open-responses/index.ts';

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const read = (file: string) => readFileSync(file, 'utf8');
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'train-export-'));
  temps.push(root);
  return { root, runs: join(root, 'runs'), out: join(root, 'out'),
    from: '2026-01-01', to: '2026-01-02', deny: ['hiddenName'] };
}
function example(runs: string, id = 'r-20260101-000000-cafe', mode = 'done') {
  const dir = join(runs, id);
  mkdirSync(dir, { recursive: true });
  const run = { id, dir, runsDir: runs, startedAt: new Date().toISOString(), previousRun: null };
  writeRunJson(run, { bot: 'test' });
  const trace = new RunTrace(run, err => { throw Error(err); });
  const world = { id: 'sample', traceIdentity: () => ({ worldReleaseVersion: 'v1', serverScope: 'local' }) } as World;
  const append = (file: string, row: object) => appendFileSync(join(dir, file), JSON.stringify({run: id, ...row}) + '\n');
  const tools = ['act', 'query', 'end_turn'].map(name => ({ type: 'function', name,
    parameters: { type: 'object', properties: { what: { type: mode === 'invalid-schema' ? 'unsupported' : 'string' } },
      ...((mode === 'missing-' + name || mode === 'missing-all') && {required: ['missing']}) }, description: 'sample' }));
  const input: object[] = [
    { type: 'message', role: 'system', content: 'prefix PIN: 041258\nCookie: sid=private; more=123\nTest' },
    { type: 'function_call', name: 'external_event_frame', arguments: '{}', call_id: 'e1' },
    { type: 'function_call_output', output: 'hiddenName\nBearer tokentest123\n192.168.1.6:80', call_id: 'e1' },
  ];
  if (mode === 'carried') input.push(
    { type:'function_call', name:'query', arguments:'{}', call_id:'carried' },
    { type:'function_call_output', output:'prior result', call_id:'carried' },
  );
  if (mode === 'unknown') Object.assign(input.at(-1)!, {output:'[unknown tool] previous'});
  // A resumed session can keep only the external event while all inputs and target IDs differ.
  const resumed = mode === 'only-history-shared';
  const state = { type: 'message', role: 'developer', content: resumed ? '[STATE] updated' : '[STATE] idle' };
  let number = 0;
  function step(name: string, kind: string, submitted = false, seconds = 0, extra?: object) {
    number++;
    const cid = (resumed ? 'fresh' : 'call') + number, resp = 'response' + number;
    const feedback = { type: 'function_call_output', call_id: cid, output: 'receipt full ' + cid + ' *'.repeat(400) };
    const text = { type: 'message', role: 'assistant', phase: 'commentary', content: 'One step' };
    const args = extra ?? { what: 'hello' };
    const call = { type: 'function_call', name, arguments: JSON.stringify(args), call_id: cid };
    trace.prepare({ model: 'sample', input: [...input, state], tools, reasoning: { effort: 'none' } } as Request, [world])!(
      { responseId: resp, model: 'sample', status: 'completed', inputTokens: mode === 'long-end' && name === 'end_turn' ? 1001 : 1000 });
    const entry = { seq: number, ts: new Date(Date.UTC(2026,0,1,0,0,seconds)).toISOString(), run: id,
      ...(kind === 'fail_cooldown' && {code:'write_throttled'}),
      ...(mode === 'adjusted' && name === 'act' && {code:'arguments.adjusted'}),
      call: cid, tool: name, role: 'main', resp,
      mod: world.id, args, outcomeKind: kind, failed: kind.startsWith('fail') || undefined, durMs: 5,
      redundantPoll: kind === 'ok_reused' ? true : undefined,
      ...(submitted && {submitted:true, taskId:'test:1', decisionId:'decision'}),
      chars: feedback.output.length, receipt: 'cut' } as ToolCallEntry;
    trace.onTool(entry);
    append('toolcalls.jsonl', entry);
    for (const item of [text, call, feedback]) append('transcript.jsonl', {kind:'item', sess:'main', item,
      ...(item !== feedback && {context: {responseId:resp, responseStatus:'completed'}})});
    input.push(text, call, feedback);
  }
  if (mode !== 'pending') trace.onEvent('sample', {
    origin:'external', ts: new Date().toISOString(), type:'sample.task', cursor:5, source:'sample', text:'result',
    meta:{taskOutcome:{taskId:'test:1', terminalStatus:mode === 'blocked' ? 'blocked' : 'done', durationMs:4}},
  } as EventEnvelope);
  step('act', 'ok', true, 0, mode === 'sensitive' ? {what:'open shared:exampleKey89'} : undefined);
  if (mode === 'interruption') input.push({ type:'message', role:'user', content:'new data' });
  if (mode === 'shrink-menu') tools.splice(0, 1);
  if (mode === 'stale-receipt') Object.assign(input.at(-1)!, {output:'overwritten'});
  step('end_turn', 'ok', false, 0, mode === 'extra-end' ? {reason:'unexpected'} : undefined);
  step('query', 'fail_busy', false, 0, mode === 'sensitive' ? {what:'inviteCode=TEST_ONLY'} : undefined);
  if (mode === 'new-input') input.splice(3);
  step('query', 'ok_reused');
  if (mode === 'denials') {
    step('query', 'fail_busy', false, 299);
    step('query', 'fail_busy', false, 300);
    step('query', 'fail_cooldown', false, 301, {action:'post', message:'one'});
    step('query', 'fail_cooldown', false, 302, {action:'post', message:'two'});
    step('query', 'fail_cooldown', false, 302, {action:'update', message:'two'});
  }
  return dir;
}

it('exports complete tool receipts, context and commentary without label leakage or credentials', async () => {
  const args = setup();
  const dir = example(args.runs);
  const result = await exportTraces(args);
  expect(result).toMatchObject({sft:1, dpoRejected:2, meanInputTokens:1000, byReason:{fail_busy:1,redundant_poll:1}});
  const examples: Example[] = Object.keys(result.files).flatMap(name => {
    const text = read(join(args.out, name));
    expect(text).not.toMatch(/hiddenName|private|041258|more=123|tokentest123|192\.168/);
    return text.trim() ? text.trim().split('\n').map(s => JSON.parse(s)) : [];
  });
  expect(new Set(examples.map(e => e.split)).size).toBe(1);
  for (const s of examples) checkExample(s);
  const positive = examples.find(e => e.kind === 'sft')!;
  expect(positive.messages[positive.targetStart]).toMatchObject({role:'assistant', phase:'commentary', content:'One step'});
  expect(positive.messages.at(-1)?.content?.length).toBeGreaterThan(600);
  expect(positive.tools.map(t => t.function.name)).toEqual(['act','query','end_turn']);
  expect(positive.evidence[0]).toMatchObject({id:'call1', taskId:'test:1', decisionId:'decision', terminalStatus:'done'});
  const negative = examples.find(e => e.label === 'fail_busy')!;
  expect(JSON.stringify(negative.messages)).not.toMatch(/call3|call4/);
  expect(negative.receipts?.[0].content).toContain('receipt full call3');
  expect(() => checkExample({...negative, label:'fail_duplicate'})).toThrow('negative');
  const forged = structuredClone(positive);
  const action = forged.messages[forged.targetStart].tool_calls![0];
  forged.messages[forged.targetStart].tool_calls!.push({...action, id:'callExtra'});
  forged.messages.splice(forged.targetStart+2, 0, {role:'tool',content:'x',tool_call_id:'callExtra'});
  forged.evidence.splice(1,0,{...forged.evidence[0], id:'callExtra', taskId:'test:2',terminalStatus:'blocked'});
  expect(() => checkExample(forged)).toThrow('positive');
  const measured = structuredClone(positive);
  const evidence = measured.evidence[0];
  for (const terminal of [undefined, 'blocked', 'failed', 'cancelled', 'unknown', 'partial']) {
    evidence.terminalStatus = terminal;
    evidence.milestone = terminal !== 'partial';
    expect(() => checkExample(measured)).toThrow('positive');
  }
  evidence.milestone = true;
  expect(() => checkExample(measured)).not.toThrow();
  expect(read(join(dir, 'request-context.jsonl'))).toContain('041258');
  expect((await exportTraces({...args, out:join(args.root, 'again')})).files).toEqual(result.files);
  await expect(exportTraces(args)).rejects.toThrow('empty');
  await expect(exportTraces({...args, out:join(dir, 'not-safe')})).rejects.toThrow('outside');
});
it.each(['blocked','pending','interruption'])('rejects an unverified or interrupted positive (%s)', async mode => {
  const args = setup();
  example(args.runs, undefined, mode);
  expect((await exportTraces(args)).sft).toBe(0);
});
it('quarantines stale, forged and incomplete request contexts', async () => {
  const args = setup();
  const a = example(args.runs);
  const b = example(args.runs, 'r-20260101-000000-beef');
  const c = example(args.runs, 'r-20260102-000000-beef');
  const header = JSON.parse(read(join(a, 'run.json')));
  writeFileSync(join(a, header.toolSchemaPath), '[]');
  writeFileSync(join(b, 'run.json'), '{}');
  const log = join(c, 'request-context.jsonl');
  writeFileSync(log, read(log).replace('prefix PIN', 'forged PIN') + '{"incomplete');
  expect(await exportTraces(args)).toMatchObject({examples:0, skipped:{
    bad_run_fingerprint:1, unversioned_or_provisional:1, input_hash:1, broken_line:1,
  }});
});
it('redacts nested JSON arguments while keeping names and literal strings parseable', () => {
  const r = redactor();
  const clean = r.args(JSON.stringify({ token:'secret', nested:[{ api_key:'other', note:'PIN为123456' }], label:'ok' }));
  expect(JSON.parse(clean)).toMatchObject({token:'[redacted]', label:'ok'});
  expect(clean).not.toMatch(/secret|other|123456/);
  expect(r.text('Cookie: a=one; b=two\nAuthorization: Bearer keykeykey\nhttps://u:pw@host')).not.toMatch(/one|two|keykey|u:pw/);
});

it('matches request fingerprints after dynamic menus change and still replays prefix deltas', async () => {
  const args = setup();
  const dir = example(args.runs, undefined, 'shrink-menu');
  const rows = read(join(dir,'request-context.jsonl')).trim().split('\n').map(line=>JSON.parse(line));
  expect(rows[1].toolSchemaSha256).not.toEqual(rows[0].toolSchemaSha256);
  const all = await exportTraces(args);
  expect(all.sft).toBe(1);
  const run = rows[0].run;
  const { systemPromptSha256, providerModel, serverScope, worldReleaseVersion, thinkingEffort } = rows[0];
  const base = {run,systemPromptSha256,providerModel,serverScope,worldReleaseVersion,thinkingEffort};
  const pick = (i:number) => exportTraces({...args,out:join(args.root,'slice'+i),slice:{...base,toolSchemaSha256:rows[i].toolSchemaSha256}});
  expect(await pick(0)).toMatchObject({examples:0,skipped:{other_version:3}});
  expect(await pick(1)).toMatchObject({examples:2,sft:0,dpoRejected:2,skipped:{other_version:1}});
  expect(await exportTraces({...args,out:join(args.root,'limit'),slice:{maxSystemChars:5}}))
    .toMatchObject({examples:0,skipped:{long_system:4}});
  await expect(exportTraces({...args,out:join(args.root,'bad'),slice:{toolSchemaSha256:'none'}})).rejects.toThrow('filter');
});
it('requires identical receipt contents when joining an end turn',async()=>{
  const args=setup();
  example(args.runs,undefined,'stale-receipt');
  expect((await exportTraces(args)).sft).toBe(0);
});
it('protects nested session material, password commands and non-English labels', () => {
  const r=redactor();
  expect(r.text('管理端PIN码为 422332，控制台的PIN是SAFEhidden。 /login confidential'))
    .not.toMatch(/422332|hidden|confidential/);
  const value=JSON.stringify({tags:[{session_id:'secretA',adminToken:'secretB',consolePin:2123}]});
  expect(r.payload(value)).not.toMatch(/secretA|secretB|2123/);
});

it('strict turn verification needs a unique matching end acknowledgement on the main session', async () => {
  const args = setup();
  const dir = example(args.runs), run = 'r-20260101-000000-cafe';
  const ack = { event:'round', run, round: 2, sess: 'main', resp:'response2', data: { outcome:'ended' } };
  const at = (n: number) => exportTraces({...args, out: args.out+n, curation: { strictTurns:true }});
  const log = (...entries: object[]) => writeFileSync(join(dir, 'log.jsonl'), entries.map(x => JSON.stringify(x)).join('\n'));
  const omitted = { sft:0, dpoRejected:2, skipped:{unconfirmed_end:1} };
  expect(await at(0)).toMatchObject(omitted);
  const calls = join(dir, 'toolcalls.jsonl');
  writeFileSync(calls, read(calls).trim().split('\n').map((s,i) => JSON.stringify({...JSON.parse(s), round:i+1})).join('\n'));
  log({...ack, data:{outcome:'hard-cap'}});
  expect(await at(1)).toMatchObject(omitted);
  log({...ack, round:1}, {...ack, sess:'different'}, {...ack, run:'other'});
  expect(await at(2)).toMatchObject(omitted);
  log(ack,ack);
  expect(await at(3)).toMatchObject(omitted);
  log(ack);
  expect(await at(4)).toMatchObject({sft:1,dpoRejected:2, sftBySkill:{act:1}});
});

it('strict turn verification checks older segments and rejects another match in the head', async () => {
  const args = setup(), dir = example(args.runs), calls = join(dir, 'toolcalls.jsonl');
  const at = (n: number) => exportTraces({...args, out: args.out + n, curation: { strictTurns: true }});
  const ack = { event:'round', run:'r-20260101-000000-cafe', round:2, sess:'main', resp:'response2', data:{outcome:'ended'} };
  writeFileSync(calls, read(calls).trim().split('\n').map((s, i) => JSON.stringify({...JSON.parse(s), round:i+1})).join('\n'));
  writeFileSync(join(dir, 'log.10.jsonl'), JSON.stringify(ack));
  writeFileSync(join(dir, 'log.1.jsonl'), JSON.stringify({...ack, sess:'other'}));
  writeFileSync(join(dir, 'log.jsonl'), JSON.stringify({...ack, resp:'other'}) + '\n');
  expect(await at(0)).toMatchObject({sft:1, dpoRejected:2});
  appendFileSync(join(dir, 'log.jsonl'), JSON.stringify(ack));
  expect(await at(1)).toMatchObject({sft:0, dpoRejected:2, skipped:{unconfirmed_end:1}});
});

it.each(['failed', 'cancelled', 'incomplete', 'absent', 'duplicate'])('holds history with an eager call from a %s stream until it leaves the input', async status => {
  const args = setup(), dir = example(args.runs, undefined, 'new-input');
  const file = join(dir, 'request-context.jsonl');
  const rows = read(file).trim().split('\n').map(x => JSON.parse(x));
  if (status === 'absent') rows[0].responseId = 'another';
  else if (status === 'duplicate') rows.push({...rows[0], seq: 5, status:'failed'});
  else rows[0].status = status;
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n'));
  const result = await exportTraces(args);
  expect(result).toMatchObject({sft:0, dpoRejected:1, byReason:{redundant_poll:1}, skipped:{unverified_history:2}});
  if (status === 'duplicate') expect(result.skipped.ambiguous_response).toBe(1);
});

it('carries missing call provenance across selected runs without attributing synthetic events', async () => {
  const args = setup(), dir = example(args.runs);
  appendFileSync(join(dir, 'toolcalls.jsonl'), JSON.stringify({ run:'r-20260101-000000-cafe',
    role:'main', tool:'query', call:'carried', resp:'unrecorded' }) + '\n');
  example(args.runs, 'r-20260101-000100-cafe', 'carried');
  expect(await exportTraces(args)).toMatchObject({sft:1, dpoRejected:2, skipped:{unverified_history:4}});
});

it('caps repeated negative decisions only within the selected time, run and menu, without shifting the anchor', async () => {
  const args=setup();
  example(args.runs,'r-20260101-000000-cafe','denials');
  example(args.runs,'r-20260101-000100-cafe','denials');
  const base = await exportTraces(args);
  expect(base.dpoRejected).toBe(14);
  const curated = await exportTraces({ ...args,out:args.out+'-curated',curation:{dedupRejectionsSeconds:300} });
  expect(curated).toMatchObject({sft:2,dpoRejected:10,skipped:{repeated_rejection:4},
    byReason:{fail_busy:4,redundant_poll:2,fail_cooldown:4}});
  for (const n of [NaN, -1, 1.5, 3601]) {
    await expect(exportTraces({...args,curation:{dedupRejectionsSeconds:n}})).rejects.toThrow(/dedup seconds/);
  }
});

it('checks positive targets against their recorded schema including a later end, leaving rejected arguments intact', async () => {
  const args = setup();
  for (const [i, mode] of ['missing-act','missing-end_turn','missing-all','invalid-schema','done'].entries()) {
    example(args.runs, 'r-20260101-00000' + i + '-cafe', mode);
  }
  const result = await exportTraces(args);
  expect(result).toMatchObject({sft:1, dpoRejected:8, skipped:{invalid_sft_arguments:3, bad_tool_schema:3}});
});

it('optionally requires disclosed keys for successful targets, preserving the rejected labels', async () => {
  const args = setup();
  example(args.runs, 'r-20260101-000001-cafe', 'extra-end');
  example(args.runs, 'r-20260101-000002-cafe');
  expect(await exportTraces(args)).toMatchObject({sft:2, dpoRejected:4});
  const curation = {declaredTargetFields:true};
  expect(await exportTraces({...args, out:args.out+'-declared', curation})).toMatchObject({
    sft:1, dpoRejected:4, curation, skipped:{undeclared_sft_arguments:1},
  });
  await expect(exportTraces({...args, curation:{declaredTargetFields:1 as any}})).rejects.toThrow('declaredTargetFields');
});

it('distinguishes plain nested arguments from maps, explicit open schemas and complex objects', () => {
  const item = {type:'object', properties:{which:{type:'string'}}};
  const schema = {properties:{steps:{type:'array', items:item}}};
  const value = JSON.parse('{"steps":[{"which":"text"},{"constructor":"unexpected"}]}');
  expect(hasUndeclaredFields(schema, value)).toBe(true);
  expect(hasUndeclaredFields(schema, {steps:[{which:'text'}]})).toBe(false);
  expect(hasUndeclaredFields({properties:{}}, {reason:'extra'})).toBe(true);
  expect(hasUndeclaredFields({properties:{}}, {})).toBe(false);
  for (const extra of [{additionalProperties:true}, {additionalProperties:{type:'string'}},
    {patternProperties:{'^extra':{type:'string'}}}, {anyOf:[{required:['extra']}]},
    {$ref:'#/$defs/named'}, {if:{required:['extra']}}, {allOf:[item]}]) {
    expect(hasUndeclaredFields({properties:{},...extra}, {extra:'ok'})).toBe(false);
  }
  expect(hasUndeclaredFields({type:'object'}, {extra:'ok'})).toBe(false);
  expect(hasUndeclaredFields({properties:{choices:item},additionalProperties:true},
    {extras:1, choices:{unknown:1}})).toBe(true);
});

it('omits invalid history and over-budget turns without changing their neighbours', async () => {
  const args = setup();
  example(args.runs, 'r-20260101-000001-cafe', 'long-end');
  example(args.runs, 'r-20260101-000002-cafe', 'unknown');
  expect(await exportTraces({...args, curation:{maxInputTokens:1000, excludeUnknownHistory:true}})).toMatchObject({
    sft:0, dpoRejected:2, skipped:{unknown_history:3,input_limit:1},
  });
  expect(await exportTraces({...args, out:args.out+'-default'})).toMatchObject({sft:2,dpoRejected:4});
  await expect(exportTraces({...args, curation:{maxInputTokens:0}})).rejects.toThrow(/positive max input/);
});

it('excludes carried history between differently partitioned runs in one pinned export', async () => {
  const args = setup();
  const a = example(args.runs, 'r-20260101-000000-cafe'); // train
  const b = example(args.runs, 'r-20260101-000008-cafe', 'only-history-shared'); // val, only e1 persists
  const runPins = [a,b].map(dir=>{
    const {run,systemPromptSha256,toolSchemaSha256} = JSON.parse(read(join(dir,'run.json')));
    return {run,systemPromptSha256,toolSchemaSha256};
  });
  const batch = await exportTraces({...args, runPins:runPins.slice().reverse()});
  expect(batch).toMatchObject({sft:1,dpoRejected:2,skipped:{cross_split_context:3},runPins});
  expect(Object.keys(batch.byRun)).toEqual([runPins[0].run]);
  const only = await exportTraces({...args,out:args.out+'-val',runPins:[runPins[1]]});
  expect(only.byRun[runPins[1].run]).toEqual({split:'val',examples:3});
  const bad={...args,out:args.out+'-bad'};
  await expect(exportTraces({...bad,runPins:[runPins[0],runPins[0]]})).rejects.toThrow(/multiple pins/);
  await expect(exportTraces({...bad,runPins,slice:{run:runPins[0].run}})).rejects.toThrow(/conflict/);
  await expect(exportTraces({...bad,runPins:[{...runPins[0],run:'r-20260102-000001-cafe'}]})).rejects.toThrow(/missing/);
  await expect(exportTraces({...bad,runPins:[{...runPins[0],toolSchemaSha256:'wrong'}]})).rejects.toThrow(/filter/);
});

it('masks shared destinations in plain text, nested JSON and arguments without hiding the schema', async () => {
  const mask=redactor();
  const input={shareCode:'exampleKey89',invite_key:'testLink',route:'shared:exampleKey89',nested:[{recoveryCode:'emergencyCode'}]};
  const raw='[server] '+JSON.stringify(input)+' 访问令牌为tokenExample 分享码 exampleKey89';
  for(const value of [raw,JSON.stringify({content:raw}),JSON.stringify(input),'open shared:exampleKey89']) {
    expect(mask.payload(value)).not.toMatch(/exampleKey89|testLink|emergencyCode|tokenExample/);
  }
  expect(mask.clean({shareCode:{type:'string'}},true)).toEqual({shareCode:{type:'string'}});
  expect(mask.text('shared:ok')).toBe('shared:ok');
  const args=setup();
  example(args.runs,undefined,'sensitive');
  const batch=await exportTraces(args);
  expect(batch).toMatchObject({sft:0,dpoRejected:1,skipped:{masked_target:2}});
  for(const f of Object.keys(batch.files)) expect(read(join(args.out,f))).not.toMatch(/exampleKey89|TEST_ONLY/);
});

it('requires the tool, category and structured reason in an optional rejection policy', async () => {
  const args = setup();
  example(args.runs, undefined, 'denials');
  const allow = {tool:'query',label:'fail_cooldown',code:'write_throttled'};
  const options = {rejectionRules:[allow]};
  const verified = await exportTraces({...args,curation:options});
  expect(verified).toMatchObject({sft:1,dpoRejected:3,skipped:{unverified_rejection:4},
    byReason:{fail_cooldown:3},curation:{rejectionRuleCount:1}});
  expect(read(join(args.out,'report.json'))).not.toContain('write_throttled');
  for (const other of [{tool:'act'}, {label:'fail_busy'}, {code:'another'}]) {
    const curation = {rejectionRules:[{...allow,...other}]};
    const alt = await exportTraces({...args,out:args.out+Object.keys(other)[0],curation});
    expect(alt).toMatchObject({sft:1,dpoRejected:0,skipped:{unverified_rejection:7}});
  }
  for (const bad of [[], [{...allow,tool:'*'}], [{...allow,label:'ok'}], [{...allow,code:['write_throttled']}],
    [{...allow,source:'secret'}], null]) {
    await expect(exportTraces({...args,out:args.out+'-invalid',curation:{rejectionRules:bad as never}}))
      .rejects.toThrow(/rejection rule/);
  }
});

it('masks the complete encoded reference consistently across captions and arguments without case folding',()=>{
  const mask=redactor();
  const token=Buffer.from(JSON.stringify({scope:'public-test-fixture',offset:12})).toString('base64url')+'.'+'b'.repeat(43);
  const caption='page '+JSON.stringify({next:token});
  const safe=JSON.parse(mask.args(JSON.stringify({cursor:token}))).cursor;
  expect(safe).toMatch(/^\[anon-[a-f0-9]{12}\]$/u);
  expect(mask.payload(caption)).toBe('page '+JSON.stringify({next:safe}));
  expect(mask.text(token.slice(0,-1)+'B')).not.toBe(safe);
  expect(mask.text(token.split('.')[0]!)).not.toContain('eyJ');
  expect(mask.text(JSON.stringify(caption))).toContain(safe);
  expect(mask.text(mask.text(token))).toBe(safe);
  const id=[8,4,4,4,12].map(n=>'d'.repeat(n)).join('-');
  expect(mask.text('r_'+id)).toBe('r_'+mask.text(id));
  expect(mask.text('r_'+id)).not.toContain(id);
});

it('omits raw binary attachments even in escaped embedded receipts and retains schema shapes',()=>{
  const mask=redactor();
  const blob={serializedRecordBase64:'QS8vQj0=',audio_base64:'AA9+'};
  for(const raw of [JSON.stringify(blob),'receipt '+JSON.stringify(blob),JSON.stringify(JSON.stringify(blob))]){
    expect(mask.payload(raw)).not.toMatch(/QS8vQj0|AA9/);
  }
  expect(mask.text('data:audio/wav;base64,QS8vQj0=')).toBe('[redacted]');
  expect(JSON.parse(mask.args(JSON.stringify(blob)))).toEqual({serializedRecordBase64:'[redacted]',audio_base64:'[redacted]'});
  const schema={properties:{serializedRecordBase64:{type:'string'}}};
  expect(mask.clean(schema,true)).toEqual(schema);
});

it('removes host media paths, including quoted receipts with spaces and escaped delimiters', () => {
  const r=redactor();
  const original={rawWav:'V:/Application/media/a b.wav', state:'ok', path:'C:\\Users\\alice\\Private\\record.json'};
  const masked={rawWav:'[redacted]',state:'ok',path:'[redacted]'};
  expect(JSON.parse(r.args(JSON.stringify(original)))).toEqual(masked);
  const nested=JSON.stringify({caption:JSON.stringify(original)});
  expect(JSON.parse(JSON.parse(r.text(nested)).caption)).toEqual(masked);
  expect(r.text('已写 file:///C:/secret.json，仍可查看。')).toBe('已写 [redacted]，仍可查看。');
  expect(r.text('日志 /home/observer/rec/trace.json 结束')).toBe('日志 [redacted] 结束');
  expect(r.text(String.raw`"\\server\private\media file.wav"`)).toBe('"[redacted]"');
  const keep='https://example.org/users/view /home 自定义 example.json minecraft:overworld';
  expect(r.text(keep)).toBe(keep);
  expect(r.text(JSON.stringify(masked))).toBe(JSON.stringify(masked));
});

// The current reply can be valid even if a retained action was never offered.
it.each(['out-of-menu', 'wrong-scope', 'broken-origin'])('holds %s calls only while they are in the training input', async mode => {
  const args = setup(), dir = example(args.runs, undefined, 'new-input');
  const file = join(dir, 'request-context.jsonl');
  const rows = read(file).trim().split('\n').map(x => JSON.parse(x));
  if (mode === 'wrong-scope') rows[0].serverScope = 'other';
  else if (mode === 'broken-origin') rows[0].toolSchemaSha256 = 'f'.repeat(64);
  else {
    const json = JSON.stringify(JSON.parse(read(join(dir, rows[0].toolSchemaPath))).slice(1));
    const hash = createHash('sha256').update(json).digest('hex');
    rows[0].toolSchemaSha256 = hash;
    rows[0].toolSchemaPath = 'snapshots/' + hash + '.json';
    writeFileSync(join(dir, rows[0].toolSchemaPath), json);
  }
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n')+'\n');
  const curation = {singleRunHistory:true};
  expect(await exportTraces({...args, curation})).toMatchObject({
    sft:0, dpoRejected:1, byReason:{redundant_poll:1}, skipped:{unverified_history_menu:2},
  });
  const slice = {toolSchemaSha256:rows[1].toolSchemaSha256};
  expect(await exportTraces({...args, out:args.out+'-pinned', curation, slice}))
    .toMatchObject({examples:1, skipped:{unverified_history_menu:2}});
});

it('checks original menus across disclosure changes and exempts synthetic events only', async () => {
  const args = setup(), dir = example(args.runs, undefined, 'shrink-menu');
  const curation = {singleRunHistory:true};
  const current = JSON.parse(read(join(dir, 'request-context.jsonl')).trim().split('\n')[1]!);
  expect(await exportTraces({...args, curation})).toMatchObject({sft:1, dpoRejected:2});
  expect(await exportTraces({...args, out:args.out+'-pinned', curation, slice:{toolSchemaSha256:current.toolSchemaSha256}}))
    .toMatchObject({dpoRejected:2});
  const other = setup();
  example(other.runs, undefined, 'carried');
  expect(await exportTraces({...other, curation}))
    .toMatchObject({examples:0, skipped:{unverified_history_menu:4}});
  await expect(exportTraces({...other, out:other.out+'-invalid', curation:{singleRunHistory:1 as any}})).rejects.toThrow('singleRunHistory');
});

it.each(['missing', 'duplicate', 'taskId', 'operationId', 'decisionId', 'source', 'terminalStatus'])(
  'excludes unverified %s outcomes only while their admissions are retained', async field => {
    const args = setup(), dir = example(args.runs, undefined, 'new-input');
    const file = join(dir, 'task_outcomes.jsonl');
    const original = read(file);
    const row = JSON.parse(original);
    row[field] = 'unknown';
    writeFileSync(file, field === 'missing' ? '' : field === 'duplicate' ? original + original : JSON.stringify(row) + '\n');
    expect(await exportTraces({...args, curation:{singleRunHistory:true}})).toMatchObject({
      sft:0, dpoRejected:1, byReason:{redundant_poll:1}, skipped:{unverified_history_outcome:2},
    });
    expect(await exportTraces({...args, out:args.out+'-relaxed'})).toMatchObject({sft:0, dpoRejected:2});
  },
);

it.each(['blocked', 'partial', 'failed', 'cancelled'])('allows known %s history without promoting the action', async status => {
  const args = setup(), dir = example(args.runs);
  const file = join(dir, 'task_outcomes.jsonl');
  const row = JSON.parse(read(file));
  row.terminalStatus = status;
  row.reason = 'never copy later evidence into the input';
  writeFileSync(file, JSON.stringify(row) + '\n');
  const result = await exportTraces({...args, curation:{singleRunHistory:true}});
  expect(result).toMatchObject({sft:0, dpoRejected:2});
  for (const name of Object.keys(result.files)) expect(read(join(args.out, name))).not.toContain(row.reason);
});

it('holds the original decision when execution succeeded with adjusted tool arguments',async()=>{
  const args=setup();
  example(args.runs,undefined,'adjusted');
  const result=await exportTraces(args);
  expect(result).toMatchObject({sft:0,dpoRejected:2,skipped:{adjusted_arguments:1},
    byReason:{fail_busy:1,redundant_poll:1}});
});

function scopedRun() {
  const args = setup(), dir = example(args.runs);
  const file = join(dir, 'request-context.jsonl'), events = join(dir, 'events.jsonl');
  const requests = read(file).trim().split('\n').map(line => JSON.parse(line));
  const event = { run:requests[0].run, source:'sample', meta:{contextScope:'local', world:'a'} };
  writeFileSync(events, JSON.stringify(event) + '\n');
  return { args, file, events, requests, event };
}

it('allows a stable scope with events from other sources and undeclared ambient events', async () => {
  const { args, events, event } = scopedRun();
  appendFileSync(events, JSON.stringify({...event, source:'other', meta:{contextScope:'another'}}) + '\n');
  appendFileSync(events, JSON.stringify({...event, meta:{contextScope:null}}) + '\n');
  expect(await exportTraces({...args, curation:{singleScopeRun:true, singleRunHistory:true}}))
    .toMatchObject({examples:3, curation:{singleScopeRun:true}});
});

it.each(['other', 'null', 'release', 'inconsistent', 'second', 'gap', 'torn'])(
  'rejects the entire run before projection when a later request changes scope (%s)', async change => {
    const {args, file, requests} = scopedRun();
    const last = requests.at(-1);
    if (change === 'other') last.serverScope = last.worldIdentities.sample.serverScope = 'another';
    if (change === 'null') last.serverScope = last.worldIdentities.sample.serverScope = null;
    if (change === 'release') last.worldReleaseVersion = last.worldIdentities.sample.worldReleaseVersion = 'v2';
    if (change === 'inconsistent') last.worldIdentities.sample.serverScope = 'another';
    if (change === 'second') last.worldIdentities.second = last.worldIdentities.sample;
    if (change === 'gap') last.seq++;
    writeFileSync(file, requests.map(x=>JSON.stringify(x)).join('\n') + (change === 'torn' ? '\n{' : '\n'));
    const filtered = { ...args, slice:{serverScope:'local'} };
    expect((await exportTraces(filtered)).sft).toBe(1);
    const result = await exportTraces({...filtered, out:args.out+'-strict', curation:{ singleScopeRun:true }});
    expect(result).toMatchObject({ examples:0, skipped:{ unverified_run_scope:1 } });
  });

it.each(['no-event', 'other-source', 'different-scope', 'different-world', 'world-without-scope', 'scope-without-world', 'torn'])(
  'requires consistent independent event evidence (%s)', async change=>{
    const {args, events, event} = scopedRun();
    if (change === 'no-event') rmSync(events);
    if (change === 'other-source') writeFileSync(events, JSON.stringify({...event, source:'other'})+'\n');
    if (change === 'different-scope') appendFileSync(events, JSON.stringify({...event, meta:{contextScope:'other'}})+'\n');
    if (change === 'different-world') appendFileSync(events, JSON.stringify({...event, meta:{contextScope:'local',world:'b'}})+'\n');
    if (change === 'world-without-scope') appendFileSync(events, JSON.stringify({...event, meta:{world:'b'}})+'\n');
    if (change === 'scope-without-world') writeFileSync(events, JSON.stringify({...event, meta:{contextScope:'local'}})+'\n');
    if (change === 'torn') appendFileSync(events,'{');
    expect(await exportTraces({...args,curation:{singleScopeRun:true}}))
      .toMatchObject({examples:0, skipped:{unverified_run_scope:1}});
  });

it('validates the strict scope option', async()=>{
  await expect(exportTraces({...setup(), curation:{singleScopeRun:'false' as any}})).rejects.toThrow('singleScopeRun');
});

it('does not issue a report when the selected journals grow during projection', async()=>{
  const {args,events,event} = scopedRun();
  const pending = exportTraces({...args,curation:{singleScopeRun:true}});
  appendFileSync(events, JSON.stringify(event)+'\n');
  await expect(pending).rejects.toThrow('changed during export');
  expect(()=>readFileSync(join(args.out,'report.json'))).toThrow();
});
