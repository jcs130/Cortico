import { describe, expect, it } from 'vitest';
import { functionCall, functionResult, message, type ContextRecord } from '../../src/protocol/open-responses/context.ts';
import { SilentExitHistory } from '../../src/core/silent-exit-history.ts';

function sample(id: string, text = 'I will wait here.') {
  const meta = { responseId: 'resp_' + id, responseStatus: 'completed' };
  const prose = message('assistant', text, meta);
  if (prose.item.type !== 'message' || prose.item.role !== 'assistant') throw Error('expected a message');
  prose.item.phase = 'commentary';
  return [
    message('user', 'clock'), prose,
    functionCall(id, 'finish', '{}', meta), functionResult(id, 'ok'),
  ];
}

describe('silent exit history', () => {
  it.each(['tool', 'attachment', 'annotation', 'reasoning', 'different-response'])(
    'keeps the entire truncated response with %s', field => {
      const history = new SilentExitHistory();
      const [, first, tool] = sample('a');
      Object.assign(first.context, { responseStatus: 'incomplete', incompleteReason: 'max_output_tokens' });
      const second = structuredClone(first);
      if (field === 'tool') second.item = tool.item;
      if (field === 'attachment') Object.assign(second.context, { blobs: [{}] });
      if (field === 'annotation') Object.assign(second.item, { content: [{ type: 'output_text', text: 'draft', annotations: [{}] }] });
      if (field === 'reasoning') Object.assign(second.item, { type: 'reasoning' });
      if (field === 'different-response') second.context.responseId = 'other';
      const rows = [first, second];
      expect(history.omitTruncatedProse(rows)).toBe(false);
      expect(history.view(rows)).toEqual(rows);
    },
  );

  it('keeps the original and every receipt, never edits the previous prefix or session', () => {
    const history = new SilentExitHistory();
    const rows: ContextRecord[] = [];
    for (const id of ['a','b','c']) {
      const prior = history.view(rows);
      const items = sample(id);
      rows.push(...items);
      history.observe(rows, 'finish');
      const view = history.view(rows);
      expect(view.slice(0,prior.length)).toEqual(prior);
      expect(view).toEqual([...prior, ...items.filter((_,i) => id === 'a' || i !== 1)]);
      expect(history.view(rows)).toEqual(view);
    }
    expect(rows).toHaveLength(12);
    expect(history.view(structuredClone(rows))).toHaveLength(12);
  });

  it('a different answer, intervening record or unmarked exit starts a new group', () => {
    const history = new SilentExitHistory();
    const rows = sample('a');
    history.observe(rows,'finish');
    rows.push(...sample('b','A new promise.'));
    history.observe(rows,'finish');
    rows.push(...sample('c','A new promise.'),...sample('d','A new promise.'));
    history.observe(rows,'finish');
    rows.push(message('user','request'),...sample('e','A new promise.'));
    history.observe(rows,'finish');
    expect(history.view(rows)).toEqual(rows);
  });

  it.each(['phase','annotations','blobs','incomplete','tool','id','call','args','body','source','ended','frame'])(
    'keeps a changed or unverifiable %s', field => {
      const history = new SilentExitHistory();
      const rows = sample('a');
      history.observe(rows,'finish');
      const block = sample('b');
      const [wake,prose,call,receipt] = block;
      if (field === 'phase') Object.assign(prose.item, {phase:'final_answer'});
      if (field === 'annotations') Object.assign(prose.item,{content:[{type:'output_text',text:'I will wait here.',annotations:[{}]}]});
      if (field === 'blobs') Object.assign(prose.context,{blobs:[{}]});
      if (field === 'incomplete') prose.context.responseStatus='incomplete';
      if (field === 'tool') Object.assign(call.item,{name:'other'});
      if (field === 'id') prose.context.responseId='resp_a';
      if (field === 'call') Object.assign(receipt.item,{call_id:'unrelated'});
      if (field === 'args') Object.assign(call.item,{arguments:'{"order":1}'});
      if (field === 'body') Object.assign(receipt.context,{worldReceipt:{source:'world',scope:'test'}});
      if (field === 'source') Object.assign(prose.context,{origin:{module:'different'}});
      if (field === 'ended') Object.assign(receipt.item,{status:'incomplete'});
      if (field === 'frame') wake.context.frame={events:[]};
      rows.push(...block);
      history.observe(rows,'finish');
      expect(history.view(rows)).toEqual(rows);
    },
  );
});
