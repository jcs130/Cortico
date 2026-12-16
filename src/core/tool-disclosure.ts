/**
 * 渐进式工具披露与场景路由（KV-Cache 安全）。
 *
 * 设计原则：
 * 1. Layer 1（当前场景高频工具）在 session/交接边界一次性固定到 `tools[]`，单轮内绝不动态改写 `tools[]`，
 *    确保 vLLM / 上游 LLM 的前缀 KV 缓存命中率不受损。
 * 2. Layer 2（低频工具与非活跃 World 环境手册）从静态前缀摘出，只在 system 末尾保留极短的分组目录；
 *    模型需要时通过 `tool_catalog` 在 tail 上下文按需展开参数/手册，并用 `call_deferred_tool` 执行。
 * 3. 若模型凭习惯直接调用已下沉工具名，主循环亦可透明回退执行，避免无谓的 UNKNOWN_TOOL 失败。
 */
import type {
  ToolCallContext,
  ToolDef,
  ToolDisclosureConfig,
  ToolDisclosureScene,
  ToolOutcome,
  ToolSchema,
  WorldPrefixContext,
} from './types.ts';

/** Request-local restriction on one declared string enum. Never widen a contract,
 * mutate the batch catalogue or take a schema from a tool response. If a World
 * loses its state, the original handler still guards every dispatched call. */
export function restrictChoices<T extends ToolSchema>(tool: T, restriction: ReturnType<NonNullable<ToolDef['unavailableChoices']>>): T {
  if (!restriction || typeof restriction.property !== 'string' || !Array.isArray(restriction.values)
      || !restriction.values.length || !restriction.values.every(v => typeof v === 'string')) return tool;
  const { property, values } = restriction;
  const properties = tool.parameters.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)
    || !Object.hasOwn(properties, property)) return tool;
  const field = (properties as Record<string, unknown>)[property];
  if (!field || typeof field !== 'object' || Array.isArray(field)) return tool;
  const schema = field as Record<string, unknown>;
  if (schema.type !== 'string' || !Array.isArray(schema.enum) || !schema.enum.every(v => typeof v === 'string')) return tool;
  if (Object.keys(schema).some(k => !['type','enum','title','description','default','const'].includes(k))) return tool;
  const remaining = schema.enum.filter(v => !values.includes(v));
  // Never manufacture an unsatisfiable schema or contradict a constant/default.
  if (!remaining.length || remaining.length === schema.enum.length ||
      ['default', 'const'].some(k => Object.hasOwn(schema,k) && !remaining.some(v => v === schema[k]))) return tool;
  return { ...tool, parameters: { ...tool.parameters,
    properties: { ...properties, [property]: { ...schema, enum: remaining } } } };
}

export const TOOL_CATALOG_NAME = 'tool_catalog';
export const CALL_DEFERRED_TOOL_NAME = 'call_deferred_tool';
export const SWITCH_SCENE_TOOL_NAME = 'switch_scene';

export type ResolvedDisclosureScene = Exclude<ToolDisclosureScene, 'auto'>;

export interface DisclosureSceneContext {
  overrideScene?: ResolvedDisclosureScene | null;
  worldHints?: ReadonlyMap<string, ResolvedDisclosureScene>;
}

export interface NormalizedDisclosureConfig {
  enabled: boolean;
  scene: ToolDisclosureScene;
  alwaysActive: string[];
  alwaysDeferred: string[];
  deferWorldPrompts: string[];
  coreTools: string[];
}

export const DEFAULT_DISCLOSURE_CONFIG: Readonly<NormalizedDisclosureConfig> = {
  enabled: false,
  scene: 'auto',
  alwaysActive: [],
  alwaysDeferred: [],
  deferWorldPrompts: [],
  coreTools: [],
};

const MC_WORLD_IDS = new Set(['mc-task-agent', 'minecraft', 'mymc']);

