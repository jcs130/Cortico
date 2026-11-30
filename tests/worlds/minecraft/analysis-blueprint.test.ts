import { describe, expect, it } from 'vitest';
import type { NormalizedBlueprint, PositionXYZ } from '../../../src/worlds/minecraft/blueprint.ts';
import { compileBlueprint } from '../../../src/worlds/minecraft/blueprint-plan.ts';
import { previewBlueprint } from '../../../src/worlds/minecraft/analysis-blueprint.ts';

const anchor: PositionXYZ = [100, 64, -200];

function planFor(row: string[]) {
  const blueprint: NormalizedBlueprint = { size_xyz: [row.length, 1, 1], site_mode: 'new', layers: [[row]] };
  return { blueprint, plan: compileBlueprint(blueprint) };
}

describe('blueprint preview', () => {
  it('reports observed conflicts and material estimates while keeping unseen and omitted cells unknown', async () => {
    const stone = 'minecraft:stone';
    const design = planFor([stone, stone, stone, 'minecraft:structure_void']);
    const addresses: number[][] = [];
    const output = await previewBlueprint({
      ...design, key: 'shed', versionId: 'v1', anchor, carried: { stone: 1 }, stored: {}, current: () => true,
      readVisible(x, y, z) {
        addresses.push([x, y, z]);
        return x === 100 ? 'stone' : x === 101 ? 'dirt' : null;
      },
    }, new AbortController().signal);
    expect(addresses).toEqual([[100, 64, -200], [101, 64, -200], [102, 64, -200]]);
    expect(output).toContain('对上 1，可见待改 1，可见冲突 1，未知 1');
    expect(output).toContain('(101,64,-200) 当前 minecraft:dirt，设计 minecraft:stone');
    expect(output).toContain('stone×');
  });

  it('yields before taking a snapshot and does not sample or publish when scope expires', async () => {
    const design = planFor(['minecraft:stone']);
    let current = true;
    let reads = 0;
    const work = previewBlueprint({
      ...design, key: 'shed', versionId: 'v1', anchor, carried: {}, stored: {}, current: () => current,
      readVisible() { reads++; return 'stone'; },
    }, new AbortController().signal);
    current = false;
    await expect(work).rejects.toThrow('世界或蓝图版本已变化');
    expect(reads).toBe(0);
  });

  it('stops observing after cancellation without reporting a completed preview', async () => {
    const design = planFor(Array.from({ length: 60 }, () => 'minecraft:stone'));
    const controller = new AbortController();
    let reads = 0;
    const work = previewBlueprint({
      ...design, key: 'shed', versionId: 'v1', anchor, carried: {}, stored: {}, current: () => true,
      readVisible() {
        reads++;
        if (reads === 24) controller.abort();
        return 'stone';
      },
    }, controller.signal);
    await expect(work).rejects.toThrow();
    expect(reads).toBe(24);
  });

  it('keeps the unvisited tail of a large blueprint unknown', async () => {
    const design = planFor(Array.from({ length: 800 }, () => 'minecraft:stone'));
    const output = await previewBlueprint({
      ...design, key: 'wall', versionId: 'v1', anchor, carried: {}, stored: {}, current: () => true,
      readVisible: () => 'stone',
    }, new AbortController().signal);
    expect(output).toContain('读到 768/768 格；对上 768，可见待改 0，可见冲突 0，未知 32');
  });
});
