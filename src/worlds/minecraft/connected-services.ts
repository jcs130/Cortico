import { createRequire } from 'node:module';
import { backgroundMinecraftAnalysisEnabled, MINECRAFT_ANALYSIS_TOOL } from './analysis-jobs.ts';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Bot, BotOptions } from 'mineflayer';
import type { Vec3 } from 'vec3';
import type { BlobInput, ToolDef } from '../../core/types.ts';
import type { MinecraftConfigSection } from './config.ts';
import type { BlueprintPlan } from './blueprint-plan.ts';
import type { NormalizedBlueprint, PositionXYZ, VoxelMetrics } from './blueprint.ts';
import type { MinecraftLog } from './log.ts';
import type { FallRecoverySurface } from './executor.ts';
import { connectedVisualToolDecls } from './connected-visual.ts';
import { installConnectedStorage, type ConnectedStorageSdk } from './connected-storage.ts';
import { Aborted, type SkillContext } from './skill-context.ts';
import type { ShowTempo } from './show.ts';

type Declaration = Omit<ToolDef, 'handler'>;
interface ConnectedMapReadout {
  text: string;
  data: { status: 'invalid' | 'inventory_syncing' | 'no_maps' | 'not_carried' | 'waiting' | 'listed' | 'ready' };
  blobs?: BlobInput[];
}
export interface ConnectedMapMetadata {
  xCenter: number;
  zCenter: number;
  dimension?: string | null;
}
export interface ConnectedProtocolStack {
  kind: 'official' | 'experimental-26.2';
  minecraftVersion: string;
  protocol?: number;
  mineflayer: { createBot(options: BotOptions): Bot };
  experimental: boolean;
  endpoint?: { host: string; port: number; fakeHost?: string };
}
export type ConnectedProtocolResolver = (options: {
  requestedVersion: string;
  host: string;
  port: number;
  handshakeHost?: string;
  publicDnsFallback?: boolean;
  pinnedAddresses?: readonly string[];
  dohResolvers?: readonly string[];
  connectTimeoutMs?: number;
  signal?: AbortSignal;
}) => Promise<ConnectedProtocolStack>;
export type BlueprintSubmissionDecoder = (args: Record<string, unknown>) =>
  { submission: Record<string, unknown> } | { error: string };
type BlueprintCellPosition = Readonly<PositionXYZ>;
export interface BlueprintCellEdit { at: BlueprintCellPosition; from: string; to: string }
export type ConnectedBlueprintPatch = (base: NormalizedBlueprint, edits: readonly BlueprintCellEdit[]) =>
  | { ok: true; blueprint: NormalizedBlueprint; plan: BlueprintPlan; metrics: VoxelMetrics; changedCells: number }
  | { ok: false; error: string };
type ConnectedBlueprintInspect = (base: NormalizedBlueprint, cells: readonly BlueprintCellPosition[]) =>
  | { ok: true; cells: { at: BlueprintCellPosition; state: string }[] }
  | { ok: false; error: string };
type CommandRules = { commands?: { mode?: 'all' | 'allowlist'; allow?: string[]; block?: string[]; minIntervalMs?: number }; privateMessages?: boolean };
export type ConnectedMenuAction = { skill: 'menu_click'; windowId: number; slot: number } | { skill: 'menu_close'; windowId: number };
export type ConnectedMenuPort = (bot: Bot, call: ConnectedMenuAction,
  context: Pick<import('./skill-context.ts').SkillContext, 'aborted' | 'abortedBy'>) => Promise<string>;
