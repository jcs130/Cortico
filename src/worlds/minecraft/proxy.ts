/** 主进程中的 Minecraft World 代理。游戏连接、执行器和客户端管理在引擎子进程；此处给出静态声明,子进程没起时直接读写它落盘的文件。 */
import { nowIso, SYSTEM_TIMEZONE, readTextFile } from '../../core/util.ts';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunPhase, WorldHost, WorldWebUiDecl, ToolDef } from '../../core/types.ts';
import { EngineProxy } from '../../world-engine/proxy.ts';
import { connectedServicesToolDecls } from './connected-services.ts';
import { MINECRAFT_WORKER_TOOL } from './connected-worker.ts';
import type { PerformanceActivity } from './performance-activity.ts';
import { COGNITION_ABSENT, minecraftPanelDecls, minecraftStorageDecls, MINECRAFT_TOOL_DECLS, type MinecraftWorldOptions } from './world.ts';
import {
  minecraftClientConfigGroup, minecraftConfigGroup, minecraftPlayerConfigGroup, minecraftRhythmConfigGroup, PLAYER_VISION_NOTICE, serverModeOf,
  type MinecraftConfigSection,
} from './config.ts';
import type { Language } from '../../core/language.ts';
import { text } from './strings.ts';
import type { EngineInit, EngineState } from './engine-ipc.ts';
import { loadExplored, renderExploredLedger } from './explored.ts';
import { loadPolicy, renderPolicyEnv } from './policy.ts';
import { worldEnvLine, worldIdentityOf } from './server-config.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
const CAMERA_NOTE_FILE = fileURLToPath(new URL('./ENV_PROMPT_CAMERA.md', import.meta.url));
const CHILD_ENTRY = fileURLToPath(new URL('./engine-child.ts', import.meta.url));
/** 引擎子进程 `--import` 它,依赖的源码补丁在 mineflayer 加载前装好 */
const DEPENDENCY_PATCHES_URL = new URL('./dependency-patches.ts', import.meta.url).href;

/** 工具 RPC 超时。 */
const RPC_TIMEOUT_MS = 150_000;
const PANEL_RPC_TIMEOUT_MS = 150_000;
/** 初始化确认只表示请求已受理，不等待游戏连接完成。 */
const INIT_TIMEOUT_MS = 30_000;

export class MinecraftWorldProxy extends EngineProxy<MinecraftConfigSection, EngineInit, EngineState> {
  readonly id = 'minecraft';

  protected readonly label = 'Minecraft';
  protected readonly entry = CHILD_ENTRY;
  protected readonly execArgv = ['--import', DEPENDENCY_PATCHES_URL];
  protected readonly timeouts = { toolMs: RPC_TIMEOUT_MS, panelMs: PANEL_RPC_TIMEOUT_MS, initMs: INIT_TIMEOUT_MS };

  private readonly serviceTools: readonly Omit<ToolDef, 'handler'>[];

  constructor(private readonly opts: MinecraftWorldOptions) {
    super({ cfg: opts.cfg, acceptsMimes: ['image/png'], ...(opts.timezone ? { timezone: opts.timezone } : {}) });
    this.serviceTools = connectedServicesToolDecls(opts.cfg);
  }

  protected override cancellableTool(name: string): boolean {
    return name === 'mc_svc' || name === 'mc_review_view';
  }

  protected override readBlob(host: WorldHost, handle: string): ReturnType<WorldHost['blob']> {
    if (!this.serviceTools.some(tool => tool.name === 'mc_svc') || typeof handle !== 'string'
      || !handle.length || handle.length > 300) return null;
    const blob = host.blob(handle);
    return blob && /^audio\/(wav|x-wav|wave)$/.test(blob.mime) && blob.bytes.length <= 4 * 1024 * 1024 ? blob : null;
  }

  onRunPhase({ state, round, enteredAt }: RunPhase): void {
    if (this.opts.cfg.connectedServicesProfileFile) {
      this.cast({ kind: 'run-phase', phase: { state, round, enteredAt } });
    }
  }

  async readPerformanceActivity(): Promise<PerformanceActivity | null> {
    if (!this.opts.cfg.performanceActivity?.enabled || !this.ready || this.stopping) return null;
    try {
      this.pushConfigIfChanged();
      return await this.rpc({ kind: 'performance-activity' }, 800) as PerformanceActivity | null;
    } catch {
      // A missing sample is not authorization to start a performance.
      return null;
    }
  }

  protected init(cfg: MinecraftConfigSection): EngineInit {
    return {
      timezone: this.opts.timezone ?? SYSTEM_TIMEZONE,
      botName: this.opts.botName ?? 'bot',
      dataDir: this.opts.dataDir ?? null,
      cfg,
    };
  }

