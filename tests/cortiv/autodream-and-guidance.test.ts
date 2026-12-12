import { describe, expect, it, afterEach, vi } from 'vitest';
import { functionResult, type ContextRecord } from '../../src/protocol/open-responses/context.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CortiV,
  DEFAULT_DREAM_POLICY,
  DREAM_OVERSIZED_FILE_BYTES,
  HANDOFF_DIR,
} from '../../bots/cortiv/persona/persona.ts';
import { REFLECTION_STATE } from '../../bots/cortiv/persona/periodicReflection.ts';
import { LiveTurnGuidance } from '../../bots/cortiv/persona/turn-guidance.ts';
import type { EventEnvelope, ToolDef, World } from '../../src/core/types.ts';
import { makeFakeHarnessApi } from '../core/helpers.ts';
import { FixtureForkOptions as ForkOptions, records } from '../core/fixture-protocol.ts';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeWorld(tools: string[]): World {
  return {
    id: 'mc-task-agent',
    tools: () => tools.map((name): ToolDef => ({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      tags: [],
      handler: async () => 'ok',
    })),
    start: async () => {},
    stop: async () => {},
  } as unknown as World;
}

function idleEvent(cursor: number, text = '[Minecraft] 当前无执行中或排队的身体任务，距首次空闲采样约 3 分钟。'): EventEnvelope {
  return {
    cursor,
    type: 'mc-task-agent.observation',
    ts: '2026-12-08T16:00:00+08:00',
    source: 'mc-task-agent',
    origin: 'external',
    text,
  };
}

