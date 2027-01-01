import { resolve } from 'node:path';
import type { BotDefinition, BotParts } from 'cortico/bot.ts';
import type { ConfigGroup, CoreConfig, World } from 'cortico/core/types.ts';
import type { LoadedConfig } from 'cortico/deploy.ts';
import { CORE_DEFAULTS } from 'cortico/core/config.ts';
import { describeTools, type WorldDeclaration, type WorldSection } from 'cortico/world.ts';
import type { ConsoleConfigSection } from 'cortico/worlds/console/config.ts';
import type { BilibiliConfigSection } from 'cortico/worlds/bilibili/config.ts';
import type { MinecraftConfigSection } from 'cortico/worlds/minecraft/config.ts';
import { CORTIV_TOOL_DECLS, CortiV, DEFAULT_DREAM_POLICY, type CognitionPolicy, type DreamPolicy } from './persona/persona.ts';
import { CORMINI_TOOL_SUMMARIES, type ContextStagePolicy } from '../cormini/persona/persona.ts';
import { contextStageConfigGroup } from '../cormini/persona/config.ts';
import { readTextFile } from 'cortico/core/util.ts';
import { performanceFeed } from './performance-feed.ts';
import { DEFAULT_REFLECTION_POLICY, type ReflectionPolicy } from './persona/periodicReflection.ts';

const HERE = resolve(import.meta.dirname);

/** 存在方式自述的源文件;WebUI「Persona」页可编辑,重载前缀即生效。 */
const ORIENTATION_FILE = resolve(HERE, 'persona/ORIENTATION.md');

/**
 * 这个Persona为之设计的渠道。实现由启动器并进来(仓内目录加扩展),哪些挂载由 config.json 的
 * `worlds.<id>.enabled` 决定,WebUI 可热切;`vtuber` 与 `asr` 是扩展包,没装时是灰卡。
 */
const DECLARES: readonly WorldDeclaration[] = ['console', 'vtuber', 'bilibili', 'asr', 'minecraft', 'pvz', 'canvas'];

/**
 * 上下文与交接容量配置归Persona，WebUI 表单与 bots/cormini/persona/config.ts 共用。
 * 这里取 id 与取值范围;页面上的文案按请求语言另行生成(见 configGroups)。
 */
export const CORTIV_CONTEXT_CONFIG_GROUP: ConfigGroup = contextStageConfigGroup('cortiv', 'zh');

/** 关闭后台构思时，World 的 cognition 句柄不可用。 */
export const CORTIV_COGNITION_CONFIG_GROUP: ConfigGroup = {
  id: 'cortiv-cognition',
  owner: 'persona',
  schema: {
    type: 'object',
    title: '后台构思(代想)',
    description:
      '允许 World 请求后台构思并接收结果。同一时刻处理一项，前台继续运行；费用与用量记入「代想」session。',
    properties: {
      'cognition.enabled': {
        type: 'boolean',
        title: '允许 World 请托后台思考',
        'x-hot': true,
        description:
          '允许 World 请求后台构思，例如 Minecraft 蓝图设计。每项最多 8 轮，整体 15 分钟。',
      },
      'cognition.contextMode': {
        type: 'string', enum: ['inherit', 'task'], 'x-hot': true,
        title: '后台构思的上下文',
        description: 'inherit：继承主会话与工作区工具。task：只发送本次任务及其指定的 World 工具。',
      },
      'cognition.provider': {
        type: 'string', nullable: true, 'x-hot': true, title: '后台构思专用端点',
        description: 'task 模式下可填写已有端点的实例名。留空使用当前端点。',
      },
    },
  },
};

/** 无人说话或没有外部事件时的主动节律配置。 */
export const CORTIV_RHYTHM_CONFIG_GROUP: ConfigGroup = {
  id: 'cortiv-rhythm',
  owner: 'persona',
  schema: {
    type: 'object',
    title: '主动唤醒节律',
    description: '控制冷场、夜晚或没有新事件时多久主动唤醒一次。',
    properties: {
      'tick.intervalMinutes': {
        type: 'number',
        title: '安静唤醒间隔',
        minimum: 1,
        maximum: 180,
        nullable: true,
        'x-suffix': 'min',
        'x-hot': true,
        description: '没有外部事件时的基础心跳间隔（分钟）；留空关闭心跳。',
      },
      'tick.maxBackoff': {
        type: 'number',
        title: '最长空拍倍率',
        minimum: 1,
        maximum: 64,
        'x-suffix': '×',
        'x-hot': true,
        description: '连续空拍时逐步延长唤醒间隔，最长为基础间隔乘以该倍率。',
      },
    },
  },
};

