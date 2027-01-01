/**
 * 将交接前的 session 消息渲染为纯文本笔记，不做 I/O；变体措辞由 handoffNoteLines 提供。
 * 收录 user 消息、事件帧、工具入参与回执；speak 类调用仅保留最近段，flow 类调用、
 * assistant 正文、思维链、投递计数通知和上一份交接笔记不收录。完成状态以回执和后续事件为准。
 * snapshot 事件按 source/type、snapshot 工具按名称保留最后一次；相同条目合并并计数。
 * FrameEventRef 将帧拆为事件，时间取入库 ts 并按分钟分组；旧记录缺 ts 时不标时间，
 * 缺 sidecar 时整帧作为一条。
 * 内部召回另作参考，现场条目优先用笔记预算。
 * 最近段 speak 使用 foldTokens；其他条目按年龄折叠：最近四分之一给满预算，
 * 再往前四分之一给四分之一预算，更早条目只留开头。由近到远装入 budgetTokens，
 * 超出的早期条目只记录数量。按软阈值分成历史与最近两段，分别投递并标明时间范围。
 */
import { RESERVED_FRAME_NAMES } from 'cortico/core/loop.ts';
import { EVENT_FRAME_HEADER_RE } from 'cortico/core/markers.ts';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { hasRole, textOf } from 'cortico/protocol/open-responses/context-helpers.ts';
import { estimateTokens } from 'cortico/core/util.ts';

/** 交接笔记自己的事件 type:投递用它,渲染时按它跳过上一份笔记 */
export const HANDOFF_NOTE_TYPE = 'handoff-note';
/** 没拿到预算时归档全文的兜底 */
export const HANDOFF_NOTE_TOKENS = 4096;
/** 默认投递预算上限，避免交接首包挤占新会话剩余空间 */
export const HANDOFF_DELIVERY_TOKENS = 1800;
/** 最近那批条目的单条预算,更早的按年龄衰减 */
export const HANDOFF_FOLD_TOKENS = 1024;

/** 每批外部事件的投递计数通知:onDelivery 注入,交接笔记不收录 */
export function deliveryNotice(count: number): string {
  return `[system] ${count} 条新事件。`;
}

/** 投递计数通知的形状;子类可在条数之后、句号之前接一个逗号和补充。 */
const DELIVERY_NOTICE_RE = /^\[system\] \d+ 条新事件(?:,.*)?。$/;

const HANDOFF_NOTICE_PREFIX = '[system] 交接完了。之前的上下文已经全部清空,工作区的文件都还在。';
const MEMORY_NOTE_RE = /^\[memory\](?:\s|$)/m;
const LEGACY_DREAM_NOTE_RE = /^\[memory\] (?:最近在说的事|后台整理浮现)[:：]/u;
const INTERNAL_LINE_RE = /^\[[^\[\]\r\n]{1,80}\]/u;
const REFERENCE_BUDGET_TOKENS = 512;

/** Short-lived, already delivered operator context. Never derive it from a transcript. */
export interface HandoffRequest {
  scopeKey: string;
  time: number;
  text: string;
}

export interface HandoffNoteOptions {
  recentRequest?: HandoffRequest;
  /** Optional already-scoped historical context from a derived persona. */
  continuity?: readonly string[];
  liveState?: ReadonlyMap<string, import('cortico/core/types.ts').WorldHandoffState>;
  /** speak 类工具名(core 按 'speak' tag 现场给) */
  speechTools: ReadonlySet<string>;
  /** flow 类工具名:整类不进笔记 */
  flowTools?: ReadonlySet<string>;
  /** snapshot 类工具名:同名只留最后一次 */
  snapshotTools?: ReadonlySet<string>;
  /** 笔记落款的时刻 */
  now: Date;
  budgetTokens?: number;
  foldTokens?: number;
  /** 软阈值(epoch ms):不早于它的是最近段;缺失时整份算最近段。有分界但无 ts 的条目归早段。 */
  splitAtMs?: number | null;
}

export interface HandoffNotePart {
  /** 投递用的正文(自带小标题与时间范围) */
  text: string;
  entries: number;
}

