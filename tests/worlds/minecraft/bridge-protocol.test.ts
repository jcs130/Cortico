import { once } from 'node:events';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { Bridge } from '../../../src/worlds/minecraft/bridge.ts';
import type { ConnectedProtocolResolver, ConnectedProtocolStack } from '../../../src/worlds/minecraft/connected-services.ts';
import { nullLogger } from '../../../src/core/util.ts';

const load = createRequire(createRequire(import.meta.url).resolve('mineflayer'));
const protocol = load('minecraft-protocol');
const data = load('minecraft-data');
const bridges: Bridge[] = [];
const closeServers: Array<() => void> = [];

afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.stop();
  for (const close of closeServers.splice(0)) close();
});

async function serve(version: string) {
  const login = data(version).loginPacket;
  const server = protocol.createServer({
    version, host: '127.0.0.1', port: 0, 'online-mode': false, registryCodec: login.dimensionCodec,
  });
  const handshakes: number[] = [];
  const virtualHosts: string[] = [];
  server.on('playerJoin', (client: { protocolVersion: number; serverHost: string; write(name: string, body: object): void }) => {
    handshakes.push(client.protocolVersion);
    virtualHosts.push(client.serverHost);
    client.write('login', login);
    client.write('position', {
      x: 0.5, y: 64, z: 0.5, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: {}, teleportId: 1,
    });
    client.write('update_health', { health: 20, food: 20, foodSaturation: 4 });
  });
  await once(server, 'listening');
  closeServers.push(() => server.close());
  return { port: (server.socketServer.address() as AddressInfo).port, handshakes, virtualHosts };
}

function bridgeAt(port: number, resolveProtocolStack?: ConnectedProtocolResolver,
  protocolProfile?: ConstructorParameters<typeof Bridge>[0]['protocolProfile']) {
  const bridge = new Bridge({
    host: '127.0.0.1', port, username: 'ProtocolTester', version: 'auto', viewerPort: 0,
    resolveProtocolStack, protocolProfile, log: nullLogger(), onSpawn: () => {}, onDisconnect: () => {},
  });
  bridges.push(bridge);
  return bridge;
}

it.each([
  ['1.20.6', 766], ['1.21.1', 767], ['1.21.11', 774],
])('negotiates a real Java %s connection through stock Mineflayer', async (version, expectedProtocol) => {
  const server = await serve(version);
  const bridge = bridgeAt(server.port);
  bridge.start();

  await vi.waitFor(() => {
    expect(bridge.link).toMatchObject({
      phase: 'online', target: { version: 'auto' },
      negotiated: { version, protocol: expectedProtocol, stack: 'official' },
    });
  }, { timeout: 10_000 });
  expect(server.handshakes).toEqual([expectedProtocol]);
  expect(bridge.bot?.version).toBe(version);
}, 12_000);

function selected(port: number, version: string, fakeHost?: string): ConnectedProtocolStack {
  return {
    kind: 'official', experimental: false, minecraftVersion: version,
    endpoint: { host: '127.0.0.1', port, fakeHost },
    mineflayer: { createBot() { throw new Error('The host selects its own official dependencies'); } },
  };
}

it('uses the probed socket and preserves its virtual host for an authenticated connection', async () => {
  const server = await serve('1.21.11');
  const bridge = bridgeAt(1, async () => selected(server.port, '1.21.11', 'routing.fixture.invalid'));
  bridge.start();
  // This is a real socket login, just like the version matrix above.
  // Allow its handshake budget even when Windows is running the full suite.
  await vi.waitFor(() => {
    expect(bridge.link.phase).toBe('online');
    expect(bridge.link.negotiated?.protocol).toBe(774);
  }, { timeout: 10_000 });
  expect(server.handshakes).toEqual([774]);
  expect(server.virtualHosts).toEqual(['routing.fixture.invalid']);
}, 12_000);

it('retires the old probe and its profile overrides after retargeting', async () => {
  const old = await serve('1.20.6');
  const next = await serve('1.21.11');
  let completeOld!: (stack: ConnectedProtocolStack) => void;
  let oldSignal: AbortSignal | undefined;
  const oldResult = new Promise<ConnectedProtocolStack>(resolve => { completeOld = resolve; });
  const bridge = bridgeAt(1, ({ port, signal }) => {
    if (port !== 1) return Promise.resolve(selected(next.port, '1.21.11'));
    oldSignal = signal;
    return oldResult;
  }, {
    target: { host: '127.0.0.1', port: 1, username: 'ProtocolTester', version: 'auto' },
    options: { handshakeHost: 'previous.fixture.invalid', pinnedAddresses: ['127.0.0.2'] },
  });
  bridge.start();
  expect(bridge.link.negotiated).toBeNull();
  await bridge.stop();
  expect(oldSignal?.aborted).toBe(true);
  bridge.retarget({ host: '127.0.0.1', port: 2, username: 'ProtocolTester', version: 'auto' });
  bridge.start();
  completeOld(selected(old.port, '1.20.6'));

  await vi.waitFor(() => {
    expect(bridge.link).toMatchObject({
      phase: 'online', target: { port: 2 },
      negotiated: { version: '1.21.11', protocol: 774 },
    });
  }, { timeout: 10_000 });
  expect(old.handshakes).toEqual([]);
  expect(next.handshakes).toEqual([774]);
  expect(next.virtualHosts).toEqual(['127.0.0.1']);
}, 12_000);

it('keeps an unsupported advertised protocol as the connection failure without falling back to a login', async () => {
  const server = await serve('1.21.11');
  const bridge = bridgeAt(server.port, async () => {
    throw Object.assign(new Error('Unsupported Java protocol 9999'), { code: 'MINECRAFT_JAVA_PROTOCOL_UNSUPPORTED' });
  });
  bridge.start();
  await vi.waitFor(() => expect(bridge.link).toMatchObject({
    phase: 'stopped', failure: '版本:Unsupported Java protocol 9999', negotiated: null,
  }));
  expect(bridge.active).toBe(false);
  expect(server.handshakes).toEqual([]);
});