export function canSwitchDisclosureScene(cfg: NormalizedDisclosureConfig, visibleIds: ReadonlySet<string>): boolean {
  return cfg.enabled && cfg.scene === 'auto' && [...visibleIds].some((id) => MC_WORLD_IDS.has(id));
}

/** 场景核心工具白名单（按实际已挂载工具取交集）。 */
const MC_LIVE_CORE_TOOLS: readonly string[] = [
  'mc_do',
  'mc_worker',
  'mc_observe',
  'mc_review_view',
  'mc_bag',
  'mc_queue',
  'mc_stop',
  'mc_escape',
  'mc_memory',
  'mc_options',
  'mc_policy',
  'mc_map',
  'mc_view_map',
  'mc_chat',
  'mc_command',
  'mc_tool_help',
  'mymc_do',
  'mymc_worker',
  'mymc_observe',
  'mymc_review_view',
  'mymc_bag',
  'mymc_queue',
  'mymc_stop',
  'mymc_escape',
  'mymc_memory',
  'mymc_options',
  'mymc_policy',
  'mymc_map',
  'mymc_view_map',
  'mymc_chat',
  'mymc_command',
  'mymc_tool_help',
  'avatar_voice',
  'recall_viewer',
  'read_file',
  'end_turn',
];

const MC_BUILDING_EXTRA_TOOLS: readonly string[] = [
  'mc_blueprint',
  'mc_blueprint_submit',
  'mc_check',
  'mc_analyze',
  'mc_review_view',
  'mc_map',
  'mc_window',
  'mymc_blueprint',
  'mymc_blueprint_submit',
  'mymc_check',
  'mymc_analyze',
  'mymc_review_view',
  'mymc_map',
  'mymc_window',
];

// These stay callable through disclosure while building, but their schemas
// need not occupy the construction request's stable tool prefix.
const MC_BUILDING_DEFERRED_TOOLS = new Set(['mc_view_map', 'mymc_view_map', 'append_file']);

const CHAT_STREAM_CORE_TOOLS: readonly string[] = [
  'avatar_voice',
  'avatar_music',
  'avatar_control',
  'bilibili_set_announcement',
  'recall_viewer',
  'read_file',
  'append_file',
  'end_turn',
];

const SCENE_DEFAULT_DEFERRED_WORLDS: Record<ResolvedDisclosureScene, readonly string[]> = {
  'mc-live': ['aigc', 'desktop-pet', 'console'],
  'mc-building': ['aigc', 'desktop-pet', 'console'],
  'chat-stream': ['console', 'desktop-pet'],
  custom: [],
};

const PACK_METADATA: Readonly<Record<string, { label: string; worlds?: readonly string[]; order: number }>> = {
  'mc-building': { label: 'MC 建筑蓝图与审视', order: 10 },
  'mc-advanced': { label: 'MC 目标/脚本/策略/进阶', order: 20 },
  'mc-voice': { label: 'MC 游戏内近距语音', order: 30 },
  'stage-media': { label: '舞台动作/唱歌/AIGC创作', worlds: ['aigc', 'avatar-stage'], order: 40 },
  'desktop-pet': { label: '桌宠互动', worlds: ['desktop-pet'], order: 50 },
  'stream-extra': { label: '直播间/控制台/观众', worlds: ['bilibili', 'console'], order: 60 },
  'workspace-extra': { label: '工作区高级文件与Git', order: 70 },
  other: { label: '其他扩展工具', order: 90 },
};

const MC_BUILDING_TOOLS = new Set([
  'mc_blueprint', 'mc_blueprint_submit', 'mc_check', 'mc_analyze', 'mc_review_view', 'mc_map', 'mc_window',
  'mymc_blueprint', 'mymc_blueprint_submit', 'mymc_check', 'mymc_analyze', 'mymc_review_view', 'mymc_map', 'mymc_window',
]);

