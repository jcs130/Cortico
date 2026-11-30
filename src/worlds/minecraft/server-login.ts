import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Bot } from 'mineflayer';

interface LoginConnection {
  stop(): void;
  status(): { stage: string };
}

type InstallServerLogin = (bot: Pick<Bot, 'on' | 'once' | 'off' | 'chat' | '_client'>, options: {
  server: string;
  username: string;
  configFile: string;
  confirmation: 'plugin';
  report(status: { status: string; reason: string | null }): void;
}) => LoginConnection;

export interface ServerLoginSetup {
  file: string;
  install: InstallServerLogin;
}

/** The operator selects an installed SDK closure. The World config holds only the binding path. */
export async function serverLoginSetup(file: string): Promise<ServerLoginSetup> {
  if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('Minecraft serverLoginFile must be an absolute path');
  const root = process.env.CORTICO_MINECRAFT_SDK_ROOT;
  if (!root || !isAbsolute(root)) throw new Error('Minecraft server login requires CORTICO_MINECRAFT_SDK_ROOT');
  try {
    const path = createRequire(join(root, 'package.json')).resolve('agent-mc-world/client');
    const { installServerLogin } = await import(pathToFileURL(path).href) as { installServerLogin?: InstallServerLogin };
    if (typeof installServerLogin === 'function') return { file, install: installServerLogin };
  } catch {
    // Resolution failures can contain deployment paths. Keep the outward error generic.
  }
  throw new Error('Minecraft server login SDK could not be loaded');
}