export interface HandoffNote {
  /** 存档用的全文(各段拼一起) */
  text: string;
  /** 投递用的非空分段：更早的历史、回忆参考、当前语境。空笔记保留最近段说明。 */
  parts: HandoffNotePart[];
  /** 进了笔记的条目数 */
  entries: number;
  /** 因预算没进笔记的更早条目数 */
  dropped: number;
}

export interface HandoffArchiveRef {
  path: string;
  version: string;
}

export interface HandoffStateCard {
  recentRequest?: string;
  continuity?: string[];
  goal?: string;
  receipts: string[];
  blockers: string[];
  pending: string[];
  recentSpeech?: string[];
}

export interface HandoffDelivery {
  stateCard: HandoffStateCard;
  cardText: string;
  parts: HandoffNotePart[];
  note: HandoffNote;
}

interface Entry {
  speech?: boolean;
  reference?: boolean;
  ts?: string;
  /** 状态类去重键 */
  key?: string;
  /** 调用类:工具名与入参;事件类没有 */
  call?: { name: string; args: string };
  /** 调用回执,或事件正文 */
  body: string;
  /** 逐字相同条目的出现总次数,含保留的这一条 */
  repeats?: number;
}

/** 内部行的写入时间仅表明何时送达。记忆正文保留自己的时间。 */
function internalEntries(text: string, ts?: string): Entry[] {
  const entries: Entry[] = [];
  let current: string[] = [];
  let legacyDream: string[] = [];
  const flush = () => {
    const body = current.join('\n');
    if (body.trim()) entries.push({ body, ts });
    current = [];
    if (legacyDream.length) entries.push({ body: legacyDream.join('\n'), reference: true });
    legacyDream = [];
  };
  for (const line of text.split('\n')) {
    if (DELIVERY_NOTICE_RE.test(line) || line.startsWith(HANDOFF_NOTICE_PREFIX)) {
      if (legacyDream.length) flush();
    } else if (MEMORY_NOTE_RE.test(line)) {
      flush();
      if (LEGACY_DREAM_NOTE_RE.test(line)) legacyDream = [line];
      else entries.push({ body: line, reference: true });
    } else if (legacyDream.length && !INTERNAL_LINE_RE.test(line)) {
      legacyDream.push(line);
    } else {
      if (legacyDream.length) flush();
      current.push(line);
    }
  }
  flush();
  return entries;
}

/** 文件名用的 UTC 时间戳:冒号在 Windows 上不能进文件名,换成横线。 */
export function handoffNoteStamp(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-');
}

/** 超过预算的文本只留开头,尾部换成一行痕迹。切口不落在代理对中间。 */
export function foldToBudget(text: string, budgetTokens: number): string {
  const total = estimateTokens(text);
  if (total <= budgetTokens) return text;
  let keepChars = Math.max(0, Math.floor(text.length * budgetTokens / total));
  const tail = text.charCodeAt(keepChars - 1);
  if (tail >= 0xd800 && tail <= 0xdbff) keepChars--;
  return `${text.slice(0, keepChars)}\n…[后面约 ${total - budgetTokens} token 已折叠]`;
}

/** 入库 ISO(config 时区)→「HH:MM」;认不出形状就没有分段标题 */
function minuteOf(ts: string | undefined): string | null {
  if (!ts) return null;
  const m = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(ts);
  return m ? m[1] : null;
}

/**
 * 单条的折叠预算随年龄衰减:最近四分之一给满,再往前四分之一给四分之一,更早的只留个头。
 * age 是从最新往回数的序号(1 = 最新一条)。
 */
function capFor(age: number, total: number, fold: number): number {
  if (age - 1 < total / 4) return fold;
  if (age - 1 < total / 2) return Math.max(64, Math.round(fold / 4));
  return Math.max(48, Math.round(fold / 16));
}

