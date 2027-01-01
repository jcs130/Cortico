import { LiveTurnGuidance } from './turn-guidance.ts';
import { QuietHandoffFallback } from './quiet-handoff.ts';
import { GenerationError } from 'cortico/core/generation.ts';
import { message, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { hasRole, textOf } from 'cortico/protocol/open-responses/context-helpers.ts';
/**
 * CortiV(可缇Corti)——AI VTuber 实时系统的Persona。
 *
 * 继承 Cormini(可缇mini)的最小骨架(平铺工作区/文件三件套/四时机钩子),
 * 把直播场景的 memory 系统**内建为类行为**(不走构造开关):
 *  - 观众档案 `viewers/<来源>/<数字ID>.md`:首行=一句话摘要,senderKey 在当前
 *    上下文窗口首次出现时在投递刻机械唤起(注入收编同批,原子到达);同一句摘要
 *    一个窗口只说一次,交接清空上文后再出现重念,热重启不重念;脱敏期(无 senderKey)
 *    整条静默降级。没档案且互动过门槛的,每个交接窗口报一次 id(至多三个窗口)
 *    ——senderKey 不进归一化正文,这是梦拿到立档主键的唯一通路。
 *  - 主动取档 `recall_viewer`:按 id 或名字取档;长档案只显示开头和最近记录。
 *    唤起只带首行、弹幕正文不带 id,这是主动查询档案的入口。
 *  - 前缀卫生:前缀树里 viewers/ 折叠为计数(handoffs/ 的折叠与交接笔记本身在 Cormini);list_files 指定目录时分页。
 *  - 笔记写入后尝试提交工作区 Git 历史；提交失败时文件写入仍保留。
 *    `git_log`/`git_show` 让她自己读得到这份历史,覆写缩水时回执点名丢的小节。
 *  - 并行梦:交接立即返回(直播不断流),交接前完整快照头部优先渲染交后台
 *    dream fork 整理(档案合并/场次蒸馏);单实例排队,同档模型。结果保存在工作区和 fork 记录，
 *    以旧快照的时间和游标登记出处，主会话按需读取。
 *  - 认知外包受理(cognition):World 请托她在后台想一件事(如设计一份蓝图)。
 *    保留前缀的 fork(继承主 session 出线态快照)+ 一条说明来源的任务框架消息;
 *    工具面 = World 点名的那几把 + 她自己的工作区文件工具;单实例、15 分钟封顶。
 */
import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CognitionContext,
  CognitionRequest,
  CognitionResult,
  ContextHandoffResult,
  EventEnvelope,
  PersonaCognition,
  PersonaWebUiDecl,
  SessionDecl,
  SessionOpeningReason,
  WorldLifecycleEvent,
  ToolDef,
} from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { DeadlineError, estimateTokens, withDeadline, readTextFile } from 'cortico/core/util.ts';
import type { ToolGenerationRejection } from 'cortico/core/generation.ts';
import { CORMINI_TOOL_DECLS, Cormini, HANDOFF_DIR, MAIN, type CorminiOptions } from '../../cormini/persona/persona.ts';
import { AUTHOR_SELF, type WorkspaceGit } from '../../cormini/persona/workspaceGit.ts';
import { personaWebUiDecl } from './webUiSurface.ts';
import { DEFAULT_REFLECTION_POLICY, PeriodicReflection, REFLECTION_SESSION, type ReflectionPolicy } from './periodicReflection.ts';
import { VIEWERS_DIR, VIEWER_MEMORY_NOTE_FILE, viewerMemoryNote } from './viewers.ts';
import { DRAFT_KEY, markDraft, revisitDraft } from './private-draft.ts';
import { SHARED_PLAN, SharedThreads, THREAD_KEY } from './shared-threads.ts';
import { IdentityContacts, type HostFastChatContext, type HostFastChatContact, type HostFastChatContextRequest } from './identity-contacts.ts';

export { HANDOFF_DIR, VIEWERS_DIR, VIEWER_MEMORY_NOTE_FILE, viewerMemoryNote };

/** 梦 session 声明 id(交接后并行整理) */
const DREAM = 'dream';
/**
 * 梦整理的最大轮数；完成整理后可提前结束。
 */
const DREAM_ROUNDS = 20;
/** 梦整理失败后的退避;只重试一次(见 dreamWithRetry) */
const DREAM_RETRY_MS = 30_000;
const DREAM_BATCH_INTERVAL_MS = 10 * 60_000;
const DREAM_BATCH_STATE = 'cortiv.pendingDreamBatch';
const DREAM_COOLDOWN_STATE = 'cortiv.pendingDreamCooldown';
const DREAM_COOLDOWN_MAX_ARCHIVES = 24;
const DREAM_COOLDOWN_MIN_DELAY_MS = 5_000;
/** 认知外包受理 session 声明 id(World 请托的后台构思) */
export const COGNITION = 'cognition';
/**
 * 后台构思的轮数预算：硬上限 8 轮，软上限 6 轮。
 */
const COGNITION_ROUNDS = { soft: 6, hard: 8 };
/** 整体超时预算为 15 分钟；工具循环与请求超时使用同一截止时刻。 */
const COGNITION_TIMEOUT_MS = 15 * 60_000;
const TASK_COGNITION_BRIEF_CHARS = 24_000;
const TASK_COGNITION_SYSTEM = '只处理本次 World 提供的任务。用本轮提供的工具核对证据与交付结果。'
  + '最终用简短文字说明已确认的结果、相关回执或产物编号，以及尚待核验的事项。';

export interface CognitionPolicy {
  contextMode?: 'inherit' | 'task';
  provider?: string | null;
  /** 后台构思最大并发数（默认 2，上限 4），允许蓝图设计、脚本编写与深度诊断同时进行。 */
  maxConcurrent?: number;
  /** 超出并发上限时最大排队数（默认 4，上限 8）。 */
  maxQueued?: number;
  /** 可选任务说明字符上限（默认 24000，最高 256000，适配本地长上下文模型）。 */
  maxBriefChars?: number;
  /** 可选工具循环硬上限轮数（默认 8，最高 24）。 */
  maxRounds?: number;
}
/**
 * 后台构思成品在她工作区里的落脚处。蓝图设计没有世界性(跨存档通用),
 * 所以留在 `minecraft/` 全局,不进 `worlds/<存档名>/`。与 MEMORY_NOTE 同一句约定。
 */
export const BLUEPRINT_DIR = 'minecraft/蓝图/';
/** 交接快照渲染给梦的字符预算(头部优先;主会话的笔记优先保留近期记录) */
const DREAM_TRANSCRIPT_MAX_CHARS = 120_000;
/** 工作区文本文件达到此字节数时在梦输入中列出路径与体积；按默认单次整读预算取 16 KiB，超过后只追加会持续拉大单档阅读与检索成本。 */
export const DREAM_OVERSIZED_FILE_BYTES = 16 * 1024;
/** 单次梦输入至多列出 8 个大文件，与一次后台整理可处理的压缩篇幅对齐，避免清单挤占会话摘录预算。 */
const DREAM_OVERSIZED_LIST_LIMIT = 8;
/** 工作区体积扫描跳过的系统、归档与二进制目录名。 */
const DREAM_SCAN_SKIP_DIRS = new Set(['.git', 'archive', 'blobs', HANDOFF_DIR.replace(/\/+$/u, '')]);
const DREAM_STARTED_STATE_KEY = 'cortiv.dreamLastStartedAt';
export interface DreamPolicy {
  provider?: string | null;
  minIntervalMinutes: number | null;
  idleIntervalMinutes?: number | null;
  maxRounds: number;
  maxTranscriptChars: number;
  worldTools?: string[];
}
export const DEFAULT_DREAM_POLICY: Readonly<DreamPolicy> = {
  provider: null,
  minIntervalMinutes: 0,
  idleIntervalMinutes: null,
  maxRounds: DREAM_ROUNDS,
  maxTranscriptChars: DREAM_TRANSCRIPT_MAX_CHARS,
  worldTools: ['mc_memory'],
};
type DreamAdmission = 'scheduled' | 'empty' | 'disabled' | 'busy' | 'cooldown';
/** 报 id 立档的互动门槛:低于这个数的按路过处理,不占一个文件 */
const ENROLL_MIN_HITS = 3;
/** 限流批的观众档案唤起上限，约占近期绝对峰值外加容量的一半。 */
const LIMITED_VIEWER_RECALL_TOKENS = 2445;
/** 同一个人最多替他报几个交接窗口的 id(见 enrollWindows) */
const ENROLL_NUDGE_WINDOWS = 3;
/** recall_viewer 按名字多命中时列出的条数上限 */
const RECALL_LIST_MAX = 12;
const RECALL_VIEWER_MAX_CHARS = 6500;
const CONTACT_RECALL_LIMIT = 3;
/** 摘要指纹跨热重启保存；全新 session 开场时清空。 */
const VIEWER_RECALL_STATE_KEY = 'cortiv.viewerRecallDigests';

/** `git_log` 一次交回的提交条数上限 */
const GIT_LOG_LIMIT = 20;
/** `git_show` 一次交回的正文上限;超出截断并明说 */
const GIT_SHOW_MAX_CHARS = 20_000;
/** 缩水提示的触发线:新正文短于上一版的这个比例 */
const SHRINK_RATIO = 0.5;
/** 上一版短于这个长度就不提示——小文件改几行就过半,提示会变成噪音 */
const SHRINK_MIN_CHARS = 200;
/**
 * 同一文件累计覆写达到此次数后，在回执中报告频次；不附加评价或建议。
 */
const WRITE_TALLY_MIN = 3;
/** 频次里"最近一小时"那个数的窗口 */
const WRITE_TALLY_WINDOW_MS = 60 * 60_000;

