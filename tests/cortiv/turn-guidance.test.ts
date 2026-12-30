import { describe, expect, it } from 'vitest';
import { functionCall, functionResult, message } from '../../src/protocol/open-responses/context.ts';
import { LiveTurnGuidance } from '../../bots/cortiv/persona/turn-guidance.ts';
import type { EventEnvelope } from '../../src/core/types.ts';

function event(source: string, type: string, extras: Partial<EventEnvelope> = {}): EventEnvelope {
  return { cursor: 1, ts: '2026-12-10T00:00:00Z', source, type, origin: 'external', text: '', ...extras };
}

describe('LiveTurnGuidance channel routing', () => {
  const hasStage = (name: string) => name === 'avatar_voice';
  const stage = {
    name: 'avatar_voice', description: '', parameters: { properties: { priority: {} } }, handler: async () => '', tags: [],
  };
  const viewer = event('bilibili', 'bilibili.danmaku', { text: '[弹幕|云杉] 在路上吗？' });
  const text = '云杉，我在桥边。';
  const queued = '{"accepted":true,"status":"queued"}';

  it.each([
    [{ action: 'status' }, '{"available":true}'],
    [{ action: 'status', text }, queued],
    [{ action: 'stop', text }, queued],
    [{ action: 'speak', text: '  ' }, queued],
    [{ action: 'speak', text }, '{"accepted":true,"status":"failed"}'],
    [{ text }, '{"accepted":false,"status":"skipped"}'],
    [{ text }, '{"nested":{"accepted":true}}'],
    [{ text }, 'unknown'],
  ] as const)('keeps the viewer pending after %j with receipt %s', (args, receipt) => {
    const guidance = new LiveTurnGuidance();
    guidance.delivered([viewer]);
    expect(guidance.accepted(stage, args, receipt)).toBe(false);
    expect(guidance.carry()).not.toContain(text);
    expect(guidance.pendingReply([], [stage], false, 1, 4)?.prompt).toContain(viewer.text);
    if ('action' in args && args.action !== 'speak') expect(guidance.prepareArgs(stage, args, [])).not.toHaveProperty('priority');
  });

  it.each([{ text }, { action: 'speak', text }])('acknowledges an accepted line only once for %j', args => {
    const guidance = new LiveTurnGuidance();
    guidance.delivered([viewer]);
    expect(guidance.accepted(stage, args, queued)).toBe(true);
    expect(guidance.carry()).toContain(text);
    expect(guidance.pendingReply([], [stage], false, 1, 4)).toBeNull();
  });

  const incomingGameChat = event('mc-task-agent', 'mc-task-agent.chat', {
    meta: { communicationKind: 'incoming' },
  });

  it('routes a viewer reply to the stage while leaving status and single-channel deployments accessible', () => {
    const guidance = new LiveTurnGuidance();
    guidance.delivered([event('bilibili', 'bilibili.danmaku')], 1_000);

    expect(guidance.toolDenial('mc_chat', { text: '你好' }, hasStage, 1_000)).toContain('avatar_voice');
    expect(guidance.toolDenial('mc_voice', { action: 'speak' }, hasStage, 1_000)).toContain('avatar_voice');
    expect(guidance.toolDenial('mc_voice', { action: 'status' }, hasStage, 1_000)).toBeUndefined();
    expect(guidance.toolDenial('mc_chat', {}, () => false, 1_000)).toBeUndefined();
    expect(guidance.toolDenial('mc_chat', {}, hasStage, 46_001)).toBeUndefined();
  });

  it('allows a subsequent game reply after a player speaks and ignores bystander chat and delivery receipts', () => {
    const guidance = new LiveTurnGuidance();
    const archiveOnly: EventEnvelope = { ...incomingGameChat, contextDelivery: 'archive-only' };
    guidance.delivered([event('bilibili', 'bilibili.danmaku')], 1_000);
    guidance.delivered([
      archiveOnly,
      event('mc-task-agent', 'mc-task-agent.chat', {
        meta: { communicationKind: 'incoming', replyEligibility: 'bystander' },
      }),
      event('mc-task-agent', 'mc-task-agent.communication', {
        meta: { communicationKind: 'outgoing' },
      }),
      event('other', 'minecraft.chat'),
    ], 2_000);
    expect(guidance.toolDenial('mc_chat', {}, hasStage, 2_000)).toContain('avatar_voice');

    guidance.delivered([incomingGameChat], 3_000);
    expect(guidance.toolDenial('mc_chat', {}, hasStage, 3_000)).toBeUndefined();
  });

  it('classifies unproductive game reads without treating changed observations as unchanged', () => {
    const guidance = new LiveTurnGuidance();

    expect(guidance.unchangedRead('mc_observe', '{"status":"unchanged"}')).toBe(true);
    expect(guidance.unchangedRead('mymc_queue', '正在做任务')).toBe(true);
    expect(guidance.unchangedRead('mc_observe', '{"status":"changed"}')).toBe(false);
    expect(guidance.unchangedRead('read_file', '{"status":"unchanged"}')).toBe(false);
    expect(guidance.unchangedReadHint()).toContain('end_turn');
  });
});

