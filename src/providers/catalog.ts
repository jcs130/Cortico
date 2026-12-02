import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { LLMProviderEntry } from '../core/types.ts';
import { readTextFile } from '../core/util.ts';

/** Explicit scope for a deployment; omission preserves the complete shared catalog. */
export function providerCatalogNames(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name))
      || new Set(value.map(name => name.toLowerCase())).size !== value.length) {
    throw new Error('providerCatalog must contain distinct endpoint names');
  }
  return value.slice();
}

export function readSharedProviderCatalog(root: string, names?: readonly string[]): Record<string, LLMProviderEntry> {
  const entries: Record<string, LLMProviderEntry> = Object.create(null);
  if (!existsSync(root)) return entries;
  const allowed = names && new Set(names);
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!(dir.isDirectory() || dir.isSymbolicLink()) || (allowed && !allowed.has(dir.name))
        || dir.name === '.write-lock' || dir.name.startsWith('.transaction-') || dir.name.startsWith('.deleted-')) continue;
    const file = resolve(root, dir.name, 'config.json');
    if (!existsSync(file)) continue;
    try {
      entries[dir.name] = JSON.parse(readTextFile(file)) as LLMProviderEntry;
    } catch (err) {
      throw new Error(`${file} 解析失败:${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return entries;
}