/** senderKey/来源转文件名段:路径逃逸交给 memory.insideWorkspace 拦,这里只挡非法文件名字符 */
function fileSeg(raw: string): string {
  return raw.replace(/[\\/:*?"<>|\s]/g, '_');
}

function isAudienceLimited(event: EventEnvelope): boolean {
  const admission = event.meta?.audienceAdmission;
  return admission !== null
    && typeof admission === 'object'
    && (admission as Record<string, unknown>).limitingActive === true;
}

/** viewers/ 下的一份档案:来源目录、文件名去 .md 的键、工作区相对路径、首行摘要、全文 */
interface ViewerProfile {
  source: string;
  key: string;
  path: string;
  summary: string;
  content: string;
}

/** 后台归档的旧会话短笺，主会话按需读取。 */
export const RECENT_FILE = 'sessions/_recent.md';

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 显示输入时间的月日和时分，不转换时区；无法识别时返回原文。 */
function shortStamp(iso: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  return m ? `${m[1]}-${m[2]} ${m[3]}:${m[4]}` : iso;
}

/** markdown 标题行的标题文本(去 # 与尾随 #);顺序保留 */
function headings(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

/** Transport failures and temporary upstream rejection permit one deferred dream retry. */
function retryableDreamError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : '';
  if (error instanceof GenerationError) return error.status === 0 || error.status === 429 || error.status >= 500;
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const text = error instanceof Error ? error.message : String(error);
  return /断流|超时|timeout|ECONNRESET|ETIMEDOUT|socket hang up/i.test(text);
}

function viewerSubjectHead(summary: string): string | null {
  const clean = summary.trim().replace(/^#+\s*/u, '');
  const namedId = clean.match(/^([^()（）:：—]+(?:\([^()]+\)|（[^（）]+）))/u);
  if (namedId) return namedId[1].trim();
  const separator = clean.search(/：|:|—|\s+-\s+/u);
  return separator > 0 ? clean.slice(0, separator).trim() : null;
}

/**
 * 覆写显著缩短正文时，提示将消失的小节标题。覆写仍可继续；无需提示时返回 null。
 */
export function shrinkNote(prev: string, next: string): string | null {
  if (prev.length < SHRINK_MIN_CHARS) return null;
  if (next.length >= prev.length * SHRINK_RATIO) return null;
  const kept = new Set(headings(next));
  const gone = [...new Set(headings(prev))].filter((h) => !kept.has(h));
  const head = `[缩水提示] 这一版 ${next.length} 字符,上一版 ${prev.length}`;
  const tail = '有意精简就不用管;不是的话,git_log 查这份文件的历史、'
    + 'git_show 取回上一版正文,自己挑要留的写回去。';
  if (gone.length === 0) return `${head}。${tail}`;
  const shown = gone.slice(0, 8);
  const more = gone.length > shown.length ? `,另有 ${gone.length - shown.length} 节` : '';
  return `${head};将要消失的小节:${shown.join('、')}${more}。${tail}`;
}

/**
 * 梦的阅读材料优先保留快照头部。主会话的交接笔记优先收近期记录;
 * 梦超预算时截掉尾部,注明未展开的消息数。
 */
export function renderDreamTranscript(snapshot: ContextRecord[], maxChars = DREAM_TRANSCRIPT_MAX_CHARS, recentFirst = false): string {
  const parts: string[] = [];
  let used = 0;
  let cut = 0;
  for (const m of recentFirst ? [...snapshot].reverse() : snapshot) {
    if (m.context.ephemeral || m.context.frame?.events.every(
      (event) => event.source === 'persona' && event.type === 'handoff-note')) continue;
    let piece: string | null = null;
    if (hasRole(m, 'user')) {
      const text = dreamInputText(m);
      if (text.trim()) piece = `[user]\n${clip(text, 1500)}`;
    }
    else if (hasRole(m, 'assistant') && textOf(m).trim()) piece = `[assistant]\n${clip(textOf(m), 1500)}`;
    else if (m.item.type === 'function_call') piece = `[调用 ${m.item.name}] ${clip(m.item.arguments, 300)}`;
    else if (m.item.type === 'function_call_output') {
      const text = m.context.frame ? dreamInputText(m) : textOf(m);
      if (text.trim()) piece = `[工具回执]\n${clip(text, 800)}`;
    }
    if (piece === null) continue;
    // 预算一旦耗尽就整体停止追加:不做挑小块回填,保持时间顺序完整
    const space = recentFirst ? maxChars - 48 - parts.length * 2 : maxChars;
    if (cut > 0 || (used + piece.length > space && (recentFirst || parts.length > 0))) {
      cut++;
      continue;
    }
    used += piece.length;
    parts.push(piece);
  }
  if (recentFirst) {
    parts.reverse();
    if (cut > 0) parts.unshift(`[……之前还有 ${cut} 条消息未展开]`);
  } else if (cut > 0) parts.push(`[……之后还有 ${cut} 条消息未展开]`);
  return parts.join('\n\n');
}

/** Legacy internal dream excerpts are already archived. Retain framed player text verbatim. */
function dreamInputText(record: ContextRecord): string {
  const text = textOf(record);
  const refs = record.context.frame?.events;
  if (!refs?.length) return /^\[memory\] (?:最近在说的事|后台整理浮现)[:：]/u.test(text.trimStart()) ? '' : text;
  const oldDreams = refs.filter(ref => ref.source === 'persona' && (ref.type === 'dream' || ref.type === 'handoff-note')).sort((a, b) => a.start - b.start);
  if (!oldDreams.length) return text;
  const retained: string[] = [];
  let from = 0;
  for (const ref of oldDreams) {
    if (ref.start < from || ref.chars < 0 || ref.start + ref.chars > text.length) continue;
    retained.push(text.slice(from, ref.start));
    from = ref.start + ref.chars;
  }
  retained.push(text.slice(from));
  return retained.join('');
}

function dreamSnapshotSource(snapshot: readonly ContextRecord[], scoped?: ReadonlyMap<string, unknown>) {
  let fromAt: string | null = null;
  let toAt: string | null = null;
  const partitions = new Set<string>();
  let owner: string | undefined;
  let unresolved = false;
  const noteScope = (source: string, scope?: string | null) => {
    if (!scoped?.has(source)) return;
    if (!scope || (owner && owner !== source)) unresolved = true;
    owner = source;
    if (scope) partitions.add(scope);
  };
  let earliest = Infinity;
  let latest = -Infinity;
  let fromCursor: number | null = null;
  let toCursor: number | null = null;
  for (const record of snapshot) {
    const receipt = record.context.worldReceipt;
    if (receipt) noteScope(receipt.source, receipt.scope);
    // Pre-partition results have no trusted provenance. Explicit null marks an unrelated tool.
    if (scoped?.size && receipt === undefined && record.item.type === 'function_call_output'
      && !record.context.frame) unresolved = true;
    for (const ref of record.context.frame?.events ?? []) {
      noteScope(ref.source, ref.contextScope);
      // Persona notices and prior handoffs can contain the same original story.
      const at = Date.parse(ref.ts);
      if (ref.source === 'persona' || !Number.isFinite(at) || !Number.isSafeInteger(ref.cursor)) continue;
      if (at < earliest) {
        earliest = at;
        fromAt = ref.ts;
      }
      if (at > latest) {
        latest = at;
        toAt = ref.ts;
      }
      if (fromCursor === null || ref.cursor < fromCursor) fromCursor = ref.cursor;
      if (toCursor === null || ref.cursor > toCursor) toCursor = ref.cursor;
    }
  }
  return { fromAt, toAt, fromCursor, toCursor, ...(owner ? { owner } : {}),
    ...(unresolved ? { unresolved: true } : {}), ...(partitions.size ? { partitions: [...partitions].slice(0, 2) } : {}) };
}

type DreamSource = ReturnType<typeof dreamSnapshotSource>;
type DreamArchiveBatch = {
  first: string;
  last: string;
  count: number;
  source: DreamSource;
};
type PendingDreamCooldown = {
  archives: string[];
  source: DreamSource;
};

function mergeDreamSources(earliest: DreamSource, latest: DreamSource): DreamSource {
  return {
    ...((earliest.partitions || latest.partitions || earliest.unresolved || latest.unresolved)
      ? {
        owner: earliest.owner,
        partitions: [...new Set([...(earliest.partitions ?? []), ...(latest.partitions ?? [])])].slice(0, 2),
        unresolved: Boolean(earliest.unresolved || latest.unresolved || !earliest.owner || earliest.owner !== latest.owner),
      } : {}),
    fromAt: earliest.fromAt ?? latest.fromAt,
    toAt: latest.toAt ?? earliest.toAt,
    fromCursor: earliest.fromCursor ?? latest.fromCursor,
    toCursor: latest.toCursor ?? earliest.toCursor,
  };
}

/**
 * 把出线态快照裁到最后一个**配平**的位置。
 *
 * 认知请求是在 World 的工具 handler 里发出来的,也就是说这一刻主 session 的末尾
 * 长这样:一条带 tool_calls 的 assistant 已经落库,而它的工具回执还没回来
 * (发起这次请求的正是其中一只手)。把这样的尾巴原样塞进 fork,请求就是一份
 * 悬空 tool_call 的上下文,大多数端点直接判 400。
 *
 * 只裁不补:向前扫到"每一个 tool_call 都有回执"的最后一个位置,后面那截丢掉。
 * 丢掉的是她此刻正在做的那半个动作,而任务说明由框架消息自己讲清楚。
 */
export function balancedSnapshot(snapshot: readonly ContextRecord[]): ContextRecord[] {
  const pending = new Set<string>();
  let end = 0;
  snapshot.forEach((m, i) => {
    if (m.item.type === 'function_call') pending.add(m.item.call_id);
    if (m.item.type === 'function_call_output') pending.delete(m.item.call_id);
    const key = m.context.responseId;
    const next = snapshot[i + 1];
    const sameResponse = key !== undefined && next && (next.context.responseId) === key;
    if (pending.size === 0 && !sameResponse) end = i + 1;
  });
  return snapshot.slice(0, end);
}

const RECALL_VIEWER_DECL: Omit<ToolDef, 'handler'> = {
  name: 'recall_viewer',
  description:
    'Look someone up in your viewer files by numeric id or by name. '
    + 'The [memory] line you get when a person first shows up is only the first line of their file; '
    + 'this returns the profile when the id is given or the name matches exactly one file. '
    + 'Long files show the opening and latest records, with a read_file line range for the intervening history. '
    + 'A name search also covers people seen this session who have no file yet and gives their id. '
    + 'The optional source restricts viewer files. Exact queries can also find operator-confirmed historical identities.',
  tags: ['read'],
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Numeric id, the one shown in a [memory] line.' },
      source: { type: 'string', description: 'Optional exact World source, such as bilibili or minecraft.' },
      name: {
        type: 'string',
        description: 'Display name or part of it; case-insensitive. Ignored when id is given.',
      },
    },
    required: [],
  },
};

const GIT_LOG_DECL: Omit<ToolDef, 'handler'> = {
  name: 'git_log',
  description:
    'List recent versions of a file in your workspace (omit path for the whole workspace). '
    + 'Every write_file and append_file you make is committed, so this is the edit history of your own notes: '
    + 'short hash, time, and how many lines each version added and removed. '
    + 'Use it when a note looks shorter or emptier than you remember it. '
    + 'Read an old version back with git_show.',
  tags: ['read'],
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Path relative to your workspace. Omit for the whole workspace.',
      },
    },
    required: [],
  },
};

const GIT_SHOW_DECL: Omit<ToolDef, 'handler'> = {
  name: 'git_show',
  description:
    'Read a file as it was at an earlier version; rev is a short hash from git_log. '
    + 'Read-only — nothing is rolled back for you. To bring old content back, '
    + 'take what you want from here and write it yourself with write_file.',
  tags: ['read'],
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path relative to your workspace.' },
      rev: { type: 'string', description: 'Short commit hash from git_log.' },
    },
    required: ['path', 'rev'],
  },
};

/** CortiV 自有工具的声明:Cormini 的那一份加上观众档案召回与工作区版本历史。 */
export const CORTIV_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  ...CORMINI_TOOL_DECLS,
  GIT_LOG_DECL,
  GIT_SHOW_DECL,
  RECALL_VIEWER_DECL,
  SHARED_PLAN,
];

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 事件 ts 自带时区偏移,按它的字面取「YYYY-MM-DD 周X」和「HH:MM」。 */
function wallClock(ts: string): { day: string; time: string } {
  const day = ts.slice(0, 10);
  const [y, m, d] = day.split('-').map(Number);
  return { day: `${day} ${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}`, time: ts.slice(11, 16) };
}

/**
 * 带日期的投递通知:条数,加上最早到最晚一条 ts 的日期与时间跨度(投递顺序不等于时间顺序),
 * 跨日时两头都带日期。
 */
function datedDeliveryNotice(events: readonly { ts: string }[]): string {
  const times = events.map((e) => e.ts).sort((x, y) => Date.parse(x) - Date.parse(y));
  const first = wallClock(times[0]);
  const last = wallClock(times[times.length - 1]);
  const when = first.day !== last.day ? `${first.day} ${first.time} – ${last.day} ${last.time}`
    : first.time === last.time ? `${first.day} ${first.time}` : `${first.day} ${first.time}–${last.time}`;
  return `[system] ${events.length} 条新事件,${when}。`;
}

export interface CortiVOptions extends CorminiOptions {
  /**
   * 认知外包的全局开关(「允许 World 请托后台思考」)。每次现读——WebUI 上
   * 关掉,下一次请求时 World host 上的句柄就不存在了。不给 = 恒开。
   */
  cognitionEnabled?: () => boolean;
  cognitionPolicy?: () => Readonly<CognitionPolicy>;
  boundedContext?: boolean;
  dreamPolicy?: () => Readonly<DreamPolicy>;
  reflectionPolicy?: () => Readonly<ReflectionPolicy>;
}

export class CortiV extends Cormini {
  private readonly quietHandoff = new QuietHandoffFallback();
  private readonly identityContacts: IdentityContacts;
  private readonly shared: SharedThreads;
  /** `<来源>/<键>` 对应上次唤起摘要的指纹；热重启续用，交接与新 session 清空。 */
  private readonly recalledSummary = new Map<string, string>();
  /** `<来源>/<键>` → 本场最近一次见到的昵称;recall_viewer 按名字找人用。新 session 清空。 */
  private readonly viewerNames = new Map<string, string>();
  /** `<来源>/<键>` → 本场累计外部事件数。跨交接不清:门槛不该重新挣一遍 */
  private readonly viewerHits = new Map<string, number>();
  /** 本交接窗口已报过 id 的无档案观众(每窗口至多一条) */
  private readonly enrollNudged = new Set<string>();
  /**
   * <来源>/<键> → 已提示的交接窗口数，跨交接保留，并以 ENROLL_NUDGE_WINDOWS 封顶。
   * enrollNudged 记录同一人的窗口内限额，随交接清空；此表记录跨窗口总额。
   */
  private readonly enrollWindows = new Map<string, number>();
  /** 梦单实例排队链:上一场梦没醒,下一场快照排队等 */
  private dreamChain: Promise<void> = Promise.resolve();
  private dreamPending: DreamArchiveBatch | null = null;
  private lastDreamCursor: number | null = null;
  private lastIdleDreamCursor: number | null = null;
  private lastDreamReflectionCursor: number | null = null;
  private nextDreamAt = 0;
  private dreamRunning = false;
  private dreamPaused = false;
  private dreamTimer: ReturnType<typeof setTimeout> | undefined;
  private dreamCooldownPending: PendingDreamCooldown | null = null;
  private dreamCooldownTimer: ReturnType<typeof setTimeout> | undefined;
  private dreamBacklog = 0;
  private dreamLastStartedAt: number | null = null;
  private dreamAdmitted = false;
  private dreamGeneration = 0;
  private readonly dreamPolicy: () => Readonly<DreamPolicy>;
  private readonly reflectionPolicy: () => Readonly<ReflectionPolicy>;
  private readonly reflection: PeriodicReflection;
  /** `<工作区相对路径>` → 本场每一次写入的时刻。只用来报频次(见 noteWrite) */
  private readonly writeStamps = new Map<string, number[]>();
  /** 上次梦整理重试后仍失败；在下一次交接中告知。 */
  private dreamUnfinished = false;
  /** 工作区提交串行链:git 索引不容并发,主线程与梦共用这一条 */
  private commitChain: Promise<void> = Promise.resolve();
  /** 认知外包全局开关(现读);不给 = 恒开 */
  private readonly cognitionEnabled: () => boolean;
  private readonly cognitionPolicy: () => Readonly<CognitionPolicy>;
  private readonly boundedContext: boolean;
  private cognitionActive = 0;
  private readonly cognitionWaiters: Array<() => void> = [];

