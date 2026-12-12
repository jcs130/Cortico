import { describe, expect, it } from 'vitest';
import { LiveTurnGuidance } from '../../bots/cortiv/persona/turn-guidance.ts';
import type { EventEnvelope } from '../../src/core/types.ts';

function event(source: string, type: string, extras: Partial<EventEnvelope> = {}): EventEnvelope {
  return { cursor: 1, ts: '2026-12-10T00:00:00Z', source, type, origin: 'external', text: '', ...extras };
}

describe('LiveTurnGuidance channel routing', () => {
  const hasStage = (name: string) => name === 'avatar_voice';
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
