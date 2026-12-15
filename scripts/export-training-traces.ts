import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, realpathSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readTextFile } from '../src/core/util.ts';
import { object } from './training/messages.ts';
import { redactor } from './training/redaction.ts';
import { replay } from './training/replay.ts';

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
  runs: string; out: string; from: string; to: string; val?: number; deny?: string[];
}) {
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
    .map(e => e.name).filter(key => key.slice(2, 10) >= start && key.slice(2, 10) <= end).sort();
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const stats = {
    schema: 1, from: args.from, to: args.to, validationFraction: val, runs: runs.length, audited: 0,
    examples: 0, sft: 0, dpoRejected: 0, tokenSamples: 0, meanInputTokens: 0, meanContextChars: 0,
    byRun: Object.create(null) as Record<string, {split: string; examples: number}>,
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
    for (const run of runs) {
      const dir = join(root, run), file = join(dir, 'run.json');
      let meta: unknown;
      try {
        if (realpathSync(file) !== resolve(file)) throw Error('linked');
        meta = JSON.parse(readTextFile(file));
      } catch { skip('unreadable_run'); continue; }
      if (!object(meta) || meta.run !== run || meta.traceVersion !== 1 || meta.provisional !== false) {
        skip('unversioned_or_provisional'); continue;
      }
      stats.audited++;
      for await (const row of replay(dir, meta, redact, val, skip)) {
        const record = JSON.stringify(row) + '\n';
        if (args.deny?.some(s => record.includes(s))) { skip('sensitive'); continue; }
        const stream = files.get(row.kind + '.' + row.split + '.jsonl')!;
        writeFileSync(stream.fd, record);
        stream.hash.update(record);
        stream.rows++;
        stats.examples++;
        if (row.kind === 'sft') stats.sft++;
        else { stats.dpoRejected++; count(stats.byReason, row.label); }
        const entry = stats.byRun[run] ??= {split: row.split, examples: 0};
        if (entry.split !== row.split) throw Error('split changed within run');
        entry.examples++;
        count(stats.byTool, row.evidence[0].tool);
        if (row.inputTokens !== null) { stats.tokenSamples++; tokens += row.inputTokens; }
        contextChars += JSON.stringify(row.messages.slice(0, row.targetStart)).length;
      }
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
    from: {type:'string'}, to: {type:'string'}, runs: {type:'string', default:'data/runs'},
    out: {type:'string'}, val: {type:'string', default:'0.1'}, redact: {type:'string'},
  }});
  if (!v.from || !v.to || !v.out) throw Error('required: --from YYYY-MM-DD --to YYYY-MM-DD --out DIR [--runs DIR] [--redact FILE] [--val 0.1]');
  const deny = v.redact ? JSON.parse(readTextFile(v.redact)) : [];
  if (!Array.isArray(deny) || !deny.every(v => typeof v === 'string')) throw Error('expected a local JSON array of strings');
  const stats = await exportTraces({runs:v.runs, from:v.from, to:v.to, out:v.out, val:Number(v.val), deny});
  console.log(JSON.stringify(stats, null, 2));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    // Never echo malformed input to a terminal shared with other processes.
    console.error(error instanceof SyntaxError ? 'Invalid local JSON' : (error as Error).message);
    process.exitCode = 1;
  });
}