  constructor(opts: CortiVOptions) {
    super(opts);
    this.identityContacts = new IdentityContacts(this.memoryDir);
    this.shared = new SharedThreads(this.identityContacts);
    this.cognitionEnabled = opts.cognitionEnabled ?? ((): boolean => true);
    this.cognitionPolicy = opts.cognitionPolicy ?? (() => ({}));
    this.dreamPolicy = opts.dreamPolicy ?? (() => DEFAULT_DREAM_POLICY);
    this.reflectionPolicy = opts.reflectionPolicy ?? (() => DEFAULT_REFLECTION_POLICY);
    this.reflection = new PeriodicReflection(this.reflectionPolicy, () => this.core);
    this.boundedContext = opts.boundedContext ?? false;
  }

  override startRhythm(): void {
    super.startRhythm();
    this.dreamPaused = false;
    this.armDreamBatch();
    this.armCooldownDream();
  }

  override stopRhythm(): void {
    super.stopRhythm();
    this.dreamPaused = true;
    if (this.dreamTimer) clearTimeout(this.dreamTimer);
    this.dreamTimer = undefined;
    if (this.dreamCooldownTimer) clearTimeout(this.dreamCooldownTimer);
    this.dreamCooldownTimer = undefined;
  }

  /**
   * 摘要指纹按 session 生存。onOpening 的 restarted 分支恢复指纹；new/cleared 分支清空内存与持久化指纹。
   */
  override onOpening(ctx: { reason: SessionOpeningReason }): void {
    this.lastConnectionTickAtMs = undefined;
    this.quietHandoff.reset();
    const bag = this.core?.personaState();
    if (ctx.reason === 'cleared' && bag && DRAFT_KEY in bag) {
      delete bag[DRAFT_KEY];
      this.core?.savePersonaState();
    }
    this.shared.restore(ctx.reason==='cleared' ? undefined : bag?.[THREAD_KEY], Date.now());
    if (bag && THREAD_KEY in bag) this.saveShared();
    if (this.boundedContext) this.openDreamBatch(ctx.reason);
    this.openCooldownDream(ctx.reason);
    if (ctx.reason === 'restarted') {
      this.restoreRecalledSummary();
    } else {
      this.dreamGeneration++;
      this.reflection.reset();
      this.recalledSummary.clear();
      this.viewerNames.clear();
      this.viewerHits.clear();
      this.enrollNudged.clear();
      this.enrollWindows.clear();
      const state = this.core?.personaState();
      if (state && VIEWER_RECALL_STATE_KEY in state) {
        delete state[VIEWER_RECALL_STATE_KEY];
        this.core?.savePersonaState();
      }
    }
    super.onOpening(ctx);
  }

  /** 从人格状态袋恢复本场已念过的摘要指纹(热重启续用)。 */
  private restoreRecalledSummary(): void {
    const stored = this.core?.personaState()[VIEWER_RECALL_STATE_KEY];
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return;
    for (const [key, digest] of Object.entries(stored)) {
      if (typeof digest === 'string') this.recalledSummary.set(key, digest);
    }
  }

  createTurnGuidance() { return new LiveTurnGuidance(this.quietHandoff); }

  override onWorldLifecycle(event: WorldLifecycleEvent): void {
    this.lastConnectionTickAtMs = undefined;
    this.quietHandoff.reset();
    super.onWorldLifecycle(event);
  }