export type VoiceBlob = { bytes: Uint8Array; mime: string };
type VoiceTranscript = { speaker: { name: string; uuid: string }; text: string; observedAt: string; utteranceId: string };
type WorldObservation = { key: string | null; dimensionType: string | null };
type ScaffoldBlock = NonNullable<ReturnType<Bot['blockAt']>>;
interface BorrowedScaffoldTracker {
  prepare(before: ScaffoldBlock | null): { confirm(placed: ScaffoldBlock): void; close(): void } | null;
  hasPrepared(at: { x: number; y: number; z: number }): boolean;
  arm(at: { x: number; y: number; z: number }, want: string): void;
  isSupport(block: ScaffoldBlock): boolean;
  isSupportCell(at: { x: number; y: number; z: number }): boolean;
}
const scaffoldTrackers = new WeakMap<Bot, BorrowedScaffoldTracker>();
const inventoryReaders = new WeakMap<Bot, (bot: Bot) => boolean>();
type CraftContext = Pick<SkillContext, 'aborted' | 'abortedBy' | 'taskId'>;
type CraftRecipe = Parameters<Bot['craft']>[0];
type CraftTable = Parameters<Bot['craft']>[2];
type ConnectedCraft = (recipe: CraftRecipe, count: number, table: CraftTable, ctx: CraftContext) => Promise<void>;
interface ConnectedCraftOptions {
  diag?: Pick<MinecraftLog, 'write'>;
  trace(event: string, msg: string, data?: Record<string, unknown>): void;
  setTracing(delta: number): void;
  showTempo?: () => ShowTempo | null;
}
const craftInstallers = new WeakMap<Bot, NonNullable<ServicesSdk['installBorrowedCraftTransactions']>>();
const craftOperations = new WeakMap<Bot, ConnectedCraft>();

export function prepareConnectedBot(bot: Bot, sdk: ServicesSdk, diag?: Pick<MinecraftLog, 'write'>): void {
  sdk.installWorldIdentity(bot);
  const scaffold = sdk.borrowTemporaryScaffoldTracker?.(bot);
  if (scaffold) scaffoldTrackers.set(bot, scaffold);
  if (sdk.installBorrowedCraftTransactions) craftInstallers.set(bot, sdk.installBorrowedCraftTransactions);
  const { installInventoryWindowSyncGuard, inventoryReadConfirmed } = sdk;
  if (installInventoryWindowSyncGuard && inventoryReadConfirmed) {
    bot.loadPlugin(live => {
      installInventoryWindowSyncGuard(live, diag);
      inventoryReaders.set(live, inventoryReadConfirmed);
      installConnectedStorage(live, sdk);
    });
  }
}

export function installConnectedCraftTransactions(bot: Bot, options: ConnectedCraftOptions): boolean {
  const install = craftInstallers.get(bot);
  if (!install) return false;
  craftOperations.set(bot, install(bot, options));
  return true;
}

export async function craftConnectedRecipe(bot: Bot, recipe: CraftRecipe, table: CraftTable, ctx: CraftContext): Promise<void> {
  const craft = craftOperations.get(bot);
  if (!craft) return bot.craft(recipe, 1, table);
  try {
    await craft(recipe, 1, table, ctx);
  } catch (error) {
    if (error instanceof Error && 'by' in error) throw new Aborted(typeof error.by === 'string' ? error.by : null);
    throw error;
  }
}

export function borrowedScaffoldTracker(bot: Bot): BorrowedScaffoldTracker | undefined {
  return scaffoldTrackers.get(bot);
}

