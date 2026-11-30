import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ToolCallContext, ToolDef, ToolOutcome } from '../../core/types.ts';
import type { TaskReport } from './executor.ts';
import { minecraftSkillHelp, SCOUT_SKILL_NAMES, SKILL_NAMES } from './skills.ts';

export const MINECRAFT_WORKER_TOOL = {
  name: 'mc_task_agent',
  description: 'Start an open-ended goal on the same Minecraft body. Use mc_do for known steps and submit them together. Read worker status or cancel with the same ID and run.',
  tags: ['act'],
  parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['start', 'status', 'cancel'] },
    id: { type: 'string', minLength: 1, maxLength: 120 },
    run: { type: 'string', minLength: 1, maxLength: 256 },
    goal: { type: 'string', minLength: 1, maxLength: 4000 },
  }, if: { properties: { action: { const: 'start' } } }, then: { required: ['goal'] },
  else: { required: ['id', 'run'], not: { required: ['goal'] } } },
} satisfies Omit<ToolDef, 'handler'>;

const WORKER_HELP = {
  name: 'mc_tool_help',
  description: 'Read a mounted tool’s exact parameters. For mc_do or mc_scout, provide the skill name for its native syntax and usage.',
  tags: ['read'],
  parameters: { type: 'object', additionalProperties: false, required: ['name'],
    properties: { name: { type: 'string' }, skill: { type: 'string' } } },
} satisfies Omit<ToolDef, 'handler'>;

export interface ConnectedWorkerConfig {
  model: string;
  modelUrl: string;
  modelSecret?: string;
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
}

interface WorkerPortOptions {
  tools(): readonly ToolDef[];
  invoke(name: string, args: Record<string, unknown>, ctx: ToolCallContext,
    onAdmission: (id: number) => void): Promise<string | ToolOutcome>;
  facts(): readonly { key: string; text: string }[];
  ready(): boolean;
  queueSize(): number;
  log: ToolCallContext['log'];
  settled(id: string, result: ConnectedWorkerResult): void | Promise<void>;
}

interface NativeTaskReceipt {
  kind: 'task';
  id: string;
  phase: 'accepted' | 'completed' | 'partial' | 'blocked' | 'cancelled' | 'superseded';
  terminal: boolean;
  goalCompleted: false;
  evidence?: { nativeId: number; text: string };
}

export interface ConnectedWorkerResult {
  id: string;
  run: string;
  status: string;
  summary: string;
  steps: readonly { tool: string; execution?: Pick<NativeTaskReceipt, 'kind' | 'id' | 'phase' | 'terminal'> }[];
}

/** Structural boundary to the optional, deployment-selected SDK. */
interface WorkerSdk {
  MinecraftTaskWorker: new (body: ConnectedWorkerBody, options: { decide: ReturnType<WorkerSdk['createResponsesTaskDecider']> }) => { close(): Promise<void> };
  createResponsesTaskDecider(options: {
    model: string; url: string; apiKey?: string; reasoningEffort?: ConnectedWorkerConfig['reasoningEffort'];
  }): (input: unknown, signal: AbortSignal) => Promise<unknown>;
  createMinecraftTaskAgentTool(worker: { close(): Promise<void> }, options: {
    currentRun(): string; onSettled(id: string, result: ConnectedWorkerResult): void | Promise<void>;
  }): Pick<ToolDef, 'handler'>;
}

/** Keeps worker receipts against one stock Executor. It never opens a game connection. */
export class ConnectedWorkerBody {
  readonly journal = { run: randomUUID() };
  readonly toolPrefix = 'mc';
  private generation = 0;
  private generationAbort = new AbortController();
  private connected = false;
  private pendingCalls = 0;
  private cursor = 0;
  private readonly changes = new EventEmitter();
  private receipt: { nativeId: number; execution: NativeTaskReceipt } | null = null;

  constructor(private readonly options: WorkerPortOptions) {}

  onSpawn(): void {
    this.generation++;
    this.generationAbort.abort();
    this.generationAbort = new AbortController();
    this.connected = true;
    this.advance();
  }

  onDisconnect(): void {
    this.generation++;
    this.connected = false;
    this.generationAbort.abort();
    this.advance();
  }

  decisionSignal(taskSignal: AbortSignal): AbortSignal {
    return AbortSignal.any([taskSignal, this.generationAbort.signal]);
  }

  onTaskReport(report: TaskReport): void {
    const receipt = this.receipt;
    if (!receipt || receipt.nativeId !== report.taskId || receipt.execution.terminal || report.kind === 'reflex') return;
    receipt.execution = { ...receipt.execution, terminal: true, phase: report.kind === 'done' ? 'completed' : report.kind,
      evidence: { nativeId: receipt.nativeId, text: report.text } };
    this.advance();
  }

  executionState() {
    return { run: this.journal.run, generation: this.generation, phase: this.connected ? 'started' : 'disconnected',
      activeCount: this.options.queueSize(), detachedCount: 0, pendingCalls: this.pendingCalls, pendingTactics: 0 };
  }

  status() {
    return { phase: this.connected ? 'started' : 'disconnected',
      connection: { ready: this.connected && this.options.ready() }, latestCursor: this.cursor };
  }

