import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EventEnvelope } from '../../src/core/types.ts';
import { nullLogger } from '../../src/core/util.ts';
import { CortiV } from '../../bots/cortiv/persona/persona.ts';
import { IdentityContacts } from '../../bots/cortiv/persona/identity-contacts.ts';
import { makeFakeHarnessApi } from '../core/helpers.ts';

const realm = 'weak:fixture.example:25565|';
const uuid = '11111111-2222-3333-4444-555555555555';
const otherUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const oldLink = {
  name: '小虹',
  aliases: ['Rainbow'],
  accounts: [{ source: 'mymc', id: 'FixturePlayer', realm }, { source: 'bilibili', id: '123456' }],
  confirmedAt: '2026-11-24T00:00:00.000Z',
  evidence: { kind: 'operator-confirmation', reference: 'fixture operator request' },
};

function gameEvent(now: number, overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    cursor: 31,
    source: 'minecraft',
    type: 'minecraft.chat',
    origin: 'external',
    ts: new Date(now).toISOString(),
    text: 'Synthetic present conversation',
    senderKey: uuid,
    meta: {
      observedAt: now,
      contactIdentityVerified: true,
      contactRealm: realm,
      contactAccount: 'FixturePlayer',
      senderUuid: uuid,
    },
    ...overrides,
  };
}

