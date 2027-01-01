import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFakeHarnessApi } from '../core/helpers.ts';
import { nullLogger } from '../../src/core/util.ts';
import { DRAFT_KEY, markDraft, revisitDraft } from '../../bots/cortiv/persona/private-draft.ts';
import { CortiV, DEFAULT_DREAM_POLICY } from '../../bots/cortiv/persona/persona.ts';

const day = 86_400_000;
const start = Date.parse('2026-10-01T06:00:00Z');
const page = 'life/journal.md';
const content = '花开了一半。\n- [ ] 明天画下另一半';
const live = () => new Map();
let state: Record<string, unknown>, dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'personal-day-'));
  mkdirSync(join(dir, 'life'));
  state = {};
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

it('requires work plus an open checkbox and projects only the whitelisted path', () => {
  for (const body of ['# 标题\n- [ ] 单纯计划', '花开了一半。\n- [x] 完成']) {
    writeFileSync(join(dir, page), body);
    expect(markDraft(dir, state, page, start)).toBe(false);
  }
  writeFileSync(join(dir, page), content);
  expect(markDraft(dir, state, 'life/../life/journal.md', start)).toBe(false);
  expect(markDraft(dir, state, page, start)).toBe(true);
  expect(revisitDraft(dir, state, start + day - 1, live)).toBeUndefined();
  expect(revisitDraft(dir, state, start + day, () => new Map([['body', {
    scope: 'test', receipts: [], blockers: [], pending: ['active']
  }]]))).toBeUndefined();
  expect(revisitDraft(dir, state, start + day, () => undefined)).toBeUndefined();
  const line = revisitDraft(dir, state, start + day, live);
  expect(line).toContain(page);
  expect(line + JSON.stringify(state)).not.toMatch(/花开|另一半/);
  expect(markDraft(dir, state, page, start + day + 1)).toBe(false);
  expect(revisitDraft(dir, state, start + day + 2, live)).toBeUndefined();
  state = structuredClone(state);
  expect(revisitDraft(dir, state, start + 2 * day, live)).toContain(page);
  expect(markDraft(dir, state, page, start + 2 * day)).toBe(false);
  expect(revisitDraft(dir, state, start + 3 * day, live)).toBeUndefined();
});

it('drops a changed, completed, missing or expired revision without waking anyone', () => {
  for (const next of ['另写了东西。\n- [ ] 新内容', content.replace('[ ]', '[x]'), null, content]) {
    writeFileSync(join(dir, page), content);
    markDraft(dir, state, page, start);
    if (next === null) rmSync(join(dir, page));
    else writeFileSync(join(dir, page), next);
    expect(revisitDraft(dir, state, start + (next === content ? 31 : 1) * day, live)).toBeUndefined();
    expect(state[DRAFT_KEY]).not.toHaveProperty('draft');
  }
});

it('only bookmarks a foreground write and waits for an existing quiet occasion', async () => {
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(start);
  class P extends CortiV {
    writer() { return this.tools().find(d => d.name === 'write_file')!; }
    tick(seconds: number) { return this.tickText(seconds); }
  }
  const p = new P({memoryDir:dir,dreamPolicy:()=>({...DEFAULT_DREAM_POLICY,enabled:false})});
  p.attach(makeFakeHarnessApi({personaState:()=>state,visibleHandoffStates:live}));
  const tool = p.writer();
  await tool.handler({path:page,content:'整理过的草稿。\n- [ ] 继续'}, {role:'dream',log:nullLogger()});
  expect(state[DRAFT_KEY]).toBeUndefined();
  const result = await tool.handler({path:page,content}, {role:'main',log:nullLogger()});
  expect(result).toContain('[written]');
  expect(state).toHaveProperty([DRAFT_KEY]);
  expect(p.tick(128)).not.toContain(page);
  vi.setSystemTime(start+day+1000);
  expect(p.tick(50)).not.toContain(page);
  expect(p.tick(65)).toContain(page);
  expect(p.tick(200)).not.toContain(page);
  p.onOpening({reason:'cleared'});
  expect(state[DRAFT_KEY]).toBeUndefined();
}, 30000);