export const CORTIV_DREAM_CONFIG_GROUP: ConfigGroup = {
  id: 'cortiv-dream',
  owner: 'persona',
  schema: {
    type: 'object',
    title: '交接后台整理',
    description: '调节可选的后台记忆整理。每次交接仍立即保存笔记并继续主会话。',
    properties: {
      'dream.provider': {
        type: 'string', nullable: true, 'x-hot': true, title: '后台整理专用模型端点',
        description: '填写已有端点的实例名（推荐长上下文高思考模型）；留空沿用主对话端点。',
      },
      'dream.minIntervalMinutes': {
        type: 'number', minimum: 0, maximum: 1440, nullable: true, 'x-hot': true,
        title: '起次间隔（分钟）',
        description: '按后台整理开始时间计算，0 为每次交接都整理，留空关闭后台整理。',
      },
      'dream.idleIntervalMinutes': {
        type: 'number', minimum: 5, maximum: 1440, nullable: true, 'x-hot': true,
        title: '空闲兜底间隔（分钟）',
        description: '长时间未触发交接时，在总线空闲且有新事件游标时触发后台整理；留空关闭。',
      },
      'dream.worldTools': {
        type: 'array', 'x-hot': true,
        title: '允许整理的 World 工具白名单',
        description: '仅填写记忆或目标管理类非行动工具名（如 mc_memory、mc_goal）。',
      },
      'dream.maxRounds': {
        type: 'integer', minimum: 2, maximum: 24, 'x-hot': true, title: '整理轮数上限',
      },
      'dream.maxTranscriptChars': {
        type: 'integer', minimum: 2000, maximum: 240000, 'x-hot': true, title: '交接记录字符上限',
        description: '低于 240000 时优先保留近期内容，按实际时间顺序送达。',
      },
    },
  },
};

export const CORTIV_REFLECTION_CONFIG_GROUP: ConfigGroup = {
  id: 'cortiv-reflection',
  owner: 'persona',
  schema: {
    type: 'object',
    title: '证据复盘',
    description: '来自同一连接的结构化终态足够时，后台产生带证据引用的待验证候选。',
    properties: {
      'reflection.provider': {
        type: 'string', nullable: true, 'x-hot': true, title: '复盘专用模型端点',
        description: '填写已有端点的实例名；留空关闭，不切换主对话端点。',
      },
      'reflection.source': { type: 'string', 'x-hot': true, title: '来源 ID' },
      'reflection.eventType': { type: 'string', 'x-hot': true, title: '终态事件类型' },
      'reflection.minIntervalMinutes': {
        type: 'number', minimum: 90, maximum: 1440, 'x-hot': true, title: '起次间隔（分钟）',
      },
    },
  },
};

export interface CortiVConfig extends CoreConfig {
  /** 阶段长度三项归Persona,摘思维链与首轮对话两项归 core;同住 context 段。 */
  context: CoreConfig['context'] & ContextStagePolicy;
  rounds: { soft: number; hard: number };
  cognition: { enabled: boolean } & CognitionPolicy;
  dream: DreamPolicy;
  reflection: ReflectionPolicy;
  tick: {
    /** null disables baseline wakeups. */
    intervalMinutes: number | null;
    maxBackoff: number;
  };
  worlds: {
    console: ConsoleConfigSection;
    /** 外部包 `cortico-world-vtuber` 的段:形状归那个包,Persona只知道它在。 */
    vtuber: WorldSection & Record<string, unknown>;
    bilibili: BilibiliConfigSection;
    minecraft: MinecraftConfigSection;
    /** 扩展包 `cortico-world-pvz` 的段,同上。 */
    pvz: WorldSection & Record<string, unknown>;
    /** 扩展包 `cortico-world-asr` 的段,同上。 */
    asr: WorldSection & Record<string, unknown>;
    /** 扩展包 `cortico-world-canvas` 的段,同上。 */
    canvas: WorldSection & Record<string, unknown>;
  };
}

