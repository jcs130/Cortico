import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import type { EventEnvelope, WorldHandoffState } from '../../src/core/types.ts';
import { estimateTokens, nullLogger } from '../../src/core/util.ts';
import { makeFakeHarnessApi } from '../core/helpers.ts';
import { CortiV, DEFAULT_DREAM_POLICY } from '../../bots/cortiv/persona/persona.ts';
import { SharedThreads, THREAD_KEY } from '../../bots/cortiv/persona/shared-threads.ts';
import { IdentityContacts } from '../../bots/cortiv/persona/identity-contacts.ts';
import { renderHandoffDelivery } from '../../bots/cormini/persona/handoffNote.ts';

const start=Date.parse('2026-12-01T12:00:00.000+08:00');
const uid='10000000-0000-4000-8000-000000000001', uid2='10000000-0000-4000-8000-000000000002';
const voice='20000000-0000-4000-8000-000000000001';
const scope='mc:fixture', world='minecraft:custom';
const key=(id=scope,w=world)=>createHash('sha256').update(JSON.stringify([id,w])).digest('hex');
const visible=(scope:string|null=key())=>new Map<string,WorldHandoffState>([['mc-task-agent',
  {scope,goal:'桥板第2步待验',blockers:['缺木板'],receipts:['已接受取料'],pending:['正在路上']}]]);
