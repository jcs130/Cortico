import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** log.N.jsonl 的 N 越大越旧;旧→新排,log.jsonl 最后 */
export function logFiles(runDir: string): string[] {
  if (!existsSync(runDir)) return [];
  const gens = readdirSync(runDir)
    .map((n) => /^log\.(\d+)\.jsonl$/.exec(n))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number(m[1]))
    .sort((a, b) => b - a)
    .map((n) => join(runDir, `log.${n}.jsonl`));
  const head = join(runDir, 'log.jsonl');
  return existsSync(head) ? [...gens, head] : gens;
}