function build(loaded: LoadedConfig<CortiVConfig>, worlds: World[]): BotParts<CortiVConfig> {
  const cfg = loaded.config;
  const gamePerformance = performanceFeed(worlds, () => cfg.worlds.minecraft?.performanceActivity?.enabled === true);
  const boundedContext = process.env.CORTICO_CORMY_CONTEXT_BUDGET === '1';

  // CortiV(可缇Corti):直播 memory 系统(观众档案首见唤起/软边界速记/交接后并行梦)
  // 是类自身的行为,不走构造开关。
  const persona = new CortiV({
    memoryDir: loaded.memoryDir,
    context: () => cfg.context,
    rounds: { ...cfg.rounds },
    seedConstitution: readTextFile(resolve(HERE, 'persona/CONSTITUTION.seed.md')),
    worlds: worlds,
    // Persona把它自报为可编辑的静态前缀源(Persona卡),前缀也从它现读。
    orientationFile: ORIENTATION_FILE,
    // 部署侧的自述覆盖:存在就用它,WebUI 保存也落到那边(见 PromptDocDecl.deploymentPath)。
    orientationOverrideFile: resolve(loaded.rootDir, 'prompts', 'ORIENTATION.md'),
    // 首轮对话是部署者自己写的,与 ORIENTATION 覆盖同住 prompts/;代码包不带。
    firstTurnDir: resolve(loaded.rootDir, 'prompts'),
    boundedContext,
    // 现读:WebUI 上关掉,下一次 World 来请托时句柄就已经不在了(不用重启)。
    cognitionEnabled: () => cfg.cognition.enabled,
    cognitionPolicy: () => cfg.cognition,
    dreamPolicy: () => cfg.dream,
    reflectionPolicy: () => cfg.reflection,
    tickDelayMs: () =>
      cfg.tick.intervalMinutes === null || cfg.tick.intervalMinutes <= 0
        ? null
        : cfg.tick.intervalMinutes * 60_000,
    tickMaxBackoff: () => cfg.tick.maxBackoff,
  });

  return {
    persona,
    onStart: () => {
      persona.startRhythm();
      gamePerformance.start();
    },
    onStop: () => {
      gamePerformance.stop();
      persona.stopRhythm();
    },
    webUi: {
      configGroups: (language) => [
        contextStageConfigGroup('cortiv', language),
        CORTIV_RHYTHM_CONFIG_GROUP,
        CORTIV_COGNITION_CONFIG_GROUP,
        CORTIV_DREAM_CONFIG_GROUP,
        CORTIV_REFLECTION_CONFIG_GROUP,
      ],
      onConfigSaved: (groupId) => {
        if (groupId === CORTIV_RHYTHM_CONFIG_GROUP.id) persona.refreshRhythm();
      },
      // 阶段预算与软预警线(控制台页上下文圈的分母与黄线);计数与物理上限由 core 报
      status: () => ({ context: { maxTokens: cfg.context.maxTokens, softRatio: cfg.context.softRatio } }),
    },
  };
}

const definition: BotDefinition<CortiVConfig> = {
  id: 'cortiv',
  // 记忆系统与 Cormini 同一套(工作区即记忆,Git 记账)。
  memoryName: 'GitMem',
  declares: DECLARES,
  defaults: () => ({
    ...CORE_DEFAULTS,
    displayName: '可缇Corti',
    // 端点表是全局部署事实(`<部署根>/providers/`),不归代码包。
    providers: {},
    web: { port: 7789, theme: 'navigator' },
    paths: { memory: 'workspace', data: 'data' },
    batching: { ...CORE_DEFAULTS.batching },
    // 交接阈值(塞满多少就交接)。这只是**层 2 建议值** —— config.json 的 context 段
    // 压过它(deploy.ts 的四层深合并),WebUI「可缇Corti → 参数」改的也是那一份。
    // 别把它跟 provider 那份 spec 的 contextWindow(模型物理窗口)或 maxTokens
    // (单轮生成上限)搞混:那两样归 provider,Persona拿不到。
    context: { maxTokens: 112000, keepRatio: 1 / 4, softRatio: 0.85, firstTurn: false, ...CORE_DEFAULTS.context },
    tick: { intervalMinutes: 5, maxBackoff: 2 },
    // 默认开:蓝图设计就走这条,关掉它 Minecraft 那边的 design 只能如实拒收。
    cognition: { enabled: true, contextMode: 'inherit', provider: null },
    dream: { ...DEFAULT_DREAM_POLICY },
    reflection: { ...DEFAULT_REFLECTION_POLICY },
    rounds: { soft: 6, hard: 12 },
    // World 段不在这里:实现的默认值由启动器补。人格身份与演出选择
    // (`minecraft.username`、`vtuber.delayedSources`、要不要开视觉)在
    // bots/cortiv/worlds/<id>/config.json,本机事实(凭证、程序路径、设备、开没开)
    // 在这份部署的 config.json。
  } as unknown as CortiVConfig),
  build,
  describe: {
    tools: describeTools(CORTIV_TOOL_DECLS, {
      ...CORMINI_TOOL_SUMMARIES,
      git_log: { zh: '看工作区某个文件或整个工作区的修改历史。', en: 'Lists the edit history of a workspace file or of the whole workspace.' },
      git_show: { zh: '读某个文件在旧版本里的内容。', en: 'Reads a file as it was at an earlier version.' },
      shared_plan: {
        zh: '按同场原话记下、暂缓或结束约定，只有再遇或交接时才回想。',
        en: 'Records or retires a shared plan grounded in the latest public conversation.',
      },
      recall_viewer: {
        zh: '按 id 或名字调出一位观众的档案。',
        en: "Looks up a viewer's file by id or by name.",
      },
    }),
    memory: {
      form: {
        zh: '工作区里的文本文件,每次写入提交进 git;观众档案按来源与 id 分文件存,观众出现时自动带出档案首行;交接后由后台整理更新档案。',
        en: "Text files in a workspace, each write committed to git; viewer files are kept per source and id, and a file's first line is brought in when that viewer shows up; background consolidation after a handoff updates the files.",
      },
    },
  },
};

export default definition;
