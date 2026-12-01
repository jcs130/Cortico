import type { Bot } from 'mineflayer';
import { Aborted, SkillBlocked, type SkillContext } from './skill-context.ts';

type Block = NonNullable<ReturnType<Bot['blockAt']>>;
type Cell = { x: number; y: number; z: number };
type ActionContext = Pick<SkillContext, 'aborted' | 'abortedBy'>;

export interface ConnectedStorageSdk {
  openStorageWindow(bot: Bot, block: Block, context: ActionContext): Promise<Awaited<ReturnType<Bot['openContainer']>>>;
  canonicalStorageTargetKey(bot: Bot, cell: Cell): string;
  storageOpenBackoff(bot: Bot, cell: Cell): string | undefined;
  assertStorageDigAllowed(bot: Bot, block: Block): void;
  isStorageBlock(name: string): boolean;
  storageRemovalDropNote(bot: Bot, cell: Cell, beforeIds: ReadonlySet<string>): string;
  withStorageRemoval<T>(bot: Bot, block: Block, context: ActionContext, action: () => Promise<T>): Promise<T>;
}

const attached = new WeakMap<Bot, Partial<ConnectedStorageSdk>>();

export function installConnectedStorage(bot: Bot, sdk: Partial<ConnectedStorageSdk>): void {
  attached.set(bot, sdk);
}

function translateStorageError(error: unknown): never {
  if (error instanceof Aborted || error instanceof SkillBlocked || !(error instanceof Error)) throw error;
  if ('by' in error && (typeof error.by === 'string' || error.by === null)) throw new Aborted(error.by);
  throw new SkillBlocked(error.message, [], 'source' in error && error.source === 'server' ? 'server' : 'local');
}

export async function openConnectedStorageWindow(
  bot: Bot, block: Block, ctx: SkillContext, fallback: () => Promise<Awaited<ReturnType<Bot['openContainer']>>>,
): Promise<Awaited<ReturnType<Bot['openContainer']>>> {
  const open = attached.get(bot)?.openStorageWindow;
  if (!open) return fallback();
  try { return await open(bot, block, ctx); }
  catch (error) { return translateStorageError(error); }
}

export function connectedStorageCandidates<T extends Cell>(bot: Bot, targets: T[]): T[] {
  const sdk = attached.get(bot);
  if (!sdk?.storageOpenBackoff || !sdk.canonicalStorageTargetKey) return targets;
  const seen = new Set<string>();
  return targets.filter(target => {
    const key = sdk.canonicalStorageTargetKey!(bot, target);
    if (seen.has(key) || sdk.storageOpenBackoff!(bot, target)) return false;
    seen.add(key);
    return true;
  });
}

export function assertConnectedStorageDigAllowed(bot: Bot, block: Block): void {
  try { attached.get(bot)?.assertStorageDigAllowed?.(bot, block); }
  catch (error) { translateStorageError(error); }
}

export function connectedIsStorageBlock(bot: Bot, name: string): boolean {
  return attached.get(bot)?.isStorageBlock?.(name) === true;
}

export async function withConnectedStorageRemoval<T>(bot: Bot, block: Block, ctx: SkillContext, action: () => Promise<T>): Promise<T> {
  const remove = attached.get(bot)?.withStorageRemoval;
  if (!remove) throw new SkillBlocked('主动拆除容器需要挂载支持 storage:remove 的 MC 核心');
  try { return await remove(bot, block, ctx, action); }
  catch (error) { return translateStorageError(error); }
}

export function connectedStorageRemovalDropNote(bot: Bot, cell: Cell, beforeIds: ReadonlySet<string>): string {
  return attached.get(bot)?.storageRemovalDropNote?.(bot, cell, beforeIds) ?? '拆除后未确认附近新掉落';
}
