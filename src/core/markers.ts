/**
 * 模型上下文中的结构标记，用于缺失、截断、不可用或中断的内容。
 * 标记使用英文，不受 WebUI 语言设置影响；语义说明由 Persona 提供。
 */

/** 工具回执被折叠(见 truncate.ts 的 FOLD_THRESHOLD) */
export const FOLD_PLACEHOLDER = '[result folded]';
/** 调用入参被折叠 */
export const FOLD_ARGS_PLACEHOLDER = '[arguments folded]';
/** 出线时代替历史调用里的 FOLD_ARGS_PLACEHOLDER,arguments 须是合法 JSON */
export const REPLAY_ARGS_FOLDED = JSON.stringify({ _cortico_replay: 'arguments_folded' });
/** 出线时代替历史调用里其余不是合法 JSON 的 arguments(如流断在调用中途) */
export const REPLAY_ARGS_INVALID = JSON.stringify({ _cortico_replay: 'invalid_historical_arguments' });
/** 单条越过整份预算,整条换成记号 */
export const OVERSIZE_PLACEHOLDER = '[turn too long, omitted]';

/** 配对修复:重建后调用还开着,补一条回执 */
export const MISSING_RESULT = '[result missing]';
/** 进程重启后，为未完成的调用补充缺失回执。 */
export const MISSING_RESULT_RESTART = '[result missing (process restart)]';
/** 主线程调用仍在执行时，fork 快照中的临时回执。 */
export const PENDING_IN_MAIN_THREAD = '[result pending in the main thread]';

/** 工具名不在本 session 的工具表里 */
export const UNKNOWN_TOOL = '[unknown tool]';

type MenuEntry = { name: string; parameters: Record<string, unknown> };

function fields(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

/** A flat call can match the item of a declared array. Describe only a
 * unique, visible key path. Argument values are neither copied nor executed. */
function arrayFieldPath(
  prefix: string, terms: string[], keys: string[], exposed: string[], schemas: readonly MenuEntry[],
): string | undefined {
  if (!keys.length || keys.length > 6 || keys.some(k => !/^[a-zA-Z0-9_-]{1,32}$/.test(k))) return;
  let match: string | undefined;
  for (const { name, parameters } of schemas) {
    if (!exposed.includes(name) || name.toLowerCase().split(/[_-]/, 1)[0] !== prefix) continue;
    for (const [parent, definition] of Object.entries(fields(parameters.properties) ?? {})) {
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(parent)) continue;
      const array = fields(definition);
      if (array?.type !== 'array' || (typeof array.maxItems === 'number' && array.maxItems < 1)) continue;
      const item = fields(array.items);
      const props = fields(item?.properties);
      const required = item?.required;
      if (item?.type !== 'object' || !props || !Array.isArray(required) ||
          !required.some(k => typeof k === 'string' && terms.includes(k)) ||
          !required.every(k => keys.includes(k)) || !keys.every(k => Object.hasOwn(props, k))) continue;
      if (match) return;
      match = name + '.' + parent + '[]{' + keys.join(', ') + '}';
    }
  }
  return match && match.length <= 128 ? match : undefined;
}

/** Corrections may mention only names on the failed request's menu. */
export function unknownToolReceipt(name: string, available: readonly string[],
  schemas: readonly MenuEntry[] = [],
  attempted?: Record<string, unknown> | null): string {
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(name)) return UNKNOWN_TOOL;
  const parts = (s: string) => s.toLowerCase().split(/[_-]+/).map(word => word.replace(/([^s])s$/, '$1'));
  const [prefix, ...terms] = parts(name);
  const exposed = [...new Set(available.filter(s => /^[a-zA-Z0-9_-]{1,64}$/.test(s)))];
  const nearby = exposed.filter(candidate => {
    if (name.endsWith('_' + candidate)) return true;
    const [group, ...fields] = parts(candidate);
    return group === prefix && (fields.length === 0 ? terms.length === 0 : fields.every(field => terms.includes(field)));
  });
  // Only use top-level keys to disambiguate a spelling. Never validate a
  // value, echo the request or turn a spelling suggestion into a dispatch.
  const keys = attempted && typeof attempted === 'object' && !Array.isArray(attempted) ? Object.keys(attempted) : [];
  const matches = keys.length && keys.length <= 6 && terms.length ? exposed.filter(candidate => {
    const [group, ...words] = parts(candidate);
    if (!nearby.includes(candidate) && !(group === prefix &&
        (words.some(word => terms.includes(word)) || keys.some(k => terms.includes(k))))) return false;
    const definition = schemas.find(s => s.name === candidate)?.parameters;
    const props = definition?.properties;
    return !!props && typeof props === 'object' && !Array.isArray(props)
      && keys.every(k => Object.hasOwn(props,k))
      && (!Array.isArray(definition?.required) || definition.required.every(k => keys.includes(k)));
  }) : [];
  if (!matches.length && prefix && terms.length) {
    const path = arrayFieldPath(prefix, terms, keys, exposed, schemas);
    if (path) return UNKNOWN_TOOL + ' [schema] ' + path;
  }
  const exactKeys = matches.length === 1;
  const related = exactKeys ? matches : nearby.slice(0, 3);
  if (!related.length) return UNKNOWN_TOOL;
  let signature = '';
  if (related.length === 1) {
    const schema = schemas.find(s => s.name === related[0])?.parameters;
    const props = schema?.properties;
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      const fields = Object.keys(props);
      const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
      if (fields.length <= 6 && fields.every(k => /^[a-zA-Z0-9_-]{1,40}$/.test(k))) {
        const keys = fields.map(k => k + (required.has(k) ? '' : '?')).join(', ');
        if (keys.length <= 96) signature = ' 参数字段 {' + keys + '}' + (keys.includes('?') ? '，? 表示可选。' : '。');
      }
    }
  }
  if (exactKeys) return `${UNKNOWN_TOOL} 未执行。按所填字段可核对 ${related[0]}，仍需确认用途。${signature}`;
  return `${UNKNOWN_TOOL} 未执行。当前可见的相近名称有 ${related.join('、')}，请按对应参数核对。${signature}`;
}
/** fork 调用了当前工具表中不存在的名称。 */
export const forkUnknownTool = (name: string): string =>
  `[unknown tool ${name}] This thread wires a subset of the tools. Use the ones listed above.`;