function renderEntry(e: Entry, cap: number): string {
  const repeat = e.repeats && e.repeats > 1 ? `(同样的一条共出现 ${e.repeats} 次,只留这一次)\n` : '';
  if (!e.call) return `${repeat}${foldToBudget(e.body, cap)}`;
  const args = e.call.args && e.call.args !== '{}' ? ` ${foldToBudget(e.call.args, cap)}` : '';
  return `${repeat}[调用] ${e.call.name}${args}\n[回执] ${foldToBudget(e.body, cap)}`;
}

/**
 * 一条投递消息拆成条目:有 sidecar 就按位置切回逐条事件(帧的表头行不要),事件块之前
 * 的内部行算一条;没有 sidecar 整条算一条,internalOnly 表示整条都是内部文本。
 * 内部文本去掉投递计数通知,上一份交接笔记跳过。
 */
function deliveryEntries(m: ContextRecord, skipHeader: boolean, internalOnly: boolean): Entry[] {
  const refs = m.context.frame?.events;
  const text = textOf(m);
  if (!refs?.length) {
    if (skipHeader) {
      const body = text.replace(EVENT_FRAME_HEADER_RE, '');
      return body.trim() ? [{ body, ts: m.context.ts }] : [];
    }
    if (internalOnly || MEMORY_NOTE_RE.test(text) || text.startsWith(HANDOFF_NOTICE_PREFIX)) {
      return internalEntries(text, m.context.ts);
    }
    return text.trim() ? [{ body: text, ts: m.context.ts }] : [];
  }
  const out: Entry[] = [];
  const first = refs[0].start;
  if (!skipHeader && first > 0) {
    out.push(...internalEntries(text.slice(0, first - 1), m.context.ts));
  }
  for (const r of refs) {
    if (r.type === HANDOFF_NOTE_TYPE) continue;
    const body = text.slice(r.start, r.start + r.chars);
    if (!body.trim()) continue;
    const entry: Entry = { body, ts: r.ts, speech: r.tags?.includes('speak') };
    if (r.tags?.includes('snapshot')) entry.key = `event:${r.source}/${r.type}`;
    out.push(entry);
  }
  return out;
}

/** 按分钟分段渲染一串条目 */
function renderSection(entries: Entry[], caps: number[]): string {
  const out: string[] = [];
  let minute: string | null = null;
  entries.forEach((e, i) => {
    const m = minuteOf(e.ts);
    if (m !== null && m !== minute) {
      minute = m;
      out.push(`## ${m}`);
    }
    out.push(renderEntry(e, caps[i]));
  });
  return out.join('\n\n');
}

function rangeOf(entries: Entry[]): string {
  const stamps = entries.map((e) => minuteOf(e.ts)).filter((m): m is string => m !== null);
  if (stamps.length === 0) return '';
  return stamps[0] === stamps[stamps.length - 1] ? stamps[0] : `${stamps[0]}–${stamps[stamps.length - 1]}`;
}