function event(at=start,body='我去问问摊主',id=uid): EventEnvelope {
  return {source:'mc-task-agent', type:'mc-task-agent.chat', senderKey:'companion:'+id, ts:new Date(at).toISOString(),
    origin:'external',contextDelivery:'deliver',text:'Test scene',cursor:1,
    meta:{scope, world, contextScope:key(),deliveryWorldKey:world, channel:'public', chatChannel:'nearby',
      senderKind:'companion',senderDisplayName:'阿蓝',senderUuid:id,identityEvidence:'server-companion',
      chatBody:body,communicationKind:'incoming',replyEligibility:'eligible',nativeType:'mymc.chat'}};
}
function asr(at:number,body:string):EventEnvelope {
  const e=event(at,body);
  return {...e,senderKey:'voice:companion:'+voice,meta:{...e.meta,speakerId:e.senderKey,source:'simple-voice-chat/asr',
    transcript:true,senderUuid:voice,channel:'nearby-voice',chatChannel:undefined}};
}
let dir:string, book:SharedThreads, links:IdentityContacts;
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'scoped-contact-'));
  links=new IdentityContacts(dir);
  book=new SharedThreads(links);
});
afterEach(()=>{vi.useRealTimers();rmSync(dir,{recursive:true,force:true});});
const next={quote:'问问摊主',phase:'agreed',by:'them',next:'等人回来再问摊位'};
it('separates quoted conversation from delivery and preserves the same goal with no action replay',()=>{
  expect(book.observe(event(),start).changed).toBe(true);
  const continuity=book.handoff(visible(),start+5000);
  const out=renderHandoffDelivery([], {continuity,liveState:visible(),now:new Date(start+5000),speechTools:new Set()});
  expect(out.cardText).toContain('阿蓝');
  expect(out.cardText).toContain('问问摊主');
  expect(out.cardText).toContain('第2步待验');
  expect(out.cardText).toContain('缺木板');
  expect(out.cardText).not.toContain('记作已约好');
  expect(out.cardText).toContain('提议≠约好≠做完');
  expect(out.cardText).toContain('不提记录');
  const quiet=renderHandoffDelivery([], {continuity:[],liveState:visible(),now:new Date(start+5000),speechTools:new Set()});
  expect(quiet.cardText).not.toContain('旧对话');
  expect(out.cardText).not.toContain(uid);
  expect(estimateTokens(out.cardText)).toBeLessThan(400);
  expect(book.handoff(visible(null),start+6000)).toEqual([]);
  expect(book.handoff(visible(key('mc:other')),start+6000)).toEqual([]);
  expect(book.handoff(visible(key(scope,'minecraft:overworld')),start+6000)).toEqual([]);
  expect(book.handoff(visible(),start+16*60_000)).toEqual([]);
});
it('never treats a notice, whisper, bystander, unbound projection or late delivery as public evidence',()=>{
  const e=event();
  for(const patch of [{channel:'private'},{chatChannel:'private'},{channel:'system'},{address:'other'},{participants:[]},
    {replyEligibility:'ambiguous'},{replyEligibility:'bystander'},{outgoing:true},{replayed:true},{senderUuid:uid2},
    {senderKind:'npc'},{identityEvidence:undefined},{deliveryWorldKey:'minecraft:old'},{contextScope:key('mc:another')},
    {communicationKind:'text-sent'},{nativeType:'mymc.chat.reply'},{observedAt:start-31_000}]) {
    expect(book.observe({...e,meta:{...e.meta,...patch}},start).changed).toBe(false);
  }
  expect(book.observe({...e,contextDelivery:'archive-only'},start).changed).toBe(false);
  const v=asr(start,'只听到这句');
  expect(book.observe({...v,meta:{...v.meta,speakerId:v.senderKey}},start).changed).toBe(false);
  expect(book.handoff(visible(),start)).toEqual([]);
});
it('uses the bound voice UUID, merges an exact echo only once and rejects ambiguous or stale references',()=>{
  book.observe(event(),start);
  expect(book.observe(asr(start+800,'我去问问摊主'),start+900).changed).toBe(false);
  expect(book.update(next,visible(key('mc:other')),start+1000).failed).toBe(true);
  expect(book.update(next,visible(),start+1000).failed).toBeUndefined();
  book.observe(asr(start+2000,'我改主意了'),start+2000);
  expect(book.update(next,visible(),start+2500).failed).toBe(true);
  const rows=book.handoff(visible(),start+2500);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain('我改主意了');
  expect(rows[0]).not.toContain('记作已约好');
  expect(rows[0]).not.toContain('等人回来再问摊位');
  expect(book.update({quote:'改主意',phase:'declined'},visible(),start+2500).failed).toBeUndefined();
  expect(book.handoff(visible(),start+3000)).toEqual([]);
  book.observe(event(start+4000),start+4000);
  book.observe(event(start+5000,'我也去问问摊主',uid2),start+5000);
  expect(book.handoff(visible(),start+5000)).toHaveLength(2);
  expect(book.handoff(visible(),start+5000).every(line=>line.includes('同名'))).toBe(true);
  expect(book.update(next,visible(),start+5000).failed).toBe(true);
});
it('remembers a deferred public plan across a restart, but never posts a reminder on a timer or to a stranger',()=>{
  book.observe(event(),start);
  book.update({...next,phase:'later'},visible(),start);
  expect(book.handoff(visible(),start+30000)).toEqual([]);
  const t=start+86400000*2;
  const resumed=new SharedThreads(links);
  resumed.restore(book.snapshot(start),t);
  expect(resumed.handoff(visible(),t)).toEqual([]);
  expect(resumed.observe(event(t,'又见面啦',uid2),t).previous).toBeUndefined();
  expect(resumed.observe(event(t,'我现在得先走',uid),t).previous).toBeUndefined();
  expect(resumed.handoff(visible(),t).join()).not.toContain('摊主');
  expect(resumed.snapshot(t+31*86400000)).toHaveLength(0);
});
it('recalls an open topic on return only once, leaves room for corrections and copies no hidden content',()=>{
  book.observe(event(),start);
  book.update(next,visible(),start);
  const t=start+86400000*3;
  const fresh=new SharedThreads(links);
  fresh.restore([...book.snapshot(start),null,{}],t);
  const e=event(t,'我回来了');
  const got=fresh.observe(e,t);
  expect(got.previous).toContain('等人回来再问摊位');
  expect(fresh.observe(e,t+5).previous).toBeUndefined();
  expect(fresh.update({quote:'回来了',phase:'forget'},visible(),t+10).failed).toBeUndefined();
  expect(fresh.snapshot(t+100)).toEqual([]);
});
it('resolves only pinned accounts in the active realm, with immediate revocation on both surfaces',()=>{
  mkdirSync(join(dir,'social'));
  const path=join(dir,'social','identity-links.json');
  const realm='server-test', account='Example';
  writeFileSync(path,JSON.stringify({schemaVersion:1,links:[{name:'Example',confirmedAt:new Date(start).toISOString(),
    accounts:[{source:'minecraft',id:uid,realm},{source:'minecraft',id:account,realm},{source:'bilibili',id:'10023'}],
    evidence:{kind:'operator-confirmation',reference:'test'}}]}));
  const p=event();
  p.senderKey=account;p.meta={...p.meta,senderKind:'player',contactIdentityVerified:true,contactAccount:account,contactRealm:realm};
  expect(links.forEvent(p,start)).toContain(account);
  expect(book.observe({...p,meta:{...p.meta,senderUuid:uid2}},start).changed).toBe(false);
  expect(book.observe({...p,meta:{...p.meta,contactRealm:'other'}},start).changed).toBe(false);
  expect(book.observe(p,start).changed).toBe(true);
  const live: EventEnvelope={...p,source:'bilibili',type:'bilibili.danmaku',text:'[弹幕|Example] 再画一张吧',senderKey:'10023',
    meta:{uid:10023,uname:account}};
  expect(book.observe(live,start).changed).toBe(true);
  expect(book.handoff(visible(),start)).toHaveLength(2);
  unlinkSync(path);
  expect(book.handoff(visible(),start)).toEqual([]);
  expect(links.forEvent(p,start)).toBe('');
});
it('runs through actual delivery, handoff, reboot and explicit session clearing without replaying speech as instructions',async()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(start);
  const state:Record<string,unknown>={}, messages:string[]=[];
  const api=makeFakeHarnessApi({personaState:()=>state,visibleHandoffStates:()=>visible(),
    injectExternal:(text,kind)=>{if(kind==='handoff-note')messages.push(text);}});
  class TestPersona extends CortiV { surface(){return this.tools();} }
  const p=new TestPersona({memoryDir:dir,dreamPolicy:()=>({...DEFAULT_DREAM_POLICY,enabled:false})});
  p.attach(api);
  p.onDelivery({events:[event()]});
  const tool=p.surface().find(t=>t.name==='shared_plan')!;
  expect(await tool.handler(next,{role:'dream',log:nullLogger()})).toMatchObject({failed:true});
  expect(await tool.handler(next,{role:'main',log:nullLogger()})).not.toHaveProperty('failed');
  expect(state[THREAD_KEY]).toBeDefined();
  vi.setSystemTime(start+11000);
  const result=await p.onHandoff([],{hardTokens:60000});
  expect(result.tail).toEqual([]);
  expect(messages.join()).toContain('问问摊主');
  expect(messages.join()).toContain('等人回来再问摊位');
  expect(messages.join()).not.toContain(uid);
  const q=new TestPersona({memoryDir:dir,dreamPolicy:()=>({...DEFAULT_DREAM_POLICY,enabled:false})});
  q.attach(api);q.onOpening({reason:'restarted'});
  messages.length=0;
  await q.onHandoff([],{hardTokens:60000});
  expect(messages.join()).toContain('问问摊主');
  q.onOpening({reason:'cleared'});
  expect(state).not.toHaveProperty(THREAD_KEY);
});

