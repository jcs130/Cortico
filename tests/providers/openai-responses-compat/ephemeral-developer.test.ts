import { describe, expect, it } from 'vitest';
import compat from '../../../src/providers/openai-responses-compat/index.ts';
import { buildResponsesBody } from '../../../src/providers/openai-responses-compat/native.ts';
import { protocolConfig } from '../../../src/providers/openai-responses-compat/config.ts';
import { functionCall, functionResult, inputItem, message, type ContextRecord } from '../../../src/protocol/open-responses/context.ts';
import type { LLMProviderEntry } from '../../../src/core/types.ts';

const context = [
  message('system', 'system'),
  message('developer', 'standing'),
  message('user', 'read the current value'),
  functionCall('lookup', 'get_value', '{}'),
  functionResult('lookup', '{"value":1}'),
];
function build(items: ContextRecord[], inlineEphemeralDeveloper?: boolean) {
  return buildResponsesBody(
    { model: 'fixture', instructions: 'fixed', input: items.map(inputItem) }, { context: items },
    { inlineEphemeralDeveloper },
  );
}
const hint = (text: string) => message('developer', text, { ephemeral: true });
describe('inlineEphemeralDeveloper', () => {
  it('preserves the provider default, including standalone and history developer messages', () => {
    const items = [...context, hint('temp')];
    const off = build(items);
    expect(off).toEqual(build(items, false));
    expect(off.instructions).toEqual('fixed\nsystem\nstanding\ntemp');
    expect(off.input).toEqual(context.slice(2).map(inputItem));
    expect(build([hint('only')], true)).toMatchObject({ instructions: 'fixed\nonly', input: [] });
  });

  it('changes only the trailing text for local runtime hints and keeps call/result pairs intact', () => {
    const items = [...context, hint('fix'), hint('state')];
    const before = structuredClone(items);
    const a = build(items, true);
    const b = build([...items.slice(0, -1), hint('changed')], true);
    expect(a.instructions).toEqual('fixed\nsystem\nstanding');
    expect(a.instructions).toBe(b.instructions);
    expect(a.input).toEqual([...context.slice(2).map(inputItem),
      { type:'message', role:'developer', content:'fix' },
      { type:'message', role:'developer', content:'state' }]);
    expect((a.input as unknown[]).slice(0, -1)).toEqual((b.input as unknown[]).slice(0, -1));
    expect(items).toEqual(before);
  });

  it('does not move earlier, persistent, head or remote instructions', () => {
    const origin = { instance:'a', module:'b', model:'c', compatibilityDomain:'d' };
    const items = [...context, hint('earlier'), message('user', 'next'),
      message('system','s',{ ephemeral:true }), message('developer','standing'),
      message('developer','head',{ ephemeral:true,head:true }), message('developer','remote',{ ephemeral:true,origin })];
    expect(build(items, true)).toEqual(build(items));
    const request = { model:'fixture', input: [...items, hint('final')].map(inputItem) };
    expect(buildResponsesBody(request, {}, { inlineEphemeralDeveloper:true })).toEqual(buildResponsesBody(request, {}, {}));
  });

  it('validates and declares an endpoint-local option', () => {
    const entry:LLMProviderEntry = {
      kind:'openai-responses-compat', baseUrl:'http://127.0.0.1:4000/v1', options:{ inlineEphemeralDeveloper:true },
    };
    expect(() => compat.validateEntry!(entry,'zh')).not.toThrow();
    expect(() => compat.validateEntry!({ ...entry, options:{ inlineEphemeralDeveloper:'true' } },'en'))
      .toThrow('inlineEphemeralDeveloper');
    expect(protocolConfig('fixture',entry,'en')[0]!.schema.properties['providers.fixture.options.inlineEphemeralDeveloper'])
      .toMatchObject({type:'boolean','x-hot':true});
  });
});