export function connectedInventoryReadConfirmed(bot: Bot): boolean {
  return inventoryReaders.get(bot)?.(bot) ?? true;
}
export interface IdleReadinessPolicy {
  sample(input: { nowMs: number; ready: boolean; busy: boolean; recheck?: boolean }): 'initial' | 'retry' | 'recheck' | null;
  reset(): void;
}
type VoiceDelivery = {
  protocol: 'agent-mc/chat-delivery/v1'; id: string; status: 'sent'; sentAt: string;
  channel: 'public' | 'private'; to?: string; text: string; callId?: string;
  boundary: 'client-transport'; recipientRead: 'unknown'; publicSpeechArtifactId?: string;
};
type WaterRecoveryPosition = { x: number; y: number; z: number };
export type BorrowedWaterStatus = {
  headWet: boolean | null; bodyWet: boolean | null; dryFooting: boolean;
  oxygen: number | null; oxygenFresh: boolean; progressingSwim: boolean;
  passiveAscentBlocked?: boolean;
};
export type BorrowedWaterReader = (bot: Bot, nowMs?: number) => BorrowedWaterStatus;
export type BorrowedSwim = (bot: Bot, options: {
  at: [number, number, number]; reserveOxygen: number; maxDurationMs: number; dryRun?: boolean;
  aborted(): boolean; taskId?: number;
}) => Promise<{
  outcome: 'arrived' | 'blocked' | 'unavailable' | 'aborted' | 'preview';
  reason: string | null;
  position: WaterRecoveryPosition | null;
  plan: { complete: boolean; waypoints: ReadonlyArray<{ breathe: boolean }>; estimatedMs: number | null } | null;
}>;
export type BorrowedWaterReflexCell = (
  bot: Bot, radius: number, maxUp: number, excluded: (cell: WaterRecoveryPosition) => boolean,
) => WaterRecoveryPosition | null;
export type BorrowedWetApproachReader = (bot: Bot) => Vec3 | null;
export type BorrowedWaterlineSupportReader = (bot: Bot) => WaterRecoveryPosition | null;
export type BorrowedWaterRecovery = (bot: Bot, options: {
  aborted(): boolean; taskId?: number; maxDurationMs?: number;
}) => Promise<{
  outcome: 'arrived' | 'unavailable' | 'blocked' | 'aborted'; reason: string | null;
  from?: WaterRecoveryPosition | null; position?: WaterRecoveryPosition | null;
  failedSegments?: ReadonlyArray<{ from: [number, number, number]; to: [number, number, number];
    position: WaterRecoveryPosition; reason: 'no_progress' }>;
}>;
export type BorrowedUnwedge = (bot: Bot, options: { aborted(): boolean; taskId?: number }) => Promise<number>;
export interface ViewerCraftHooks {
  beginViewerInteraction(bot: Bot, detail: {
    kind: 'craft'; title: string; gridSize: 2; grid: readonly (string | null)[]; shaped: boolean;
  }): number;
  finishViewerInteraction(bot: Bot, id: number, phase: 'confirmed' | 'unconfirmed', result?: string): void;
}
interface ConnectedProfile {
  host: string; port: number; username: string; version: string;
  fakeHost?: string; publicDnsFallback?: boolean; connectAddresses?: string[]; dohResolvers?: string[];
  connectTimeoutMs?: number;
  server?: string; knowledge?: unknown;
  serverSafety?: CommandRules;
  viewerAssetsDir?: string; viewerMaxSessions?: number; remoteTextures?: boolean;
  viewerSpeakerName?: string; viewerSpeechSourceId?: string;
  performanceBridge?: { module: string; endpoint: string };
  simpleVoiceChat?: { enabled: boolean };
}

interface ViewerSdk extends Partial<ViewerCraftHooks> {
  attachConnectedViewer(bot: Bot, options: {
    port: number; assetsDir: string; maxSessions?: number; remoteTextures?: boolean;
    speakerName?: string; speechSourceId?: string; performanceBridge?: ConnectedProfile['performanceBridge'];
    signal: AbortSignal;
  }): Promise<{ url: string; close(): Promise<void> }>;
}

interface CatalogSummary {
  id: string;
  name: string;
  sizeXYZ: readonly number[];
  blockCount: number;
  materialBlocks: readonly { block: string; count: number }[];
  caveat: string;
  provenance: { author: string; license: string; sourceUrl: string };
}

