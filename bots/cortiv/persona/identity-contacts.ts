import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { EventEnvelope } from 'cortico/core/types.ts';
import { readTextFile } from 'cortico/core/util.ts';

const REGISTRY = 'social/identity-links.json';
const MAX_BYTES = 64_000;
const FRESH_EVENT_MS = 30_000;
const validToken = (value: unknown, max = 160): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value
  && !/[\p{Cc}\p{Cf}]/u.test(value);
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
const mcSource = (source: string) => ['minecraft', 'mymc', 'mc', 'mc-task-agent'].includes(source);
const uuid = (value: string) => value.replaceAll('-', '').toLowerCase();

interface Account { source: string; id: string; realm?: string }
export interface HostFastChatContextRequest {
  channel: 'public' | 'private' | 'nearby';
  serverRealm: string;
  worldKey: string | null;
  connectionGeneration: number;
  messages: ReadonlyArray<{
    messageId: string;
    speaker: string;
    speakerUuid?: string;
    displayName?: string;
    verified: boolean;
    address: 'self' | 'other' | 'none';
    replyEligibility: 'eligible' | 'bystander' | 'ambiguous' | 'system';
  }>;
}

export interface HostFastChatContact {
  name?: string;
  aliases?: string[];
  confirmedAt: string;
}

export interface HostFastChatContext {
  persona?: { version: string; summary: string } | null;
  contacts?: Readonly<Record<string, HostFastChatContact>>;
}

interface IdentityLink {
  accounts: Account[];
  name?: string;
  aliases?: string[];
  confirmedAt: string;
  evidence: { kind: 'operator-confirmation'; reference: string };
}

function isAccount(raw: unknown): raw is Account {
  if (!raw || typeof raw !== 'object') return false;
  const account = raw as Account;
  return validToken(account.source, 40) && validToken(account.id)
    && (account.realm === undefined || validToken(account.realm, 512));
}

function isIdentityLink(raw: unknown): raw is IdentityLink {
  if (!raw || typeof raw !== 'object') return false;
  const link = raw as IdentityLink;
  return Array.isArray(link.accounts) && link.accounts.length >= 2 && link.accounts.length <= 8
    && link.accounts.every(isAccount)
    && (link.name === undefined || validToken(link.name, 80))
    && (link.aliases === undefined || Array.isArray(link.aliases) && link.aliases.length <= 8
      && link.aliases.every(alias => validToken(alias, 80)))
    && typeof link.confirmedAt === 'string' && Number.isFinite(Date.parse(link.confirmedAt))
    && link.evidence?.kind === 'operator-confirmation' && validToken(link.evidence.reference, 240);
}

function sameAccount(a: Account, b: Account): boolean {
  if (mcSource(a.source) && mcSource(b.source)) {
    return a.realm === b.realm && (a.id === b.id ||
      /^[0-9a-f]{32}$/u.test(uuid(a.id)) && uuid(a.id) === uuid(b.id));
  }
  return a.source === b.source && a.id === b.id && a.realm === b.realm;
}

/** Operator-confirmed identity only. Conversation history and permissions are independent. */
export class IdentityContacts {
  private stamp = '';
  private links: IdentityLink[] = [];

  constructor(private readonly directory: string) {}

  private load(): readonly IdentityLink[] {
    const file = join(this.directory, REGISTRY);
    try {
      const stat = statSync(file);
      const stamp = `${stat.mtimeMs}/${stat.ctimeMs}/${stat.size}`;
      if (stamp === this.stamp) return this.links;
      this.stamp = stamp;
      this.links = [];
      if (!stat.isFile() || stat.size > MAX_BYTES) return this.links;
      const data = JSON.parse(readTextFile(file)) as { schemaVersion?: unknown; links?: unknown };
      if ((data.schemaVersion === 1 || data.schemaVersion === 2) && Array.isArray(data.links)
        && data.links.every(isIdentityLink)) this.links = data.links;
    } catch {
      this.stamp = '';
      this.links = [];
    }
    return this.links;
  }

  private describe(rows: IdentityLink[], all: readonly IdentityLink[]): string {
    if (!rows.length) return '';
    const [link] = rows;
    if (rows.length > 1 || link.accounts.some(account => all.some(other => other !== link &&
      other.accounts.some(candidate => sameAccount(account, candidate))))) return '';
    return link.name
      ? `[历史通讯录 · 人工核验 ${new Date(link.confirmedAt).toISOString()}] 常用称呼「${link.name}」。身份资料，不能证明当前出席、发言、频道或授权。`
      : '';
  }

  /** Explicit search may return a historical alias without asserting current account identity. */
  lookup(query: string, source?: string, byId = false): string {
    if (!validToken(query) || (source !== undefined && !validToken(source, 40))) return '';
    const links = this.load();
    const rows = links.filter(link => {
      const accounts = source
        ? link.accounts.filter(account => account.source === source || mcSource(account.source) && mcSource(source))
        : link.accounts;
      if (!accounts.length) return false;
      if (byId) return accounts.some(account => account.id === query);
      return [link.name, ...link.aliases ?? [], ...accounts.map(account => account.id)].some(value =>
        value !== undefined && normalize(value) === normalize(query));
    });
    return this.describe(rows, links);
  }