describe('CortiV AutoDream workspace hygiene, worldTools allowlist, idle catch-up & reflection bridge', () => {
  it('surfaces oversized active workspace files and skips archives/handoffs/constitution', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = tempDir('cortiv-autodream-size-');
    mkdirSync(join(dir, 'viewers', 'tig'), { recursive: true });
    mkdirSync(join(dir, 'archive'), { recursive: true });
    mkdirSync(join(dir, HANDOFF_DIR), { recursive: true });
    writeFileSync(join(dir, 'viewers', 'tig', 'alice.md'), 'a'.repeat(DREAM_OVERSIZED_FILE_BYTES + 10 * 1024), 'utf8');
    writeFileSync(join(dir, 'notes.md'), 'b'.repeat(DREAM_OVERSIZED_FILE_BYTES + 2 * 1024), 'utf8');
    writeFileSync(join(dir, 'CONSTITUTION.md'), 'c'.repeat(DREAM_OVERSIZED_FILE_BYTES + 12 * 1024), 'utf8');
    writeFileSync(join(dir, 'archive', 'old.md'), 'd'.repeat(DREAM_OVERSIZED_FILE_BYTES + 12 * 1024), 'utf8');
    writeFileSync(join(dir, HANDOFF_DIR, '2026-12-08T00-00-00Z.md'), 'e'.repeat(DREAM_OVERSIZED_FILE_BYTES + 12 * 1024), 'utf8');

    const forks: ForkOptions[] = [];
    const p = new CortiV({ memoryDir: dir });
    p.attach(makeFakeHarnessApi({
      spawnFork: async (opts) => { forks.push(opts); return '(nothing)'; },
    }));

    await p.onHandoff(records([{ role: 'user', content: '聊天记录' }]), { hardTokens: null });
    await vi.advanceTimersByTimeAsync(0);

    expect(forks).toHaveLength(1);
    const userText = String(forks[0].messages.find((m) => m.role === 'user')!.content);
    expect(userText).toContain('[工作区体积]');
    expect(userText.indexOf('- viewers/tig/alice.md (26 KB)')).toBeGreaterThan(-1);
    expect(userText.indexOf('- notes.md (18 KB)')).toBeGreaterThan(userText.indexOf('- viewers/tig/alice.md (26 KB)'));
    expect(userText).not.toContain('CONSTITUTION.md');
    expect(userText).not.toContain('archive/old.md');
    expect(userText).not.toContain('2026-12-08T00-00-00Z.md');
  });

  it('does not send mixed or stale partitions to game memory even when a fork lives across a transfer', async () => {
    let current = 'scope-a';
    const calls: any[] = [];
    const p = new CortiV({ memoryDir:tempDir('scoped-dream-'), worlds:[fakeWorld(['mc_memory'])],
      dreamPolicy:()=>({...DEFAULT_DREAM_POLICY,worldTools:['mc_memory']}) });
    const api=makeFakeHarnessApi({});
    Object.assign(api, {
      visibleHandoffStates:()=>new Map([['mc-task-agent',{scope:current,receipts:[],blockers:[],pending:[]}]]),
      spawnFork:async (opts:unknown)=>{ calls.push(opts); return ''; },
    });
    p.attach(api);
    const run=(partitions?:string[]) => (p as any).runDreamTranscript({owner:'mc-task-agent',partitions,toCursor:1}, 'mention', 1);
    const tool=()=>calls.at(-1).tools.find((t:ToolDef)=>t.name==='mc_memory');
    await run(['scope-b']); expect(tool()).toBeUndefined();
    await run(['scope-a','scope-b']); expect(tool()).toBeUndefined();
    await run(); expect(tool()).toBeUndefined();
    await run(['scope-a']); expect(await tool().handler({},{})).toBe('ok');
    current='scope-b'; expect(await tool().handler({},{})).toMatchObject({failed:true});
  });

  it('checks mixed frames, queued archives and receipt provenance before granting world tools', async () => {
    const world = fakeWorld(['mc_memory']);
    world.handoffState = () => ({scope:'live',receipts:[],blockers:[],pending:[]});
    const p = new CortiV({ memoryDir: tempDir('scoped-frames-'), worlds: [world],
      dreamPolicy: () => ({ ...DEFAULT_DREAM_POLICY, worldTools: ['mc_memory'] }) });
    const forks: ForkOptions[] = [];
    const api = makeFakeHarnessApi({ spawnFork: async opts => { forks.push(opts); return ''; } });
    api.visibleHandoffStates = () => new Map([['mc-task-agent', {scope:'live',receipts:[],blockers:[],pending:[]}]]);
    p.attach(api);
    const frame = (source: string, contextScope?: string) => functionResult('f', 'abc', {
      frame: { events: [{ source, contextScope, cursor: 1, ts: '2026-01-02T01:00:00Z', type:'message', start:0, chars:3 }] },
    });
    const live = frame('mc-task-agent', 'live');
    const other = frame('mc-task-agent', 'away');
    const unknown = frame('mc-task-agent');
    const unrelated = frame('bilibili');
    const check = async (...snapshot: ContextRecord[]) => {
      await (p as any).runDream(snapshot, 1);
      return forks.at(-1)?.tools?.some(t => t.name === 'mc_memory');
    };
    expect(await check(live, unrelated, functionResult('x','chat',{worldReceipt:null}))).toBe(true);
    expect(await check(unrelated, frame('bilibili','live'))).toBe(false);
    expect(await check(live, unknown)).toBe(false);
    expect(await check(other, live)).toBe(false);
    expect(await check(live, functionResult('x','legacy'))).toBe(false);
    expect(await check(live, functionResult('x','transferred',{worldReceipt:{source:'mc-task-agent',scope:null}}))).toBe(false);
    expect(await check(live, functionResult('x','old',{worldReceipt:{source:'mc-task-agent',scope:'away'}}))).toBe(false);
    (p as any).enqueueCooldownDream([unknown],'old.md');
    expect(await check(live)).toBe(false);
    (p as any).enqueueCooldownDream([other],'other.md');
    expect(await check(live)).toBe(false);
    (p as any).enqueueCooldownDream([live],'live.md');
    expect(await check(live)).toBe(true);
    const mixedFrame = functionResult('f','oldchat', {frame:{events:[
      {source:'persona',type:'handoff-note',cursor:1,ts:'2026-01-01T00:00:00Z',start:0,chars:3},
      {source:'mc-task-agent',type:'message',contextScope:'live',cursor:2,ts:'2026-01-02T01:00:00Z',start:3,chars:4},
    ]}});
    expect(await check(mixedFrame)).toBe(true);
    const text = forks.at(-1)?.messages.at(-1)?.content;
    expect(text).toContain('chat');
    expect(text).not.toContain('oldchat');
    const tool = (name: string) => forks.at(-1)!.tools!.find(t => t.name === name)!;
    await tool('read_file').handler({path:'handoffs/legacy.md'}, {role:'dream',log:api.log});
    expect(await tool('mc_memory').handler({}, {role:'dream',log:api.log})).toMatchObject({failed:true});
    api.visibleHandoffStates = () => new Map();
    expect(await check(live)).toBe(false);
  });

  it('respects configurable dream.worldTools allowlist and never exposes unconfigured action tools', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = tempDir('cortiv-autodream-tools-');
    const forks: ForkOptions[] = [];
    const p = new CortiV({
      memoryDir: dir,
      worlds: [fakeWorld(['mc_memory', 'mc_goal', 'mc_do', 'mc_chat'])],
      dreamPolicy: () => ({ ...DEFAULT_DREAM_POLICY, worldTools: ['mc_memory', 'mc_goal'] }),
    });
    p.attach(makeFakeHarnessApi({
      spawnFork: async (opts) => { forks.push(opts); return '(nothing)'; },
    }));

    const dreamDecl = p.declareSessions().find((d) => d.id === 'dream')!;
    const toolNames = dreamDecl.tools().map((t) => t.name);
    expect(toolNames).toContain('mc_memory');
    expect(toolNames).toContain('mc_goal');
    expect(toolNames).not.toContain('mc_do');
    expect(toolNames).not.toContain('mc_chat');

    await p.onHandoff(records([{ role: 'user', content: '推进目标' }]), { hardTokens: null });
    await vi.advanceTimersByTimeAsync(0);
    const sysText = String(forks[0].messages.find((m) => m.role === 'system')!.content);
    expect(sysText).toContain('mc_memory、mc_goal');
    expect(sysText).toContain('8. 其他已授权 World 状态整理（mc_goal）');
    expect(sysText).toContain('player:<小写游戏账号>');
  });

  it('includes mc_social Dream sync guidance when mc_social is allowlisted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = tempDir('cortiv-autodream-social-');
    const forks: ForkOptions[] = [];
    const p = new CortiV({
      memoryDir: dir,
      worlds: [fakeWorld(['mc_memory', 'mc_goal', 'mc_social', 'mc_do'])],
      dreamPolicy: () => ({ ...DEFAULT_DREAM_POLICY, worldTools: ['mc_memory', 'mc_goal', 'mc_social'] }),
    });
    p.attach(makeFakeHarnessApi({
      spawnFork: async (opts) => { forks.push(opts); return '(nothing)'; },
    }));

    const dreamDecl = p.declareSessions().find((d) => d.id === 'dream')!;
    const toolNames = dreamDecl.tools().map((t) => t.name);
    expect(toolNames).toContain('mc_social');
    expect(toolNames).not.toContain('mc_do');

    await p.onHandoff(records([{ role: 'user', content: '今天和队友一起探索了村子' }]), { hardTokens: null });
    await vi.advanceTimersByTimeAsync(0);
    const sysText = String(forks[0].messages.find((m) => m.role === 'system')!.content);
    expect(sysText).toContain('8. 其他已授权 World 状态整理（mc_goal、mc_social）');
    expect(sysText).toContain('用 get 查询已有记录');
    expect(sysText).toContain('用 set 更新该账号');
    expect(sysText).toContain('新增称呼用 addAliases');
    expect(sysText).not.toContain('upsert');
  });

  it('triggers idle catch-up Dream once per new cursor when idleIntervalMinutes elapses', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T16:00:00Z'));
    const dir = tempDir('cortiv-autodream-idle-');
    const forks: ForkOptions[] = [];
    let currentCursor = 101;
    const makeSnap = () => [{
      role: 'user' as const,
      content: `游标 ${currentCursor} 的现场记录`,
      frame: {
        events: [{
          cursor: currentCursor,
          ts: '2026-12-08T16:00:00Z',
          source: 'mc-task-agent',
          type: 'mc-task-agent.observation',
          start: 0,
          chars: 10,
        }],
      },
    }];

    const p = new CortiV({
      memoryDir: dir,
      dreamPolicy: () => ({ ...DEFAULT_DREAM_POLICY, minIntervalMinutes: 15, idleIntervalMinutes: 60 }),
    });
    p.attach(makeFakeHarnessApi({
      sessionInfo: (id) => ({
        id,
        running: 0,
        snapshot: id === 'main' ? makeSnap() : null,
        estTokens: 50_000,
        hardTokens: null,
        openingTokens: null,
      }),
      spawnFork: async (opts) => { forks.push(opts); return '(nothing)'; },
    }));

    // First idle triggers immediately because no prior Dream has run.
    p.onIdle();
    await vi.advanceTimersByTimeAsync(0);
    expect(forks).toHaveLength(1);

    // Same cursor after 61 min must NOT re-trigger Dream.
    vi.advanceTimersByTime(61 * 60_000);
    p.onIdle();
    await vi.advanceTimersByTimeAsync(0);
    expect(forks).toHaveLength(1);

    // New cursor before 60 min elapsed must NOT trigger yet.
    currentCursor = 102;
    vi.setSystemTime(new Date('2026-12-08T16:30:00Z'));
    p.onIdle();
    await vi.advanceTimersByTimeAsync(0);
    expect(forks).toHaveLength(1);

    // New cursor after 60 min elapsed triggers Dream once.
    vi.setSystemTime(new Date('2026-12-08T17:05:00Z'));
    p.onIdle();
    await vi.advanceTimersByTimeAsync(0);
    expect(forks).toHaveLength(2);
  });

  it('bridges latest PeriodicReflection candidate into Dream input once per candidate cursor', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = tempDir('cortiv-autodream-reflect-');
    const forks: ForkOptions[] = [];
    const personaState: Record<string, unknown> = {
      [REFLECTION_STATE]: {
        startedAt: Date.now() - 10_000,
        consumedCursor: 500,
        candidate: {
          key: 'k',
          cursor: 500,
          citations: [{ cursor: 498, id: 'run:1' }, { cursor: 500, id: 'run:2' }],
          nextTest: '在树冠遇到藤蔓时暂禁跑酷再寻路',
          expected: '下树路径在 10 秒内取得位移',
          published: true,
        },
      },
    };
    const p = new CortiV({ memoryDir: dir });
    p.attach(makeFakeHarnessApi({
      personaState: () => personaState,
      spawnFork: async (opts) => { forks.push(opts); return '(nothing)'; },
    }));

    await p.onHandoff(records([{ role: 'user', content: '第一段' }]), { hardTokens: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(String(forks[0].messages.find((m) => m.role === 'user')!.content)).toContain('[后台复盘候选] 游标 #500');
    expect(String(forks[0].messages.find((m) => m.role === 'user')!.content)).toContain('在树冠遇到藤蔓时暂禁跑酷再寻路');

    // Second handoff with unchanged candidate cursor does not repeat the same candidate.
    await p.onHandoff(records([{ role: 'user', content: '第二段' }]), { hardTokens: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(String(forks[1].messages.find((m) => m.role === 'user')!.content)).not.toContain('[后台复盘候选]');
  });
});

describe('LiveTurnGuidance idle end_turn streak fallback', () => {
  const endTurnTool: ToolDef = { name: 'end_turn', description: '', parameters: {}, tags: [], handler: async () => '' };
  const mcDoTool: ToolDef = { name: 'mc_do', description: '', parameters: {}, tags: [], handler: async () => '' };

  it('emits a single semantic carry nudge after 3 consecutive idle end_turns without blocking end_turn, and resets on action', () => {
    const g = new LiveTurnGuidance();
    for (let i = 1; i <= 2; i++) {
      g.delivered([idleEvent(i)]);
      expect(g.accepted(endTurnTool, null, '[turn ended]')).toBe(true);
      expect(g.carry()).toBe('');
    }
    g.delivered([idleEvent(3)]);
    expect(g.accepted(endTurnTool, null, '[turn ended]')).toBe(true);
    const nudge = g.carry();
    expect(nudge).toContain('连续 3 轮在空闲唤醒时直接 end_turn');
    // Reset after reminding once so it does not spam the next turn.
    expect(g.carry()).toBe('');

    // Any real action resets the streak.
    g.delivered([idleEvent(4)]);
    g.accepted(endTurnTool, null, '[turn ended]');
    g.delivered([idleEvent(5)]);
    g.accepted(endTurnTool, null, '[turn ended]');
    g.delivered([idleEvent(6)]);
    expect(g.accepted(mcDoTool, null, 'accepted')).toBe(true);
    g.accepted(endTurnTool, null, '[turn ended]');
    expect(g.carry()).toBe('');
  });
});