interface ServicesSdk extends Partial<ConnectedStorageSdk> {
  trackMaps?(bot: Bot): void;
  readHeldMap?(bot: Bot, args: Record<string, unknown>, options?: {
    inventorySynced?: boolean;
    metadata?: (id: number) => ConnectedMapMetadata | null;
  }): ConnectedMapReadout;
  resolveJavaProtocolStack?: ConnectedProtocolResolver;
  skillConnectedMenuAction?: ConnectedMenuPort;
  borrowTemporaryScaffoldTracker?(bot: Bot): BorrowedScaffoldTracker;
  installInventoryWindowSyncGuard?(bot: Bot, diag?: Pick<MinecraftLog, 'write'>): void;
  inventoryReadConfirmed?(bot: Bot): boolean;
  installBorrowedCraftTransactions?(bot: Bot, options: ConnectedCraftOptions): ConnectedCraft;
  readonly BLUEPRINT_SUBMIT_TOOL?: Declaration;
  decodeBlueprintSubmission?: BlueprintSubmissionDecoder;
  prepareBlueprintPatch?: ConnectedBlueprintPatch;
  readBlueprintCellStates?: ConnectedBlueprintInspect;
  listBlueprintCatalog?(options?: { query?: string }): CatalogSummary[];
  selectBlueprintCatalog?(id: string): { summary: CatalogSummary; plan: Record<string, unknown> } | null;
  readonly SIMPLE_VOICE_CHAT_TOOL: Declaration;
  readonly MINECRAFT_CHAT_TOOL: Declaration;
  readonly PLAYER_COMMAND_TOOL?: Declaration;
  playerCommandTool?(options: { currentBot(): Bot | null; rules(): CommandRules | undefined; busy(bot: Bot): boolean }): ToolDef;
  minecraftLifeTool?(): ToolDef;
  IdleReadinessWakePolicy?: new (options?: {
    initialIdleMs?: number; retryAfterCueMs?: number; recheckAfterRetryMs?: number;
  }) => IdleReadinessPolicy;
  installWorldIdentity(bot: Bot): unknown;
  readWorldIdentity?(bot: Bot): WorldObservation & { revision: number };
  readFallRecoverySurface?(bot: Bot): FallRecoverySurface | null;
  readBorrowedWaterStatus?: BorrowedWaterReader;
  findBorrowedWaterlineSupport?: BorrowedWaterlineSupportReader;
  findWaterReflexBreathingCell?: BorrowedWaterReflexCell;
  findWaterReflexBankCell?: BorrowedWaterReflexCell;
  readBorrowedWetApproachPosition?: BorrowedWetApproachReader;
  installBorrowedWaterNavigation?(bot: Bot, options: {
    passiveAscent(): boolean; isEnvironmentOwner(): boolean;
  }): () => void;
  swimBorrowedBodyToBank?: BorrowedWaterRecovery;
  swimBorrowedBodyToTarget?: BorrowedSwim;
  cancelBorrowedWaterControl?(bot: Bot, reason: string): void;
  unwedgeBorrowedBody?: BorrowedUnwedge;
  createBorrowedSimpleVoiceChat(options: {
    config(): NonNullable<ConnectedProfile['simpleVoiceChat']>;
    currentBot(): Bot | null;
    serverHost(): string;
    blob(handle: string): Promise<VoiceBlob | null>;
    deliver(row: VoiceTranscript, world: WorldObservation): void;
    publicSpeechReceipt?(receipt: Readonly<Record<string, unknown>>): void;
    performanceReceipt?(receipt: Readonly<Record<string, unknown>>): void;
  }): {
    sync(): void;
    publicChat(delivery: VoiceDelivery): string | undefined;
    nearbyReply?(reply: { id: string; text: string; speakerUuid: string }): string | undefined;
    call(args: Record<string, unknown>, signal?: AbortSignal): Promise<{text: string; data?: Record<string, unknown>}>;
    status(): {connected?: boolean; udpAuthenticated?: boolean; udpValidated?: boolean};
    stop(): Promise<void>;
  };
  playerChatLine(args: Record<string, unknown>): { line: string } | { error: string };
  sendChat(bot: Bot, text: string, dispatch: (line: string, send: () => void) => void): string | void;
  chatDeliveryMessage(text: string): Pick<VoiceDelivery, 'channel' | 'text' | 'to'> | null;
}

interface KnowledgeSdk {
  KNOWLEDGE_TOOL?: Declaration;
  queryMinecraftKnowledge?(args: Record<string, unknown>, version: string, config?: unknown,
    signal?: AbortSignal, server?: string, bot?: Bot | null): Promise<Record<string, unknown>>;
}