function collectHandoffEntries(
  snapshot: readonly ContextRecord[],
  opts: HandoffNoteOptions,
): { entries: Entry[]; references: Entry[]; isCurrent: (e: Entry) => boolean } {
  const flow = opts.flowTools ?? new Set<string>();
  const snapshots = opts.snapshotTools ?? new Set<string>();
  const splitAt = opts.splitAtMs ?? null;
  const isCurrent = (e: Entry): boolean =>
    splitAt === null || (e.ts !== undefined && Date.parse(e.ts) >= splitAt);
  const results = new Map<string, ContextRecord>();
  for (const m of snapshot) {
    if (m.item.type === 'function_call_output') results.set(m.item.call_id, m);
  }

  const collected: Entry[] = [];
  for (const [i, m] of snapshot.entries()) {
    if (hasRole(m, 'system') || m.context.head || m.context.ephemeral) continue;
    if (hasRole(m, 'user')) {
      // 工具帧投递时,紧挨在帧调用之前的 user 消息只承载这一批的内部文本
      const next = snapshot[i + 1]?.item;
      const internalOnly = next?.type === 'function_call' && RESERVED_FRAME_NAMES.has(next.name);
      collected.push(...deliveryEntries(m, false, internalOnly));
      continue;
    }
    if (m.item.type !== 'function_call') continue;
    const call = m.item;
    const name = call.name;
    if (flow.has(name)) continue;
    const receipt = results.get(call.call_id);
    if (RESERVED_FRAME_NAMES.has(name)) {
      if (receipt) collected.push(...deliveryEntries(receipt, true, false));
      continue;
    }
    const entry: Entry = {
      ts: m.context.ts,
      call: { name, args: call.arguments.trim() },
      body: receipt === undefined ? '(还没回来)' : textOf(receipt),
    };
    // 先按原始时间筛选台词,预算裁剪不能把早段重新解释成最近段。
    if (opts.speechTools.has(name)) {
      if (!isCurrent(entry)) continue;
    } else if (snapshots.has(name)) entry.key = `tool:${name}`;
    collected.push(entry);
  }

  // 状态类只留最后一次;逐字相同的也只留最后一次,并把次数记在那一条上
  const eligible = collected.filter(e => !e.speech || isCurrent(e));
  const dupKey = (e: Entry): string => e.call
    ? `call\0${e.call.name}\0${e.call.args}\0${e.body}`
    : `${e.reference ? 'reference' : 'event'}\0${e.body}`;
  const counts = new Map<string, number>();
  for (const e of eligible) counts.set(dupKey(e), (counts.get(dupKey(e)) ?? 0) + 1);
  const lastAt = new Map<string, number>();
  eligible.forEach((e, i) => {
    if (e.key) lastAt.set(e.key, i);
    lastAt.set(`dup:${dupKey(e)}`, i);
  });
  const unique = eligible.filter((e, i) => {
    if (e.key && lastAt.get(e.key) !== i) return false;
    if (lastAt.get(`dup:${dupKey(e)}`) !== i) return false;
    const n = counts.get(dupKey(e)) ?? 1;
    if (n > 1) e.repeats = n;
    return true;
  });
  return {
    entries: unique.filter(e => !e.reference),
    references: unique.filter(e => e.reference),
    isCurrent,
  };
}

function renderPreparedHandoffNote(
  collected: { entries: Entry[]; references: Entry[]; isCurrent: (e: Entry) => boolean },
  opts: HandoffNoteOptions,
): HandoffNote {
  const budget = opts.budgetTokens ?? HANDOFF_NOTE_TOKENS;
  const fold = opts.foldTokens ?? HANDOFF_FOLD_TOKENS;
  const { entries, references, isCurrent } = collected;

  // 折叠预算按年龄衰减,再从最近一条往前装到整份预算为止
  const caps = entries.map((e, i) => (e.speech || (e.call && opts.speechTools.has(e.call.name)))
    ? fold
    : capFor(entries.length - i, entries.length, fold));
  const sizes = entries.map((e, i) => estimateTokens(renderEntry(e, caps[i])) + 4);
  const overhead = 160; // 为时间段标题、时间范围及省略计数预留预算。
  let used = overhead;
  let start = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (used + sizes[i] > budget && start < entries.length) break;
    used += sizes[i];
    start = i;
  }
  const kept = entries.slice(start);
  const keptCaps = caps.slice(start);
  const referenceHeader = '# 交接笔记 · 回忆参考\n\n按正文原有的时间理解这些记忆。当前状态以实际观察和回执为准。';
  let referenceBudget = Math.min(budget - used, REFERENCE_BUDGET_TOKENS) - estimateTokens(referenceHeader);
  const referenceLines: string[] = [];
  for (let i = references.length - 1; i >= 0; i--) {
    if (referenceBudget < 32) break;
    const line = renderEntry(references[i], Math.min(fold, referenceBudget - 4));
    referenceBudget -= estimateTokens(line) + 4;
    referenceLines.push(line);
  }
  const dropped = start + references.length - referenceLines.length;

  const history: Entry[] = [];
  const current: Entry[] = [];
  const historyCaps: number[] = [];
  const currentCaps: number[] = [];
  kept.forEach((e, i) => {
    if (isCurrent(e)) {
      current.push(e);
      currentCaps.push(keptCaps[i]);
    } else {
      history.push(e);
      historyCaps.push(keptCaps[i]);
    }
  });

  // 「现在」的钟点跟着条目自己的时间走(config 时区),不用本机时区重新算一遍。
  const lastClock = [...current].reverse().map((e) => minuteOf(e.ts)).find((m) => m !== null) ?? null;
  const common = '同一项状态读数只留了最后一次,更早的长回执只留了个头。';
  const omitted = dropped > 0 ? `更早的 ${dropped} 条没进这份笔记。` : '';
  // 衔接规则由 handoffNoteLines 提供；段标题只描述时间、收录内容和省略项。
  const parts: HandoffNotePart[] = [];
  if (history.length > 0) {
    const range = rangeOf(history);
    parts.push({
      text:
        `# 交接笔记 · 更早的一段${range ? `(${range})` : ''}\n\n` +
        '这一段已经过去了,只作参考。里面是外来事件和工具调用与回执,对外发言类调用已整条省略。' +
        `${common}\n` +
        (omitted ? `${omitted}\n` : '') +
        `\n${renderSection(history, historyCaps)}\n`,
      entries: history.length,
    });
  }
  if (referenceLines.length > 0) parts.push({
    text: `${referenceHeader}\n\n${referenceLines.reverse().join('\n\n')}\n`,
    entries: referenceLines.length,
  });
  const curRange = rangeOf(current);
  if (current.length > 0 || parts.length === 0) parts.push({
    text:
      `# 交接笔记 · 最近的一段${curRange ? `(${curRange})` : ''}\n\n` +
      `这一段紧接着现在${lastClock ? `,最后一条是 ${lastClock} 的事` : ''}。` +
      '这里保留对外发言类调用的具体入参与实际回执。' +
      `${common}\n` +
      (history.length === 0 && omitted ? `${omitted}\n` : '') +
      `\n${renderSection(current, currentCaps)}\n`,
    entries: current.length,
  });

  return {
    text: `${parts.map((p) => p.text).join('\n')}`,
    parts,
    entries: kept.length + referenceLines.length,
    dropped,
  };
}