describe('scoped identity contacts', () => {
  let dir: string;
  let registry: string;
  let contacts: IdentityContacts;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cortiv-identity-'));
    mkdirSync(join(dir, 'social'));
    registry = join(dir, 'social', 'identity-links.json');
    writeFileSync(registry, JSON.stringify({ schemaVersion: 1, links: [oldLink] }));
    contacts = new IdentityContacts(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('uses names from an operator-confirmed legacy account only after trusted UUID and exact realm checks', () => {
    const now = Date.now();
    const event = gameEvent(now);
    expect(contacts.forEvent(event, now)).toContain('常用称呼「小虹」');
    expect(contacts.forEvent(event, now)).not.toContain('FixturePlayer');
    expect(contacts.forEvent({ ...event, meta: { ...event.meta, contactRealm: 'weak:other.example:25565|' } }, now)).toBe('');
    expect(contacts.forEvent({ ...event, meta: { ...event.meta, contactIdentityVerified: false } }, now)).toBe('');
    expect(contacts.forEvent({ ...event, senderKey: otherUuid }, now)).toBe('');
    expect(contacts.forEvent({ ...event, senderKey: 'FixturePlayer' }, now)).toContain('小虹');
    expect(contacts.forEvent({ ...event, meta: { ...event.meta, observedAt: now - 60_000 } }, now)).toBe('');
    expect(contacts.forEvent({ ...event, meta: { ...event.meta, direction: 'outgoing' } }, now)).toBe('');
    expect(contacts.forEvent({ ...event, contextDelivery: 'archive-only' }, now)).toBe('');
    expect(contacts.forEvent({ ...event, meta: { ...event.meta, replayed: true } }, now)).toBe('');
  });

  it('binds verified adapter chat and handoffs to the speaker and rejects mismatched UUID, realm or channel', () => {
    writeFileSync(registry, JSON.stringify({ schemaVersion: 1, links: [{ ...oldLink,
      accounts: [...oldLink.accounts, { source:'minecraft', id:uuid, realm }] }] }));
    const now = Date.now();
    for (const suffix of ['chat','chat.intent']) {
      const event = gameEvent(now, { source:'mc-task-agent', type:'mc-task-agent.'+suffix, senderKey:'FixturePlayer',
        meta:{...gameEvent(now).meta, nativeType:'minecraft.'+suffix} });
      expect(contacts.forEvent(event, now)).toContain('FixturePlayer');
      expect(contacts.forEvent(event, now)).toContain('小虹');
      for (const patch of [{senderUuid:otherUuid},{contactRealm:'other'},{nativeType:'minecraft.chat.reply'},
        {contactIdentityVerified:false},{participants:[]},{replayed:true},{direction:'outgoing'}]) {
        expect(contacts.forEvent({...event,meta:{...event.meta,...patch}},now)).toBe('');
      }
      expect(contacts.forEvent({...event,type:'mc-task-agent.chat.reply'},now)).toBe('');
    }
  });

  it('does not enroll the adapter as a person when it emits snapshots or fast reply receipts', () => {
    const folder = join(dir,'viewers','mc-task-agent');
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,'mc-task-agent.md'),'Wrong adapter profile');
    const p = new CortiV({memoryDir:dir}), notes:string[]=[];
    p.attach(makeFakeHarnessApi({injectInternal:value=>notes.push(value)}));
    p.onDelivery({events:['snapshot','chat.reply'].map(type=>gameEvent(Date.now(),{
      source:'mc-task-agent',type:'mc-task-agent.'+type,senderKey:'mc-task-agent'}))});
    expect(notes.join(' ')).not.toContain('Wrong adapter profile');
  });

  it('allows an explicit registered alias lookup and never accepts ambiguous or deleted bindings', () => {
    expect(contacts.lookup('rainbow', 'minecraft')).toContain('[历史通讯录');
    expect(contacts.lookup('FixturePlayer', 'minecraft', true)).toContain('小虹');
    expect(contacts.lookup('rainbow', 'unrelated')).toBe('');
    expect(contacts.lookup('rain', 'minecraft')).toBe('');
    const conflict = { ...oldLink, name: 'Other', aliases: [], accounts: [...oldLink.accounts] };
    writeFileSync(registry, JSON.stringify({ schemaVersion: 2, links: [oldLink, conflict] }));
    expect(contacts.lookup('rainbow')).toBe('');
    rmSync(registry);
    expect(contacts.lookup('rainbow')).toBe('');
  });

  it('uses the original source clock instead of a newly allocated Bilibili projection time', () => {
    const now = Date.now();
    const event = gameEvent(now, { source: 'bilibili', type: 'bilibili.danmaku', senderKey: '123456', meta: {} });
    expect(contacts.forEvent(event, now)).toContain('小虹');
    expect(contacts.forEvent({ ...event, meta: { sourceTimeRange: {
      from: new Date(now - 120_000).toISOString(), to: event.ts,
    } } }, now)).toBe('');
  });

  it('deduplicates historical identity in the current window and keeps exact source file lookup', async () => {
    mkdirSync(join(dir, 'viewers', 'bilibili'), { recursive: true });
    mkdirSync(join(dir, 'viewers', 'other'), { recursive: true });
    writeFileSync(join(dir, 'viewers', 'bilibili', '123456.md'), 'Synthetic Bilibili file.');
    writeFileSync(join(dir, 'viewers', 'other', '123456.md'), 'Unrelated source with identical id.');
    const p = new CortiV({ memoryDir: dir });
    const notes: string[] = [];
    p.attach(makeFakeHarnessApi({ injectInternal: value => notes.push(value) }));
    const now = Date.now();
    p.onDelivery({ events: [gameEvent(now), gameEvent(now, { cursor: 32 })] });
    p.onDelivery({ events: [gameEvent(now, { cursor: 33 })] });
    expect(notes.filter(row => row.startsWith('[memory] [历史通讯录'))).toHaveLength(1);
    expect(notes.join('\n')).not.toContain('Synthetic Bilibili file.');
    const tool = p.declareSessions().find(session => session.id === 'main')?.tools().find(row => row.name === 'recall_viewer');
    expect(tool).toBeDefined();
    const lookup = await tool!.handler({ source: 'bilibili', id: '123456' }, { role: 'main', log: nullLogger() });
    expect(lookup).toContain('Synthetic Bilibili file.');
    expect(lookup).toContain('人工核验');
    expect(lookup).not.toContain('Unrelated source');

    const file = join(dir, 'viewers', 'bilibili', '123456.md');
    const longProfile = ['Synthetic Bilibili file.', ...Array(200).fill('old entry '.repeat(12)), 'Latest scoped entry.'].join('\n');
    writeFileSync(file, longProfile);
    const bounded = String(await tool!.handler({ source: 'bilibili', id: '123456' }, { role: 'main', log: nullLogger() }));
    expect(bounded.length).toBeLessThanOrEqual(6500);
    expect(bounded).toContain('人工核验');
    expect(bounded).toContain('Synthetic Bilibili file.');
    expect(bounded).toContain('Latest scoped entry.');
    expect(bounded).not.toContain('Unrelated source');
  });

  it('resolves verified UUID-pinned Minecraft contacts without cross-realm leakage and reloads on revocation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-contacts-mc-'));
    try {
      mkdirSync(join(dir, 'social'), { recursive: true });
      const contactsFile = join(dir, 'social', 'identity-links.json');
      writeFileSync(contactsFile, JSON.stringify({
        schemaVersion: 2,
        links: [
          {
            name: '星星鱼',
            aliases: ['小星星'],
            accounts: [
              { source: 'minecraft', id: uuid, realm: 'realm.alpha:25565' },
              { source: 'minecraft', id: 'StarFish', realm: 'realm.alpha:25565' },
            ],
            confirmedAt: '2026-12-06T00:00:00.000Z',
            evidence: { kind: 'operator-confirmation', reference: 'contacts/starfish.md' },
          },
          {
            name: '小小星星鱼',
            aliases: ['小二'],
            accounts: [
              { source: 'minecraft', id: otherUuid, realm: 'realm.alpha:25565' },
              { source: 'minecraft', id: 'LittleStarFish', realm: 'realm.alpha:25565' },
            ],
            confirmedAt: '2026-12-06T00:00:00.000Z',
            evidence: { kind: 'operator-confirmation', reference: 'contacts/little.md' },
          },
          {
            name: '未绑UUID',
            accounts: [
              { source: 'minecraft', id: 'LegacyNameOnly', realm: 'realm.alpha:25565' },
              { source: 'bilibili', id: '999999' },
            ],
            confirmedAt: '2026-12-06T00:00:00.000Z',
            evidence: { kind: 'operator-confirmation', reference: 'contacts/legacy.md' },
          },
        ],
      }));
      const ic = new IdentityContacts(dir);
      // Strict match with matching account + uuid + realm
      expect(ic.resolveVerifiedMinecraftContact({ account: 'StarFish', uuid, realm: 'realm.alpha:25565' }))
        .toMatchObject({ name: '星星鱼', aliases: ['小星星'] });
      // Recycled username / swapped UUID must be rejected
      expect(ic.resolveVerifiedMinecraftContact({ account: 'StarFish', uuid: otherUuid, realm: 'realm.alpha:25565' }))
        .toBeNull();
      // Name-only link without UUID pin must be rejected for fast chat
      expect(ic.resolveVerifiedMinecraftContact({ account: 'LegacyNameOnly', uuid, realm: 'realm.alpha:25565' }))
        .toBeNull();
      // Cross-realm lookup must be rejected
      expect(ic.resolveVerifiedMinecraftContact({ account: 'StarFish', uuid, realm: 'realm.beta:25565' }))
        .toBeNull();
      // Revocation / edit reloads automatically without restarting process
      writeFileSync(contactsFile, JSON.stringify({
        schemaVersion: 2,
        links: [
          {
            name: '小小星星鱼',
            accounts: [
              { source: 'minecraft', id: otherUuid, realm: 'realm.alpha:25565' },
              { source: 'minecraft', id: 'LittleStarFish', realm: 'realm.alpha:25565' },
            ],
            confirmedAt: '2026-12-06T00:00:00.000Z',
            evidence: { kind: 'operator-confirmation', reference: 'contacts/little.md' },
          },
        ],
      }));
      expect(ic.resolveVerifiedMinecraftContact({ account: 'StarFish', uuid, realm: 'realm.alpha:25565' }))
        .toBeNull();
      expect(ic.resolveVerifiedMinecraftContact({ account: 'LittleStarFish', uuid: otherUuid, realm: 'realm.alpha:25565' }))
        .toMatchObject({ name: '小小星星鱼' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('derives versioned fastChatPersonaSummary from shared source and scopes fastChatContext away from bystanders', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fast-chat-persona-'));
    try {
      mkdirSync(join(dir, 'social'), { recursive: true });
      writeFileSync(join(dir, 'social', 'identity-links.json'), JSON.stringify({
        schemaVersion: 2,
        links: [
          {
            name: '星星鱼',
            aliases: ['小星星'],
            accounts: [
              { source: 'minecraft', id: uuid, realm: 'realm.alpha:25565' },
              { source: 'minecraft', id: 'StarFish', realm: 'realm.alpha:25565' },
            ],
            confirmedAt: '2026-12-06T00:00:00.000Z',
            evidence: { kind: 'operator-confirmation', reference: 'fixture' },
          },
        ],
      }));
      writeFileSync(join(dir, 'CONSTITUTION.md'), '# Friendly\n' + 'hello'.repeat(90));
      const fallback = new CortiV({ memoryDir: dir });
      expect(fallback.fastChatPersonaSummary()?.summary).toMatch(/^Friendly hello/);
      expect(fallback.fastChatPersonaSummary()?.summary.length).toBeLessThanOrEqual(240);
      writeFileSync(join(dir, 'FAST_CHAT_PERSONA.md'), '性格活泼爽朗，说话简短接地气，会认真记住熟人朋友的约定。');
      const p = new CortiV({ memoryDir: dir });
      const summary = p.fastChatPersonaSummary();
      expect(summary).not.toBeNull();
      expect(summary!.summary).toContain('性格活泼爽朗');
      expect(summary!.summary.length).toBeLessThanOrEqual(240);
      expect(summary!.version).toMatch(/^[a-f0-9]{12}$/);

      expect(p.fastChatContext('unrelated', { messages: [] })).toBeNull();
      const ctx = p.fastChatContext('mc-task-agent', {
        channel: 'public',
        serverRealm: 'realm.alpha:25565',
        worldKey: 'overworld',
        connectionGeneration: 1,
        messages: [
          { messageId: 'm-ok', speaker: 'StarFish', speakerUuid: uuid, verified: true, address: 'self', replyEligibility: 'eligible' },
          ...['system', 'ambiguous'].map(replyEligibility => ({ messageId: replyEligibility, speaker: 'StarFish', speakerUuid: uuid, verified: true, address: 'self', replyEligibility })),
          ...['twice', 'twice'].map(messageId => ({ messageId, speaker: 'StarFish', speakerUuid: uuid, verified: true, address: 'self', replyEligibility: 'eligible' })),
          { messageId: 'm-bystander', speaker: 'StarFish', speakerUuid: uuid, verified: true, address: 'other', replyEligibility: 'bystander' },
          { messageId: 'm-unverified', speaker: 'StarFish', verified: false, address: 'self', replyEligibility: 'eligible' },
        ],
      });
      expect(ctx).not.toBeNull();
      expect(JSON.stringify(ctx)).not.toContain('fixture');
      expect(ctx!.persona).toEqual(summary);
      expect(Object.keys(ctx!.contacts!)).toEqual(['m-ok']);
      expect(ctx!.contacts?.['m-ok']?.name).toBe('星星鱼');
      expect(ctx!.contacts?.['m-bystander']).toBeUndefined();
      expect(ctx!.contacts?.['m-unverified']).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