it('rotates skipped game messages without treating a quote, a failure or a successful send as a skipped turn', () => {
  const g = new LiveTurnGuidance();
  const duplicate = '[Minecraft] 近期已发过相同或几乎相同的消息，本次已跳过；勿重试。';
  const throttled = '[游戏聊天] 触发防刷屏频率限制，本次未发出；请直接继续。';
  const tool = { name: 'mc_chat' } as Parameters<LiveTurnGuidance['accepted']>[0];
  for (const line of [duplicate, throttled]) {
    expect(g.unchangedRead('mc_chat', line)).toBe(true);
    expect(g.unchangedRead('mymc_chat', line)).toBe(true);
    expect(g.accepted(tool, {}, line)).toBe(false);
    expect(g.unchangedRead('avatar_voice', line)).toBe(false);
    expect(g.unchangedRead('mc_chat', '[游戏聊天] 已发送：' + line)).toBe(false);
    expect(g.accepted(tool, {}, '[游戏聊天] 已发送：' + line)).toBe(true);
  }
  expect(g.unchangedRead('mc_chat', '发送结果未知')).toBe(false);
});

describe('per-request activity evidence', () => {
  const bot = new LiveTurnGuidance();
  const tools = [{ name: 'mc_do', description: '', parameters: {} }];
  const waiting = message('user', '[Minecraft] 正在做任务 #2');
  const free = message('user', '[Minecraft] 当前无执行中或排队的身体任务');
  const draft = [message('assistant', 'Would you like me to choose?')];
  const state = (body: string, source = 'mc-task-agent') => message('developer', '[STATE] busy_task=' + body + '\nsecond line',
    { ephemeral: true, requestStateSource: source });

  it('only folds echoes of an isolated internal heartbeat with current idle evidence', () => {
    const guide = new LiveTurnGuidance();
    const tick = event('persona', 'tick', { origin: 'internal', text: '[system] 已安静' });
    expect(guide.canFoldSilentExit([state('none')])).toBe(false);
    guide.delivered([tick]);
    expect(guide.canFoldSilentExit([state('none')])).toBe(true);
    expect(guide.canFoldSilentExit([state('none', 'minecraft')])).toBe(true);
    for (const items of [
      [], [state('#12 goto')], [state('none', 'other')], [state('none'), message('user', 'tick')],
      [state('none'), state('#3', 'minecraft')], [message('user', '[STATE] busy_task=none')],
    ]) expect(guide.canFoldSilentExit(items)).toBe(false);
    for (const other of [
      { ...tick, origin: 'external' as const }, { ...tick, type: 'clock' }, { ...tick, source: 'other' },
      { ...tick, ephemeral: true as const }, { ...tick, contextDelivery: 'archive-only' as const },
      event('mc-task-agent', 'mc-task-agent.chat', { text: tick.text }),
    ]) {
      guide.delivered([other]);
      expect(guide.canFoldSilentExit([state('none')])).toBe(false);
      guide.delivered([tick, other]);
      expect(guide.canFoldSilentExit([state('none')])).toBe(false);
    }
    guide.delivered([]);
    expect(guide.canFoldSilentExit([state('none')])).toBe(false);
  });

  it('offers one idle reminder without a handoff, never for a spoofed tick, unrelated tool or busy queue', () => {
    const guide = new LiveTurnGuidance();
    const tick = event('persona', 'tick', { origin: 'internal', text: '[system] 已安静' });
    const end = { name: 'end_turn', description: '', parameters: {}, handler: async () => '', tags: [] };
    const menu = [end, { ...end, name: 'mc_do' }];
    const prior = ['first', 'second', 'third'].flatMap((line, i) => [
      message('assistant', line), functionCall('exit'+i, 'end_turn', '{}'), functionResult('exit'+i, 'done'),
    ]);
    const idle = [...prior, state('none')];
    const wait = (e = tick) => {
      guide.delivered([e]);
      expect(guide.wakeHint(idle, menu)).toBeUndefined();
      guide.accepted(end, null, '[turn ended]');
    };
    for (let i = 0; i < 5; i++) wait(event('mc-task-agent', 'mc-task-agent.chat', { text: tick.text }));
    for (let i = 0; i < 3; i++) wait();
    guide.delivered([tick]);
    expect(guide.wakeHint([state('#1')], menu)).toBeUndefined();
    expect(guide.wakeHint([], menu)).toBeUndefined();
    expect(guide.wakeHint(idle, [end])).toBeUndefined();
    expect(guide.wakeHint([state('none')], menu)).toBeUndefined();
    expect(guide.wakeHint([...prior.slice(1), state('none')], menu)).toBeUndefined();
    expect(guide.wakeHint([message('assistant','second'), ...prior.slice(1), state('none')], menu)).toBeUndefined();
    expect(guide.wakeHint(idle, menu)).toContain('连续 3 轮');
    expect(guide.carry()).toBe('');
    for (let i = 0; i < 6; i++) wait();
    guide.accepted(menu[1], null, 'action accepted');
    wait();
    wait();
    guide.delivered([tick]);
    guide.accepted({ ...end, name: 'mc_bag' }, null, 'inventory');
    guide.accepted(end, null, '[turn ended]');
    for (let i = 0; i < 3; i++) wait();
    guide.delivered([tick]);
    expect(guide.wakeHint(idle, menu)).toContain('连续 3 轮');
    guide.delivered([event('mc-task-agent', 'mc-task-agent.chat')]);
    expect(guide.wakeHint(idle, menu)).toBeUndefined();
  });

  it('filters capped prose only on turns that offer a body action', () => {
    const guide = new LiveTurnGuidance();
    const tool = (name: string) => ({ name, description: '', parameters: {} });
    for (const name of ['mc_do', 'mymc_do', 'mc_body']) {
      expect(guide.omitTruncatedProse([tool('avatar_voice'), tool(name)])).toBe(true);
    }
    expect(guide.omitTruncatedProse([tool('avatar_voice'), tool('mc_observe')])).toBe(false);
    expect(guide.omitTruncatedProse([])).toBe(false);
  });

  describe('scoped game idle cues', () => {
    const source = 'mc-task-agent';
    const scope = { contextScope: 'test', bodyRun: 'one' };
    const cue = (idleReadinessCue: string) => event(source, source + '.observation', {
      meta: { ...scope, idleReadinessCue }, text: 'Ready.',
    });
    const tick = event('persona', 'tick', { origin: 'internal' });
    const snapshot = event(source, source + '.snapshot', { meta: scope });
    const notice = event('persona', 'notice', { origin: 'internal', text: '[system] 1 条新事件,2026-12-01 周二 10:00。' });
    const end = { name: 'end_turn', description: '', parameters: {}, handler: async () => '', tags: [] };
    const history = [
      message('user', notice.text),
      functionCall('input', 'external_event_frame', '{}'),
      functionResult('input', '[1 new event]\n[MC] Ready.'),
    ];

    function exit(guide: LiveTurnGuidance, events: EventEnvelope[], suffix = [state('none')]) {
      guide.delivered(events);
      const hint = guide.wakeHint([...history, ...suffix], tools);
      expect(guide.accepted(end, null, '[turn ended]')).toBe(true);
      return hint;
    }

    it('counts one verified exit per wake across event frames, scoped snapshots and heartbeats', () => {
      const guide = new LiveTurnGuidance();
      expect(exit(guide, [cue('initial'), notice])).toBeUndefined();
      expect(exit(guide, [cue('retry'), snapshot, { ...notice, text: '[system] 2 条新事件。' }])).toBeUndefined();
      expect(exit(guide, [tick])).toBeUndefined();
      expect(guide.carry()).toBe('');
      expect(exit(guide, [cue('recheck'), notice])).toContain('等人、要求停手');
      expect(exit(guide, [tick])).toBeUndefined();
      expect(exit(guide, [cue('recheck'), notice])).toBeUndefined();
    });

    it('only reminds on a verified idle request and never folds an external cue', () => {
      const guide = new LiveTurnGuidance();
      for (let i = 0; i < 3; i++) expect(exit(guide, [cue('initial'), notice])).toBeUndefined();
      expect(exit(guide, [tick])).toContain('连续 3 轮');
      guide.delivered([cue('retry'), notice]);
      expect(guide.canFoldSilentExit([state('none')])).toBe(false);
    });

    it('drops stale evidence after player input, task results, untrusted metadata or a changed body', () => {
      const initial = cue('initial');
      for (const batch of [
        [initial, event(source, source + '.chat', { text: 'Please stop.' }), notice],
        [initial, event('bilibili', 'bilibili.danmaku'), notice],
        [initial, event(source, source + '.evidence'), notice],
        [initial, { ...notice, text: 'Other notice' }],
        [initial, { ...snapshot, meta: { ...scope, contextScope: 'other' } }],
        [{ ...initial, source: 'other' }], [{ ...initial, type: source + '.chat' }],
        [{ ...initial, contextDelivery: 'archive-only' as const }],
        [{ ...initial, meta: { ...initial.meta, bodyRun: 'two' } }],
        [{ ...initial, meta: { ...initial.meta, contextScope: 'other' } }],
        [cue('unknown')], [{ ...initial, meta: { idleReadinessCue: 'retry' } }],
      ]) {
        const guide = new LiveTurnGuidance();
        for (let i = 0; i < 3; i++) exit(guide, [initial, notice]);
        expect(exit(guide, batch)).toBeUndefined();
        expect(exit(guide, [initial, notice])).toBeUndefined();
      }
    });

    it('breaks the streak when the queue is busy, held, unverified or another action succeeds', () => {
      for (const suffix of [[], [state('held')], [state('queued')], [state('#7 build')],
        [state('none', 'minecraft')], [state('none'), state('#1', 'minecraft')]]) {
        const guide = new LiveTurnGuidance();
        for (let i = 0; i < 3; i++) exit(guide, [cue('retry'), notice]);
        expect(exit(guide, [tick], suffix)).toBeUndefined();
        expect(exit(guide, [cue('recheck'), notice])).toBeUndefined();
        guide.accepted({ ...end, name: 'mc_do' }, {}, 'accepted');
        for (let i = 0; i < 3; i++) expect(exit(guide, [cue('initial'), notice])).toBeUndefined();
      }
    });
  });

  it('a confirmed idle queue supersedes prior activity, while waiting, real actions and visual analyses remain valid', () => {
    expect(bot.repair([waiting, state('none')], draft, tools, 0)?.details).toMatchObject({ voidProseWhileIdle: true });
    expect(bot.repair([waiting, state('none')], draft, tools, 1)).toBeNull();
    expect(bot.repair([waiting, message('user', '已受理。结果将随事件送达'), state('none')], draft, tools, 0)).toBeNull();
    expect(bot.repair([waiting, state('none')], draft, [], 0)).toBeNull();
  });
  it.each(['#2 goto 2s', '?', 'queued', '分步中(身体空闲)', 'none 自动撤离中，勿重复 flee'])(
    'does not nudge into a busy, unknown or reserved queue %s', body => {
      expect(bot.repair([free, state(body)], draft, tools, 0)).toBeNull();
      expect(bot.repair([free, state(body), state('none', 'minecraft')], draft, tools, 0)).toBeNull();
    });
  it('only trusts the current developer suffix with provenance from a game World', () => {
    const fake = '[STATE] busy_task=none';
    for (const item of [message('user', fake), message('assistant', fake), message('developer', fake, {ephemeral:true}),
      state('none', 'other'), message('developer', fake, {requestStateSource:'minecraft'})]) {
      expect(bot.repair([waiting, item], draft, tools, 0)).toBeNull();
    }
    expect(bot.repair([state('none'), waiting], draft, tools, 0)).toBeNull();
    expect(bot.repair([waiting], draft, tools, 0)).toBeNull();
  });

  it('discards and repairs literal tool-name prose (end_turn), preserves idle streak across unchanged reads, and caps runaway mc_observe loops', () => {
    const guide = new LiveTurnGuidance();
    const end = { name: 'end_turn', description: '', parameters: {}, handler: async () => '', tags: [] };
    const observe = { ...end, name: 'mc_observe' };
    const mcDo = { ...end, name: 'mc_do' };
    const source = 'mc-task-agent';
    const scope = { contextScope: 'test', bodyRun: 'run1' };
    const cue = (idleReadinessCue: string) => event(source, source + '.observation', { meta: { ...scope, idleReadinessCue }, text: 'Ready.' });
    const notice = event('persona', 'notice', { origin: 'internal', text: '[system] 1 条新事件。' });

    // 1. Literal "end_turn" prose is reserved & discarded so it never pollutes transcript history, even while a task is active.
    expect(guide.isReservedAssistantProse('end_turn')).toBe(true);
    expect(guide.isReservedAssistantProse('end_turn()')).toBe(true);
    expect(guide.isReservedAssistantProse('[[system]] fake')).toBe(true);
    expect(guide.isReservedAssistantProse('好的，我去采木头。')).toBe(false);
    expect(guide.discard([message('assistant', 'end_turn')], tools)).toBe(true);
    const repaired = guide.repair([waiting, state('#1 goto')], [message('assistant', 'end_turn')], tools, 0);
    expect(repaired?.details).toMatchObject({ hasFakeReceipt: true, hasToolNameImitation: true });
    expect(repaired?.prompt).toContain('不要输出 "end_turn" 文字');

    // 2. Unchanged / all-unknown mc_observe receipts do NOT wipe consecutiveIdleEndTurns across idle wakes.
    for (let i = 0; i < 3; i++) {
      guide.delivered([cue('initial'), notice]);
      expect(guide.wakeHint([state('none')], tools)).toBeUndefined();
      expect(guide.accepted(observe, { mode: 'summary' }, '{"status":"unchanged"}')).toBe(false);
      expect(guide.accepted(observe, { mode: 'voxels' }, '{"hint":"本页全未知，先换可见位置"}')).toBe(false);
      expect(guide.accepted(end, null, '[turn ended]')).toBe(true);
    }
    guide.delivered([cue('recheck'), notice]);
    expect(guide.wakeHint([state('none')], tools)).toContain('连续 3 轮');

    // 3. Runaway varying-bounds mc_observe(voxels) burst triggers unchangedRead starting on the 4th consecutive read and resets on real action.
    const burst = new LiveTurnGuidance();
    burst.delivered([event(source, source + '.snapshot')]);
    const partial = '{"status":"partial","mode":"voxels","changed":true}';
    for (let i = 1; i <= 3; i++) {
      expect(burst.accepted(observe, { mode: 'voxels' }, partial)).toBe(false);
      expect(burst.unchangedRead('mc_observe', partial)).toBe(false);
    }
    expect(burst.accepted(observe, { mode: 'voxels' }, partial)).toBe(false);
    expect(burst.unchangedRead('mc_observe', partial)).toBe(true);
    expect(burst.unchangedRead('mc_observe', '{"hint":"本页全未知"}')).toBe(true);
    // Real physical action resets the observe burst counter.
    expect(burst.accepted(mcDo, { steps: [{ skill: 'goto' }] }, 'accepted')).toBe(true);
    expect(burst.unchangedRead('mc_observe', partial)).toBe(false);
  });

  it('supports mc_body parity across toolDenial, wakeHint, repair, discard, and substantive accepted tracking', () => {
    const guide = new LiveTurnGuidance();
    const end = { name: 'end_turn', description: '', parameters: {}, handler: async () => '', tags: [] };
    const mcBody = { ...end, name: 'mc_body' };
    const bodyMenu = [end, mcBody];

    // Channel isolation for mc_body { op: 'act', verb: 'chat' }
    guide.delivered([event('bilibili', 'bilibili.danmaku')], 1_000);
    expect(guide.toolDenial('mc_body', { op: 'act', verb: 'chat', args: { text: 'hi' } }, n => n === 'avatar_voice', 1_000)).toContain('avatar_voice');
    expect(guide.toolDenial('mc_body', { op: 'act', verb: 'move' }, n => n === 'avatar_voice', 1_000)).toBeUndefined();
    expect(guide.toolDenial('mc_body', { op: 'observe' }, n => n === 'avatar_voice', 1_000)).toBeUndefined();

    // Substantive accepted: act/stop = true; catalog/observe/result = false
    expect(guide.accepted(mcBody, { op: 'catalog' }, '{}')).toBe(false);
    expect(guide.accepted(mcBody, { op: 'observe' }, '{}')).toBe(false);
    expect(guide.accepted(mcBody, { op: 'result', requestId: 'r1' }, '{}')).toBe(false);
    expect(guide.accepted(mcBody, { op: 'act', verb: 'move' }, '{"status":"accepted","terminal":false}')).toBe(true);
    expect(guide.accepted(mcBody, { op: 'stop' }, '{"stopConfirmed":true}')).toBe(true);

    // discard & repair work with mc_body menu
    expect(guide.discard([message('assistant', 'end_turn')], bodyMenu)).toBe(true);
    expect(guide.repair([message('user', '[Minecraft] mc_body ready'), state('none')], draft, bodyMenu, 0)?.details)
      .toMatchObject({ voidProseWhileIdle: true });
    // Accepted mc_body receipt without [STATE] suppresses voidProseWhileIdle until terminal:true
    expect(guide.repair([message('user', 'mc_body {"requestId":"r1","status":"accepted","terminal":false}')], draft, bodyMenu, 0)).toBeNull();
    expect(guide.repair([
      message('user', 'mc_body {"requestId":"r1","status":"accepted","terminal":false}'),
      message('user', 'mc_body {"requestId":"r1","status":"completed","terminal":true}'),
    ], draft, bodyMenu, 0)?.details).toMatchObject({ voidProseWhileIdle: true });

    // wakeHint triggers with mc_body menu
    const source = 'mc-task-agent';
    const scope = { contextScope: 'body-test', bodyRun: 'b1' };
    const cue = (idleReadinessCue: string) => event(source, source + '.observation', { meta: { ...scope, idleReadinessCue }, text: 'Ready.' });
    const notice = event('persona', 'notice', { origin: 'internal', text: '[system] 1 条新事件。' });
    for (let i = 0; i < 3; i++) {
      guide.delivered([cue('initial'), notice]);
      expect(guide.wakeHint([state('none')], bodyMenu)).toBeUndefined();
      guide.accepted(end, null, '[turn ended]');
    }
    guide.delivered([cue('recheck'), notice]);
    expect(guide.wakeHint([state('none')], bodyMenu)).toContain('连续 3 轮');
  });
});