export function renderHandoffNote(snapshot: readonly ContextRecord[], opts: HandoffNoteOptions): HandoffNote {
  return renderPreparedHandoffNote(collectHandoffEntries(snapshot, opts), opts);
}

function oneLinePreview(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

const BLOCKER_TEXT_RE = /(?:失败|拒绝|未通过|超时|卡住|blocked|failed|timeout|error|rejected|stuck|缺少|不足|断开|掉线|死亡)/iu;
const PENDING_TEXT_RE = /(?:还没回来|等待播放|已受理|尚未播放)/u;
const INCOMING_REQUEST_RE = /^\[(?:弹幕|私聊|MC 私聊|console|whisper)[^\]]*\]/u;

const SPEECH_REJECTED_RE = /"(?:accepted|ok)"\s*:\s*false|"(?:status|reason)"\s*:\s*"(?:skipped|rejected|failed)"|\[(?:失败|拒绝)\]/iu;

function extractRecentAcceptedSpeech(snapshot: readonly ContextRecord[], speechTools: ReadonlySet<string>): string[] {
  if (speechTools.size === 0) return [];
  const results = new Map<string, string>();
  for (const m of snapshot) {
    if (m.item.type === 'function_call_output') results.set(m.item.call_id, textOf(m));
  }
  const picked: string[] = [];
  let chars = 0;
  for (let i = snapshot.length - 1; i >= 0 && picked.length < 5; i--) {
    const m = snapshot[i]!;
    if (m.item.type !== 'function_call' || !speechTools.has(m.item.name)) continue;
    const out = results.get(m.item.call_id);
    if (out === undefined || SPEECH_REJECTED_RE.test(out)) continue;
    let spoken = '';
    try {
      const parsed = JSON.parse(m.item.arguments) as Record<string, unknown>;
      if (typeof parsed.action === 'string' && parsed.action !== 'speak') continue;
      if (typeof parsed.text === 'string') spoken = parsed.text.trim();
    } catch {
      spoken = m.item.arguments.trim();
    }
    if (!spoken) continue;
    const clock = minuteOf(m.context.ts);
    const preview = oneLinePreview(spoken, 72);
    const line = clock ? `[${clock}] ${preview}` : preview;
    if (picked.includes(line)) continue;
    if (chars + line.length > 350 && picked.length > 0) break;
    picked.push(line);
    chars += line.length;
  }
  return picked.reverse();
}

