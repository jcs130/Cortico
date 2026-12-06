import type { EventEnvelope, ToolDef, ToolSchema, TurnGuidance } from 'cortico/core/types.ts';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { hasRole, textOf } from 'cortico/protocol/open-responses/context-helpers.ts';

const DANMAKU_LINE_RE = /\[弹幕\|([^\]|\r\n]+)\]\s*([^\r\n]+)/gu;
const DANMAKU_STOPWORDS = new Set([
  '可以', '一下', '怎么', '什么', '这个', '那个', '去找', '看看', '我们', '你们', '还是', '或者', '现在', '这里', '那里', '大家', '知道',
]);

function extractDanmakuLines(text: string): Array<{ user: string; text: string }> {
  const found: Array<{ user: string; text: string }> = [];
  for (const match of text.matchAll(DANMAKU_LINE_RE)) {
    const user = (match[1] ?? '').trim();
    const body = (match[2] ?? '').trim();
    if (user && body) found.push({ user, text: body });
  }
  return found;
}

function voiceAddressesDanmaku(voiceText: string, item: { user: string; text: string }): boolean {
  const spoken = voiceText.toLowerCase();
  const userLower = item.user.trim().toLowerCase();
  if (!spoken || !userLower) return false;
  if (spoken.includes(userLower)) return true;
  const userChunks = item.user.match(/[\u4e00-\u9fff]{2,}|[a-z0-9_]{2,}/giu) ?? [];
  if (userChunks.some((chunk) => spoken.includes(chunk.toLowerCase()))) return true;
  // Fallback: share any 2-char CJK content bigram with the danmaku body (excluding generic stopwords).
  const cjk = item.text.replace(/[^\u4e00-\u9fff]/gu, '');
  for (let i = 0; i + 1 < cjk.length; i++) {
    const bigram = cjk.slice(i, i + 2);
    if (!DANMAKU_STOPWORDS.has(bigram) && voiceText.includes(bigram)) return true;
  }
  return false;
}

export class LiveTurnGuidance implements TurnGuidance {
  private recentSpokenVoices: Array<{ text: string; at: number }> = [];
  private pendingDanmaku: Array<{ user: string; text: string; at: number; reminded: boolean }> = [];

  delivered(delivered: readonly EventEnvelope[], now = Date.now()): void {
    this.pendingDanmaku = this.pendingDanmaku.filter((d) => now - d.at <= 180_000);
    for (const e of delivered) {
      if (e.origin !== 'external') continue;
      for (const parsed of extractDanmakuLines(e.text)) {
        const dup = this.pendingDanmaku.some((d) => d.user === parsed.user && d.text === parsed.text && now - d.at <= 30_000);
        if (!dup) {
          this.pendingDanmaku.push({ user: parsed.user, text: parsed.text, at: now, reminded: false });
          while (this.pendingDanmaku.length > 3) this.pendingDanmaku.shift();
        }
      }
    }
  }

  private isInActiveEmergency(recentText: string): boolean {
    const envTakeover = recentText.lastIndexOf('环境危机接管');
    const envRelease = recentText.lastIndexOf('环境冻结解除');
    if (envTakeover > envRelease) return true;
    const drownStart = recentText.lastIndexOf('快溺水了');
    const recover = Math.max(
      recentText.lastIndexOf('传送到home'),
      recentText.lastIndexOf('环境冻结解除'),
      recentText.lastIndexOf('状态很好'),
    );
    return drownStart > recover;
  }

  pendingReply(
    outbound: readonly ContextRecord[],
    schemas: readonly ToolSchema[],
    usedDanmakuNudge: boolean,
    round: number,
    hardCap: number,
    now = Date.now(),
  ) {
    if (usedDanmakuNudge || round >= hardCap || !schemas.some((s) => s.name === 'avatar_voice')) return null;
    this.pendingDanmaku = this.pendingDanmaku.filter((d) => now - d.at <= 180_000);
    const unreplied = this.pendingDanmaku.filter((d) => !d.reminded);
    if (!unreplied.length) return null;
    const recentBatchText = outbound.slice(-6).map((m) => textOf(m)).join('\n');
    if (this.isInActiveEmergency(recentBatchText)) return null;
    for (const item of unreplied) item.reminded = true;
    const itemsStr = unreplied.map((d) => `[弹幕|${d.user}] ${d.text}`).join('；');
    return { event: 'danmaku-reply-nudge', warning: '直播间弹幕尚未收到口播回应，注入一次提醒轮',
      prompt: `直播间观众刚发了弹幕尚未收到你的口播回应：${itemsStr}。观众听不到你的文字思考，请立刻调用 avatar_voice 直接喊对方名字简短回应，并结合上下文调整你的行动（勿重复复述刚才已播报过的脱险细节）。` };
  }

  carry() {
    const now = Date.now();
    this.pendingDanmaku = this.pendingDanmaku.filter((d) => now - d.at <= 180_000);
    const carryParts: string[] = [];
    const recentSpoken = this.recentSpokenVoices.filter((v) => now - v.at <= 90_000).slice(-2);
    if (recentSpoken.length > 0) {
      const items = recentSpoken
        .map((v) => {
          const sec = Math.max(0, Math.round((now - v.at) / 1000));
          const preview = v.text.replace(/\s+/g, ' ').trim().slice(0, 80);
          return `${sec} 秒前：「${preview}」`;
        })
        .join('；');
      carryParts.push(`你刚才不久前刚口播过（${items}），请勿重复复述刚才说过的话。`);
    }
    const pendingCarry = this.pendingDanmaku.filter((d) => !d.reminded);
    if (pendingCarry.length > 0) {
      carryParts.push(`尚未口播回应的近期弹幕：${pendingCarry.map((d) => `[弹幕|${d.user}] ${d.text}`).join('；')}。请尽快用 avatar_voice 直接喊对方名字回应并同步行动。`);
    }
    return carryParts.join('\n');
  }