const MC_VOICE_TOOLS = new Set(['mc_svc', 'mc_voice', 'mymc_svc', 'mymc_voice']);

const WORKSPACE_EXTRA_TOOLS = new Set([
  'write_file', 'edit_file', 'append_file', 'delete_file', 'move_file',
  'list_files', 'glob_files', 'grep_files', 'save_blob',
  'git_log', 'git_show',
]);

function cleanStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim());
}

export function normalizeDisclosureConfig(raw?: Partial<ToolDisclosureConfig>): NormalizedDisclosureConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_DISCLOSURE_CONFIG };
  const scene: ToolDisclosureScene =
    raw.scene === 'mc-live' || raw.scene === 'chat-stream' || raw.scene === 'mc-building' || raw.scene === 'custom'
      ? raw.scene
      : 'auto';
  return {
    enabled: raw.enabled === true,
    scene,
    alwaysActive: cleanStringArray(raw.alwaysActive),
    alwaysDeferred: cleanStringArray(raw.alwaysDeferred),
    deferWorldPrompts: cleanStringArray(raw.deferWorldPrompts),
    coreTools: cleanStringArray(raw.coreTools),
  };
}

export function resolveDisclosureScene(
  cfg: NormalizedDisclosureConfig,
  visibleWorldIds: ReadonlySet<string>,
  context?: DisclosureSceneContext,
): ResolvedDisclosureScene {
  if (cfg.scene !== 'auto') return cfg.scene;
  const hasMc = [...visibleWorldIds].some((id) => MC_WORLD_IDS.has(id));
  const override = context?.overrideScene;
  if (override && (hasMc || (override !== 'mc-live' && override !== 'mc-building'))) {
    return override;
  }
  if (hasMc) {
    if ([...visibleWorldIds].some((id) => MC_WORLD_IDS.has(id) && context?.worldHints?.get(id) === 'mc-building')) {
      return 'mc-building';
    }
    return 'mc-live';
  }
  return 'chat-stream';
}

export function resolveDeferredWorldIds(
  cfg: NormalizedDisclosureConfig,
  scene: ResolvedDisclosureScene,
  visibleWorldIds: ReadonlySet<string>,
): Set<string> {
  if (!cfg.enabled) return new Set();
  const candidates = cfg.deferWorldPrompts.length > 0
    ? cfg.deferWorldPrompts
    : SCENE_DEFAULT_DEFERRED_WORLDS[scene];
  const out = new Set<string>();
  for (const id of candidates) {
    if (visibleWorldIds.has(id)) out.add(id);
  }
  return out;
}

export function classifyToolPack(name: string, ownerWorldId?: string): string {
  if (MC_BUILDING_TOOLS.has(name)) return 'mc-building';
  if (MC_VOICE_TOOLS.has(name)) return 'mc-voice';
  if (name === 'mc_desktop_result' || name.startsWith('pet_') || ownerWorldId === 'desktop-pet') return 'desktop-pet';
  if (name.startsWith('mc_') || name.startsWith('mymc_') || (ownerWorldId && MC_WORLD_IDS.has(ownerWorldId))) {
    return 'mc-advanced';
  }
  if (name.startsWith('avatar_') || name.startsWith('aigc_') || ownerWorldId === 'avatar-stage' || ownerWorldId === 'aigc') {
    return 'stage-media';
  }
  if (name.startsWith('bilibili_') || name.startsWith('console_') || name === 'recall_viewer'
    || ownerWorldId === 'bilibili' || ownerWorldId === 'console') {
    return 'stream-extra';
  }
  if (WORKSPACE_EXTRA_TOOLS.has(name)) return 'workspace-extra';
  return ownerWorldId ? `world:${ownerWorldId}` : 'other';
}

export interface ToolPackEntry {
  id: string;
  label: string;
  tools: ToolDef[];
  deferredWorlds: string[];
}

