import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readTextFile } from '../src/core/util.ts';
import { object } from './training/messages.ts';
import { redactor } from './training/redaction.ts';
import { pinnedRuns, splitBoundary, type RunPin } from './training/split-boundary.ts';
import { targetValidator } from './training/target-validator.ts';
import { replay, type CurationOptions, type TraceSlice, validateCuration, validateSlice } from './training/replay.ts';

// The replay index and the projected rows must cover the same closed journals.
// Snapshot files are already content-addressed and checked when read.
function journals(dir: string) {
  return ['run.json', 'request-context.jsonl', 'events.jsonl', 'transcript.jsonl',
    'toolcalls.jsonl', 'task_outcomes.jsonl'].map(name => {
    const info = statSync(join(dir, name), { bigint: true, throwIfNoEntry: false });
    return info ? [info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/') : '-';
  }).join(',');
}

const day = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s)) ||
      new Date(s).toISOString().slice(0, 10) !== s) throw Error('expected a valid YYYY-MM-DD');
  return s.replaceAll('-', '');
};
function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && !/^\.\.(?:[\\/]|$)/.test(path));
}
function count(map: Record<string, number>, key: string) { map[key] = 1 + (map[key] ?? 0); }

export async function exportTraces(args: {
  runs: string; out: string; from: string; to: string; val?: number; deny?: string[]; slice?: TraceSlice; curation?: CurationOptions; runPins?: RunPin[];
}) {
  const slice = args.slice ?? {};
  validateSlice(slice);
  const pins = pinnedRuns(args.runPins, slice);
  const acceptSplit = splitBoundary();
  const curation = {
    declaredTargetFields: args.curation?.declaredTargetFields,
    singleRunHistory: args.curation?.singleRunHistory, singleScopeRun: args.curation?.singleScopeRun,
    rejectionRules: args.curation?.rejectionRules,
    strictTurns: args.curation?.strictTurns ?? false, dedupRejectionsSeconds: args.curation?.dedupRejectionsSeconds ?? 0,
    maxInputTokens: args.curation?.maxInputTokens, excludeUnknownHistory: args.curation?.excludeUnknownHistory,
  };
  validateCuration(curation);
  // Snapshot the local rules before any asynchronous work. Keep private terms out of the report.
  const { rejectionRules, ...rest } = curation;
  const policy = rejectionRules ? rejectionRules.map(({tool,label,code}) => ({tool,label,code})) : undefined;
  const stamp = policy && createHash('sha256').update(JSON.stringify(policy)).digest('hex');
  const reportOptions = { ...rest, ...(policy && { rejectionRuleCount: policy.length, rejectionRulesSha256: stamp }) };
  const check = targetValidator(curation);
  const start = day(args.from), end = day(args.to);
  const val = args.val ?? 0.1;
  if (end < start || !Number.isFinite(val) || val < 0 || val >= 1) throw Error('bad date range or validation fraction');
  const redact = redactor(args.deny);
  const root = realpathSync(args.runs), out = resolve(args.out);
  let ancestor = out;
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
  if (inside(root, resolve(realpathSync(ancestor), relative(ancestor, out)))) throw Error('output must be outside runs');
  if (existsSync(out) && readdirSync(out).length) throw Error('use a new or empty output directory');
  const runs = readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && /^r-\d{8}-\d{6}-[0-9a-f]{4}$/.test(e.name))
    .map(e => e.name).filter(key => (!slice.run || slice.run === key) && (!pins || pins.has(key)) && key.slice(2, 10) >= start && key.slice(2, 10) <= end).sort();
  if (pins && runs.length !== pins.size) throw Error('pinned run missing or outside date range');
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const stats = {
    schema: 1, slice: redact.clean(slice), ...(pins && {runPins:runs.map(r => pins.get(r))}), curation:reportOptions, from: args.from, to: args.to, validationFraction: val, runs: runs.length, audited: 0,
    examples: 0, sft: 0, dpoRejected: 0, tokenSamples: 0, meanInputTokens: 0, meanContextChars: 0,
    byRun: Object.create(null) as Record<string, {split: string; examples: number}>,
    sftBySkill: Object.create(null) as Record<string, number>,
    byTool: Object.create(null) as Record<string, number>, byReason: Object.create(null) as Record<string, number>,
    skipped: Object.create(null) as Record<string, number>, files: {} as Record<string, {sha256: string; rows: number}>,
  };
  const skip = (label: string) => count(stats.skipped, label);
  const files = new Map<string, {fd: number; hash: ReturnType<typeof createHash>; rows: number}>();
  let tokens = 0, contextChars = 0;
  try {
    for (const type of ['sft', 'dpo_rejected']) for (const split of ['train', 'val']) {
      const name = type + '.' + split + '.jsonl';
      files.set(name, {fd: openSync(join(out, name), 'wx', 0o600), hash: createHash('sha256'), rows: 0});
    }
    const unavailable = new Set<string>();
    for (const run of runs) {
      const dir = join(root, run), file = join(dir, 'run.json');
      const stamp = curation.singleScopeRun ? journals(dir) : undefined;
      let meta: unknown;
      try {
        if (realpathSync(file) !== resolve(file)) throw Error('linked');
        meta = JSON.parse(readTextFile(file));
      } catch { skip('unreadable_run'); continue; }
      if (!object(meta) || meta.run !== run || meta.traceVersion !== 1 || meta.provisional !== false) {
        skip('unversioned_or_provisional'); continue;
      }
      stats.audited++;
      const selection = pins ? {...slice, ...pins.get(run)} : slice;
      for await (const row of replay(dir, meta, redact, val, skip, selection, { ...rest, rejectionRules: policy }, unavailable)) {
        const problem = check(row);
        if (problem) { skip(problem); continue; }
        const record = JSON.stringify(row) + '\n';
        if (args.deny?.some(s => record.includes(s))) { skip('sensitive'); continue; }
        if (!acceptSplit(row)) { skip('cross_split_context'); continue; }
        const stream = files.get(row.kind + '.' + row.split + '.jsonl')!;
        writeFileSync(stream.fd, record);
        stream.hash.update(record);
        stream.rows++;
        stats.examples++;
        if (row.kind === 'sft') {
          stats.sft++;
          const skills = row.evidence.slice(0, -1).map(e => e.skill ?? e.tool);
          count(stats.sftBySkill, skills.join(' + '));
        }
        else { stats.dpoRejected++; count(stats.byReason, row.label); }
        const entry = stats.byRun[run] ??= {split: row.split, examples: 0};
        if (entry.split !== row.split) throw Error('split changed within run');
        entry.examples++;
        for (const item of row.evidence) if (item.tool !== 'end_turn') count(stats.byTool, item.tool);
        if (row.inputTokens !== null) { stats.tokenSamples++; tokens += row.inputTokens; }
        contextChars += JSON.stringify(row.messages.slice(0, row.targetStart)).length;
      }
      if (stamp && stamp !== journals(dir)) throw Error('source journals changed during export');
    }
    for (const [name, file] of files) stats.files[name] = { sha256: file.hash.digest('hex'), rows: file.rows };
  } finally { for (const file of files.values()) closeSync(file.fd); }
  stats.meanInputTokens = stats.tokenSamples ? Math.round(tokens / stats.tokenSamples) : 0;
  stats.meanContextChars = stats.examples ? Math.round(contextChars / stats.examples) : 0;
  writeFileSync(join(out, 'report.json'), JSON.stringify(stats, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return stats;
}

async function main() {
  const {values: v} = parseArgs({ options: {
    'rejection-rules': {type:'string'}, 'single-run-history': {type:'boolean'}, 'single-scope-run': {type:'boolean'}, 'declared-target-fields': {type:'boolean'},
    'run-pins': {type:'string'}, 'max-input-tokens': {type:'string'}, 'exclude-unknown-history': {type:'boolean'},
    'strict-turns': {type:'boolean'}, 'dedup-rejections-seconds': {type:'string'},
    'system-sha256': {type:'string'}, 'tools-sha256': {type:'string'}, 'max-system-chars': {type:'string'},
    'world-release': {type:'string'}, 'server-scope': {type:'string'}, model: {type:'string'}, effort: {type:'string'}, run: {type:'string'},
    from: {type:'string'}, to: {type:'string'}, runs: {type:'string', default:'data/runs'},
    out: {type:'string'}, val: {type:'string', default:'0.1'}, redact: {type:'string'},
  }});
  if (!v.from || !v.to || !v.out) throw Error('required: --from YYYY-MM-DD --to YYYY-MM-DD --out DIR [--runs DIR] [--redact FILE] [--val 0.1]');
  const deny = v.redact ? JSON.parse(readTextFile(v.redact)) : [];
  if (!Array.isArray(deny) || !deny.every(v => typeof v === 'string')) throw Error('expected a local JSON array of strings');
  const runPins = v['run-pins'] ? JSON.parse(readTextFile(v['run-pins'])) : undefined;
  const stats = await exportTraces({runPins,runs:v.runs, from:v.from, to:v.to, out:v.out, val:Number(v.val), deny, curation: {
    maxInputTokens:v['max-input-tokens'] === undefined ? undefined : Number(v['max-input-tokens']),
    excludeUnknownHistory:v['exclude-unknown-history'], singleRunHistory:v['single-run-history'], singleScopeRun:v['single-scope-run'],
    rejectionRules:v['rejection-rules'] === undefined ? undefined : JSON.parse(readTextFile(v['rejection-rules'])),
    declaredTargetFields:v['declared-target-fields'],
    strictTurns:v['strict-turns'], dedupRejectionsSeconds:Number(v['dedup-rejections-seconds'] ?? '0'),
  }, slice:{
    systemPromptSha256:v['system-sha256']?.toLowerCase(), toolSchemaSha256:v['tools-sha256']?.toLowerCase(),
    maxSystemChars:v['max-system-chars'] === undefined ? undefined : Number(v['max-system-chars']),
    worldReleaseVersion:v['world-release'], serverScope:v['server-scope'], providerModel:v.model, thinkingEffort:v.effort, run:v.run,
  }});
  console.log(JSON.stringify(stats, null, 2));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    // Never echo malformed input to a terminal shared with other processes.
    console.error(error instanceof SyntaxError ? 'Invalid local JSON' : (error as Error).message);
    process.exitCode = 1;
  });
}