  /**
   * 前缀从子进程持有的落盘文件读取探索摘要与常驻规则。世界身份取子进程按当前连接目标算的
   * 那一行;子进程还没报状态时按配置算。快照锚点由子进程设置。
   */
  envPromptVars(): Record<string, string> {
    const { cfg } = this.opts;
    const local = serverModeOf(cfg.serverMode, cfg.local.serverDir) === 'local';
    return {
      'minecraft.world': (this.state?.worldLine ?? worldEnvLine(worldIdentityOf(local ? cfg.local.serverDir : '', `${cfg.host}:${cfg.port}`)))
        + (cfg.playerVisionOnly ? PLAYER_VISION_NOTICE : ''),
      'minecraft.explored': renderExploredLedger(loadExplored(this.storageFileOf('minecraft-explored'))),
      'minecraft.policy': renderPolicyEnv(loadPolicy(this.storageFileOf('minecraft-policy'))),
      'minecraft.camera': this.opts.cfg.client.enabled
        ? readTextFile(CAMERA_NOTE_FILE).trim()
        : '',
    };
  }

  tools(): ToolDef[] {
    const native = this.opts.cfg.controlMode === 'worker'
      ? [...MINECRAFT_TOOL_DECLS, MINECRAFT_WORKER_TOOL]
      : MINECRAFT_TOOL_DECLS;
    return this.proxiedTools([...native, ...this.serviceTools], (name, message) => `[${name} 失败] 引擎进程不可用:${message}`);
  }

  /** 灯、徽标、链接取子进程按这次请求的界面语言报上的那份;面板调用把语言带给子进程。 */
  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const t = text(language);
    const cached = this.statusDecl(language);
    return {
      label: t.label,
      lamps: cached?.lamps ?? [this.engineForked
        ? { label: t.engine, state: 'loading' as const, hint: t.engineStarting }
        : { label: t.engine, state: 'offline' as const, hint: t.notStarted }],
      badges: cached?.badges ?? [
        { label: t.engine, value: this.engineForked ? t.engineStarting : t.notStarted, tone: 'off' },
      ],
      panels: [...minecraftPanelDecls(language)],
      invoke: (panel, method, args) => this.panelCall(panel, method, args, language),
      promptDocs: [
        {
          key: 'worlds.minecraft.envPrompt',
          title: t.envPromptTitle,
          description: t.envPromptDescription,
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'minecraft.world', description: t.worldVar },
            { name: 'minecraft.explored', description: t.exploredVar },
            { name: 'minecraft.policy', description: t.policyVar },
            { name: 'minecraft.camera', description: t.cameraVar, multiline: true },
          ],
        },
        {
          key: 'worlds.minecraft.cameraNote',
          title: t.cameraNoteTitle,
          description: t.cameraNoteDescription,
          path: CAMERA_NOTE_FILE,
        },
      ],
      storage: minecraftStorageDecls(language).map((d) => this.storagePart(d, language, {
        stat: () => this.storageStatOffline(d.key),
        clear: () => this.storageClearOffline(d.key),
      })),
      links: cached?.links ?? [],
      config: [
        minecraftConfigGroup(language),
        minecraftRhythmConfigGroup(language),
        minecraftClientConfigGroup(language),
        minecraftPlayerConfigGroup(language),
      ],
    };
  }

  private storageFileOf(key: string): string | null {
    if (!this.opts.dataDir) return null;
    if (key === 'minecraft-chests') return join(this.opts.dataDir, 'minecraft-chests.json');
    if (key === 'minecraft-deaths') return join(this.opts.dataDir, 'minecraft-deaths.json');
    if (key === 'minecraft-explored') return join(this.opts.dataDir, 'minecraft-explored.json');
    if (key === 'minecraft-policy') return join(this.opts.dataDir, 'minecraft-policy.json');
    if (key === 'minecraft-blueprints') return join(this.opts.dataDir, 'minecraft-blueprints.json');
    return null;
  }

  private storageStatOffline(key: string): string {
    const file = this.storageFileOf(key);
    if (!file || !existsSync(file)) return '(无文件)';
    try {
      return `${(statSync(file).size / 1024).toFixed(1)}KB(引擎未启动)`;
    } catch {
      return '(读不了)';
    }
  }

  /** 引擎没起时直接清理落盘文件。 */
  private storageClearOffline(key: string): string {
    const file = this.storageFileOf(key);
    if (!file || !existsSync(file)) return '没有落盘文件,无需清除';
    writeFileSync(file, '{}\n', 'utf8');
    return '已清空(引擎未启动,直清文件)';
  }

  protected onCrash(): void {
    this.host?.pushEvent(
      {
        ts: nowIso(this.opts.timezone ?? SYSTEM_TIMEZONE),
        source: this.id,
        type: 'minecraft.event',
        text: '[Minecraft] 游戏引擎崩了,正在自动重启;重新连上之前,游戏里的动作都不会生效。',
        senderKey: 'minecraft',
      },
      { trigger: 'flush' },
    ).catch(() => {  });
  }

  protected cognitionAbsent(): string {
    return `${COGNITION_ABSENT}(问的时候句柄已经不在了)`;
  }
}