/** 上游把这次调用标成未完成(流被截断),参数不可信,不执行 */
export const NOT_EXECUTED_INCOMPLETE = '[not executed: function call incomplete]';
/** 屏障工具(barrierAfter)之后同一条消息里的调用 */
export const NOT_EXECUTED_BARRIER = '[not executed: review the preceding tool result first]';
/** 接在屏障跳过的回执之后，列出同一条消息里越过屏障照常执行的 streamsOutput 工具 */
export const streamedPastBarrier = (names: readonly string[]): string =>
  `[streaming tools in this response ran as usual: ${names.join(', ')}]`;
/** fork 已结束，同一条消息中后续的调用不执行。 */
export const NOT_EXECUTED_THREAD_ENDED = '[not executed: this thread already ended]';
/** 流在响应中途断了,提前派发的调用没跑完 */
export const NOT_EXECUTED_STREAM_ABORTED = '[not executed: stream aborted mid-response]';
/** interrupt 事件到达时本轮尚未开始的调用 */
export const NOT_EXECUTED_INTERRUPTED = '[not executed: interrupted by a new event]';
/** interruptible 工具执行期间发出过 interrupt 信号,接在它的回执之后;做到哪一步由回执正文说明 */
export const INTERRUPTED_WHILE_RUNNING = '[an interrupt signal was sent while this tool ran]';
/** 主循环已停 */
export const NOT_EXECUTED_LOOP_STOPPED = '[not executed: main loop stopped]';
/** 关机打断了这一轮,回执取不回来了 */
export const SHUTDOWN_INTERRUPTED = '[tool result unavailable: shutdown interrupted the round]';

/** 取消原因：作为在途调用的 AbortSignal.reason，并传给 OutputTap.onAbort；工具抛出它时进入失败回执。 */
export const ABORT_PREEMPTED = 'model round preempted by new input';
export const ABORT_INTERRUPTED = 'model round interrupted by a new event';
/** interruptible 工具收到的 interrupt 信号的原因。 */
export const ABORT_TOOL_INTERRUPTED = 'interrupted by a new event';
/** 主循环停止时的取消原因：中止在途轮次与关机信号，并传给 OutputTap.onAbort。 */
export const ABORT_SHUTDOWN = 'core is shutting down';
/** World 停止或卸载后，旧宿主的 pushEvent / pushCandidate 抛错时带这段文本，认知请求以它作为 error。 */
export const HOST_LIFECYCLE_ENDED = 'host lifecycle ended';

/** 工具失败的模型可见标记；结构化失败状态使用 ToolOutcome.failed。 */
export const toolFailed = (detail: string): string => `[tool failed] ${detail}`;
/** 参数不是合法 JSON:不进 handler,就地失败 */
export const TOOL_FAILED_BAD_ARGS = toolFailed('arguments are not valid JSON');
/** handler 的返回值既不是字符串也不是带字符串 text 的对象 */
export const toolFailedBadReturn = (tool: string, got: string): string =>
  toolFailed(`${tool} broke the tool return contract: returned ${got}, expected a string or { text: string }`);

/** 合成投递帧的表头(见 loop.ts 的 EXTERNAL_EVENT_FRAME) */
export const eventFrameHeader = (count: number): string =>
  `[${count} new event${count === 1 ? '' : 's'}]`;
/** 读取投递帧正文时使用，需与写入的表头一致。 */
export const EVENT_FRAME_HEADER_RE = /^\[\d+ new events?\]\n?/;
