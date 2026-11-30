import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { MinecraftWorld } from '../../../src/worlds/minecraft/world.ts';
import { MINECRAFT_DEFAULTS } from '../../../src/worlds/minecraft/config.ts';
import { FakeHost } from '../../helpers/fake-host.ts';

it('marks only native player chat whose UUID and configured realm match the current connection', () => {
  const username = 'FixtureBot';
  const host = new FakeHost();
  const server = { host: 'fixture.example', port: 25570, username, version: '1.21.11' };
  const world = new MinecraftWorld({ cfg: { ...structuredClone(MINECRAFT_DEFAULTS), ...server, serverMode: 'external' } });
  const uuid = '11111111-2222-3333-4444-555555555555';
  const bot = Object.assign(new EventEmitter(), {
    _client: Object.assign(new EventEmitter(), { state: 'play' }),
    entity: {},
    health: 20,
    players: { FixturePlayer: { username: 'FixturePlayer', uuid } },
  });
  Object.assign(world, {
    host,
    bridge: { bot, link: { phase: 'online' } },
    connectedServices: {
      profile: server,
      sdk: { readWorldIdentity: () => ({ key: 'minecraft:overworld', revision: 1 }) },
    },
  });
  (world as unknown as { hookBotEvents(bot: unknown): void }).hookBotEvents(bot);

  const send = (sender: string, displayName = 'FixturePlayer') => {
    const msg = {
      translate: 'chat.type.text',
      with: [displayName, 'Fixture text'],
      toString: () => `<${displayName}> Fixture text`,
    };
    bot.emit('message', msg, 'chat', sender);
    bot.emit('chat', displayName, 'Fixture text', 'chat.type.text', msg);
    return host.events.at(-1);
  };

  expect(send(uuid)).toMatchObject({
    source: 'minecraft', type: 'minecraft.chat', senderKey: 'FixturePlayer',
    meta: {
      contactIdentityVerified: true, contactRealm: 'weak:fixture.example:25570|',
      contactAccount: 'FixturePlayer', senderUuid: uuid, channel: 'public', observedAt: expect.any(Number),
    },
  });
  expect(send('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')?.meta).toBeUndefined();
  expect(send(uuid, 'ImpostorDisplay')?.meta).toBeUndefined();
  server.port++;
  expect(send(uuid)?.meta).toBeUndefined();
});
