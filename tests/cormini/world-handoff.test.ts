import { expect, it } from 'vitest';
import { renderHandoffDelivery } from '../../bots/cormini/persona/handoffNote.ts';
import { message } from '../../src/protocol/open-responses/context.ts';

it('uses the current partition and retains the raw archive link without stale completions', () => {
  const records = [message('assistant', 'old world project finished 100%')];
  const card = { scope: 'scope:a', receipts: ['cabin @1,2,3 measured 112/159'], goal:'build', blockers:['roof'],pending:['meet Alex'] };
  const render = (scope:string|null) => renderHandoffDelivery(records, { now: new Date(), budgetTokens:1400, speechTools:new Set(),
    liveState: new Map([['game', {...card, scope}]]) }, {path:'history',version:'v1'});
  const valid = render('scope:a');
  expect(valid.cardText).toMatch(/history.*v1/s);
  for(const s of ['112/159','roof','build','meet Alex']) expect(valid.cardText).toContain(s);
  expect(valid.cardText).not.toContain('100%');
  expect(valid.parts).toHaveLength(0);
  expect(render(null).cardText).not.toContain('Alex');
});