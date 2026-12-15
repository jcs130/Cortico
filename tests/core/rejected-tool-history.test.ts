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