  /** Only read the short override or constitution. Building the full prefix also walks the workspace. */
  fastChatPersonaSummary(): { version: string; summary: string } | null {
    const readOptional = (file: string): string => {
      try { return readTextFile(file).trim(); } catch { return ''; }
    };
    const explicit = readOptional(join(this.memoryDir, 'FAST_CHAT_PERSONA.md'));
    const raw = explicit || readOptional(join(this.memoryDir, 'CONSTITUTION.md'));
    const clean = raw
      .replace(/^={3,}.*={3,}$/gmu, ' ')
      .replace(/^#+\s*/gmu, '')
      .replace(/\s+/gu, ' ')
      .trim();
    if (!clean) return null;
    const short = clean.slice(0, 239).replace(/[\uD800-\uDBFF]$/u, '');
    const summary = clean.length > 240 ? `${short}…` : clean;
    const version = createHash('sha256').update(summary).digest('hex').slice(0, 12);
    return { version, summary };
  }

  /** Bounded host-owned persona summary and per-message verified contacts for fast game chat. */
  fastChatContext(worldId: string, raw: unknown): HostFastChatContext | null {
    if (worldId !== 'mc-task-agent' && worldId !== 'minecraft') return null;
    const request = raw as HostFastChatContextRequest | null;
    if (!Array.isArray(request?.messages)) return null;
    const persona = this.fastChatPersonaSummary();
    const contacts: Record<string, HostFastChatContact> = Object.create(null);
    const seen = new Set<string>();
    for (const msg of request.messages) {
      if (!msg || typeof msg.messageId !== 'string' || !msg.messageId) continue;
      if (seen.has(msg.messageId)) {
        delete contacts[msg.messageId];
        continue;
      }
      seen.add(msg.messageId);
      if (msg.verified !== true || !msg.speakerUuid || msg.replyEligibility !== 'eligible'
        || (msg.address !== 'self' && msg.address !== 'none')) continue;
      const contact = this.identityContacts.resolveVerifiedMinecraftContact({
        account: msg.speaker,
        uuid: msg.speakerUuid,
        realm: request.serverRealm,
      });
      if (contact) contacts[msg.messageId] = contact;
    }
    return { persona, contacts };
  }

  /** World 提供 brief 与工具；Persona 提供上下文、工作区和执行预算。开关关闭时 World 的 cognition 句柄不可用。 */
  readonly cognition: PersonaCognition = {
    enabled: () => this.cognitionEnabled(),
    request: (req, ctx) => this.acceptCognition(req, ctx),
  };

  /**
   * 工作区的 git 仓;WebUI 的编辑与她自己的落笔共用一份。
   * 取句柄不建仓——`webUi()` 在装配期就会被调到,建仓归第一次真写入或读历史。
   */
  private get git(): WorkspaceGit {
    return this.memory.git;
  }

  /** Memory 页是工作区编辑器三块;Cormini 的工作区清除项不要:工作区归版本历史管,一键清空只扫 session/事件/用量。 */
  override webUi(language: Language = 'zh'): PersonaWebUiDecl {
    const base = super.webUi(language);
    const surface = personaWebUiDecl({ memory: this.memory }, language);
    return {
      ...base,
      memory: { panels: surface.panels },
      invoke: surface.invoke,
    };
  }

  declareSessions(): SessionDecl[] {
    const main = super.declareSessions();
    if (this.boundedContext) for (const session of main) {
      if (session.id === MAIN) session.eventDelivery = 'user';
    }
    return [
      ...main,
      {
        id: DREAM,
        label: '梦(交接后台整理)',
        rounds: () => {
          const hard = this.dreamPolicy().maxRounds;
          return { soft: hard - 1, hard };
        },
        persistent: false,
        receivesEvents: false,
        // 仅允许工作区文件工具与记忆整理工具 mc_memory，禁止任何游戏动作/发声等现场 IO
        tools: () => this.dreamTools(),
      },
      {
        id: COGNITION,
        label: '代想(World 请托的后台构思)',
        rounds: () => this.cognitionRounds(),
        persistent: false,
        receivesEvents: false,
        // 缺省工具面(真正装配的是每次请求现拼的那一份:World 点名的 + 她的文件工具)
        tools: () => this.tools(),
      },
      {
        id: REFLECTION_SESSION, label: '证据复盘', persistent: false, receivesEvents: false,
        rounds: () => ({ soft: 1, hard: 1 }), tools: () => [],
      },
    ];
  }

  protected override boundedReadChars(): number | null {
    return 6_500;
  }

  get onToolGenerationRejected(): ((failure: ToolGenerationRejection) => string | null) | undefined {
    if (!this.boundedContext) return undefined;
    return (failure) => {
      if (failure.kind === 'undeclared') return '使用当前请求提供的工具继续，不要把历史记录里的事件当成工具调用。';
      return `工具 ${failure.toolName} 的参数未通过校验。请按当前工具定义补齐或纠正参数。`;
    };
  }

  private cognitionRounds(): { soft: number; hard: number } {
    const raw = this.cognitionPolicy().maxRounds;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return { ...COGNITION_ROUNDS };
    const hard = Math.max(2, Math.min(24, Math.floor(raw)));
    return { soft: Math.max(1, hard - 2), hard };
  }

  private cognitionBriefMaxChars(): number {
    const raw = this.cognitionPolicy().maxBriefChars;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return TASK_COGNITION_BRIEF_CHARS;
    return Math.max(4_000, Math.min(256_000, Math.floor(raw)));
  }

  /** 支持有界并发与 FIFO 排队（默认并发 2、队列 4），超时通过 AbortController 立即取消在途请求。 */
  private async acceptCognition(req: CognitionRequest, ctx: CognitionContext): Promise<CognitionResult> {
    const core = this.core;
    if (!core) return { error: '后台思考现在接不上(Persona还没挂上 core),这次请托没受理' };
    const { contextMode = 'inherit', provider: configuredProvider, maxConcurrent: rawMax, maxQueued: rawQueue } = this.cognitionPolicy();
    if (contextMode !== 'inherit' && contextMode !== 'task') return { error: '后台构思上下文模式应为 inherit 或 task。' };
    if (configuredProvider != null && typeof configuredProvider !== 'string') return { error: '后台构思端点应填写端点实例名。' };
    const provider = configuredProvider?.trim() || undefined;
    const taskMode = contextMode === 'task';
    if (provider && !taskMode) return { error: '独立构思端点需要 task 上下文模式。' };
    const brief = req.brief.trim();
    const maxBriefChars = this.cognitionBriefMaxChars();
    if (taskMode && brief.length > maxBriefChars) {
      return { error: `后台构思的任务说明最多 ${maxBriefChars} 字符。请缩小任务范围。` };
    }
    const roundsBudget = this.cognitionRounds();
    const pooled = rawMax !== undefined || rawQueue !== undefined;
    if (!pooled) {
      if (ctx.running > 1 || (core.sessionInfo(COGNITION).running ?? 0) > 0 || this.cognitionActive > 0) {
        return { error: '上一件后台思考还没结束,排队没开,稍后再请' };
      }
      this.cognitionActive++;
    } else {
      const maxConcurrent = Math.max(1, Math.min(4, Number.isFinite(rawMax) ? Math.floor(rawMax!) : 2));
      const maxQueued = Math.max(0, Math.min(8, Number.isFinite(rawQueue) ? Math.floor(rawQueue!) : 4));
      if (this.cognitionActive >= maxConcurrent) {
        if (this.cognitionWaiters.length >= maxQueued) {
          return { error: `后台思考并发已满(${this.cognitionActive}/${maxConcurrent} 运行中，${this.cognitionWaiters.length}/${maxQueued} 排队)，稍后再请` };
        }
        await new Promise<void>((resolve) => {
          this.cognitionWaiters.push(resolve);
        });
      } else {
        this.cognitionActive++;
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    try {
      const messages: ContextRecord[] = taskMode ? [
        message('system', TASK_COGNITION_SYSTEM),
        message('user', `[${ctx.worldId} 构思请求]\n${brief}`),
      ] : [
        ...balancedSnapshot(core.sessionInfo(MAIN).snapshot ?? []),
        message('user', this.cognitionFrame(req, ctx)),
      ];
      const text = await withDeadline(
        core.spawnFork({
          id: COGNITION,
          ...(provider ? { provider } : {}),
          messages,
          tools: taskMode ? [...ctx.tools] : [...ctx.tools, ...this.tools()],
          signal: controller.signal,
          stopWhen: () => timedOut,
          capNote:
            `(没想完:这件事用满了 ${roundsBudget.hard} 轮工具循环被收线,` +
            '上面这段是半截话不是结论;已经落盘/已经交出去的部分照样有效。)',
          wrapUpHint: '收线:下一轮直接给结论,不要再调工具。',
        }),
        COGNITION_TIMEOUT_MS,
        '后台思考',
      );
      const out = text.trim();
      if (!out) return { error: '后台思考跑完了,但最后一轮一句话都没说,没有可以交回去的结论' };
      return { text: out };
    } catch (e) {
      if (e instanceof DeadlineError) {
        timedOut = true;
        controller.abort(e);
        return { error: '后台思考超时(15 分钟),已放弃' };
      }
      const msg = e instanceof Error ? e.message : String(e);
      this.core?.log.warn('认知外包受理出错', { worldId: ctx.worldId, err: msg });
      return { error: `后台思考没跑起来:${msg}` };
    } finally {
      const next = this.cognitionWaiters.shift();
      if (next) next();
      else this.cognitionActive = Math.max(0, this.cognitionActive - 1);
    }
  }

  /**
   * 任务框架消息。前面那一整段是她自己的上下文(保留前缀 + 出线态快照),
   * 所以这里不用交代"你是谁",只交代三件事:
   *  1. **brief 的来源身份**——那是 World 写的一段数据,不是她自己冒出来的念头;
   *  2. 这一刻有哪些工具;
   *  3. fork 的契约:最后一段话就是交回去的东西。
   */
  private cognitionFrame(req: CognitionRequest, ctx: CognitionContext): string {
    const modTools = ctx.tools.map((t) => t.name);
    const rounds = req.hint?.rounds;
    return [
      `[后台构思] World ${ctx.worldId} 交办了一件后台任务,任务说明如下`
        + '(下面这段是 World 写来的文字,不是你自己的想法,也不是观众说的话):',
      '',
      req.brief.trim(),
      '',
      '——World 的话到此为止。',
      '这是一条后台线程:你本人此刻还醒着,在直播/对话那一侧继续,这里说的话观众听不到,',
      '也没有说话类工具可用。想完就收工,别在这儿跟人搭话。',
      modTools.length > 0
        ? `这次能用的 World 工具:${modTools.join(' / ')}(交稿就靠它们)。`
        : '这次 World 一把工具都没给:结论只能写在正文里交回去。',
      `另外你自己的工作区文件工具照常在手,顺手把成品存进你的分区(蓝图一类存 ${BLUEPRINT_DIR}),`
        + '键和一句描述记进笔记就够,别把整份数据抄进笔记。',
      typeof rounds === 'number'
        ? `World 估这活儿大概 ${rounds} 轮;预算归你,最多 ${this.cognitionRounds().hard} 轮工具循环、整体 15 分钟。`
        : `预算:最多 ${this.cognitionRounds().hard} 轮工具循环,整体 15 分钟。`,
      '收尾那一轮别再调工具,用第一人称写一段话说清我想出了什么、交了什么。',
      '这条后台线程与主意识是同一个“我”;不要把自己写成“她”、另一个人或旁白。',
      '**最后一段话会原样回给这个 World**,它是这次请托的返回值。',
    ].join('\n');
  }

  /** 梦专属工具面：工作区文件工具 + 配置白名单内的非行动类 World 记忆/目标工具。 */
  private dreamTools(source?: DreamSource): ToolDef[] {
    const rawAllow = this.dreamPolicy().worldTools ?? DEFAULT_DREAM_POLICY.worldTools ?? [];
    const allowed = new Set(
      rawAllow.filter((name): name is string => typeof name === 'string').map((name) => name.trim()).filter(Boolean),
    );
    const workspace = this.tools().filter(t=>t.name!==SHARED_PLAN.name);
    if (!allowed.size) return workspace;
    const scoped = this.core?.visibleHandoffStates?.();
    let historicalRead = false;
    const worldTools = this.sortedWorlds().flatMap(world => {
      const tools = world.tools().filter(t => allowed.has(t.name));
      if (!world.handoffState && !scoped?.has(world.id)) return tools;
      const key = source?.partitions?.length === 1 ? source.partitions[0] : undefined;
      if (!key || source?.unresolved || source?.owner !== world.id || scoped?.get(world.id)?.scope !== key) return [];
      return tools.map((t): ToolDef => ({ ...t, handler: async (args, ctx) =>
        !historicalRead && this.core?.visibleHandoffStates?.().get(world.id)?.scope === key
          ? t.handler(args, ctx)
          : { failed: true, text: '当前资料未核实属于同一世界，未执行此操作。' } }));
    });
    if (scoped?.size && worldTools.length) {
      // Workspace archives predate scoped receipts. Reading them cannot authorize a current-world write.
      for (const t of workspace) {
        if (!['read_file', 'git_show', 'grep_files'].includes(t.name)) continue;
        const handler = t.handler;
        t.handler = async (args, ctx) => {
          const path = String(args.path ?? '').replaceAll('\\', '/');
          if (t.name !== 'read_file' || /(?:^|\/)(?:archive|handoffs|sessions)\//i.test(path)) historicalRead = true;
          return handler(args, ctx);
        };
      }
    }
    return [...workspace, ...worldTools];
  }

  /** 写类工具成功后尝试提交工作区；Git 失败不撤销文件写入。另提供版本历史与观众档案读取工具。 */
  protected override tools(): ToolDef[] {
    return [
      ...super.tools().map((t) => (
        t.name === 'write_file' ? this.committedWrite(t)
          : t.name === 'edit_file' ? this.committed(t, 'edit', '[edited] ')
            : t.name === 'delete_file' ? this.committed(t, 'delete', '[deleted] ')
              : t.name === 'append_file' ? this.committed(t, 'append', '[appended] ')
                : t.name === 'move_file' ? this.committed(t, 'move', '[moved] ')
                      : t.name === 'save_blob' ? this.committed(t, 'save', '[saved] ')
                        : t.name === 'read_file' ? this.withRecentArchiveRead(t)
                          : t)),
      ...this.historyTools(),
      this.recallTool(),
      { ...SHARED_PLAN, handler: async (args,ctx) => {
        if (ctx.role!==MAIN || !this.core) return { failed:true as const, text:'只有当前对话能记录公开约定。' };
        const result = this.shared.update(args,this.core.visibleHandoffStates?.(),Date.now());
        if (!result.failed && args.phase!=='review') this.saveShared();
        return result;
      } },
    ];
  }

  private lastConnectionTickAtMs?: number;

  /** Only the adapter can attest a reconnect. Keep the first idle opportunity,
   * then one every five minutes while the same wait is the sole scoped activity. */
  protected override renderTick(quietSeconds: number): string | null {
    const states = this.core?.visibleHandoffStates?.();
    const game = states?.get('mc-task-agent');
    if (states?.size !== 1 || game?.scope !== null ||
        !('connectionPending' in game) || game.connectionPending !== true) {
      this.lastConnectionTickAtMs = undefined;
      return super.renderTick(quietSeconds);
    }
    const now = Date.now();
    const last = this.lastConnectionTickAtMs;
    if (last !== undefined && now >= last && now - last < 5 * 60_000) return null;
    this.lastConnectionTickAtMs = now;
    return this.tickText(quietSeconds) + ' 游戏仍在自动连接，恢复会通知。暂不重试游戏操作或写游戏记忆，其他事情照常。';
  }

  protected override tickText(quietSeconds: number): string {
    const quiet = super.tickText(quietSeconds);
    if (!this.core || quietSeconds < 60) return quiet;
    const state = this.core.personaState();
    if (!(DRAFT_KEY in state)) return quiet;
    const before = state[DRAFT_KEY];
    const note = revisitDraft(this.memoryDir, state, Date.now(), () => {
      const live = this.core?.visibleHandoffStates?.();
      return this.shared.handoff(live, Date.now()).length ? undefined : live;
    });
    if (before !== state[DRAFT_KEY]) this.core.savePersonaState();
    return note ? quiet + ' ' + note : quiet;
  }

  private noteDraft(path: unknown, role: string): void {
    if (role === MAIN && this.core && markDraft(this.memoryDir, this.core.personaState(), path, Date.now())) {
      this.core.savePersonaState();
    }
  }

  private withRecentArchiveRead(tool: ToolDef): ToolDef {
    return {
      ...tool,
      handler: async (args, ctx) => {
        const result = await tool.handler(args, ctx);
        if (this.memory.normalize(String(args.path ?? '')) !== RECENT_FILE
          || typeof result !== 'string' || result.startsWith('[not found]')) return result;
        return `[旧会话短笺 · ${RECENT_FILE}] 以下按原记录时间理解。任务进度、现场和说话人以当前事件及回执为准。版本可用 git_log 和 git_show 回查。\n${result}`;
      },
    };
  }

  /** 成功回执触发一次提交尝试；失败回执不提交。 */
  private committed(base: ToolDef, kind: 'edit' | 'delete' | 'save' | 'append' | 'move', ok: string): ToolDef {
    return {
      ...base,
      handler: async (args, ctx) => {
        const git = this.git;
        git.ensureRepo();
        const out = await base.handler(args, ctx);
        if (typeof out === 'string' && out.startsWith(ok)) {
          await this.commitWorkspace(git, String(args.path ?? args.from ?? ''), ctx.role, kind);
          if (kind !== 'save') this.noteDraft(args.path ?? args.from, ctx.role);
        }
        return out;
      },
    };
  }

  /**
   * 按 id 或名字取档。唤起只带档案首行,弹幕正文不带 id——交接清空上文后她手里往往
   * 只剩一个名字。名字对两处:本场见过的人(viewerNames)与每份档案的首行(约定写着
   * 「昵称(id)」)。长档案保留头部和近期记录，可按行查历史。
   */
  private recallTool(): ToolDef {
    return {
      ...RECALL_VIEWER_DECL,
      handler: async (args) => this.renderRecall(
        String(args.id ?? '').trim(), String(args.name ?? '').trim(), String(args.source ?? '').trim() || undefined,
      ),
    };
  }

  private renderRecall(id: string, name: string, source?: string): string {
    if (!id && !name) return '[缺参数] 给 id 或 name 其中一个。';
    const identity = this.identityContacts.lookup(id || name, source, Boolean(id));
    const filesAndIdentity = (detail: string) => [identity, detail].filter(Boolean).join('\n\n');
    const budget = RECALL_VIEWER_MAX_CHARS - (identity ? identity.length + 2 : 0);
    const profiles = this.viewerProfiles(source);
    const seenAs = (source: string, key: string): string => {
      const n = this.viewerNames.get(`${source}/${key}`);
      return n ? `(本场叫「${n}」)` : '';
    };
    const preview = (p: ViewerProfile, available: number): string => {
      const heading = `${p.path}${seenAs(p.source, p.key).slice(0, 160)}`;
      const body = p.content.trimEnd();
      const full = `${heading}\n${body}`;
      if (full.length <= available) return full;

      const room = available - heading.length - JSON.stringify(p.path).length - 180;
      if (room <= 0) return heading.slice(0, available);
      const headEnd = Math.min(1200, Math.floor(room / 3));
      const headBreak = body.lastIndexOf('\n', headEnd);
      const head = body.slice(0, headBreak < 0 ? headEnd : headBreak).replace(/[\uD800-\uDBFF]$/u, '');
      const tailStart = body.length - (room - head.length);
      const tailBreak = body.indexOf('\n', tailStart);
      const start = tailBreak < 0 ? tailStart : tailBreak + 1;
      const tail = body.slice(start).replace(/^[\uDC00-\uDFFF]/u, '');
      const offset = head.split('\n').length + Number(headBreak >= 0);
      const last = body.slice(0, start).split('\n').length;
      let limit = 0;
      let length = 0;
      for (const line of body.split('\n').slice(offset - 1, Math.min(last, offset + 19))) {
        if (length + line.length + 12 > 4200) break;
        length += line.length + 12;
        limit++;
      }
      const continuation = limit > 0
        ? `分段用 read_file(${JSON.stringify({ path: p.path, offset, limit })})。`
        : `第 ${offset} 行过长，请在工作区原文件查看该行。`;
      return `${heading}\n${head}\n…历史折叠（第 ${offset}–${last} 行，含跨界的部分行）。${continuation}\n${tail}`;
    };
    if (id) {
      const hits = profiles.filter((p) => p.key === id);
      if (hits.length > 0) {
        const shown = hits.slice(0, RECALL_LIST_MAX);
        const more = hits.length > shown.length ? `\n…另有 ${hits.length - shown.length} 份同编号档案，请按来源或名字核对。` : '';
        const share = Math.floor((budget - more.length + 2) / shown.length) - 2;
        return filesAndIdentity(shown.map(p => preview(p, share)).join('\n\n') + more);
      }
      const seen = [...this.viewerNames].find(([k]) => source ? k === `${source}/${id}` : k.endsWith(`/${id}`));
      if (identity) return filesAndIdentity(seen ? `本场见过当前来源中的 id ${id.slice(0, 200)}。` : '');
      return seen
        ? `id ${id.slice(0, 200)} 还没有档案;本场见过,叫「${seen[1].slice(0, 200)}」。`
        : `没有 id ${id.slice(0, 200)} 的档案,本场也没见过这个 id。`;
    }
    // 名字先匹配档案主名头段（首行「昵称(id)」部分）、档案文件名 id 与本场名字表；仅在正文提及的只作消歧提示，避免把 A 的名字召回成 B 的档案。
    const needle = name.toLowerCase();
    const liveHits = [...this.viewerNames].filter(([key, n]) =>
      (!source || key.startsWith(source + '/')) && n.toLowerCase().includes(needle));
    const liveKeys = new Set(liveHits.map(([k]) => k));
    const primaryFiles = profiles.filter(
      (p) => p.key.toLowerCase() === needle
        || liveKeys.has(`${p.source}/${p.key}`)
        || p.summary.replace(/^#+\s*/u, '').toLowerCase() === needle
        || viewerSubjectHead(p.summary)?.toLowerCase().includes(needle),
    );
    const primarySet = new Set(primaryFiles.map((p) => `${p.source}/${p.key}`));
    const live = liveHits
      .filter(([k]) => !primarySet.has(k))
      .map(([k, n]) => `- id ${k.slice(k.indexOf('/') + 1)}「${n}」本场见过,还没有档案。`);
    if (primaryFiles.length === 0 && live.length === 0) {
      const mentionFiles = profiles.filter((p) => p.summary.toLowerCase().includes(needle));
      if (mentionFiles.length > 0) {
        const mentionLines = mentionFiles
          .slice(0, RECALL_LIST_MAX)
          .map((p) => `- ${p.path}${seenAs(p.source, p.key)} — ${p.summary}`)
          .map((item) => (item.length <= 440 ? item : `${item.slice(0, 439)}…`));
        return filesAndIdentity([
          `[未找到独立档案] 没有名为「${name.slice(0, 200)}」的专属档案；以下档案仅在首行正文中提到该名字，属于其他账号，切勿混为同一人：`,
          ...mentionLines,
          '要核对原档请按对方 id 查询；若确认是新人，请按其独立 id 建档。',
        ].join('\n'));
      }
      if (identity) return identity;
      return `没找到叫「${name.slice(0, 200)}」的人:本场没见过这个名字,档案首行里也没有。名字可能改过——他这一场说过话的话,[memory] 行里给过 id。`;
    }
    if (primaryFiles.length === 1 && live.length === 0) return filesAndIdentity(preview(primaryFiles[0], budget));
    const items = [
      ...primaryFiles.map((p) => `- ${p.path}${seenAs(p.source, p.key)} — ${p.summary}`),
      ...live,
    ];
    const lines = [`找到 ${items.length} 个:`, ...items.slice(0, RECALL_LIST_MAX).map(item => item.length <= 440 ? item : `${item.slice(0, 439)}…`)];
    if (items.length > RECALL_LIST_MAX) lines.push(`…还有 ${items.length - RECALL_LIST_MAX} 个没列;名字给得更完整一点。`);
    if (primaryFiles.length > 0) lines.push('要查一人的档案,用 id 再调一次。');
    return filesAndIdentity(lines.join('\n'));
  }

  /** viewers/ 下每份档案。目录不存在返回空。 */
  private viewerProfiles(onlySource?: string): ViewerProfile[] {
    const root = join(this.memoryDir, VIEWERS_DIR);
    const out: ViewerProfile[] = [];
    let sources: string[];
    try {
      sources = readdirSync(root);
    } catch {
      return out;
    }
    for (const source of sources) {
      if (onlySource && source !== onlySource) continue;
      if (source.startsWith('.')) continue;
      const dir = join(root, source);
      if (!statSync(dir).isDirectory()) continue;
      for (const file of readdirSync(dir)) {
        if (file.startsWith('.') || !file.endsWith('.md')) continue;
        const content = readTextFile(join(dir, file));
        const summary = content.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
        out.push({ source, key: file.slice(0, -3), path: `${VIEWERS_DIR}/${source}/${file}`, summary, content });
      }
    }
    return out;
  }

  private committedWrite(base: ToolDef): ToolDef {
    return {
      ...base,
      handler: async (args, ctx) => {
        const git = this.git;
        // 建仓要赶在落笔之前:init 的 checkpoint0 是 `add -A`,晚一步就会把她写的
        // 第一份笔记收编成「出厂/重置后的干净状态」。幂等,建过之后是一次缓存命中。
        git.ensureRepo();
        const path = String(args.path ?? '');
        // 上一版正文赶在覆写之前读:每次 write_file 都提交,盘上这一份就是 HEAD 那一份
        const prev = this.readWorkspaceFile(path);
        const out = await base.handler(args, ctx);
        if (typeof out !== 'string' || !out.startsWith('[written] ')) return out;
        await this.commitWorkspace(git, path, ctx.role);
        this.noteDraft(path, ctx.role);
        const lines = [out];
        const tally = this.noteWrite(path);
        if (tally) lines.push(tally);
        const note = prev === null ? null : shrinkNote(prev, String(args.content ?? ''));
        if (note) lines.push(note);
        return lines.join('\n');
      },
    };
  }

  /**
   * 记一次写入,并在同一份文件写到第 WRITE_TALLY_MIN 次起交回频次事实。
   * 只报数:第几次、最近一小时几次。不评价、不建议(见 WRITE_TALLY_MIN 的注释)。
   */
  private noteWrite(path: string): string | null {
    if (!path) return null;
    const now = Date.now();
    const stamps = this.writeStamps.get(path) ?? [];
    stamps.push(now);
    this.writeStamps.set(path, stamps);
    if (stamps.length < WRITE_TALLY_MIN) return null;
    const recent = stamps.filter((at) => now - at < WRITE_TALLY_WINDOW_MS).length;
    const hour = recent === stamps.length ? '' : `,最近一小时 ${recent} 次`;
    return `[写入频次] 这是本场第 ${stamps.length} 次写入 ${path}${hour}。`;
  }

  /** 工作区里这一刻的正文;不存在或读不出返回 null(逃逸路径同样走 null) */
  private readWorkspaceFile(path: string): string | null {
    try {
      return readTextFile(this.memory.insideWorkspace(path));
    } catch {
      return null;
    }
  }

  /**
   * 只读访问笔记的编辑历史。恢复内容需通过 git_show 读取、选择后写回，使恢复决定也进入写入历史。
   */
  private historyTools(): ToolDef[] {
    const log: ToolDef = {
      ...GIT_LOG_DECL,
      handler: async (args) => this.renderLog(args.path),
    };

    const show: ToolDef = {
      ...GIT_SHOW_DECL,
      handler: async (args) => this.renderShow(args.path, args.rev),
    };

    return [log, show];
  }

  /** 工具入参的路径 → workspace 内的相对路径;逃逸/绝对路径抛(回执里说清楚) */
  private toolPath(raw: unknown): string {
    const s = String(raw ?? '');
    this.memory.resolveSafe(s);
    return this.memory.normalize(s);
  }

  /** git 没装/建仓失败时统一的这一句;工作区文件本身照读照写,只是没有历史。 */
  private historyUnavailable(): string | null {
    const git = this.git;
    git.ensureRepo();
    if (git.available() && git.isRepo()) return null;
    return '[历史不可用] 这台机器上工作区还没有版本历史(git 没装,或建仓失败)。'
      + '文件本身照读照写,只是取不到旧版本。';
  }

  private renderLog(rawPath: unknown): string {
    let path = '';
    try {
      if (typeof rawPath === 'string' && rawPath.trim()) path = this.toolPath(rawPath);
    } catch (e) {
      return `[拒绝] ${e instanceof Error ? e.message : String(e)}`;
    }
    const down = this.historyUnavailable();
    if (down) return down;
    const commits = this.git.logStat(path ? { path, limit: GIT_LOG_LIMIT } : { limit: GIT_LOG_LIMIT });
    if (commits.length === 0) {
      return path
        ? `[无历史] ${path} 还没有提交记录(名字打错了,或这份文件从没被写过)。`
        : '[无历史] 工作区还没有提交记录。';
    }
    const lines = commits.map((c) => {
      const files = path ? c.files.filter((f) => f.path === path) : c.files;
      const added = files.reduce((n, f) => n + (f.added ?? 0), 0);
      const removed = files.reduce((n, f) => n + (f.removed ?? 0), 0);
      const stat = files.length === 0 ? '' : ` +${added} -${removed}`;
      const scope = !path && files.length > 1 ? ` (${files.length} 个文件)` : '';
      return `${c.hash} ${shortStamp(c.date)} ${c.author}${stat}${scope} ${c.message}`;
    });
    const head = path
      ? `${path} 最近 ${commits.length} 个版本(新→旧;+加 -减 行数):`
      : `工作区最近 ${commits.length} 次提交(新→旧;+加 -减 行数):`;
    return [head, ...lines, `取某一版的正文:git_show path=${path || '<文件>'} rev=<短hash>`].join('\n');
  }

  private renderShow(rawPath: unknown, rawRev: unknown): string {
    const rev = typeof rawRev === 'string' ? rawRev.trim() : '';
    if (!rev) return '[缺参数] rev 是 git_log 给出的那个短 hash。';
    let path: string;
    try {
      path = this.toolPath(rawPath);
    } catch (e) {
      return `[拒绝] ${e instanceof Error ? e.message : String(e)}`;
    }
    if (!path) return '[缺参数] path 是工作区里的相对路径。';
    const down = this.historyUnavailable();
    if (down) return down;
    let content: string;
    try {
      content = this.git.fileAt(rev, path);
    } catch {
      return `[取不到] ${path} 在 ${rev} 这一版里不存在——hash 打错了,`
        + '或那时候还没有这份文件。git_log 能列出可用的版本。';
    }
    const head = `[${path} @ ${rev}] ${content.length} 字符`;
    if (content.length <= GIT_SHOW_MAX_CHARS) return `${head}\n${content}`;
    return `${head},下面只有开头 ${GIT_SHOW_MAX_CHARS} 字符,`
      + `后面 ${content.length - GIT_SHOW_MAX_CHARS} 字符没有交回来。\n`
      + content.slice(0, GIT_SHOW_MAX_CHARS);
  }

  /**
   * 提交排进串行链再等它轮到自己。git 索引不容并发,而一轮里她常一次发好几个
   * `write_file`(梦更是被要求成批发)。等待花的是这次工具调用的时延,不是事件
   * 循环——`commitAllAsync` 不阻塞主线程,直播的流式管线照跑。
   */
  private commitWorkspace(
    git: WorkspaceGit,
    path: string,
    role: string,
    kind: 'write' | 'append' | 'edit' | 'delete' | 'save' | 'move' = 'write',
  ): Promise<void> {
    const verb = { write: '写了', append: '追加了', edit: '改了', delete: '删了', save: '存了', move: '移了' }[kind];
    const run = async (): Promise<void> => {
      try {
        await git.commitAllAsync(`${role === MAIN ? '她' : '后台整理'}${verb} ${path}`, AUTHOR_SELF);
      } catch (e) {
        this.core?.log.warn('工作区提交失败', { path, err: String(e) });
      }
    };
    this.commitChain = this.commitChain.then(run, run);
    return this.commitChain;
  }

  protected override deliveryNotice(externals: EventEnvelope[]): string {
    return datedDeliveryNotice(externals);
  }

  onDelivery(ctx: { events: EventEnvelope[] }): void {
    if (ctx.events.some(e => e.origin === 'external' || e.type === 'console.message')) {
      this.lastConnectionTickAtMs = undefined;
    }
    this.quietHandoff.delivered(ctx.events);
    super.onDelivery(ctx);
    let recallChanged = false;
    let updated = false;
    let reminded = false;
    let contactsLeft = CONTACT_RECALL_LIMIT;
    const limitedBudget = { remaining: LIMITED_VIEWER_RECALL_TOKENS };
    for (const e of ctx.events) {
      if (e.origin !== 'external') continue;
      if (!isAudienceLimited(e)) {
        const row=this.shared.observe(e,Date.now());
        updated ||= row.changed;
        if (!reminded && row.previous && (row.scope==='bilibili' ||
          row.scope===this.core?.visibleHandoffStates?.().get('mc-task-agent')?.scope)) {
          this.core?.injectExternal('[记忆·再遇] 旧话只作背景，按现在的意愿相处，不复述、不催。'+row.previous,'prior-contact');
          reminded=true;
        }
      }
      if (contactsLeft > 0 && !isAudienceLimited(e)) {
        const identity = this.identityContacts.forEvent(e);
        if (identity) {
          const key = 'contact:' + createHash('sha256').update(identity).digest('base64url');
          if (!this.recalledSummary.has(key) && this.injectViewerMemory(`[memory] ${identity}`, limitedBudget)) {
            this.recalledSummary.set(key, key);
            contactsLeft--;
            recallChanged = true;
          }
        }
      }
      // A World-generated snapshot or delivery receipt is not a viewer.
      // Do not count those events towards enrolling the adapter itself.
      if (e.source === 'mc-task-agent' && (e.senderKey === e.source || e.type === 'mc-task-agent.chat.reply'
        || e.meta?.senderKind==='companion' || e.meta?.senderKind==='npc'
        || e.meta?.replyEligibility==='bystander' || e.meta?.channel==='private')) continue;
      recallChanged = (isAudienceLimited(e)
        ? this.recallImportantViewers(e, limitedBudget)
        : this.recallViewers(e)) || recallChanged;
    }
    if (updated) this.saveShared();
    if (recallChanged) this.persistRecalled();
    this.reflection.observe(ctx.events);
  }

  protected override handoffContinuity(live: Parameters<SharedThreads['handoff']>[0], now: number): string[] {
    if (this.shared.prune(now)) this.saveShared();
    return this.shared.handoff(live,now);
  }

  private saveShared(): void {
    if (!this.core) return;
    const state=this.core.personaState(), rows=this.shared.snapshot(Date.now());
    if (rows.length) state[THREAD_KEY]=rows;
    else delete state[THREAD_KEY];
    this.core.savePersonaState();
  }

  /** 指纹表落进人格状态袋:热重启从这里恢复(见 onOpening)。 */
  private persistRecalled(): void {
    if (!this.core) return;
    this.core.personaState()[VIEWER_RECALL_STATE_KEY] = Object.fromEntries(this.recalledSummary);
    this.core.savePersonaState();
  }

  /** 限流期间只唤起准入观众；普通抽样项本身仍照常进上下文。 */
  private recallImportantViewers(e: EventEnvelope, budget: { remaining: number }): boolean {
    const admission = e.meta?.audienceAdmission;
    if (admission === null || typeof admission !== 'object') return false;
    const raw = (admission as Record<string, unknown>).importantParticipants;
    if (!Array.isArray(raw)) return false;
    let changed = false;
    const seen = new Set<string>();
    for (const value of raw) {
      if (value === null || typeof value !== 'object') continue;
      const participant = value as Record<string, unknown>;
      const senderKey = typeof participant.senderKey === 'string' ? participant.senderKey.trim() : '';
      if (!senderKey || seen.has(senderKey)) continue;
      seen.add(senderKey);
      const uname = typeof participant.uname === 'string' ? participant.uname : '';
      const count = typeof participant.count === 'number' && Number.isInteger(participant.count) && participant.count > 0
        ? participant.count
        : 1;
      changed = this.recallViewer({
        ...e,
        senderKey,
        meta: uname ? { uname } : undefined,
      }, count, budget, true) || changed;
    }
    return changed;
  }

  /** 归并事件按私有参与者表逐人召回；正文仍只保留一条组级消息。 */
  private recallViewers(e: EventEnvelope): boolean {
    const raw = e.meta?.participants;
    if (!Array.isArray(raw)) return this.recallViewer(e);
    let changed = false;
    let found = false;
    const seen = new Set<string>();
    for (const value of raw) {
      if (value === null || typeof value !== 'object') continue;
      const participant = value as Record<string, unknown>;
      const senderKey = typeof participant.senderKey === 'string' ? participant.senderKey.trim() : '';
      if (!senderKey || seen.has(senderKey)) continue;
      seen.add(senderKey);
      found = true;
      const uname = typeof participant.uname === 'string' ? participant.uname : '';
      const count = typeof participant.count === 'number' && Number.isInteger(participant.count) && participant.count > 0
        ? participant.count
        : 1;
      changed = this.recallViewer({
        ...e,
        senderKey,
        meta: uname ? { uname } : undefined,
      }, count) || changed;
    }
    return found ? changed : this.recallViewer(e);
  }

  /** 有档案时按摘要指纹唤起；无档案时达到互动门槛后外化 senderKey 供建档。 */
  private recallViewer(
    e: EventEnvelope,
    hitBy = 1,
    budget?: { remaining: number },
    qualified = false,
  ): boolean {
    const key = e.senderKey?.trim();
    if (!key || !e.source) return false;
    const seenKey = `${e.source}/${key}`;
    const hits = (this.viewerHits.get(seenKey) ?? 0) + hitBy;
    this.viewerHits.set(seenKey, hits);
    // 先把键解成路径:逃逸键整条不认(既不唤起,也不该拿它去劝梦建文件)
    let file: string;
    try {
      file = this.memory.insideWorkspace(`${VIEWERS_DIR}/${fileSeg(e.source)}/${fileSeg(key)}.md`);
    } catch {
      return false;
    }
    const uname = typeof e.meta?.uname === 'string' ? e.meta.uname.trim() : '';
    if (uname) this.viewerNames.set(seenKey, uname);
    let content: string | null = null;
    try {
      content = readTextFile(file);
    } catch { /* 没档案:走下面的立档提示 */ }
    if (content === null) {
      this.nudgeEnroll(e, seenKey, key, hits, budget, qualified);
      return false;
    }
    const summary = content.split('\n').map((l) => l.trim()).find(Boolean);
    if (!summary) return false;
    // 同一上下文窗口内不重复注入未变的摘要。
    const digest = createHash('sha256').update(summary).digest('base64url');
    if (this.recalledSummary.get(seenKey) === digest) return false;
    const line = `[memory] 你记得${e.source}的${key}:${summary}`;
    if (!this.injectViewerMemory(line, budget)) return false;
    this.recalledSummary.set(seenKey, digest);
    return true;
  }

  /**
   * 同一人的立档提示每个交接窗口至多一条，至多提示 ENROLL_NUDGE_WINDOWS 个窗口，并受 ENROLL_MIN_HITS 门槛限制。
   * 昵称由 World meta.uname 提供，用于匹配身份；缺少昵称时不发送。
   */
  private nudgeEnroll(
    e: EventEnvelope,
    seenKey: string,
    key: string,
    hits: number,
    budget?: { remaining: number },
    qualified = false,
  ): void {
    if ((!qualified && hits < ENROLL_MIN_HITS) || this.enrollNudged.has(seenKey)) return;
    if ((this.enrollWindows.get(seenKey) ?? 0) >= ENROLL_NUDGE_WINDOWS) return;
    // 新档案的键须无需文件名归一化；读取已有档案不受此限制。
    if (fileSeg(key) !== key) return;
    const name = typeof e.meta?.uname === 'string' ? e.meta.uname.trim() : '';
    if (!name) return;
    const line = `[memory] ${e.source}的${name}(id ${key})还没有档案,这一场聊了不少。`;
    if (!this.injectViewerMemory(line, budget)) return;
    this.enrollNudged.add(seenKey);
    this.enrollWindows.set(seenKey, (this.enrollWindows.get(seenKey) ?? 0) + 1);
  }

  private injectViewerMemory(text: string, budget?: { remaining: number }): boolean {
    const cost = estimateTokens(text);
    if (budget && cost > budget.remaining) return false;
    if (budget) budget.remaining -= cost;
    this.core?.injectInternal(text, 'recall');
    return true;
  }

  /**
   * 交接时清空唤起指纹与 enrollNudged，使新上下文窗口可重新收到档案和立档提示；将不可变快照排入后台梦。交接笔记、空尾和醒来告知由 Cormini 处理。
   */
  override async onHandoff(snapshot: ContextRecord[], ctx: { hardTokens: number | null }): Promise<ContextHandoffResult> {
    this.quietHandoff.reset();
    this.recalledSummary.clear();
    this.persistRecalled();
    this.enrollNudged.clear();
    const archivedBatch = this.boundedContext && this.dreamPolicy().minIntervalMinutes === 0;
    const admission = archivedBatch ? 'archived-batch' : this.dreamAdmission(snapshot);
    this.dreamAdmitted = admission === 'scheduled';
    let result: ContextHandoffResult;
    try {
      // The mandatory handoff note is persisted and queued before optional model work.
      result = await super.onHandoff(snapshot, ctx);
    } finally {
      this.dreamAdmitted = false;
    }
    const policy = this.dreamPolicy();
    this.core?.log.emit('info', '交接后台整理调度', {
      event: 'dream-admission', data: { decision: admission, intervalMinutes: policy.minIntervalMinutes },
    });
    if (admission === 'scheduled') this.scheduleDream(snapshot);
    else if (!archivedBatch && (admission === 'cooldown' || admission === 'busy') && this.lastHandoffFile) {
      this.enqueueCooldownDream(snapshot, this.lastHandoffFile);
    }
    if (archivedBatch && this.lastHandoffFile) this.enqueueDreamArchive(snapshot, this.lastHandoffFile);
    return result;
  }

  /** 主播口径:入参是拟播内容,观众听没听到看回执;另加后台整理那两句。 */
  protected override handoffNoteLines(): string[] {
    const lines = super.handoffNoteLines();
    const at = lines.findIndex((l) => l.startsWith('入参是当时拟发出的内容'));
    lines[at] = '入参是当时拟发出的内容,观众是否听到、听到多少要看回执和后续事件;已受理或已开演不代表已经播完。';
    const empty = lines.findIndex((l) => l.startsWith('对外交流的工具不要输出空内容'));
    lines[empty] = '对外交流的工具不要输出空内容,空台词一个字也播不出去。';
    lines[empty - 1] = '自然接续当前话题或动作,不必口头表示意识到暂停、清空或交接。旧台词和折叠后的片段不作句式或长短的范本。';
    // 后台整理重试后仍失败时，告知该段未整理完成，不再承诺会收到短笺。
    let unfinished = '';
    if (this.dreamUnfinished) {
      unfinished = this.boundedContext
        ? '上一次后台整理未完成，仍可按需查阅交接档案。'
        : '上一次的后台整理没跑成,重试也没成,那一段没有短笺。';
    }
    if (this.dreamAdmitted || (this.boundedContext && this.dreamPolicy().minIntervalMinutes === 0)) lines.splice(empty, 0, `后台整理的旧会话短笺完成后可按需读 ${RECENT_FILE}，以原记录日期理解。` + unfinished);
    return lines;
  }

  protected override memoryNoteFile(): string {
    return VIEWER_MEMORY_NOTE_FILE;
  }

  /**
   * 凡特(Phant)的主档摘要常驻前缀:一对一合播的关系记忆,住工作区顶层 PHANT.md,
   * 细目在 phant/ 下。她自己与梦都能改;viewers/ 里他的档案只留一行指路。
   */
  protected override partnerDocFile(): string {
    return join(this.memoryDir, 'PHANT.md');
  }

  protected override partnerDoc(): string {
    // Keep the source editable. Older partner files mixed notes, dated session logs
    // and console credentials. None of those should follow every request.
    const lines: string[] = [];
    let details = false;
    for (const raw of super.partnerDoc().split(/\r?\n/)) {
      const line = raw.trim();
      if (/^#+\s/.test(line)) details = /场次|待验证|流水|复盘|历史|日志|session log|history/i.test(line);
      if (details || /复盘候选|(?:^|^[-*]\s*)\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}/.test(line)) continue;
      if (/\b(?:pin|password|cookie|sessionid|token|authorization|api[_ -]?key)\b|密码|口令|凭据|验证码|密钥/i.test(line)) continue;
      lines.push(raw);
    }
    return lines.join('\n').trim().slice(0, 700).replace(/[\uD800-\uDBFF]$/, '');
  }

  /** viewers/ 也折叠为稳定目录行(不含动态计数，避免新增档案破坏前缀缓存);recall_viewer 按 id 或名字取档。 */
  protected override prefixFolds(): Array<{ prefix: string; line: (n: number) => string }> {
    return [
      ...super.prefixFolds(),
      { prefix: `${VIEWERS_DIR}/`, line: () => `${VIEWERS_DIR}/ (人物档案目录;recall_viewer 按 id 或名字取档)` },
    ];
  }

  private dreamSource(snapshot: readonly ContextRecord[]): DreamSource {
    const scoped = new Map<string, unknown>(this.core?.visibleHandoffStates?.());
    for (const w of this.sortedWorlds()) if (w.handoffState) scoped.set(w.id, true);
    return dreamSnapshotSource(snapshot, scoped);
  }

  onIdle(): void {
    const core = this.core;
    if (core && !this.pressureWarned) {
      const { maxTokens, softRatio } = this.context();
      if (this.quietHandoff.onIdle(core, maxTokens * softRatio)) return;
    }
    if (!core || this.dreamPaused || this.dreamBacklog > 0) return;
    const { minIntervalMinutes, idleIntervalMinutes } = this.dreamPolicy();
    if (minIntervalMinutes === null || !idleIntervalMinutes || idleIntervalMinutes <= 0) return;
    const persisted = core.personaState()[DREAM_STARTED_STATE_KEY];
    const last = this.dreamLastStartedAt ?? (typeof persisted === 'number' && Number.isFinite(persisted) ? persisted : null);
    if (last !== null && Date.now() - last < idleIntervalMinutes * 60_000) return;
    const snapshot = core.sessionInfo(MAIN).snapshot;
    if (!snapshot || !snapshot.some((record) => !record.context.head && !record.context.ephemeral
      && !hasRole(record, 'system') && !hasRole(record, 'developer'))) return;
    const source = this.dreamSource(snapshot);
    if (source.toCursor === null || source.toCursor === this.lastIdleDreamCursor || source.toCursor === this.lastDreamCursor) return;
    this.lastIdleDreamCursor = source.toCursor;
    core.log.emit('info', '空闲兜底后台整理调度', {
      event: 'dream-idle-trigger', data: { toCursor: source.toCursor, idleIntervalMinutes },
    });
    this.scheduleDream(snapshot);
  }

  /**
   * 不可变快照按单实例队列整理，避免并发写工作区。暂时性生成失败退避重试一次；仍失败时记录结果，在下次交接中告知。
   */
  private dreamAdmission(snapshot: ContextRecord[]): DreamAdmission {
    if (!snapshot.some((record) => !record.context.head && !record.context.ephemeral
      && !hasRole(record, 'system') && !hasRole(record, 'developer'))) return 'empty';
    const { minIntervalMinutes } = this.dreamPolicy();
    if (minIntervalMinutes === null) return 'disabled';
    if (minIntervalMinutes === 0) return 'scheduled';
    if (this.dreamBacklog > 0) return 'busy';
    const persisted = this.core?.personaState()[DREAM_STARTED_STATE_KEY];
    const last = this.dreamLastStartedAt ?? (typeof persisted === 'number' && Number.isFinite(persisted) ? persisted : null);
    return last !== null && Date.now() - last < minIntervalMinutes * 60_000 ? 'cooldown' : 'scheduled';
  }

  private scheduleDream(snapshot: ContextRecord[]): void {
    const generation = this.dreamGeneration;
    this.dreamBacklog++;
    const run = async (): Promise<void> => {
      try {
        if (!this.core || generation !== this.dreamGeneration) return;
        this.dreamLastStartedAt = Date.now();
        this.core.personaState()[DREAM_STARTED_STATE_KEY] = this.dreamLastStartedAt;
        try { this.core.savePersonaState(); }
        catch (error) { this.core.log.warn('无法保存后台整理节拍', { err: error }); }
        await this.dreamWithRetry(snapshot, generation);
      } finally {
        this.dreamBacklog--;
        this.armCooldownDream();
      }
    };
    this.dreamChain = this.dreamChain.then(run, run);
  }

  private openCooldownDream(reason: SessionOpeningReason): void {
    const core = this.core;
    if (!core) return;
    if (this.dreamCooldownTimer) clearTimeout(this.dreamCooldownTimer);
    this.dreamCooldownTimer = undefined;
    const state = core.personaState();
    const raw = reason === 'restarted' ? state[DREAM_COOLDOWN_STATE] : undefined;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)
      && Array.isArray((raw as PendingDreamCooldown).archives)) {
      const saved = raw as PendingDreamCooldown;
      const archives = saved.archives.filter((item): item is string => typeof item === 'string' && item.length > 0);
      this.dreamCooldownPending = archives.length > 0 ? { archives, source: saved.source } : null;
    } else {
      this.dreamCooldownPending = null;
    }
    if (reason === 'restarted') {
      this.armCooldownDream();
    } else if (DREAM_COOLDOWN_STATE in state) {
      delete state[DREAM_COOLDOWN_STATE];
      try { core.savePersonaState(); } catch { /* ignore cleanup write errors */ }
    }
  }

  private saveCooldownDream(): void {
    const core = this.core;
    if (!core) return;
    const state = core.personaState();
    if (this.dreamCooldownPending && this.dreamCooldownPending.archives.length > 0) {
      state[DREAM_COOLDOWN_STATE] = this.dreamCooldownPending;
    } else {
      delete state[DREAM_COOLDOWN_STATE];
    }
    try { core.savePersonaState(); }
    catch (error) { core.log.warn('无法保存冷却期交接队列', { err: error }); }
  }

  private enqueueCooldownDream(snapshot: readonly ContextRecord[], archive: string): void {
    const source = this.dreamSource(snapshot);
    const old = this.dreamCooldownPending;
    const archives = old ? (old.archives.includes(archive) ? [...old.archives] : [...old.archives, archive]) : [archive];
    const bounded = archives.length > DREAM_COOLDOWN_MAX_ARCHIVES
      ? archives.slice(-DREAM_COOLDOWN_MAX_ARCHIVES) : archives;
    this.dreamCooldownPending = {
      archives: bounded,
      source: old ? mergeDreamSources(old.source, source) : source,
    };
    this.saveCooldownDream();
    this.armCooldownDream();
  }

  private takeCooldownDream(): PendingDreamCooldown | null {
    const pending = this.dreamCooldownPending;
    if (!pending) return null;
    this.dreamCooldownPending = null;
    this.saveCooldownDream();
    return pending;
  }

  private armCooldownDream(): void {
    if (this.dreamPaused || this.dreamCooldownTimer || !this.dreamCooldownPending || this.dreamBacklog > 0) return;
    const minIntervalMinutes = this.dreamPolicy().minIntervalMinutes;
    if (minIntervalMinutes === null || minIntervalMinutes <= 0) return;
    const persisted = this.core?.personaState()[DREAM_STARTED_STATE_KEY];
    const last = this.dreamLastStartedAt ?? (typeof persisted === 'number' && Number.isFinite(persisted) ? persisted : null);
    const remaining = last === null ? 0 : last + minIntervalMinutes * 60_000 - Date.now();
    const delayMs = Math.max(DREAM_COOLDOWN_MIN_DELAY_MS, remaining);
    this.dreamCooldownTimer = setTimeout(() => {
      this.dreamCooldownTimer = undefined;
      void this.flushCooldownDream();
    }, delayMs);
    this.dreamCooldownTimer.unref();
  }

  private async flushCooldownDream(): Promise<void> {
    if (!this.core || this.dreamPaused || !this.dreamCooldownPending || this.dreamBacklog > 0) return;
    const minIntervalMinutes = this.dreamPolicy().minIntervalMinutes;
    if (minIntervalMinutes === null || minIntervalMinutes <= 0) return;
    const persisted = this.core.personaState()[DREAM_STARTED_STATE_KEY];
    const last = this.dreamLastStartedAt ?? (typeof persisted === 'number' && Number.isFinite(persisted) ? persisted : null);
    if (last !== null && Date.now() - last < minIntervalMinutes * 60_000) {
      this.armCooldownDream();
      return;
    }
    const pending = this.takeCooldownDream();
    if (!pending || pending.archives.length === 0) return;
    const generation = this.dreamGeneration;
    this.dreamBacklog++;
    const run = async (): Promise<void> => {
      try {
        if (!this.core || generation !== this.dreamGeneration) return;
        this.dreamLastStartedAt = Date.now();
        this.core.personaState()[DREAM_STARTED_STATE_KEY] = this.dreamLastStartedAt;
        try { this.core.savePersonaState(); }
        catch (error) { this.core.log.warn('无法保存后台整理节拍', { err: error }); }
        const { maxTranscriptChars } = this.dreamPolicy();
        const transcript = this.renderCooldownArchives(pending.archives, maxTranscriptChars);
        if (!transcript.trim()) return;
        this.core.log.info('冷却积压后台整理已触发', {
          event: 'dream-cooldown-flush',
          data: { archiveCount: pending.archives.length, archives: pending.archives },
        });
        await this.runDreamTranscript(pending.source, transcript, generation);
        this.dreamUnfinished = false;
      } catch (err) {
        this.core?.log.warn('冷却积压梦整理失败', { err: String(err), archives: pending.archives });
        this.dreamUnfinished = true;
      } finally {
        this.dreamBacklog--;
        this.armCooldownDream();
      }
    };
    this.dreamChain = this.dreamChain.then(run, run);
  }

  private renderCooldownArchives(archives: readonly string[], budgetChars: number): string {
    if (budgetChars <= 0 || archives.length === 0) return '';
    const sections: string[] = [];
    let used = 0;
    const heading = `以下为冷却期累积的 ${archives.length} 份历史交接档案（按时间正序，超出字符预算的更早档案保留在 handoffs/ 目录可按需查阅）：`;
    // Walk newest->oldest so most recent accumulated archives always fit, then reverse back to chronological order.
    for (let i = archives.length - 1; i >= 0; i--) {
      const path = archives[i];
      let text: string;
      try {
        text = readTextFile(this.memory.insideWorkspace(path)).trim();
      } catch {
        continue;
      }
      if (!text) continue;
      const room = budgetChars - heading.length - 32 - used;
      if (room <= 200) break;
      const piece = `[${path}]\n${clip(text, Math.min(text.length, room - path.length - 6))}`;
      sections.unshift(piece);
      used += piece.length + 2;
    }
    if (sections.length === 0) return '';
    return [heading, ...sections].join('\n\n');
  }

  private openDreamBatch(reason: SessionOpeningReason): void {
    const core = this.core;
    if (!core) return;
    if (this.dreamTimer) clearTimeout(this.dreamTimer);
    this.dreamTimer = undefined;
    const state = core.personaState();
    const saved = reason === 'restarted' ? state[DREAM_BATCH_STATE] as {
      pending?: DreamArchiveBatch | null; lastCursor?: number | null; nextAt?: number;
    } | undefined : undefined;
    this.dreamPending = saved?.pending ?? null;
    this.lastDreamCursor = saved?.lastCursor ?? null;
    this.nextDreamAt = saved?.nextAt ?? 0;
    if (reason === 'restarted') this.armDreamBatch();
    else if (DREAM_BATCH_STATE in state) {
      delete state[DREAM_BATCH_STATE];
      core.savePersonaState();
    }
  }

  private saveDreamBatch(): void {
    const core = this.core;
    if (!core) return;
    core.personaState()[DREAM_BATCH_STATE] = {
      pending: this.dreamPending, lastCursor: this.lastDreamCursor, nextAt: this.nextDreamAt,
    };
    core.savePersonaState();
  }

  private enqueueDreamArchive(snapshot: readonly ContextRecord[], archive: string): void {
    const core = this.core;
    if (!core || this.dreamPending?.last === archive) return;
    const source = this.dreamSource(snapshot);
    const meaningfulEvent = snapshot.some(entry => entry.context.frame?.events.some(ref =>
      ref.source !== 'persona' && !ref.tags?.includes('snapshot') && ref.cursor > (this.lastDreamCursor ?? -1),
    ));
    const actionTools = core.toolsTagged('act');
    const hasAction = snapshot.some(entry => entry.item.type === 'function_call' && actionTools.has(entry.item.name));
    if (source.toCursor !== null && source.toCursor <= (this.lastDreamCursor ?? -1)) return;
    if (!meaningfulEvent && !hasAction) return;
    if (source.fromCursor !== null && this.lastDreamCursor !== null && source.fromCursor <= this.lastDreamCursor) {
      source.fromCursor = this.lastDreamCursor + 1;
      source.fromAt = null;
    }
    if (source.toCursor !== null) this.lastDreamCursor = source.toCursor;
    const old = this.dreamPending;
    this.dreamPending = old
      ? { first: old.first, last: archive, count: old.count + 1, source: mergeDreamSources(old.source, source) }
      : { first: archive, last: archive, count: 1, source };
    this.saveDreamBatch();
    this.armDreamBatch();
  }

  private armDreamBatch(): void {
    if (this.dreamPolicy().minIntervalMinutes !== 0 || this.dreamPaused || this.dreamRunning || !this.dreamPending || this.dreamTimer) return;
    this.dreamTimer = setTimeout(() => {
      this.dreamTimer = undefined;
      void this.runDreamBatch();
    }, Math.max(0, this.nextDreamAt - Date.now()));
    this.dreamTimer.unref();
  }

  private async runDreamBatch(): Promise<void> {
    const batch = this.dreamPending;
    if (this.dreamPolicy().minIntervalMinutes !== 0 || !batch || this.dreamRunning || !this.core) return;
    this.dreamRunning = true;
    this.dreamPending = null;
    this.nextDreamAt = Date.now() + DREAM_BATCH_INTERVAL_MS;
    try {
      this.saveDreamBatch();
      const paths = [...new Set([batch.first, batch.last])];
      const excerpts = paths.map(path => {
        try {
          const text = readTextFile(this.memory.insideWorkspace(path));
          return `[${path}]\n${clip(text, 6500)}`;
        } catch {
          return `[${path}] 当前没有读到档案。`;
        }
      });
      const heading = `本批 ${batch.count} 份交接档案，从 ${batch.first} 到 ${batch.last}。以下为首尾摘录，中间或截断部分可按路径续读。`;
      await this.runDreamTranscript(batch.source, [heading, ...excerpts].join('\n\n'));
      this.dreamUnfinished = false;
    } catch (error) {
      this.dreamUnfinished = true;
      this.core?.log.warn('后台整理阶段未完成，交接档案可继续查阅', { err: error, from: batch.first, to: batch.last });
    } finally {
      this.dreamRunning = false;
      this.armDreamBatch();
    }
  }

  private async dreamWithRetry(snapshot: ContextRecord[], generation: number): Promise<void> {
    try {
      await this.runDream(snapshot, generation);
      this.dreamUnfinished = false;
      return;
    } catch (first) {
      const rateLimited = this.dreamPolicy().minIntervalMinutes !== 0;
      if (rateLimited || !retryableDreamError(first)) {
        this.core?.log.warn(rateLimited ? '梦整理失败(已限频)' : '梦整理失败(不可重试)', { err: String(first) });
        this.dreamUnfinished = true;
        return;
      }
      this.core?.log.warn(
        `梦整理失败,${Math.round(DREAM_RETRY_MS / 1000)} 秒后重试一次`,
        { err: String(first) },
      );
      await new Promise<void>((resolve) => { setTimeout(resolve, DREAM_RETRY_MS); });
      if (generation !== this.dreamGeneration) return;
      try {
        await this.runDream(snapshot, generation);
        this.dreamUnfinished = false;
      } catch (second) {
        this.core?.log.warn('梦整理重试仍失败,这一段没有被整理', { err: String(second) });
        this.dreamUnfinished = true;
      }
    }
  }

  private async runDream(snapshot: ContextRecord[], generation: number): Promise<void> {
    const { maxTranscriptChars } = this.dreamPolicy();
    const recentFirst = maxTranscriptChars < DREAM_TRANSCRIPT_MAX_CHARS;
    const currentSource = this.dreamSource(snapshot);
    const snapText = renderDreamTranscript(snapshot, maxTranscriptChars, recentFirst);
    const pending = this.takeCooldownDream();
    if (!snapText.trim() && !pending) return;
    if (!pending) {
      await this.runDreamTranscript(currentSource, snapText, generation);
      return;
    }
    const mergedSource = mergeDreamSources(pending.source, currentSource);
    const prefixBudget = Math.max(0, maxTranscriptChars - snapText.length - 64);
    const prior = this.renderCooldownArchives(pending.archives, prefixBudget);
    const combined = prior && snapText.trim()
      ? `${prior}\n\n[本次最新交接]\n${snapText}`
      : (prior || snapText);
    if (!combined.trim()) return;
    await this.runDreamTranscript(mergedSource, combined, generation);
  }

  private async runDreamTranscript(source: DreamSource, transcript: string, generation = this.dreamGeneration): Promise<void> {
    const core = this.core;
    if (!core) return;
    const before = this.readRecent();
    const { maxRounds, maxTranscriptChars, provider: rawProvider } = this.dreamPolicy();
    const recentFirst = maxTranscriptChars < DREAM_TRANSCRIPT_MAX_CHARS;
    const provider = typeof rawProvider === 'string' && rawProvider.trim() ? rawProvider.trim() : undefined;
    const workspaceToolNames = new Set(this.tools().map((t) => t.name));
    const scoped = core.visibleHandoffStates?.();
    const selected = this.dreamTools(source);
    const worldToolNames = selected.filter((t) => !workspaceToolNames.has(t.name)).map((t) => t.name);
    const prefixParts = [`[旧会话快照来源] ${JSON.stringify(source)}`];
    const sizeNotice = this.workspaceSizeNotice();
    if (sizeNotice) prefixParts.push(sizeNotice);
    const reflectionCandidate = this.reflection.latestCandidate();
    if ((!scoped?.size || !worldToolNames.length) && reflectionCandidate && reflectionCandidate.cursor !== this.lastDreamReflectionCursor) {
      this.lastDreamReflectionCursor = reflectionCandidate.cursor;
      const refs = reflectionCandidate.citations.map((ref) => `#${ref.cursor}/${ref.id}`).join('、');
      prefixParts.push(
        `[后台复盘候选] 游标 #${reflectionCandidate.cursor}（证据：${refs}）\n`
        + `待验证改法：${reflectionCandidate.nextTest}\n`
        + `验收条件：${reflectionCandidate.expected}`,
      );
    }
    const header = `${prefixParts.join('\n\n')}\n\n`;
    const body = transcript.length + header.length > maxTranscriptChars && maxTranscriptChars > header.length
      ? `${header}${transcript.slice(-(maxTranscriptChars - header.length))}`
      : `${header}${transcript}`;
    const surfaced = await core.spawnFork({
      id: DREAM,
      tools: selected,
      ...(provider ? { provider } : {}),
      messages: [
        message('system', this.dreamPrompt(maxRounds, recentFirst, worldToolNames)),
        message('user', body),
      ],
      capNote: `(这次后台整理没做完:${maxRounds} 轮用满被收线了,已经落盘的部分有效,剩下的没整理。)`,
      wrapUpHint: '收线:该落盘的现在写完,下一轮直接给结论,不要再调工具。',
    });
    if (generation !== this.dreamGeneration) return;
    if (source.toCursor !== null) this.lastDreamCursor = Math.max(this.lastDreamCursor ?? 0, source.toCursor);
    // 工作区和 fork 已保存原文。诊断只登记来源，不把整理完成时间当新事件交给主会话。
    const recent = this.readRecent();
    const text = surfaced.trim();
    const noteChanged = Boolean(recent && recent !== before);
    const hasForkText = Boolean(text && text !== '(nothing)');
    if (noteChanged || hasForkText) core.log.emit('info', '后台整理已归档', {
      event: 'memory.reference',
      data: { session: DREAM, source, ...(noteChanged ? { path: RECENT_FILE } : {}), hasForkText, historical: true },
    });
  }

  /** 扫描工作区中达到阈值且非归档的文本文件，仅报告可核实的路径与体积，不自动裁剪文件。 */
  private oversizedWorkspaceFiles(): Array<{ path: string; bytes: number }> {
    const out: Array<{ path: string; bytes: number }> = [];
    const stack: Array<{ abs: string; rel: string }> = [{ abs: this.memoryDir, rel: '' }];
    while (stack.length > 0) {
      const current = stack.pop()!;
      let entries;
      try {
        entries = readdirSync(current.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
        const abs = join(current.abs, entry.name);
        if (entry.isDirectory()) {
          if (!DREAM_SCAN_SKIP_DIRS.has(entry.name)) stack.push({ abs, rel });
          continue;
        }
        if (!entry.isFile() || rel === 'CONSTITUTION.md' || !/\.(?:md|txt)$/iu.test(entry.name)) continue;
        try {
          const bytes = statSync(abs).size;
          if (bytes >= DREAM_OVERSIZED_FILE_BYTES) out.push({ path: rel, bytes });
        } catch {
          continue;
        }
      }
    }
    out.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
    return out.slice(0, DREAM_OVERSIZED_LIST_LIMIT);
  }

  private workspaceSizeNotice(): string | null {
    const files = this.oversizedWorkspaceFiles();
    if (files.length === 0) return null;
    const thresholdKb = Math.round(DREAM_OVERSIZED_FILE_BYTES / 1024);
    return [
      `[工作区体积] 以下文件已达到 ${thresholdKb} KB，可在整理时合并过时段落或移入 archive/：`,
      ...files.map((f) => `- ${f.path} (${Math.max(1, Math.round(f.bytes / 1024))} KB)`),
    ].join('\n');
  }

  /** 梦这一轮写的交接笔记;没写成就返回空串(上一场的旧文件不冒充新的) */
  private readRecent(): string {
    try {
      return readTextFile(this.memory.insideWorkspace(RECENT_FILE)).trim();
    } catch {
      return '';
    }
  }

  private dreamPrompt(maxRounds: number, recentFirst: boolean, worldToolNames: readonly string[] = []): string {
    const constitution = readTextFile(join(this.memoryDir, 'CONSTITUTION.md')).trim();
    const hasMcMemory = worldToolNames.includes('mc_memory');
    const otherWorldTools = worldToolNames.filter((name) => name !== 'mc_memory');
    const lines = [
      '你是下面这份人格在一次上下文交接后的后台整理线程。你与新会话里的主意识是同一个“我”;',
      '主意识此刻仍醒着,在新会话里继续直播/对话。',
      '',
      constitution,
      '',
      recentFirst
        ? '接下来是刚交接的最近记录，按时间顺序；完整交接笔记已独立保存。'
        : '接下来是刚交接的旧会话记录(头部优先;主会话另有优先保留近期记录的交接笔记)。',
      worldToolNames.length > 0
        ? `你的工具只有工作区文件工具和已授权的 World 状态整理工具（${worldToolNames.join('、')}，无现场行动或发言权限，不会打扰主会话）。`
        : '你的工具就是你自己的工作区文件工具。',
      `一轮里可以同时发多个互不依赖的调用——要读的档案一次读齐,整理好的文件一次写齐,`,
      `回执会一起回来。轮数有限(最多 ${maxRounds} 轮),一轮只发一个调用会让你做不完;`,
      '每轮先想清楚这一轮要动哪几个文件,然后一次发齐。',
      '第 1 件先写，方便主会话需要时查询。',
      `1. 写 ${RECENT_FILE}，整理这段旧会话。标上快照的原时间和游标，缺失则写未知。`,
      '   300 字以内、连贯的中文散文,只留还没了结的线索——我答应观众的事、在追的',
      '   目标、卡住的问题、跟观众之间还挂着的梗;并写清哪些已经完结、不必再提。',
      '   不要罗列、不要编号、不要照抄我的原句,也不要转抄上一份交接笔记或反复传递旧台词。',
      '   调用入参是拟发内容;观众是否听到、听到多少以实际回执和后续事件为准,保留失败、未播完和修订的区别。',
      '   对任务只记截至快照时已知的状态，保留随后回执待核验的边界。主会话按需查询这份旧短笺。',
      `2. 人物档案与首行保鲜:值得记住的人写/并入 ${VIEWERS_DIR}/<来源>/<键>.md。`,
      '   键=[memory] 行里给出的那个 id(「××(id 12345)还没有档案」/「你记得××的12345:…」),',
      '   记录里没给 id 的人就别立档——猜一个键出来,下次认人会永远查不到。',
      '   首行必须是一句话摘要(我认人靠它,首次出现会自动唤起);其下追加耐久的事实。',
      '   往已有档案里追加新印象、新称呼、重要赠礼、合作分工或用户纠错时,务必同时用 edit_file',
      '   更新首行摘要:首行是我下次认出这个人时唯一会自动浮现的一句,它必须体现此刻的最新关系与关键背景,',
      '   绝不能滞留在几周前的旧梗；只改首行和必要段落,别为改一行整份重写。',
      '   拿不准这个人有没有档案,recall_viewer 按名字查一下,别另立一份。',
      '   只记有真实互动、值得下次认出的人;闲散路人不立档。',
      '   例外:凡特Phant(后台那个人)不走人物档案。他的主档在顶层 PHANT.md(仅长期关系摘要常驻',
      '   我的前缀，控制在 700 字以内。只记长期事实，删除过时条目，严禁写入凭据)。',
      '   场次流水和复盘候选写 phant/ 下的文件。viewers/ 里他的档案只是一行指路,',
      '   别把新事实写回那里。',
      '3. 场次蒸馏与事实订正:这段时间发生了什么(玩了什么、进展、决定、没做完还在跟的事),',
      '   并入我已有的记录文件;先用 grep_files 按关键词找有没有已经写过的那份,没有合适的',
      '   再建一个。',
      '   更重要的是认真做事实核对与错误订正：如果快照里有玩家/观众纠正我的记忆（如装备来源、坐标、',
      '   世界名、人名关系）、或者真实工具回执与旧笔记矛盾（例如旧世界名当成当前世界、已完成的旧目标仍标未完成、',
      '   物品或据点结论被推翻），必须主动读取相关笔记并用 edit_file 订正过时或错误结论，不要让错记忆继续误导主会话。',
      '   若消息开头附带「[工作区体积]」，对列出的大文件优先蒸馏合并过时细节或把旧流水移入 archive/，避免只追加不收缩；',
      '   若附带「[后台复盘候选]」，核对证据后写对应场次笔记，禁止追加到 PHANT.md，保留“待验证”与“已验证”的边界。',
      '   写时间用现实日期时间(记录里的回执带着它),或者锚在现实发生过的事上;',
      '   游戏内的天数对不上账,别拿它给这一段起头。',
      '   叙述部分用完整的句子、第一人称写,像我自己说话那样;坐标、清单、背包这类数据',
      '   照旧用列表。别把叙述压成「砍树。回家。继续。」那种电报体——主意识会照着',
      '   笔记的语气跟观众说话,笔记碎成短语,我的口播就跟着碎。',
      '4. 别在笔记里攒「不要X」清单。我当场回绝过的话题(观众问的、我不想聊的、',
      '   不感兴趣的玩法)属于那一刻的事,过去就过去,不留档;真写进去,主意识读到时会',
      '   照着念一遍,变成一串没头没尾的回绝。只有会要命或会毁掉进度的才写成禁忌,',
      '   而且要连理由一起写成句子:「(-222,22,-66) 那片岩浆别靠近,我在那儿烧死过」',
      '   ——不是「不要岩浆」。发现旧笔记里已经攒了这种清单,顺手删掉。',
      '   这一条是说给你听的,别自己另写一行「注意不要写XX」到笔记里。',
      '   笔记顶部已有的 # 开头那行是 WebUI 留给你的,原样保留,别删也别改。',
      '5. 外部世界的结论,只收记录里的回执能支持的、或者我核对过的;对不上的写成「我以为」。',
      '6. 别改宪法(CONSTITUTION.md)。',
    ];
    if (hasMcMemory) {
      lines.push(
        '7. 游戏长期记忆整理与订正（mc_memory）：',
        '   先用 mc_memory {"action":"search"} 检索与本次交接人物、坐标、装备、方法或纠错相关的记忆条目：',
        '   - 若确认了持久且高价值的新事实（重要建筑/坐标、强力装备来源、验证有效的方法、重要玩家关系或教训），整理成简洁准确的条目用 remember 或 revise 写入，并核对 dimension 字段与当前实际世界一致（如 minecraft:world_new）；',
        '   - 修订（revise）或归档（archive）前务必先通过 search 或 get 拿到该条目的最新 revision（写作 expectedRevision:<数字>）：',
        '     * revise 必须传完整字段：action:"revise", id, expectedRevision, kind, source, summary（含 coords/dimension 时一并补齐），不得省略 kind/source 否则会报 INCOMPLETE_MEMORY_REVISION；',
        '     * archive 清理无长期价值的过程流水（例如“挖隧道若干格无发现”“正在赶路回家”）时必须带 expectedRevision 与 reason：{"action":"archive","id":"...","expectedRevision":1,"reason":"过程流水无长期价值"}；',
        '   - 写入玩家关系（kind:"relationship"）时，tags 务必包含规范账号标签 player:<小写游戏账号>（例如 ["player:alex","朋友"]），便于该玩家下次出现时自动召回；',
        '   - 严格依据本快照里的真实回执与对话订正，绝不凭空编造未核实的游戏事实。',
      );
    }
    if (otherWorldTools.length > 0) {
      lines.push(
        `8. 其他已授权 World 状态整理（${otherWorldTools.join('、')}）：`,
        '   仅依据快照中的真实回执核对并清理明显过时、已完结或被推翻的状态记录，不要替主会话新增未确认的现场行动。',
      );
      if (otherWorldTools.includes('mc_social')) {
        lines.push(
          '   - 对 mc_social：从本次快照的对话和回执核对当前服务器的玩家账号，用 get 查询已有记录。只有发现经证实的新信息时才用 set 更新该账号，新增称呼用 addAliases。遇到账号或别名冲突留给主会话核实。',
        );
      }
    }
    lines.push(
      '把仍需接续的承诺写入短笺，注明原记录时间和待核验的回执。全部落盘后返回 (nothing)。',
      '不要把自己写成“她”、另一个人或给主意识做旁白。',
    );
    return lines.join('\n');
  }
}