export interface PartitionedTools {
  scene: ResolvedDisclosureScene;
  active: ToolDef[];
  deferred: ToolDef[];
  packs: ToolPackEntry[];
}

function coreToolSetForScene(scene: ResolvedDisclosureScene, cfg: NormalizedDisclosureConfig): Set<string> {
  const base =
    scene === 'mc-live' ? MC_LIVE_CORE_TOOLS
      : scene === 'mc-building' ? [
        ...MC_LIVE_CORE_TOOLS.filter(name => !MC_BUILDING_DEFERRED_TOOLS.has(name)),
        ...MC_BUILDING_EXTRA_TOOLS,
      ]
        : scene === 'chat-stream' ? CHAT_STREAM_CORE_TOOLS
          : [...cfg.coreTools, 'end_turn'];
  const set = new Set<string>(base);
  for (const name of cfg.alwaysActive) set.add(name);
  for (const name of cfg.alwaysDeferred) {
    if (name !== 'end_turn' && name !== TOOL_CATALOG_NAME && name !== CALL_DEFERRED_TOOL_NAME && name !== SWITCH_SCENE_TOOL_NAME) {
      set.delete(name);
    }
  }
  return set;
}

export function partitionToolsForScene(
  allDefs: readonly ToolDef[],
  worldToolOwners: ReadonlyMap<string, string>,
  visibleWorldIds: ReadonlySet<string>,
  cfg: NormalizedDisclosureConfig,
  context?: DisclosureSceneContext,
): PartitionedTools {
  const scene = resolveDisclosureScene(cfg, visibleWorldIds, context);
  const deferredWorldIds = resolveDeferredWorldIds(cfg, scene, visibleWorldIds);
  if (!cfg.enabled) {
    return { scene, active: [...allDefs], deferred: [], packs: [] };
  }

  const coreSet = coreToolSetForScene(scene, cfg);
  const active: ToolDef[] = [];
  const deferred: ToolDef[] = [];
  for (const def of allDefs) {
    if (def.name === TOOL_CATALOG_NAME || def.name === CALL_DEFERRED_TOOL_NAME || def.name === SWITCH_SCENE_TOOL_NAME) continue;
    if (coreSet.has(def.name)) active.push(def);
    else deferred.push(def);
  }

  const packMap = new Map<string, ToolPackEntry>();
  const ensurePack = (id: string): ToolPackEntry => {
    let entry = packMap.get(id);
    if (!entry) {
      const meta = PACK_METADATA[id];
      const label = meta?.label ?? (id.startsWith('world:') ? `${id.slice(6)} 世界工具` : '其他扩展工具');
      entry = { id, label, tools: [], deferredWorlds: [] };
      packMap.set(id, entry);
    }
    return entry;
  };

  for (const def of deferred) {
    const packId = classifyToolPack(def.name, worldToolOwners.get(def.name));
    ensurePack(packId).tools.push(def);
  }

  // 把下沉的 World 环境手册挂到对应的 pack，没有工具时按世界名建独立组
  for (const worldId of [...deferredWorldIds].sort()) {
    let attached = false;
    for (const [packId, meta] of Object.entries(PACK_METADATA)) {
      if (meta.worlds?.includes(worldId)) {
        const entry = ensurePack(packId);
        if (!entry.deferredWorlds.includes(worldId)) entry.deferredWorlds.push(worldId);
        attached = true;
        break;
      }
    }
    if (!attached) {
      const entry = ensurePack(`world:${worldId}`);
      if (!entry.deferredWorlds.includes(worldId)) entry.deferredWorlds.push(worldId);
    }
  }

  const packs = [...packMap.values()].sort((a, b) => {
    const oa = PACK_METADATA[a.id]?.order ?? 80;
    const ob = PACK_METADATA[b.id]?.order ?? 80;
    return oa !== ob ? oa - ob : a.id.localeCompare(b.id);
  });

  return { scene, active, deferred, packs };
}

