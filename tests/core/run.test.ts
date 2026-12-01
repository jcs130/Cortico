import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeRun, openRun } from '../../src/core/run.ts';

describe('runs/index.jsonl', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('关机那行写不进时返回原因，不抛出', () => {
    dir = mkdtempSync(join(tmpdir(), 'cortico-run-'));
    const run = openRun(dir, { timezone: 'Asia/Shanghai', bot: 'test' });
    expect(run.indexError).toBeUndefined();
    // 占住文件名的目录让追加失败
    rmSync(join(run.runsDir, 'index.jsonl'));
    mkdirSync(join(run.runsDir, 'index.jsonl'));
    const error = closeRun(run, { endedAt: run.startedAt, lastCursor: 0, complete: true, reason: 'test' });
    expect(error).toBeTruthy();
  });

  it('linked git worktree 启动的 run 也能写入 12 位 gitSha', () => {
    dir = mkdtempSync(join(tmpdir(), 'cortico-run-wt-'));
    const main = join(dir, 'main');
    const tree = join(dir, 'tree');
    const data = join(dir, 'data');
    mkdirSync(main, { recursive: true });
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      git(main, 'init', '-q');
      git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'wt-root');
      git(main, 'worktree', 'add', '-q', '-b', 'wt-branch', tree);
    } catch {
      return;
    }
    try {
      const want = execFileSync('git', ['-C', tree, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim();
      const run = openRun(data, { timezone: 'Asia/Shanghai', bot: 'test', repoRoot: tree });
      const row = JSON.parse(readFileSync(join(run.runsDir, 'index.jsonl'), 'utf8').trim().split('\n')[0]) as { gitSha?: string | null };
      expect(row.gitSha).toBe(want);
    } finally {
      try { git(main, 'worktree', 'remove', '--force', tree); } catch { /* noop */ }
    }
  });
});
