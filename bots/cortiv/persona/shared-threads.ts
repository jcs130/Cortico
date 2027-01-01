/**
 * Small, deployment-private index of shared conversations. An utterance is
 * external evidence of what was said. Only the foreground persona can mark
 * an interpretation of it. Neither can start a task or verify completion.
 */
import { createHash } from 'node:crypto';
import type { EventEnvelope, ToolDef, WorldHandoffState } from 'cortico/core/types.ts';
import type { IdentityContacts } from './identity-contacts.ts';

export const THREAD_KEY = 'cortiv.sharedThreads.v1';
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const RECENT = 15 * MINUTE;
const RETURN_GAP = 6 * 60 * MINUTE;
const TOPIC_LIMIT = 7 * DAY;
const PHASES = ['proposed', 'agreed', 'blocked', 'later'] as const;
const END = ['declined', 'closed', 'forget'] as const;
const phaseNames = { proposed: '提议待确认', agreed: '记作已约好，履行待核', blocked: '受阻待核', later: '暂缓' };
const digest = (...fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const clean = (value: unknown) => typeof value === 'string'
  ? value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim() : '';
const isId = (v: unknown): v is string => typeof v === 'string'
  && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu.test(v)
  && !/^0+$/u.test(v.replaceAll('-', ''));
const idOf = (v: string) => v.toLowerCase().replaceAll('-', '');
const short = (s: string, n: number) => s.length <= n ? s : s.slice(0,n-1).replace(/[\ud800-\udbff]$/u, '')+'…';

type Live = ReadonlyMap<string, WorldHandoffState> | undefined;
interface Quote { at: number; line: string; ref: string }
type Pin = { account: string; uuid: string; realm: string; proof: string } | { uid: string; proof: string };
interface Thread {
  id: string;
  scope: string;
  name: string;
  pin?: Pin;
  last: Quote;
  prior?: Quote;
  /** One public quote awaiting a later encounter. It has no plan status. */
  topic?: Quote;
  plan?: { phase: typeof PHASES[number]; basis: Quote; next: string; by: 'me' | 'them' | 'both' };
}

export const SHARED_PLAN: Omit<ToolDef, 'handler'> = {
  name: 'shared_plan',
  description: '用最近同场公开原话的唯一连续片段定位对方。只记真实约定，提议不算同意。next 写下次合适机会和要做的事。忙就 later，拒绝用 declined。review 仅按原话取回旧意向待核。只记在本地，不发言、不验收。',
  tags: ['write'],
  parameters: {
    type:'object', additionalProperties:false, required:['quote','phase'],
    properties: {
      quote:{ type:'string',minLength:2,maxLength:96 }, phase:{ type:'string',enum:[...PHASES,...END,'review'] },
      by:{ type:'string',enum:['me','them','both'] }, next:{type:'string',maxLength:72},
    },
  },
};

function subject(e: EventEnvelope, now: number, contacts: IdentityContacts): Thread | undefined {
  const m=e.meta;
  if (!m || !e.senderKey || e.origin!=='external' || e.contextDelivery==='archive-only'
    || m.outgoing || m.direction==='outgoing' || m.replayed || Array.isArray(m.participants)
    || m.private || m.whisper || m.address==='other') return;
  const at=typeof m.observedAt==='number' ? m.observedAt : Date.parse(String(m.observedAt ?? e.ts));
  if (!Number.isFinite(at) || at>now+2000 || now-at>30_000) return;
  let scope: string, name: string, line: string, actor: string, pin: Pin | undefined;
  if (e.source==='mc-task-agent' && e.type==='mc-task-agent.chat'
    && (m.nativeType==='minecraft.chat' || m.nativeType==='mymc.chat')) {
    if (m.replyEligibility!=='eligible' || m.communicationKind!=='incoming' ||
      !['public','nearby','nearby-voice'].includes(String(m.channel)) ||
      (m.chatChannel!==undefined && !['public','nearby'].includes(String(m.chatChannel))) ||
      typeof m.contextScope!=='string' || !/^[a-f0-9]{64}$/u.test(m.contextScope)
      || typeof m.scope!=='string' || !m.scope || typeof m.world!=='string' || !m.world
      || m.deliveryWorldKey!==m.world || digest(m.scope,m.world)!==m.contextScope || !isId(m.senderUuid)) return;
    scope=m.contextScope;
    line=clean(m.chatBody);
    if (m.senderKind==='companion' && m.identityEvidence==='server-companion') {
      const voice=m.channel==='nearby-voice';
      const speaker=voice ? m.speakerId : e.senderKey;
      if (typeof speaker!=='string' || !speaker.startsWith('companion:')) return;
      const uuid=speaker.slice('companion:'.length);
      if (!isId(uuid) || (voice
        ? e.senderKey!=='voice:companion:'+m.senderUuid || m.source!=='simple-voice-chat/asr' || m.transcript!==true
        : idOf(uuid)!==idOf(m.senderUuid))) return;
      actor='companion:'+idOf(uuid);
      name=clean(m.senderDisplayName);
    } else {
      if (m.contactIdentityVerified!==true || typeof m.contactAccount!=='string' ||
        typeof m.contactRealm!=='string' || (e.senderKey!==m.contactAccount && idOf(e.senderKey)!==idOf(m.senderUuid))) return;
      const player={account:m.contactAccount, realm:m.contactRealm, uuid:m.senderUuid};
      const contact=contacts.resolveVerifiedMinecraftContact(player);
      if (!contact) return;
      actor='player:'+idOf(m.senderUuid);
      name=clean(m.contactAccount);
      pin={...player,proof:digest(contact)};
    }
  } else if (e.source==='bilibili' && e.type==='bilibili.danmaku' && /^[1-9]\d{0,19}$/u.test(e.senderKey)
    && String(m.uid)===e.senderKey && typeof m.uname==='string') {
    const contact=contacts.forEvent(e,now);
    if (!contact) return;
    const header='[弹幕|'+m.uname+(Number(m.guardLevel)>0?'·舰长':'')+'] ';
    if (!e.text.startsWith(header)) return;
    scope='bilibili';
    actor=e.senderKey;
    pin={uid:e.senderKey,proof:digest(contact)};
    line=clean(e.text.slice(header.length));
    name=clean(m.uname);
  } else return;
  if (!name || name.length>64 || !line || line.length>500) return;
  const id=digest(scope,actor);
  const ref=digest(id,at,e.cursor,m.bodyRun,m.bodyCursor,m.utteranceId,line).slice(0,16);
  return {id,scope,name,last:{at,ref,line:short(line,128)},...(pin?{pin}:{})};
}

// Nearby voice can follow the corresponding public text by several seconds.
// Compare only pauses within CJK speech. Keep numbers, signs, question marks,
// word boundaries and both original source events intact.
function speechKey(line: string) {
  return line.replace(/(?<=\p{Script=Han})[，,、。\s]+(?=\p{Script=Han})/gu,'')
    .replace(/(?<=\p{Script=Han})。$/u,'');
}

function closesTopic(line:string) {
  return /不约|取消|不见|不来了|不一起|别去|别等|不方便|来不了|去不了|暂缓|下次再说|改天再说|改主意|改计划|算了|没空|不想|不必|不用|不能|不去|别再|别提醒|不要|忘掉|别记|已经.{0,12}(?:好|完|过)了|结束了|做完了|完成了/u.test(line);
}

// The clock constrains retention only. A relative date in a game or a
// conversation is never resolved into a deadline or a scheduled action.
function futureTopic(line:string) {
  if (line.length>96 || closesTopic(line) ||
      /[“”「」"《》…]|他说|她说|转告|听说|你说过|他们|她们|私聊|保密|密码|口令|密钥|验证码|token|secret|https?:|\/\w|[0-9]{6}/iu.test(line)) return false;
  return /明天|明晚|明早|后天|下次|下回|周末|下周|周[一二三四五六日天]|星期[一二三四五六日天]|改天|过几天/u.test(line)
    && /(?:我们|咱们).{0,8}(?:去|来|再|约)|一起|碰头|会合|见面|找我|等你|你给我|我给你|我带你|再去.{1,24}吧|^好[，,啊呀].{0,16}再去/u.test(line);
}

function validQuote(q: Quote) {
  return q && Number.isFinite(q.at) && typeof q.line==='string' && q.line.length>0
    && q.line.length<=128 && /^[0-9a-f]{16}$/u.test(q.ref);
}
function validThread(t: Thread) {
  return t && typeof t.id==='string' && /^[0-9a-f]{64}$/u.test(t.id)
    && typeof t.scope==='string' && (t.scope==='bilibili' ? !!t.pin : /^[0-9a-f]{64}$/u.test(t.scope))
    && typeof t.name==='string' && t.name.length<=64 && (!t.pin || typeof t.pin==='object')
    && validQuote(t.last) && (!t.prior || validQuote(t.prior))
    && (!t.topic || (!t.plan && validQuote(t.topic) && t.topic.at<=t.last.at && futureTopic(t.topic.line)))
    && (!t.plan || (PHASES.includes(t.plan.phase) && validQuote(t.plan.basis)
      && ['me','them','both'].includes(t.plan.by) && typeof t.plan.next==='string' && t.plan.next.length<=72));
}

function compact(t: Thread, now: number, earlier=false, homonym=false): string {
  const ago=(q:Quote)=>now-q.at<MINUTE?'刚刚':now-q.at<60*MINUTE?Math.floor((now-q.at)/MINUTE)+'分钟前'
    :now-q.at<DAY?Math.floor((now-q.at)/(60*MINUTE))+'小时前':Math.floor((now-q.at)/DAY)+'天前';
  const p=t.plan;
  const who=t.scope==='bilibili'?'弹幕':'同场';
  const lines=[who+' '+short(t.name,26)+(homonym?'（同名，勿合并）':'')];
  if (p && (earlier || p.basis.ref===t.last.ref)) {
    const owner={me:'我',them:'对方',both:'一起'}[p.by];
    const stale=p.basis.ref!==t.last.ref || earlier;
    lines.push((stale?'旧约待核，以新话为准':phaseNames[p.phase])+'（'+owner+'）'+short(p.next,58));
  }
  // A later utterance may withdraw the proposal. A stale plan must not
  // turn back into an agreement after another handoff.
  if (p && !earlier && p.basis.ref!==t.last.ref) lines.push('旧意向用 shared_plan review 复核，以新话为准');
  if (!p && t.prior && t.last.at-t.prior.at<=3*MINUTE) {
    lines.push(ago(t.prior)+'对方说'+JSON.stringify(short(t.prior.line,45)));
  }
  lines.push(ago(t.last)+'对方说'+JSON.stringify(short(t.last.line,90)));
  return lines.join(' · ');
}

/** TTL is elapsed real time, never Minecraft time or handoff count.
 * Retain up to 24 people and no more than one active conversation each. */
export class SharedThreads {
  private rows = new Map<string,Thread>();
  // Delivery provenance lasts only for the live pair, never across a reload.
  private channels = new WeakMap<Quote,'text'|'voice'>();
  constructor(private readonly contacts: IdentityContacts) {}

  restore(value: unknown, now: number): void {
    this.rows.clear();
    if (!Array.isArray(value)) return;
    for (const row of value.slice(-24)) {
      if (validThread(row) && this.valid(row,now)) this.rows.set(row.id,structuredClone(row));
    }
  }

  private valid(t: Thread, now: number): boolean {
    if (!Number.isFinite(now) || now<t.last.at-2000 || (now-t.last.at>(t.plan?30*DAY:DAY)
      && (!t.topic || now-t.topic.at>TOPIC_LIMIT))) return false;
    const pin=t.pin;
    if (!pin) return t.scope!=='bilibili';
    if ('uid' in pin) {
      if (typeof pin.uid!=='string' || t.scope!=='bilibili' || t.id!==digest(t.scope,pin.uid)) return false;
      const contact=this.contacts.lookup(pin.uid,'bilibili',true);
      return !!contact && digest(contact)===pin.proof;
    }
    if (t.scope==='bilibili' || !isId(pin.uuid) || t.id!==digest(t.scope,'player:'+idOf(pin.uuid))
      || typeof pin.realm!=='string' || typeof pin.account!=='string') return false;
    const contact=this.contacts.resolveVerifiedMinecraftContact(pin);
    return !!contact && digest(contact)===pin.proof;
  }

  /** Prune the private state bag on a boundary even when no one speaks. */
  prune(now:number): boolean {
    let dirty=false;
    for (const t of this.rows.values()) {
      if (!this.valid(t,now)) { this.rows.delete(t.id); dirty=true; continue; }
      if (t.topic && now-t.topic.at>TOPIC_LIMIT) { delete t.topic; dirty=true; }
      if (t.topic && now-t.last.at>DAY && t.last.ref!==t.topic.ref) {
        t.last=t.topic;
        dirty=true;
      }
      if (t.prior && now-t.prior.at>RECENT) { delete t.prior; dirty=true; }
      if (t.plan && now-t.plan.basis.at>30*DAY) {
        delete t.plan;
        if (now-t.last.at>DAY) this.rows.delete(t.id);
        dirty=true;
      }
    }
    return dirty;
  }

  snapshot(now:number): Thread[] {
    this.prune(now);
    return structuredClone([...this.rows.values()]);
  }

  private inScope(t:Thread, live: Live) {
    return t.scope==='bilibili' || live?.get('mc-task-agent')?.scope===t.scope;
  }

  observe(e:EventEnvelope, now:number): {changed:boolean; previous?:string; scope?:string} {
    const next=subject(e,now,this.contacts);
    if (!next) return {changed:false};
    const old=this.rows.get(next.id);
    const channel=!next.pin ? (e.meta?.channel==='nearby-voice'?'voice':'text') : undefined;
    let previous: string | undefined;
    const closed=closesTopic(next.last.line);
    const future=futureTopic(next.last.line);
    if (old && this.valid(old,now)) {
      if (old.last.at>next.last.at || old.last.ref===next.last.ref) return {changed:false};
      const gap=next.last.at-old.last.at;
      if (old.last.line===next.last.line && gap<8000) return {changed:false};
      const previousChannel=this.channels.get(old.last);
      if (channel && previousChannel && channel!==previousChannel && gap<=15_000 &&
          !old.last.line.endsWith('…') && !next.last.line.endsWith('…') &&
          speechKey(old.last.line)===speechKey(next.last.line)) return {changed:false};
      const topic=old.topic && now-old.topic.at<=TOPIC_LIMIT && !closed && !future ? old.topic : undefined;
      if (topic && gap>=RETURN_GAP) {
        previous=short(next.name,26)+' 于 '+new Date(topic.at).toLocaleString('zh-CN',{hour12:false})+
          ' 曾说'+JSON.stringify(topic.line)+'。双方意愿未确认，旧话不代表今天的约定。';
      } else {
        if (topic) next.topic=topic;
        if (gap>=RECENT && old.last.ref!==old.topic?.ref
          && (old.plan || now-old.last.at<=DAY) && old.plan?.phase!=='later' && !closed && !future) {
          previous=compact(old.plan && old.plan.basis.ref!==old.last.ref ? {...old,plan:undefined} : old,now,true);
        }
      }
      if (gap<RECENT && !closed) next.prior=old.last;
      if (old.plan && now-old.plan.basis.at<=30*DAY && (old.plan.phase!=='proposed' || old.plan.basis.ref===old.last.ref)) next.plan=old.plan;
    }
    if (future && !next.plan) next.topic=next.last;
    this.rows.delete(next.id);
    if (this.rows.size>=24) {
      const drop=[...this.rows.values()].find(t=>!t.plan && !t.topic)
        ?? [...this.rows.values()].find(t=>!t.plan);
      if (!drop) return {changed:false};
      this.rows.delete(drop.id);
    }
    if (channel) this.channels.set(next.last,channel);
    this.rows.set(next.id,next);
    return {changed:true,previous,scope:next.scope};
  }

  handoff(live:Live,now:number): string[] {
    const active=this.snapshot(now).reverse().filter(t=>this.inScope(t,live) && now-t.last.at<RECENT
      && t.plan?.phase!=='later');
    return active.slice(0,2).map(t=>compact(t,now,false,active.some(other=>other!==t
      && other.scope===t.scope && short(other.name,26)===short(t.name,26))));
  }

  /** Bind to one fresh, original utterance. Stale model guesses, archive
   * snippets and display names are never authorizations. */
  update(args:Record<string,unknown>,live:Live,now:number) {
    const quote=clean(args.quote), next=clean(args.next);
    const phase=args.phase, by=args.by;
    this.prune(now);
    const matches=[...this.rows.values()].filter(t=>this.inScope(t,live) &&
      (phase==='forget' || now-t.last.at<RECENT) && t.last.line.includes(quote));
    if (quote.length<2 || quote.length>96 || matches.length!==1) {
      return {failed:true as const,text:'找不到唯一的同场最新原话。不要猜身份或重试旧话。'};
    }
    const t=matches[0];
    if (phase==='review') {
      const p=t.plan;
      if (!p) return {text:'这个人当前没有可回看的约定。'};
      const who={me:'我',them:'对方',both:'一起'}[p.by];
      return {text:'历史记录，不能证明当前同意或完成。'+new Date(p.basis.at).toISOString()+
        ' 对方当时说'+JSON.stringify(p.basis.line)+'；当时理解（'+phaseNames[p.phase]+'，'+who+'）'+
        JSON.stringify(p.next)+'。以最新意愿为准，不自动重启任务。'};
    }
    if (END.some(s=>s===phase)) {
      this.rows.delete(t.id);
      return {text:'已停止延续此条，不再带出。未认定任何任务完成。'};
    }
    const step=PHASES.find(s=>s===phase);
    if (!step || !next || next.length>72 || (by!=='me' && by!=='them' && by!=='both')) {
      return {failed:true as const,text:'登记提议或约定需要 by 和 next（下一次机会与要做的事，72 字以内）。'};
    }
    delete t.topic;
    t.plan={phase:step,basis:t.last,next,by};
    return {text:'记下了。只在合适的交接或再遇时回想，是否做完仍以真实结果为准。'};
  }
}
