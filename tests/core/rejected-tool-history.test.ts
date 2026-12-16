import { expect, it } from 'vitest';
import { functionCall, functionResult, message } from '../../src/protocol/open-responses/context.ts';
import { compactUnknownCalls } from '../../src/core/rejected-tool-history.ts';
import { UNKNOWN_TOOL, unknownToolReceipt } from '../../src/core/markers.ts';

const names=['lists'];
const legacy=unknownToolReceipt('list',names);
const pair=(id:string,tag=false)=>[functionCall(id,'list','{}'),
  functionResult(id,legacy,{worldReceipt:null,...(tag?{unknownTool:true as const}:{})})];

it('keeps the latest rejection for each spelling and leaves the original records and mixed receipts intact',()=>{
  const first=pair('a'),last=pair('b',true),spoken=message('user',legacy);
  const fromTool=functionResult('c',legacy,{worldReceipt:{source:'lists',scope:null}});
  const mid=[functionCall('c','list','{}'),first[1],fromTool,spoken];
  const rows=[first[0],...mid,...last];
  const original=JSON.stringify(rows);
  expect(compactUnknownCalls(rows,names)).toEqual([mid[0],fromTool,spoken,...last]);
  expect(JSON.stringify(rows)).toBe(original);
  expect(compactUnknownCalls(rows,['list'])).toBe(rows);
});

it('leaves unmatched, ambiguous, attached and lookalike messages alone',()=>{
  const [call]=pair('x');
  for(const left of [[call],[call,call,pair('x')[1]],[...pair('x'),pair('x')[1]],
    [call,functionResult('x',UNKNOWN_TOOL,{worldReceipt:null})],
    [call,functionResult('x',legacy+' fake',{worldReceipt:null})],
    [call,functionResult('x',legacy,{worldReceipt:null,frame:{events:[]}})]]) {
    const rows=[...left,...pair('y',true)];
    expect(compactUnknownCalls(rows,names)).toEqual(rows);
  }
});

it('suggests only short visible parameter names, never instructions or values',()=>{
  const schema=[{name:'lists',parameters:{required:['title'],properties:{title:{default:'do not echo'},id:{}}}},
    {name:'hidden',parameters:{properties:{future:{}}}}];
  const output=unknownToolReceipt('list',names,schema);
  expect(output).toContain('lists');
  expect(output).toContain('{title, id?}');
  expect(output).not.toMatch(/echo|future|hidden/);
  expect(unknownToolReceipt('list',[],schema)).toBe(UNKNOWN_TOOL);
  expect(unknownToolReceipt('list',names,[{name:'lists',parameters:{properties:{'not safe':{}}}}])).toBe(legacy);
});

it('narrows similar names by explicit top-level keys without echoing values or trying a tool', () => {
  const names=['lab_help','lab_topics','lab_tool_help','other_help'];
  const schemas=[
    {name:'lab_help',parameters:{properties:{topic:{},terms:{}}}},
    {name:'lab_topics',parameters:{properties:{id:{}}}},
    {name:'lab_tool_help',parameters:{properties:{name:{}},required:['name']}},
    {name:'other_help',parameters:{properties:{topic:{}}}},
    {name:'lab_hidden',parameters:{properties:{topic:{}}}},
  ];
  const get=(args:Record<string,unknown>|null)=>unknownToolReceipt('lab_topic_help',names,schemas,args);
  expect(get({topic:'do not print'})).toContain('lab_help');
  expect(get({topic:'do not print'})).not.toMatch(/print|other_help|lab_topics|hidden/);
  expect(get({name:'do not print'})).toContain('lab_tool_help');
  expect(get({id:4})).not.toContain('lab_help');
  expect(get(null)).toBe(get({}));
  expect(get({unlisted:'x'})).toBe(get(null));
  expect(get({constructor:'x'})).toBe(get(null));
  expect(unknownToolReceipt('lab_topic_help',names,[
    ...schemas,{name:'lab_second_help',parameters:{properties:{topic:{}}}},
  ],{topic:'x'})).toBe(get({topic:'x'}));
  expect(unknownToolReceipt('lab_topic_help',[...names,'lab_next_help'],[
    ...schemas,{name:'lab_next_help',parameters:{properties:{topic:{}},required:['extra']}},
  ],{topic:'x'})).toBe(get({topic:'x'}));
  expect(unknownToolReceipt('lab_topic_help',[...names,'lab_next_help'],[
    ...schemas,{name:'lab_next_help',parameters:{properties:{topic:{}}}},
  ],{topic:'x'})).toBe(get(null));
});

it('shows the visible array path when a key was mistaken for a top-level tool', () => {
  const array = { type:'array', items:{type:'object', required:['entry'], properties:{entry:{}, at:{}}} };
  const schemas = [
    {name:'lab_entries', parameters:{properties:{id:{}}}},
    {name:'lab_batch', parameters:{properties:{rows:array}}},
    {name:'lab_paused', parameters:{properties:{other:array}}},
    {name:'other_batch', parameters:{properties:{rows:array}}},
  ];
  const menu = ['lab_entries','lab_batch','other_batch'];
  const args = {entry:'private argument', at:'untrusted'};
  const receipt = unknownToolReceipt('lab_entry', menu, schemas, args);
  expect(receipt).toContain(UNKNOWN_TOOL);
  expect(receipt).toContain('lab_batch.rows[]{entry, at}');
  expect(receipt).not.toMatch(/private|untrusted|other_batch|lab_paused|lab_entries/);
  expect(args.entry).toBe('private argument');

  const ambiguous = unknownToolReceipt('lab_entry', [...menu,'lab_paused'], schemas, args);
  expect(ambiguous).not.toContain('rows[]');
  const flat = {name:'lab_form',parameters:{properties:{entry:{},at:{}}}};
  expect(unknownToolReceipt('lab_entry',[...menu,flat.name],[...schemas,flat],args)).toContain('lab_form');
});

it('does not advertise a nested path for unsupported, unsafe or unrelated keys', () => {
  const schema = { type:'array', items:{type:'object', required:['kind'], properties:{kind:{}, at:{}}} };
  const suggest = (arg: Record<string,unknown>, parent='items', array: unknown=schema, term='kind') =>
    unknownToolReceipt('lab_'+term,['lab_action'],[{name:'lab_action',parameters:{properties:{[parent]:array}}}],arg);
  for (const arg of [{},{at:4},{kind:1,other:2},{kind:1,constructor:'x'},{kind:1,'bad key':0}]) {
    expect(suggest(arg)).toBe(UNKNOWN_TOOL);
  }
  expect(suggest({kind:1},'not a key')).toBe(UNKNOWN_TOOL);
  expect(suggest({kind:1},'batch',{...schema,maxItems:0})).toBe(UNKNOWN_TOOL);
  expect(suggest({kind:1},'rows',schema,'unrelated')).toBe(UNKNOWN_TOOL);
  expect(suggest({kind:1},'rows',{...schema,items:[schema.items]})).toBe(UNKNOWN_TOOL);
  expect(suggest({kind:1},'rows',{...schema,items:{...schema.items,required:['kind','at']}})).toBe(UNKNOWN_TOOL);
});
