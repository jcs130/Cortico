/** Provider evidence that one fresh model-generated argument object failed JSON Schema. */
export interface GeneratedToolArgumentsFailure {
  toolName?: string;
  instancePath?: readonly (string | number)[];
  keyword?: string;
}

export interface ToolSchemaLike {
  name: string;
  parameters?: Record<string, unknown>;
}

/** Mechanical failure facts handed to a Persona hook when a turn ends on schema rejection. */
export interface GeneratedToolArgumentsNoticeInfo extends GeneratedToolArgumentsFailure {
  declared: boolean;
  schemaHint?: string;
}

export const GENERATED_TOOL_ARGUMENTS_ERROR = 'The model generated arguments that failed the declared tool JSON Schema.';

const MAX_PATH_DEPTH = 16;
const MAX_SCHEMA_NODES = 32;
const MAX_ENUM_ITEMS = 40;
const MAX_HINT_CHARS = 400;
const NUMERIC_CONSTRAINT_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function expandUnionBranches(nodes: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<Record<string, unknown>>();
  const queue = [...nodes];
  while (queue.length > 0 && out.length < MAX_SCHEMA_NODES) {
    const node = queue.shift()!;
    if (seen.has(node)) continue;
    seen.add(node);
    out.push(node);
    for (const key of ['anyOf', 'oneOf'] as const) {
      const branches = node[key];
      if (!Array.isArray(branches)) continue;
      for (const branch of branches) {
        const rec = asRecord(branch);
        if (rec && !seen.has(rec) && out.length + queue.length < MAX_SCHEMA_NODES) queue.push(rec);
      }
    }
  }
  return out;
}

function resolveSchemaNodes(
  parameters: Record<string, unknown> | undefined,
  instancePath: readonly (string | number)[] | undefined,
): Record<string, unknown>[] {
  const root = asRecord(parameters);
  if (!root) return [];
  let current = [root];
  const segments = (instancePath ?? []).slice(0, MAX_PATH_DEPTH);
  for (const segment of segments) {
    const next: Record<string, unknown>[] = [];
    for (const node of expandUnionBranches(current)) {
      if (typeof segment === 'string') {
        const props = asRecord(node.properties);
        const child = props ? asRecord(props[segment]) : undefined;
        if (child) next.push(child);
      } else if (typeof segment === 'number' && Number.isInteger(segment) && segment >= 0) {
        if (Array.isArray(node.prefixItems)) {
          const prefixChild = asRecord(node.prefixItems[segment]);
          if (prefixChild) next.push(prefixChild);
        }
        const itemsChild = asRecord(node.items);
        if (itemsChild) next.push(itemsChild);
      }
      if (next.length >= MAX_SCHEMA_NODES) break;
    }
    if (next.length === 0) return [];
    current = next;
  }
  return expandUnionBranches(current);
}

function clipText(text: string, maxChars = MAX_HINT_CHARS): string {
  return text.length > maxChars ? text.slice(0, maxChars - 1) + '…' : text;
}

/** Extracts a bounded constraint hint strictly from the declared schema at the failing path. */
export function schemaConstraintHint(
  parameters: Record<string, unknown> | undefined,
  instancePath: readonly (string | number)[] | undefined,
  keyword: string | undefined,
): string | undefined {
  const nodes = resolveSchemaNodes(parameters, instancePath);
  if (nodes.length === 0) return undefined;

  if (keyword === 'enum' || (!keyword && nodes.some(node => Array.isArray(node.enum)))) {
    const values: string[] = [];
    const seen = new Set<string>();
    for (const node of nodes) {
      if (!Array.isArray(node.enum)) continue;
      for (const item of node.enum) {
        if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') continue;
        const formatted = String(item);
        if (!seen.has(formatted)) {
          seen.add(formatted);
          values.push(formatted);
          if (values.length >= MAX_ENUM_ITEMS) break;
        }
      }
      if (values.length >= MAX_ENUM_ITEMS) break;
    }
    if (values.length > 0) return clipText(`Allowed values: ${values.join(', ')}`);
  }

  if (keyword && NUMERIC_CONSTRAINT_KEYWORDS.has(keyword)) {
    const bounds = [...new Set(
      nodes.map(node => node[keyword]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v)),
    )];
    if (bounds.length > 0) return `${keyword}: ${bounds.join(' / ')}`;
  }

  if (keyword === 'required') {
    const required = [...new Set(
      nodes.flatMap(node => Array.isArray(node.required) ? node.required : [])
        .filter((v): v is string => typeof v === 'string' && v.length > 0),
    )].slice(0, 16);
    if (required.length > 0) return clipText(`Required fields: ${required.join(', ')}`);
  }

  if (keyword === 'type') {
    const types = [...new Set(
      nodes.flatMap(node => typeof node.type === 'string'
        ? [node.type]
        : Array.isArray(node.type)
          ? node.type.filter((t): t is string => typeof t === 'string')
          : []),
    )];
    if (types.length > 0) return `Expected type: ${types.join(' | ')}`;
  }

  return undefined;
}

export function toolArgumentsCorrection(
  failure: GeneratedToolArgumentsFailure,
  tools: readonly ToolSchemaLike[],
): string | undefined {
  const { toolName, instancePath, keyword } = failure;
  const declared = toolName ? tools.find(tool => tool.name === toolName) : undefined;
  if (!declared) return undefined;
  const path = instancePath === undefined ? '' : ' at ' + (instancePath.length ? '/' + instancePath.join('/') : 'the argument root');
  const constraint = keyword ? ' (' + keyword + ')' : '';
  const hint = schemaConstraintHint(declared.parameters, instancePath, keyword);
  return 'The model service rejected the generated arguments for ' + declared.name + path + constraint
    + (hint ? '. ' + hint : '')
    + '. Use its declared schema to correct the arguments if this call is still needed.';
}
