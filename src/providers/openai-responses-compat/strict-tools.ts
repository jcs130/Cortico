import type { Request } from '../../protocol/open-responses/index.ts';

type Schema = Record<string, unknown>;

const unsupportedKeywords = new Set([
  'if', 'then', 'else', 'not', 'allOf', 'oneOf', 'dependencies', 'dependentRequired', 'dependentSchemas',
  'propertyNames', 'unevaluatedProperties', 'unevaluatedItems', 'contains', '$dynamicRef', '$recursiveRef',
]);
const schemaMaps = new Set(['properties', 'patternProperties', '$defs', 'definitions']);
const schemaChildren = new Set(['additionalProperties', 'additionalItems', 'items', 'anyOf', 'prefixItems']);

function isSchemaObject(node: unknown): node is Schema {
  return node !== null && typeof node === 'object' && !Array.isArray(node);
}

function prepareSchema(schema: unknown, support: { compatible: boolean }): unknown {
  if (Array.isArray(schema)) return schema.map(child => prepareSchema(child, support));
  if (!isSchemaObject(schema)) return schema;

  const result = Object.fromEntries(Object.entries(schema).map(([keyword, value]) => {
    if (unsupportedKeywords.has(keyword)) support.compatible = false;
    if (schemaMaps.has(keyword) && isSchemaObject(value)) {
      return [keyword, Object.fromEntries(Object.entries(value).map(([name, child]) =>
        [name, prepareSchema(child, support)]))];
    }
    return [keyword, schemaChildren.has(keyword) ? prepareSchema(value, support) : value];
  }));
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  // Spell out JSON Schema's open defaults for grammar compilers that close them in strict mode.
  if (types.includes('object') && !Object.hasOwn(result, 'additionalProperties')) result.additionalProperties = true;
  if (types.includes('array') && !Object.hasOwn(result, 'items')) result.items = true;
  return result;
}

export function applyStrictTools(tools: NonNullable<Request['tools']>, enabled = true): NonNullable<Request['tools']> {
  return tools.map(tool => {
    if (tool.type !== 'function' || tool.strict !== undefined) return tool;
    // Responses may normalize an omitted flag into strict schemas with every property required.
    if (!enabled) return { ...tool, strict: false };
    if (!isSchemaObject(tool.parameters)) return tool;
    const support = { compatible: true };
    const parameters = prepareSchema(tool.parameters, support) as Schema;
    return support.compatible ? { ...tool, strict: true, parameters } : tool;
  });
}