it('forgets an older quote within this world without authorizing a stale acceptance',()=>{
  book.observe(event(),start);
  book.update(next,visible(),start);
  const later=start+2*86400000;
  expect(book.update(next,visible(),later).failed).toBe(true);
  expect(book.update({...next,phase:'forget'},visible(null),later).failed).toBe(true);
  expect(book.update({...next,phase:'forget'},visible(),later).failed).toBeUndefined();
  expect(book.snapshot(later)).toEqual([]);
});
it('keeps a dormant plan available on demand but never extends it with unrelated speech',()=>{
  book.observe(event(),start);
  book.update(next,visible(),start);
  const later=start+27*86400000;
  book.observe(event(later,'这个计划要改'),later);
  book.observe(event(later+50,'换个话题吧'),later+50);
  const review={quote:'换个话题',phase:'review'};
  expect(book.handoff(visible(),later+80).join()).not.toContain('摊位');
  expect(book.update(review,visible(null),later+80).failed).toBe(true);
  const saved=book.snapshot(later+80);
  expect(book.update(review,visible(),later+80).text).toContain('等人回来再问摊位');
  expect(book.snapshot(later+80)).toEqual(saved);
  expect(book.update(review,visible(),later+86400001).failed).toBe(true);
  expect(book.prune(later+86400001+50)).toBe(false);
  expect(book.snapshot(later+2*86400000)).toHaveLength(1);
  expect(book.prune(start+30*86400000+1)).toBe(true);
  expect(book.snapshot(start+30*86400000+2)).toEqual([]);
});

it('preserves the original basis across a delayed paired voice and text delivery, in either order',()=>{
  const original=event(start,'好啊，明天再去问问摊主。');
  const spoken=asr(start+9800,'好啊 明天再去\n问问摊主');
  for (const voiceFirst of [false,true]) {
    const b=new SharedThreads(links);
    const a=voiceFirst?asr(start,'好啊 明天再去\n问问摊主'):original;
    const z=voiceFirst?event(start+9800,'好啊，明天再去问问摊主。'):spoken;
    b.observe(a,start);
    b.update(next,visible(),start+1000);
    const before=b.snapshot(start+1000);
    expect(b.observe(z,start+9900).changed).toBe(false);
    expect(b.snapshot(start+9900)).toEqual(before);
    const card=b.handoff(visible(),start+9900)[0]!;
    expect(card.match(/对方说/g)).toHaveLength(1);
    expect(card).toContain('记作已约好');
    expect(b.observe(asr(start+11000,'不去问问摊主了'),start+11000).changed).toBe(true);
    expect(b.handoff(visible(),start+12000)[0]).not.toContain('记作已约好');
  }
});

it('does not merge corrections, different speakers, or repeated speech outside the mirror window',()=>{
  for (const [first,second] of [
    [event(start,'给 1,2 个'),asr(start+9900,'给 12 个')],
    [event(start,'明天去？'),asr(start+9800,'明天去')],
    [event(start,'明天去。'),asr(start+9800,'明天不去')],
    [event(start,'明天去。'),event(start+9800,'明 天去')],
    [event(start,'明天去。',uid2),asr(start+9800,'明 天去')],
    [event(start,'明天去。'),asr(start+15001,'明 天去')],
    [event(start,'好'.repeat(139)+'去'),asr(start+9800,'好'.repeat(139)+'不去')],
  ] as const) {
    const b=new SharedThreads(links);
    b.observe(first,start);
    expect(b.observe(second,start+16000).changed).toBe(true);
  }
});