type ClassifyBossBarTitle = (title: string) => 'skillExperience' | 'boss' | 'status';

export function loadConnectedServices(cfg: MinecraftConfigSection): {
  profile: ConnectedProfile; sdk: ServicesSdk; knowledge: KnowledgeSdk; viewerSdkUrl?: string;
  classifyBossBarTitle?: ClassifyBossBarTitle;
} | undefined {
  const file = cfg.connectedServicesProfileFile;
  if (!file) return undefined;
  if (!isAbsolute(file)) throw new Error('Minecraft connectedServicesProfileFile must be an absolute path');
  const root = process.env.CORTICO_MINECRAFT_SDK_ROOT;
  if (!root || !isAbsolute(root)) throw new Error('Minecraft connected services require CORTICO_MINECRAFT_SDK_ROOT');
  const sdkRequire = createRequire(join(root, 'package.json'));
  const client = sdkRequire('agent-mc-world/client') as KnowledgeSdk & {
    loadMinecraftClientConfig(path: string): { cfg: ConnectedProfile };
    classifyBossBarTitle?: ClassifyBossBarTitle;
  };
  const { cfg: profile } = client.loadMinecraftClientConfig(file);
  if (profile.host !== cfg.host || profile.port !== cfg.port || profile.username !== cfg.username || profile.version !== cfg.version) {
    throw new Error('Minecraft connected services profile does not match the selected server, account and version');
  }
  const sdk = sdkRequire('agent-mc-world/extension') as ServicesSdk;
  const viewerSdkUrl = profile.viewerAssetsDir
    ? pathToFileURL(sdkRequire.resolve('agent-mc-world/extension')).href
    : undefined;
  return { profile, sdk, knowledge: client, viewerSdkUrl, classifyBossBarTitle: client.classifyBossBarTitle };
}

/** The viewer imports its presentation state as ESM; publish to that same module instance. */
export async function loadConnectedViewerSdk(url: string): Promise<ViewerSdk> {
  return await import(url) as ViewerSdk;
}

export function connectedBlueprintSubmission(sdk?: ServicesSdk) {
  const declaration = sdk?.BLUEPRINT_SUBMIT_TOOL;
  const decode = sdk?.decodeBlueprintSubmission;
  return declaration && decode ? { declaration, decode } : undefined;
}

export function connectedServicesToolDecls(cfg: MinecraftConfigSection): readonly Declaration[] {
  const services = loadConnectedServices(cfg);
  if (!services) return [];
  const { sdk, knowledge, profile } = services;
  const blueprint = connectedBlueprintSubmission(sdk);
  const backgroundAnalysis = backgroundMinecraftAnalysisEnabled(cfg);
  const visuals = connectedVisualToolDecls(services).map(tool => backgroundAnalysis
    && process.env.CORTICO_MINECRAFT_ANALYSIS_MODEL && tool.name === 'mc_review_view'
    ? { ...tool, description: tool.description + ' 后台受理，随后通过 minecraft.analysis 交付实景评价。' }
    : tool);
  return [
    ...(profile.simpleVoiceChat?.enabled ? [sdk.SIMPLE_VOICE_CHAT_TOOL, sdk.MINECRAFT_CHAT_TOOL] : []),
    ...(knowledge.KNOWLEDGE_TOOL && knowledge.queryMinecraftKnowledge ? [knowledge.KNOWLEDGE_TOOL] : []),
    ...(sdk.minecraftLifeTool ? [sdk.minecraftLifeTool()] : []),
    ...(sdk.PLAYER_COMMAND_TOOL && sdk.playerCommandTool ? [sdk.PLAYER_COMMAND_TOOL] : []),
    ...(blueprint ? [blueprint.declaration] : []),
    ...visuals,
    ...(backgroundAnalysis ? [MINECRAFT_ANALYSIS_TOOL] : []),
  ];
}