/** 从 WorldPrefixContext 中拆出需要常驻的与下沉至 tool_catalog 的手册。 */
export function splitWorldPrompts(
  contexts: readonly WorldPrefixContext[],
  deferredWorldIds: ReadonlySet<string>,
): { active: WorldPrefixContext[]; deferred: Map<string, string> } {
  const active: WorldPrefixContext[] = [];
  const deferred = new Map<string, string>();
  for (const ctx of contexts) {
    if (deferredWorldIds.has(ctx.id) && ctx.envPrompt.trim().length > 0) {
      deferred.set(ctx.id, ctx.envPrompt);
    } else {
      active.push(ctx);
    }
  }
  return { active, deferred };
}

/** 拼入 system 末尾的极简按需工具索引（~450-550 字，稳定有序，不破坏 KV 缓存）。 */
export const DISCLOSURE_INDEX_START = '\n\n## 按需工具与场景手册（当前场景: ';

export function renderDisclosureIndex(partition: PartitionedTools, hasSceneSwitch = false): string {
  if (partition.packs.length === 0 && !hasSceneSwitch) return '';
  const lines = [
    `${DISCLOSURE_INDEX_START}${partition.scene}）`,
  ];
  if (partition.packs.length > 0) {
    lines.push(`高频工具已直接挂载。以下低频工具与环境手册按需加载：先用 \`${TOOL_CATALOG_NAME}\` 查参数或手册，再用 \`${CALL_DEFERRED_TOOL_NAME}\` 调用。`);
  }
  if (hasSceneSwitch) {
    lines.push(
      `需要长期切换常用工具组（如建造时启用 mc_blueprint/mc_blueprint_submit/mc_check）时，可调 \`${SWITCH_SCENE_TOOL_NAME}\`（如 {"scene":"mc-building"}），下一轮自动切换。`,
    );
  }
  for (const pack of partition.packs) {
    const manualTag = pack.deferredWorlds.length > 0 ? `；含 ${pack.deferredWorlds.join('/')} 手册` : '';
    const toolList = pack.tools.length > 0 ? pack.tools.map((t) => t.name).join(', ') : '(仅场景手册)';
    lines.push(`- \`${pack.id}\`（${pack.label}${manualTag}）: ${toolList}`);
  }
  return lines.join('\n');
}

function compactSummaryLine(description: string): string {
  const first = description.replace(/\s+/g, ' ').trim();
  if (first.length <= 120) return first;
  const cut = first.search(/[。.!?]\s|[。！？]/);
  if (cut > 15 && cut <= 120) return first.slice(0, cut + 1);
  return first.slice(0, 117) + '...';
}

function formatToolSchemaEntry(def: ToolDef, full: boolean): Record<string, unknown> {
  return full
    ? { name: def.name, description: def.description, parameters: def.parameters }
    : { name: def.name, summary: compactSummaryLine(def.description) };
}

export interface DisclosureMetaToolDeps {
  getPartition: () => PartitionedTools;
  resolveWorldManual: (worldId: string) => Promise<string | null>;
  executeDeferred: (def: ToolDef, args: Record<string, unknown>, ctx: ToolCallContext) => Promise<ToolOutcome>;
  switchScene?: (
    scene: ToolDisclosureScene,
    reason: string,
  ) => ToolOutcome;
}

