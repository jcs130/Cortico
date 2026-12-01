import type { Bot } from 'mineflayer';
import type { ToolDef, ToolOutcome } from '../../core/types.ts';

type Declaration = Omit<ToolDef, 'handler'>;
type SpatialQuery = { mode: 'voxels'; format: 'visible'; bounds?: unknown; cursor?: unknown }
  | { mode: 'sites'; sites: unknown };
type Scene = { bot: Bot; viewerUrl: string; scope: string };
type Review = { status: 'captured'; text: string; png: Uint8Array; readout?: { position: [number, number, number] } }
  | { status: 'skipped' | 'failed'; text: string; reason: string };
const OBSERVATION_BUDGET_CHARS = 7_000;

interface VisualSdk {
  SPATIAL_QUERY_SCHEMA?: { properties: { bounds: object; cursor: object; sites: object } };
  observeSpatial?(bot: Bot, query: SpatialQuery, options?: { maxTextChars: number }): object;
  observeCampLayout?(bot: Bot, options?: { cleanupAvailable: boolean; maxExamples?: number }): object;
  createBorrowedVisual?(options: { current(): Scene | null; acceptsImage(): boolean }): {
    capture(args: { forceImage: boolean; signal?: AbortSignal }): Promise<Review>;
    cancel(): void;
  };
}

type Services = { sdk: object; profile: { viewerAssetsDir?: string } };

const reviewTool = {
  name: 'mc_review_view',
  description: '按需拍一张当前第一人称实景来评价建筑外观。近处实墙会省略拍摄；要看墙面细节可用 force_image。结构核对用 mc_observe。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: { force_image: { type: 'boolean' } },
  },
  tags: ['read'],
  interruptible: true,
} satisfies Declaration;

export function connectedVisualToolDecls(services?: Services): Declaration[] {
  const sdk = services?.sdk as VisualSdk | undefined;
  const query = sdk?.SPATIAL_QUERY_SCHEMA?.properties;
  const canCapture = Boolean(services?.profile.viewerAssetsDir && sdk?.createBorrowedVisual);
  const declarations: Declaration[] = [];
  if (query && sdk?.observeSpatial) {
    declarations.push({
      name: 'mc_observe',
      description: '读取当前可见体素。'
        + (sdk.observeCampLayout ? '{mode:"camp"} 只看脚下附近的可见营地、坑水和设施；清场位置另查 sites。' : '')
        + (sdk.observeCampLayout && canCapture ? '整片外观用 mc_review_view 从能总览的位置拍摄。' : '')
        + 'sites 核对具体方块、下面的支撑和净空。默认 voxels 用相对脚下的 bounds 看表面。有分页时按 next_safe_read 续读。遮挡和未加载为未知。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          bounds: { ...query.bounds, description: '[xmin,ymin,zmin,xmax,ymax,zmax]，含边界，相对脚下格' },
          cursor: { ...query.cursor, description: '上一页的 next_safe_read.cursor，不能与 bounds 同用' },
          mode: { type: 'string', enum: sdk.observeCampLayout ? ['voxels', 'sites', 'camp'] : ['voxels', 'sites'], default: 'voxels' },
          format: { type: 'string', enum: ['visible'] },
          sites: { ...query.sites, description: 'mode=sites 的绝对方块坐标 [x,y,z]，用来查支撑与净空' },
        },
      },
      tags: ['read'],
    });
  }
  if (canCapture) declarations.push(reviewTool);
  return declarations;
}

export function createConnectedVisual(
  services: Services | undefined, currentBot: () => Bot | null, currentScene: () => Scene | null,
) {
  const sdk = services?.sdk as VisualSdk | undefined;
  const declarations = connectedVisualToolDecls(services);
  const camera = declarations.includes(reviewTool)
    ? sdk?.createBorrowedVisual?.({ current: currentScene, acceptsImage: () => true })
    : undefined;
  const failed = (text: string): ToolOutcome => ({ text, failed: true });
  const bounded = process.env.CORTICO_CORMY_CONTEXT_BUDGET === '1';
  const observation = (value: object): string | ToolOutcome => {
    const text = JSON.stringify(value);
    return !bounded || text.length <= OBSERVATION_BUDGET_CHARS ? text
      : failed('观测超过单次返回预算。请减少 sites、缩小 bounds 或针对关键位置读取。');
  };
  const capture = async (args: { forceImage: boolean; signal?: AbortSignal }): Promise<Review> => {
    if (!camera) return { status: 'failed', reason: 'unavailable', text: '当前连接不支持实景拍摄。' };
    return camera.capture(args);
  };

  return {
    capture,
    cancel() { camera?.cancel(); },
    tools(acceptsPng: boolean): ToolDef[] {
      return declarations.map((declaration): ToolDef => ({
        ...declaration,
        handler: declaration.name === 'mc_observe'
          ? async (args) => {
            const keys = Object.keys(args);
            if (args.mode === 'camp' && sdk?.observeCampLayout) {
              if (keys.length !== 1) return failed('mc_observe 的 camp 模式只需要 mode。');
              const bot = currentBot();
              if (!bot) return failed('当前游戏连接尚未就绪，无法读取营地布局。');
              try {
                return observation(sdk.observeCampLayout(bot, { cleanupAvailable: false, ...(bounded ? { maxExamples: 4 } : {}) }));
              } catch (error) {
                return failed(error instanceof Error ? error.message : String(error));
              }
            }
            let query: SpatialQuery;
            if (args.mode === 'sites') {
              if (args.sites === undefined || keys.some(key => key !== 'mode' && key !== 'sites')) {
                return failed('mc_observe 的 sites 模式只接受 sites 绝对方块坐标。');
              }
              query = { mode: 'sites', sites: args.sites };
            } else {
              if ((args.mode !== undefined && args.mode !== 'voxels')
                || keys.some(key => !['bounds', 'cursor', 'mode', 'format'].includes(key))
                || (args.format !== undefined && args.format !== 'visible')
                || (args.bounds !== undefined && args.cursor !== undefined)) {
                return failed('mc_observe 的 voxels 模式接受 bounds 或 cursor。format 仅支持 visible。');
              }
              query = { ...args, mode: 'voxels', format: 'visible' };
            }
            const bot = currentBot();
            if (!bot) return failed('当前游戏连接尚未就绪，无法读取体素。');
            try {
              return observation(bounded
                ? sdk!.observeSpatial!(bot, query, { maxTextChars: OBSERVATION_BUDGET_CHARS })
                : sdk!.observeSpatial!(bot, query));
            } catch (error) {
              return failed(error instanceof Error ? error.message : String(error));
            }
          }
          : async (args, ctx) => {
            if (Object.keys(args).some(key => key !== 'force_image')
              || (args.force_image !== undefined && typeof args.force_image !== 'boolean')) {
              return failed('mc_review_view 的 force_image 必须是布尔值。');
            }
            if (!acceptsPng) return { text: '当前模型未声明支持图片。可用 mc_observe 核对结构，外观尚未评估。' };
            const result = await capture({ forceImage: args.force_image === true, signal: ctx.signal });
            if (result.status !== 'captured') {
              return result.status === 'failed' ? failed(result.text) : { text: result.text };
            }
            return {
              text: result.text,
              blobs: [{
                bytes: result.png,
                mime: 'image/png',
                name: 'minecraft-first-person.png',
                fallbackText: '建筑实景图未提供给当前模型。外观尚未评估。',
              }],
            };
          },
      }));
    },
  };
}
