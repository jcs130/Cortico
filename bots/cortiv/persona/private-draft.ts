/** A bookmark, not a scheduler. The owner is the foreground writer.
 * A plain Markdown checkbox opts in. No document body or generated
 * instruction is replayed on a tick. */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { readTextFile } from 'cortico/core/util.ts';
import type { WorldHandoffState } from 'cortico/core/types.ts';

export const DRAFT_KEY = 'cortiv.privateDraft.v1';
const DAY = 86_400_000;
const pages = ['life/journal.md', 'life/album.md', 'life/reading.md', 'life/studio.md'] as const;
type Page = typeof pages[number];
type Draft = { page: Page; digest: string; touched: number; shown: number };
type Shelf = { last?: number; draft?: Draft };

function pageOf(path: unknown): Page | undefined {
  if (typeof path !== 'string') return;
  return pages.find(p => p === path.replaceAll('\\', '/'));
}

function signature(root: string, page: Page): string | undefined {
  try {
    const parent = lstatSync(join(root, 'life'));
    if (!parent.isDirectory() || parent.isSymbolicLink()) return;
    const path = join(root, page);
    const st = lstatSync(path);
    if (!st.isFile() || st.size > 32 * 1024 || st.nlink !== 1) return;
    const body = readTextFile(path).replaceAll('\r\n', '\n').trim();
    // Require work already present and an explicitly unfinished next step.
    const lines = body.split('\n');
    if (!lines.some(l => /^- \[ \] \S/u.test(l))
      || !lines.some(l => !/^\s*[#\-`>]/u.test(l) && l.trim().length >= 4)) return;
    return createHash('sha256').update(body).digest('hex');
  } catch { return; }
}

function readShelf(value: unknown): Shelf {
  if (!value || typeof value !== 'object') return {};
  const { last, draft } = value as Shelf;
  return {
    ...(Number.isSafeInteger(last) ? { last } : {}),
    ...(draft && pageOf(draft.page) && typeof draft.digest === 'string'
      && /^[a-f0-9]{64}$/u.test(draft.digest) && Number.isSafeInteger(draft.touched)
      && (draft.shown === 0 || draft.shown === 1 || draft.shown === 2) ? { draft: { ...draft } } : {}),
  };
}

/** One active draft across the deployment. Switching pages must not reset the
 * daily budget. The original document remains under normal workspace control. */
export function markDraft(root: string, state: Record<string,unknown>, path: unknown, now: number): boolean {
  const page = pageOf(path);
  if (!page) return false;
  const shelf = readShelf(state[DRAFT_KEY]);
  const digest = signature(root, page);
  if (digest) {
    if (shelf.draft?.digest === digest && shelf.draft.page === page) return false;
    shelf.draft = { page, digest, touched: now, shown: 0 };
  } else if (shelf.draft?.page === page) {
    delete shelf.draft;
  } else return false;
  state[DRAFT_KEY] = shelf;
  return true;
}

/** Called on delivery of an already scheduled quiet tick only. Never causes
 * an extra model call, sends chat, changes an active goal or sets a timer. */
export function revisitDraft(root: string, state: Record<string,unknown>, now: number,
  live: () => ReadonlyMap<string, WorldHandoffState> | undefined): string | undefined {
  const shelf = readShelf(state[DRAFT_KEY]);
  const d = shelf.draft;
  if (!d || now - d.touched < DAY || (shelf.last !== undefined && now - shelf.last < DAY)) return;
  // Retain just the exhausted digest so an identical rewrite cannot
  // reset the per-revision budget or keep a project alive indefinitely.
  if (d.shown >= 2 && now - d.touched <= 30 * DAY) return;
  const worlds = live();
  if (!worlds || [...worlds.values()].some(w => !w.scope || w.pending.length > 0)) return;
  if (now - d.touched > 30 * DAY || signature(root, d.page) !== d.digest) {
    delete shelf.draft;
    state[DRAFT_KEY] = shelf;
    return;
  }
  shelf.last = now;
  d.shown++;
  state[DRAFT_KEY] = shelf;
  return '私下留的草稿 ' + d.page + ' 有未勾项。有空且无急事时可翻看再决定是否续写，无需念出或催人。';
}
