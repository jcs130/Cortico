import { describe, expect, it } from 'vitest';
import compat from '../../../src/providers/openai-responses-compat/index.ts';
import { buildResponsesBody, ResponsesProvider } from '../../../src/providers/openai-responses-compat/native.ts';
import { applyStrictTools } from '../../../src/providers/openai-responses-compat/strict-tools.ts';
import { protocolConfig } from '../../../src/providers/openai-responses-compat/config.ts';
import type { Request } from '../../../src/protocol/open-responses/index.ts';
import type { LLMProviderEntry } from '../../../src/core/types.ts';

type Tool = Extract<NonNullable<Request['tools']>[number], { type: 'function' }>;

function definition(parameters: Record<string, unknown>): Tool {
  return { type: 'function', name: 'fixture', description: 'Fixture tool.', parameters };
}

describe('strict tool schema projection', () => {
  it('sets the open defaults explicitly and preserves optional parameters and closed objects', () => {
    const closed = { type: 'object', additionalProperties: false, properties: { x: { type: 'number' } } };
    const input = definition({
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        options: { type: 'object' },
        values: { type: 'array' },
        position: { anyOf: [closed, { type: 'array', items: { type: 'number' } }] },
      },
    });
    const snapshot = JSON.stringify(input);

    expect(applyStrictTools([input])).toEqual([{
      ...input,
      strict: true,
      parameters: {
        type: 'object', required: ['name'], additionalProperties: true,
        properties: {
          name: { type: 'string' },
          options: { type: 'object', additionalProperties: true },
          values: { type: 'array', items: true },
          position: { anyOf: [closed, { type: 'array', items: { type: 'number' } }] },
        },
      },
    }]);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it('preserves complete conditional and intersection schemas without enabling strict for them', () => {
    const conditional = definition({
      type: 'object',
      properties: {
        filter: {
          type: 'object',
          properties: { kind: { type: 'string' }, limit: { type: 'number' } },
          if: { properties: { kind: { const: 'recent' } } },
          then: { required: ['limit'] },
          else: { not: { required: ['limit'] } },
        },
      },
    });
    const intersection = definition({
      type: 'object',
      allOf: [
        { properties: { path: { type: 'string' } }, required: ['path'] },
        { properties: { limit: { type: 'number' } }, required: ['limit'] },
      ],
    });

    expect(applyStrictTools([conditional, intersection])).toEqual([conditional, intersection]);
    expect(applyStrictTools([conditional, intersection])).toEqual([
      expect.not.objectContaining({ strict: true }), expect.not.objectContaining({ strict: true }),
    ]);
  });

  it('preserves map keys and literal values independently of schema keywords', () => {
    const source = JSON.parse(`{
      "type":"object",
      "$defs":{"__proto__":{"type":"number"}},
      "properties":{"__proto__":{"$ref":"#/$defs/__proto__"},"not":{"const":{"if":true,"__proto__":"data"}}}
    }`);
    const result = applyStrictTools([definition(source)])[0] as Tool;
    expect(result.strict).toBe(true);
    expect(Object.getPrototypeOf(result.parameters!.properties)).toBe(Object.prototype);
    expect(Object.keys(result.parameters!.properties as object)).toEqual(['__proto__', 'not']);
    expect(JSON.parse(JSON.stringify(result.parameters))).toEqual({ ...source, additionalProperties: true });
  });

  it('leaves an authored strict value and its parameters intact', () => {
    const input = definition({ type: 'object', properties: { x: { type: 'number' } } });
    const strict = { ...input, strict: true };
    const loose = { ...input, strict: false };
    expect(applyStrictTools([strict, loose])).toEqual([strict, loose]);
  });
});

describe('openai-responses-compat strictTools option', () => {
  const tool = definition({ type: 'object', properties: {}, required: [] });
  const request: Request = {
    model: 'fixture-model',
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    tools: [tool],
  };

  it('preserves tool declarations with the default option', () => {
    expect(buildResponsesBody(request, {}, {}).tools).toEqual([tool]);
  });

  it('sends an explicit opt-out without rewriting optional fields, authored flags or the cached request', () => {
    const optional = definition({
      type: 'object', properties: { name: { type: 'string' }, count: { type: 'integer' } }, required: ['name'],
    });
    const strict = { ...tool, name: 'authored', strict: true };
    const input = { ...request, tools: [optional, strict] };
    class Probe extends ResponsesProvider {
      project() { return this.buildResponseBody(input, {}).tools; }
    }
    const baseUrl = 'https://example.invalid/v1';
    expect(new Probe({ baseUrl, strictTools: false }).project()).toEqual([{ ...optional, strict: false }, strict]);
    expect(optional).not.toHaveProperty('strict');
    expect(optional.parameters).toMatchObject({ required: ['name'] });
    expect(new Probe({ baseUrl }).project()).toEqual([optional, strict]);
  });

  it('applies strict decoding only to the outbound tools when enabled', () => {
    const body = buildResponsesBody(request, {}, {}, {}, true);
    expect(body.tools).toEqual([{
      ...tool, strict: true, parameters: { ...tool.parameters, additionalProperties: true },
    }]);
    expect(request.tools).toEqual([tool]);
  });

  it('validates the provider option and declares a hot-reloadable boolean', () => {
    const entry: LLMProviderEntry = {
      kind: 'openai-responses-compat', baseUrl: 'http://127.0.0.1:4000/v1', options: { strictTools: true },
    };
    expect(() => compat.validateEntry!(entry, 'zh')).not.toThrow();
    expect(() => compat.validateEntry!({ ...entry, options: { strictTools: 'yes' } }, 'zh')).toThrow('strictTools');
    const [group] = protocolConfig('fixture', entry, 'zh');
    expect(group.schema.properties['providers.fixture.options.strictTools']).toMatchObject({ type: 'boolean', 'x-hot': true });
  });
});