function cardFromEntries(entries: readonly Entry[], speechTools: ReadonlySet<string>, recentSpeech: string[] = []): HandoffStateCard {
  let goal: string | undefined;
  const receipts: string[] = [];
  const blockers: string[] = [];
  const pending: string[] = [];

  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    const bodyLine = oneLinePreview(e.body, 110);
    if (!bodyLine) continue;

    if (!goal && e.call?.name === 'mc_goal' && e.body !== '(还没回来)') {
      goal = `${e.call.name}: ${bodyLine}`;
    }

    if (receipts.length < 3 && e.call && e.body !== '(还没回来)') {
      const label = e.call ? `${e.call.name} -> ${bodyLine}` : bodyLine;
      if (!receipts.includes(label)) receipts.push(label);
    }

    if (blockers.length < 2 && BLOCKER_TEXT_RE.test(e.body)) {
      const label = e.call ? `${e.call.name}: ${bodyLine}` : bodyLine;
      if (!blockers.includes(label)) blockers.push(label);
    }

    if (pending.length < 2) {
      if (PENDING_TEXT_RE.test(e.body) || (e.call && speechTools.has(e.call.name) && e.body === '(还没回来)')) {
        const argPreview = e.call?.args && e.call.args !== '{}' ? ` ${oneLinePreview(e.call.args, 60)}` : '';
        const label = e.call ? `待完成 ${e.call.name}${argPreview} -> ${bodyLine}` : bodyLine;
        if (!pending.includes(label)) pending.push(label);
      } else if (!e.call && INCOMING_REQUEST_RE.test(e.body)) {
        if (!pending.includes(bodyLine)) pending.push(bodyLine);
      }
    }

    if (goal && receipts.length >= 3 && blockers.length >= 2 && pending.length >= 2) break;
  }

  return {
    ...(goal ? { goal } : {}),
    receipts: receipts.reverse(),
    blockers: blockers.reverse(),
    pending: pending.reverse(),
    ...(recentSpeech.length > 0 ? { recentSpeech } : {}),
  };
}

/** Compare every participating world and partition. A missing scope cannot authorize replay. */
export function handoffScopeKey(state: HandoffNoteOptions['liveState']): string | undefined {
  if (!state?.size || [...state.values()].some(row => !row.scope?.trim())) return undefined;
  return JSON.stringify([...state.keys()].sort().map(id => [id, state.get(id)!.scope]));
}

function effectiveCard(entries: readonly Entry[], opts: HandoffNoteOptions, recentSpeech: string[]): HandoffStateCard {
  const lines = opts.continuity?.filter(Boolean).slice(0, 2).map(s=>oneLinePreview(s,240));
  const extra = lines?.length ? { continuity: lines } : {};
  if (!opts.liveState?.size) return { ...cardFromEntries(entries, opts.speechTools, recentSpeech), ...extra };
  const rows = [...opts.liveState.values()];
  const take = (key: 'receipts' | 'blockers' | 'pending') =>
    rows.flatMap(row => row.scope ? row[key] : key === 'blockers' ? ['当前世界未确认，等待实测'] : [])
      .filter(Boolean).slice(0, 5).map(value => oneLinePreview(value, 280));
  const goal = rows.flatMap(row => row.scope && row.goal ? [oneLinePreview(row.goal, 420)] : []).join(' | ');
  const request = opts.recentRequest;
  const age = request ? opts.now.getTime() - request.time : Infinity;
  const recentRequest = request && age >= 0 && age < 8 * 60_000 && request.scopeKey === handoffScopeKey(opts.liveState)
    ? request.text : undefined;
  return { ...extra, ...(goal ? { goal } : {}), ...(recentRequest ? { recentRequest } : {}),
    receipts: take('receipts'), blockers: take('blockers'), pending: take('pending') };
}