  tools(): readonly ToolDef[] {
    return [...this.options.tools(), { ...WORKER_HELP, handler: args => Promise.resolve(this.readToolHelp(args)) }];
  }

  async refreshFacts(signal: AbortSignal): Promise<void> { signal.throwIfAborted(); }

  currentFacts() {
    return { protocol: 'agent-mc/v1' as const, run: this.journal.run, selfSkin: null, observation: null,
      parts: this.status().connection.ready ? [...this.options.facts()] : [] };
  }

  async call(name: string, args: Record<string, unknown>, { requestId, signal }: { requestId: string; signal: AbortSignal }): Promise<ToolOutcome & {execution?: NativeTaskReceipt}> {
    signal.throwIfAborted();
    if (!this.status().connection.ready) return { text: 'Minecraft body is not ready.', failed: true as const };
    if (name === WORKER_HELP.name) return this.readToolHelp(args);
    let admitted: number | undefined;
    this.pendingCalls++;
    try {
      const queued = (name === 'mc_do' || name === 'mc_scout') && args.queue === undefined ? { ...args, queue: 'append' } : args;
      const outcome = await this.options.invoke(name, queued, { role: 'minecraft-worker', log: this.options.log, callId: requestId, signal }, (id) => {
        admitted = id;
        this.receipt = { nativeId: id, execution: { kind: 'task', id: `${this.journal.run}:${id}`, phase: 'accepted',
          terminal: false, goalCompleted: false, evidence: { nativeId: id, text: 'Accepted by the Minecraft executor.' } } };
        this.advance();
      });
      return {
        ...(typeof outcome === 'string' ? { text: outcome } : outcome),
        ...(this.receipt && this.receipt.nativeId === admitted ? { execution: this.receipt.execution } : {}),
      };
    } finally {
      this.pendingCalls--;
    }
  }

  task(kind: string, id: string) {
    return kind === 'task' && this.receipt?.execution.id === id ? this.receipt.execution : null;
  }

  async events({ run, after, waitMs }: { run: string; after: number; waitMs: number }, signal: AbortSignal) {
    if (run !== this.journal.run) throw new Error('Minecraft body run changed');
    signal.throwIfAborted();
    if (this.cursor <= after) {
      const timeout = AbortSignal.timeout(waitMs);
      try { await once(this.changes, 'change', { signal: AbortSignal.any([signal, timeout]) }); }
      catch (error) { if (signal.aborted || !timeout.aborted) throw error; }
    }
    return { nextCursor: this.cursor };
  }

  pendingBarrier(): null { return null; }

  acknowledgeBarrier(): void {}

  private readToolHelp(args: Record<string, unknown>): ToolOutcome {
    const tool = this.options.tools().find(entry => entry.name === args.name);
    if (!tool) return { failed: true, text: 'Choose a mounted Minecraft tool.' };
    if (tool.name !== 'mc_do' && tool.name !== 'mc_scout') {
      return { text: JSON.stringify({ description: tool.description, parameters: tool.parameters }) };
    }
    const scout = tool.name === 'mc_scout';
    const names = scout ? SCOUT_SKILL_NAMES : SKILL_NAMES;
    if (typeof args.skill !== 'string') return {
      text: `${tool.description}\nSkills: ${names.join(', ')}. Ask mc_tool_help for a named skill to see how to call it.`,
    };
    const help = minecraftSkillHelp(args.skill, scout);
    if (!help) return { failed: true, text: `Unknown skill for ${tool.name}. Available: ${names.join(', ')}.` };
    return { text: `${help}\nUse the skill object inside ${tool.name}.steps. Coordinates use [x,y,z]; items and blocks use Minecraft IDs.` };
  }

  private advance(): void {
    this.cursor++;
    this.changes.emit('change');
  }
}

export async function createConnectedWorker(config: ConnectedWorkerConfig, options: WorkerPortOptions) {
  const root = process.env.CORTICO_MINECRAFT_SDK_ROOT;
  if (!root || !isAbsolute(root)) throw new Error('Minecraft worker requires CORTICO_MINECRAFT_SDK_ROOT');
  const requireSdk = createRequire(join(root, 'package.json'));
  let sdk: WorkerSdk;
  try { sdk = await import(pathToFileURL(requireSdk.resolve('agent-mc-world/client')).href) as WorkerSdk; }
  catch { throw new Error('Minecraft worker SDK could not be loaded'); }
  const apiKey = config.modelSecret ? process.env[config.modelSecret] : undefined;
  if (config.modelSecret && !apiKey) throw new Error('Minecraft worker model credential is missing');
  const decide = sdk.createResponsesTaskDecider({ model: config.model, url: config.modelUrl,
    apiKey, reasoningEffort: config.reasoningEffort });
  const body = new ConnectedWorkerBody(options);
  const worker = new sdk.MinecraftTaskWorker(body, { decide: (input, signal) => decide(input, body.decisionSignal(signal)) });
  const tool = sdk.createMinecraftTaskAgentTool(worker, { currentRun: () => body.journal.run, onSettled: options.settled });
  return { tool: { ...MINECRAFT_WORKER_TOOL, handler: tool.handler }, onSpawn: () => body.onSpawn(),
    onDisconnect: () => body.onDisconnect(), onTaskReport: (report: TaskReport) => body.onTaskReport(report),
    async close() { body.onDisconnect(); await worker.close(); } };
}