  repair(outbound: readonly ContextRecord[], assistant: readonly ContextRecord[], schemas: readonly ToolSchema[], batchActionToolCalls: number) {
    if (!schemas.some(s => s.name === 'mc_do' || s.name === 'avatar_voice')) return null;
    const assistantText = assistant.map((entry) => textOf(entry)).join('\n');
    const hasFakeReceipt = /\[(?:对话已发送|mc_do|mc_chat|任务#\d+)\b|\[对话已发送\]/u.test(assistantText);
    const recentWindow = outbound.slice(-24).map((m) => textOf(m)).join('\n');
    const latestUserText = outbound.slice(-4).map((m) => textOf(m)).join('\n');
    const lastAcceptedIdx = Math.max(
      recentWindow.lastIndexOf('收下了,排在'),
      recentWindow.lastIndexOf('正在做任务'),
      recentWindow.lastIndexOf('排进队尾'),
    );
    const lastTerminalIdx = Math.max(
      recentWindow.lastIndexOf('"phase":"completed"'),
      recentWindow.lastIndexOf('"phase":"blocked"'),
      recentWindow.lastIndexOf('"phase":"cancelled"'),
      recentWindow.lastIndexOf('当前无执行中或排队的身体任务'),
      recentWindow.lastIndexOf('身体已原地空闲'),
      recentWindow.lastIndexOf('手上没有在做的事'),
      recentWindow.lastIndexOf('goto 已达成'),
    );
    const hasActiveTaskInContext = lastAcceptedIdx > lastTerminalIdx;
    const lastViewStartedIdx = Math.max(
      recentWindow.lastIndexOf('已受理。结果将随事件送达'),
      recentWindow.lastIndexOf('同类观察正在进行'),
    );
    const lastViewCompletedIdx = recentWindow.lastIndexOf('[view completed]');
    const hasPendingVisualAnalysis = lastViewStartedIdx > lastViewCompletedIdx;
    const hasMcContext = /\[Minecraft|当前无执行中或排队的身体任务|身体已原地空闲|手上没有在做的事|我站着没动|"phase":"(?:completed|blocked|cancelled)"|goto 已达成|\[system\] 已安静|\[进场\||mc_observe|mc_options|mc_memory|mc_queue/u.test(recentWindow);
    const hasExplicitIdleWake = latestUserText.includes('当前无执行中或排队的身体任务')
      || latestUserText.includes('身体已原地空闲')
      || (latestUserText.includes('[system] 已安静') && !hasActiveTaskInContext);
    const voidProseWhileIdle = batchActionToolCalls === 0
      && hasMcContext
      && !hasActiveTaskInContext
      && !hasPendingVisualAnalysis
      && schemas.some(s => s.name === 'mc_do')
      && (assistantText.trim().length > 0 || hasExplicitIdleWake);
    if (!hasFakeReceipt && !voidProseWhileIdle) return null;
    return {
      prompt: '上轮只有未送达的文字。依据最新事件选择实际工具。若任务在推进、需要等待或无需回应，可以用 end_turn，不要模拟系统通知或回执。',
      details: { hasFakeReceipt, voidProseWhileIdle, hasExplicitIdleWake },
    };
  }

  discard(assistant: readonly ContextRecord[], schemas: readonly ToolSchema[]) {
    return schemas.some(s => s.name === 'mc_do') && assistant.some(row =>
      hasRole(row, 'assistant') && /^\[\[system\]\](?:\s|$)/iu.test(textOf(row).trim()));
  }

  prepareArgs(def: ToolDef, args: Record<string, unknown>, outbound: readonly ContextRecord[]) {
    let effectiveArgs = args;
    if (def.name === 'avatar_voice' && args.priority === undefined) {
      const now = Date.now();
      const hasUrgentContext = this.pendingDanmaku.some((d) => now - d.at <= 180_000)
        || this.isInActiveEmergency(outbound.slice(-6).map((m) => textOf(m)).join('\n'));
      const props = (def.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
      if (hasUrgentContext && props && 'priority' in props) {
        effectiveArgs = { ...args, priority: 'urgent' };
      }
    }
    return effectiveArgs;
  }

  accepted(def: ToolDef, voiceArgs: Record<string, unknown> | null, text: string) {
    if (def.name === 'avatar_voice') {
      const spoken = typeof voiceArgs?.text === 'string' ? voiceArgs.text.trim() : '';
      const skipped = /"accepted"\s*:\s*false|"status"\s*:\s*"skipped"/i.test(text);
      if (spoken && !skipped) {
        const now = Date.now();
        this.recentSpokenVoices = this.recentSpokenVoices
          .filter((v) => now - v.at <= 120_000)
          .slice(-3);
        this.recentSpokenVoices.push({ text: spoken, at: now });
        this.pendingDanmaku = this.pendingDanmaku.filter(
          (d) => now - d.at <= 180_000 && !d.reminded && !voiceAddressesDanmaku(spoken, d),
        );
      }
    }
    return ['mc_do', 'mc_escape', 'mc_stop', 'mc_command', 'mc_chat', 'mc_review_view', 'avatar_voice', 'avatar_music', 'aigc_create', 'end_turn', 'call_deferred_tool'].includes(def.name);
  }
}
