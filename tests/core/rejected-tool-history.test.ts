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