export function buildDisclosureMetaTools(deps: DisclosureMetaToolDeps): ToolDef[] {
  const catalogTool: ToolDef = {
    name: TOOL_CATALOG_NAME,
    description:
      'Discover deferred tools and world manuals on demand. Use pack or query for summaries, name for one exact tool schema, or world for its manual. Empty args lists packs.',
    tags: ['read'],
    parameters: {
      type: 'object',
      properties: {
        pack: { type: 'string', description: 'Pack ID for tool summaries and related world manuals.' },
        name: { type: 'string', description: 'Exact tool name to inspect full schema.' },
        world: { type: 'string', description: 'Deferred world ID (e.g. "aigc", "desktop-pet", "console") to read its manual.' },
        query: { type: 'string', description: 'Keyword to search deferred tools and packs.' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const part = deps.getPartition();
      const allDeferred = new Map(part.deferred.map((t) => [t.name, t]));
      const allActive = new Map(part.active.map((t) => [t.name, t]));
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      const packId = typeof args.pack === 'string' ? args.pack.trim() : '';
      const worldId = typeof args.world === 'string' ? args.world.trim() : '';
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';

      if (name) {
        const def = allDeferred.get(name) ?? allActive.get(name);
        if (!def) {
          const suggestions = [...allDeferred.keys()].filter((k) => k.includes(name.toLowerCase())).slice(0, 8);
          return {
            text: JSON.stringify({
              found: false,
              name,
              suggestions,
              availablePacks: part.packs.map((p) => p.id),
            }),
            failed: true,
          };
        }
        const deferred = allDeferred.has(name);
        return JSON.stringify({
          found: true,
          deferred,
          usage: deferred
            ? `call_deferred_tool({"name":"${name}","arguments":{...}})`
            : `Call ${name} directly (already active in current scene "${part.scene}").`,
          tool: formatToolSchemaEntry(def, true),
        });
      }

      if (worldId) {
        const manual = await deps.resolveWorldManual(worldId);
        const matchingPacks = part.packs.filter((p) => p.deferredWorlds.includes(worldId));
        const tools = matchingPacks.flatMap((p) => p.tools).map((t) => formatToolSchemaEntry(t, false));
        if (!manual && tools.length === 0) {
          return {
            text: JSON.stringify({
              found: false,
              world: worldId,
              deferredWorlds: part.packs.flatMap((p) => p.deferredWorlds),
            }),
            failed: true,
          };
        }
        return JSON.stringify({
          world: worldId,
          manual: manual ?? '(当前未延迟或无环境手册)',
          tools,
        });
      }

      if (packId) {
        const pack = part.packs.find((p) => p.id === packId);
        if (!pack) {
          return {
            text: JSON.stringify({
              found: false,
              pack: packId,
              availablePacks: part.packs.map((p) => ({ id: p.id, label: p.label, count: p.tools.length })),
            }),
            failed: true,
          };
        }
        const manuals: Record<string, string> = {};
        let inlineManualBudget = 1_600;
        for (const wId of pack.deferredWorlds) {
          const text = await deps.resolveWorldManual(wId);
          if (!text || text.length > inlineManualBudget) continue;
          manuals[wId] = text;
          inlineManualBudget -= text.length;
        }
        return JSON.stringify({
          pack: pack.id,
          label: pack.label,
          usage: `Inspect one schema with ${TOOL_CATALOG_NAME}({"name":"<tool>"}), then call ${CALL_DEFERRED_TOOL_NAME}. Use world to read a related manual.`,
          ...(pack.deferredWorlds.length > 0 ? { deferredWorlds: pack.deferredWorlds } : {}),
          ...(Object.keys(manuals).length > 0 ? { manuals } : {}),
          tools: pack.tools.map((t) => formatToolSchemaEntry(t, false)),
        });
      }

      if (query) {
        const hits = part.deferred.filter((t) =>
          t.name.toLowerCase().includes(query) || t.description.toLowerCase().includes(query),
        );
        const worldHits = part.packs
          .flatMap((p) => p.deferredWorlds)
          .filter((w) => w.toLowerCase().includes(query));
        return JSON.stringify({
          query,
          matchedTools: hits.slice(0, 12).map((t) => formatToolSchemaEntry(t, false)),
          matchedWorlds: worldHits,
          totalMatchedTools: hits.length,
          ...(hits.length ? { next: `Inspect a matching tool with ${TOOL_CATALOG_NAME}({"name":"<tool>"}).` } : {}),
        });
      }

      return JSON.stringify({
        scene: part.scene,
        activeCount: part.active.length,
        deferredCount: part.deferred.length,
        packs: part.packs.map((p) => ({
          id: p.id,
          label: p.label,
          deferredWorlds: p.deferredWorlds,
          tools: p.tools.map((t) => ({ name: t.name, summary: compactSummaryLine(t.description) })),
        })),
      });
    },
  };

  const callDeferredTool: ToolDef = {
    name: CALL_DEFERRED_TOOL_NAME,
    description:
      'Execute a deferred tool listed in the on-demand catalog without reloading the session prefix. ' +
      'Inspect unfamiliar parameters via tool_catalog first.',
    tags: ['act'],
    barrierAfter: true,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact deferred tool name to invoke.' },
        arguments: {
          type: 'object',
          description: 'JSON object of arguments for the target tool.',
          additionalProperties: true,
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name) {
        return { text: `Missing required parameter "name". Check available tools with ${TOOL_CATALOG_NAME}.`, failed: true };
      }
      if (name === TOOL_CATALOG_NAME || name === CALL_DEFERRED_TOOL_NAME || name === SWITCH_SCENE_TOOL_NAME) {
        return { text: `Cannot call meta-tool "${name}" recursively via ${CALL_DEFERRED_TOOL_NAME}.`, failed: true };
      }
      const part = deps.getPartition();
      const target = part.deferred.find((t) => t.name === name) ?? part.active.find((t) => t.name === name);
      if (!target) {
        return {
          text: `Unknown deferred tool "${name}". Call ${TOOL_CATALOG_NAME} to list available deferred tools.`,
          failed: true,
        };
      }
      let targetArgs: Record<string, unknown> = {};
      const rawArgs = args.arguments;
      if (typeof rawArgs === 'string') {
        try {
          const parsed: unknown = JSON.parse(rawArgs);
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return { text: `Invalid arguments for "${name}": expected a JSON object.`, failed: true };
          }
          targetArgs = parsed as Record<string, unknown>;
        } catch {
          return { text: `Invalid JSON string in arguments for "${name}".`, failed: true };
        }
      } else if (rawArgs !== undefined) {
        if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
          return { text: `Invalid arguments for "${name}": expected a JSON object.`, failed: true };
        }
        targetArgs = rawArgs as Record<string, unknown>;
      }
      return deps.executeDeferred(target, targetArgs, ctx);
    },
  };

  const metaTools = deps.getPartition().packs.length > 0 ? [catalogTool, callDeferredTool] : [];
  const { switchScene } = deps;
  if (!switchScene) return metaTools;

  const switchSceneTool: ToolDef = {
    name: SWITCH_SCENE_TOOL_NAME,
    description:
      'Switch the active tool disclosure scene ("mc-building" promotes mc_blueprint/mc_blueprint_submit/mc_check to Layer 1; ' +
      '"mc-live" focuses on exploration/survival; "chat-stream" focuses on livestream voice/chat; "auto" restores automatic routing). ' +
      'The tool set changes at the next turn boundary.',
    tags: ['flow'],
    parameters: {
      type: 'object',
      properties: {
        scene: {
          type: 'string',
          enum: ['auto', 'mc-live', 'mc-building', 'chat-stream'],
          description: 'Target disclosure scene preset.',
        },
        reason: { type: 'string', description: 'Brief reason for switching scene.' },
      },
      required: ['scene'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const scene = args.scene;
      if (scene !== 'auto' && scene !== 'mc-live' && scene !== 'mc-building' && scene !== 'chat-stream') {
        return {
          text: `Invalid scene "${String(scene)}". Expected one of: auto, mc-live, mc-building, chat-stream.`,
          failed: true,
        };
      }
      const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
      return switchScene(scene, reason);
    },
  };

  return [...metaTools, switchSceneTool];
}
