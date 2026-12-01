import { describe, expect, it } from 'vitest';
import { parseScoutSteps, parseSteps, SKILL_STEP_SCHEMA } from '../../../src/worlds/minecraft/skills.ts';

describe('物品英文 id', () => {
  it('take 的 item 写成中文名时整批退回,报错要英文 id', () => {
    const parsed = parseSteps([{ skill: 'take', item: '石按钮', count: 4 }]);
    expect(parsed).toEqual({ error: expect.stringMatching(/item .*英文 id/) });
  });

  it('steps schema 里 item 的说明带上各技能的 hint', () => {
    const props = SKILL_STEP_SCHEMA.properties as Record<string, { description: string }>;
    expect(props.item.description).toMatch(/take\([^)]*英文 id/);
  });
});

it('requires exact window and slot integers for normal server menu actions', () => {
  expect(parseSteps([{ skill: 'menu_click', windowId: 7, slot: 13 }, { skill: 'menu_close', windowId: 7 }])).toEqual({
    steps: [{ skill: 'menu_click', windowId: 7, slot: 13 }, { skill: 'menu_close', windowId: 7 }],
  });
  expect(parseSteps([{ skill: 'menu_click', windowId: 7, slot: 13.5 }])).toHaveProperty('error');
  expect(parseSteps([{ skill: 'menu_close' }])).toHaveProperty('error');
});

it('keeps swim explicit about depth and makes the scout version read-only', () => {
  expect(parseSteps([{ skill: 'swim', at: [1, 60, 2] }])).toEqual({
    steps: [{ skill: 'swim', at: [1, 60, 2], reserveOxygen: 6, maxDurationMs: 45_000 }],
  });
  expect(parseSteps([{ skill: 'swim', at: [1, 2] }])).toHaveProperty('error');
  expect(parseScoutSteps([{ skill: 'swim', at: [1, 60, 2], dryRun: false }])).toEqual({
    steps: [{ skill: 'swim', at: [1, 60, 2], reserveOxygen: 6, maxDurationMs: 45_000, dryRun: true }],
  });
});