export function extractHandoffStateCard(snapshot: readonly ContextRecord[], opts: HandoffNoteOptions): HandoffStateCard {
  const { entries } = collectHandoffEntries(snapshot, opts);
  const recentSpeech = extractRecentAcceptedSpeech(snapshot, opts.speechTools);
  return effectiveCard(entries, opts, recentSpeech);
}

function renderStateCardText(card: HandoffStateCard, archive?: HandoffArchiveRef): string {
  const lines = ['# 交接状态卡'];
  if (card.recentRequest) lines.push(`- 最近控制台留言（进度看回执，已办勿重做）: ${JSON.stringify(card.recentRequest)}`);
  if (card.goal) lines.push(`- 目标/阶段回执: ${card.goal}`);
  if (card.continuity?.length) lines.push('- 旧对话（只作回忆，不提记录。照原意，提议≠约好≠做完。未知性别用名字。以新话为准，忙或拒绝就不催，勿据此行动） ' + card.continuity.join(' | '));
  if (card.receipts.length > 0) lines.push(`- 最近工具回执: ${card.receipts.join(' | ')}`);
  if (card.blockers.length > 0) lines.push(`- 卡点与恢复线索: ${card.blockers.join(' | ')}`);
  if (card.pending.length > 0) lines.push(`- 未完成线索/最近请求: ${card.pending.join(' | ')}`);
  if (card.recentSpeech && card.recentSpeech.length > 0) lines.push(`- 近期已播台词(勿重复): ${card.recentSpeech.join(' | ')}`);
  if (archive) lines.splice(1, 0, `- 原文索引: ${archive.path} (version=${archive.version})`);
  return `${lines.join('\n')}\n`;
}

/** Hard bound in the runtime's approximate token units, including the truncation mark. */
export function clipHandoffText(text: string, budget: number, tail = false): string {
  if (budget < 1) return '';
  if (estimateTokens(text) <= budget) return text;
  const chars = [...text];
  const candidate = (n: number): string => tail
    ? `…\n${chars.slice(chars.length - n).join('')}`
    : `${chars.slice(0, n).join('')}…`;
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTokens(candidate(middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  return candidate(low);
}

export function renderHandoffDelivery(
  snapshot: readonly ContextRecord[],
  opts: HandoffNoteOptions,
  archive?: HandoffArchiveRef,
): HandoffDelivery {
  const prepared = collectHandoffEntries(snapshot, opts);
  const recentSpeech = extractRecentAcceptedSpeech(snapshot, opts.speechTools);
  const stateCard = effectiveCard(prepared.entries, opts, recentSpeech);
  const hasCardContent = Boolean(
    stateCard.goal || stateCard.recentRequest || stateCard.continuity?.length || stateCard.receipts.length || stateCard.blockers.length || stateCard.pending.length || stateCard.recentSpeech?.length,
  );
  const deliveryBudget = Math.max(0, opts.budgetTokens ?? HANDOFF_DELIVERY_TOKENS);
  const cardText = hasCardContent || archive
    ? clipHandoffText(renderStateCardText(stateCard, archive), deliveryBudget)
    : '';
  let remainingBudget = deliveryBudget - estimateTokens(cardText);
  const note = renderPreparedHandoffNote(prepared, {
    ...opts,
    budgetTokens: remainingBudget,
    foldTokens: Math.min(opts.foldTokens ?? HANDOFF_FOLD_TOKENS, 768),
  });
  const parts: HandoffNotePart[] = [];
  // The archive remains available, but an older tool or chat claim is not current state.
  for (const part of opts.liveState?.size ? [] : [...note.parts].reverse()) {
    if (remainingBudget <= 0) break;
    // When the oldest part no longer fits, keep the newest evidence within that part.
    const text = clipHandoffText(part.text, remainingBudget, true);
    parts.unshift({ ...part, text });
    remainingBudget -= estimateTokens(text);
  }
  return {
    stateCard,
    cardText,
    parts,
    note,
  };
}
