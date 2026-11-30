import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { MINECRAFT_DEFAULTS } from '../../../src/worlds/minecraft/config.ts';
import { MinecraftWorld } from '../../../src/worlds/minecraft/world.ts';

const EXPERIENCE = '+5.1 敏捷 经验 (10.06%)';
const BOSS = 'Wither';
const BAR_ID = '6a0b8856-3a69-424f-87be-e79dc8516b7d';

function setup(withSdk = true) {
  const world = new MinecraftWorld({ cfg: structuredClone(MINECRAFT_DEFAULTS) });
  const bot = Object.assign(new EventEmitter(), { _client: new EventEmitter() });
  const emit = vi.fn();
  const classifyBossBarTitle = vi.fn((title: string) => {
    if (title === EXPERIENCE) return 'skillExperience';
    return title === BOSS ? 'boss' : 'status';
  });
  Object.assign(world, { emit, connectedServices: withSdk ? { classifyBossBarTitle } : null });
  (world as unknown as { hookBotEvents(bot: EventEmitter): void }).hookBotEvents(bot);
  const send = (phase: 'Created' | 'Updated' | 'Deleted', title: string, health = 1) => {
    bot.emit(`bossBar${phase}`, { entityUUID: BAR_ID, title: { toString: () => title }, health });
  };
  return { send, emit, classifyBossBarTitle };
}

it('keeps the observed skill experience title out of every native boss event phase', () => {
  const { send, emit, classifyBossBarTitle } = setup();
  send('Created', EXPERIENCE);
  send('Updated', EXPERIENCE, 0.1);
  send('Deleted', EXPERIENCE);
  expect(classifyBossBarTitle.mock.calls).toEqual([[EXPERIENCE], [EXPERIENCE], [EXPERIENCE]]);
  expect(emit).not.toHaveBeenCalled();
});

it('keeps genuine boss appearance, quarter updates, and disappearance with or without the optional SDK', () => {
  for (const withSdk of [true, false]) {
    const { send, emit } = setup(withSdk);
    send('Created', BOSS);
    send('Updated', BOSS, 0.62);
    send('Updated', BOSS, 0.6);
    send('Deleted', BOSS);
    expect(emit.mock.calls).toEqual([
      ['minecraft.event', '[Minecraft] 出现了 Boss 血条:Wither。', true],
      ['minecraft.event', '[Minecraft] Wither 血量剩 62%。', false],
      ['minecraft.event', '[Minecraft] Wither 的血条消失了(打完了或脱离)。', false],
    ]);
  }
});

it('tracks experience and genuine boss transitions on the same UUID without inventing a defeat', () => {
  const { send, emit } = setup();
  send('Created', EXPERIENCE);
  send('Updated', BOSS);
  send('Updated', BOSS, 0.18);
  send('Updated', EXPERIENCE, 0.1);
  send('Deleted', '');
  send('Created', BOSS);
  send('Deleted', BOSS);
  expect(emit.mock.calls).toEqual([
    ['minecraft.event', '[Minecraft] 出现了 Boss 血条:Wither。', true],
    ['minecraft.event', '[Minecraft] Wither 血量剩 18%。', false],
    ['minecraft.event', '[Minecraft] 出现了 Boss 血条:Wither。', true],
    ['minecraft.event', '[Minecraft] Wither 的血条消失了(打完了或脱离)。', false],
  ]);
});