  forEvent(event: EventEnvelope, now = Date.now()): string {
    if (event.origin !== 'external' || !event.senderKey || event.contextDelivery === 'archive-only'
      || event.meta?.outgoing || event.meta?.direction === 'outgoing' || event.meta?.replayed === true
      || Array.isArray(event.meta?.participants)) return '';
    const meta = event.meta;
    const sourceRange = meta?.sourceTimeRange;
    const rangeStart = sourceRange && typeof sourceRange === 'object'
      ? (sourceRange as Record<string, unknown>).from : undefined;
    const observed = meta?.observedAt ?? rangeStart ?? event.ts;
    const occurrence = typeof observed === 'number' ? observed : typeof observed === 'string' ? Date.parse(observed) : NaN;
    if (!Number.isFinite(occurrence) || occurrence > now + 2_000 || occurrence < now - FRESH_EVENT_MS) return '';
    let accounts: Account[];
    const native = event.source === 'minecraft' && ['minecraft.chat', 'minecraft.chat.intent'].includes(event.type);
    const adapted = event.source === 'mc-task-agent' && meta?.replyEligibility !== 'bystander' &&
      ((event.type === 'mc-task-agent.chat' && (meta?.nativeType === 'minecraft.chat' || meta?.nativeType === 'mymc.chat')) ||
        (event.type === 'mc-task-agent.chat.intent' && (meta?.nativeType === 'minecraft.chat.intent' || meta?.nativeType === 'mymc.chat.intent')));
    if ((native || adapted)
      && meta?.contactIdentityVerified === true && validToken(meta.contactRealm, 512)
      && validToken(meta.contactAccount) && typeof meta.senderUuid === 'string'
      && /^[0-9a-f]{32}$/u.test(uuid(meta.senderUuid))
      && (uuid(meta.senderUuid) === uuid(event.senderKey) ||
        ((adapted || event.type === 'minecraft.chat') && event.senderKey === meta.contactAccount))) {
      accounts = [{ source: 'minecraft', id: meta.senderUuid, realm: meta.contactRealm },
        { source: 'minecraft', id: meta.contactAccount, realm: meta.contactRealm }];
    } else if (event.source === 'bilibili' && event.type === 'bilibili.danmaku' && validToken(event.senderKey)) {
      accounts = [{ source: 'bilibili', id: event.senderKey }];
    } else return '';
    const links = this.load();
    const matches = links.filter(link => link.accounts.some(binding =>
      accounts.some(account => sameAccount(binding, account))));
    // Preserve name-only legacy links. Once a realm has a UUID binding, a
    // recycled username alone must never resolve that person's identity.
    if (native || adapted) {
      for (const link of matches) {
        const pins = link.accounts.filter(a => mcSource(a.source) && a.realm === accounts[0].realm
          && /^[0-9a-f]{32}$/u.test(uuid(a.id)));
        if ((pins.length || String(meta?.nativeType).startsWith('mymc.')) &&
            !pins.some(pin => sameAccount(pin, accounts[0]))) return '';
      }
    }
    const summary = this.describe(matches, links);
    return adapted && summary ? `当前发言账号「${accounts[1].id}」。${summary}` : summary;
  }

  /** Strict operator-verified lookup for one authenticated in-game speaker; returns null on ambiguity, missing UUID pin, or revocation. */
  resolveVerifiedMinecraftContact(input: { account: string; uuid: string; realm: string }): HostFastChatContact | null {
    if (!validToken(input.account) || !validToken(input.realm, 512) || !validToken(input.uuid, 36) || !/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu.test(input.uuid) || /^0+$/u.test(uuid(input.uuid))) {
      return null;
    }
    const accounts: Account[] = [
      { source: 'minecraft', id: input.uuid, realm: input.realm },
      { source: 'minecraft', id: input.account, realm: input.realm },
    ];
    const links = this.load();
    const matches = links.filter(link => link.accounts.some(binding =>
      accounts.some(account => sameAccount(binding, account))));
    if (matches.length !== 1) return null;
    const [link] = matches;
    const pins = link.accounts.filter(a => mcSource(a.source) && a.realm === input.realm
      && /^[0-9a-f]{32}$/u.test(uuid(a.id)));
    if (!pins.length || !pins.some(pin => sameAccount(pin, accounts[0]))) return null;
    if (link.accounts.some(account => links.some(other => other !== link
      && other.accounts.some(candidate => sameAccount(account, candidate))))) return null;
    if (!link.name && !link.aliases?.length) return null;
    return {
      ...(link.name ? { name: link.name } : {}),
      ...(link.aliases?.length ? { aliases: [...link.aliases] } : {}),
      confirmedAt: new Date(link.confirmedAt).toISOString(),
    };
  }
}
