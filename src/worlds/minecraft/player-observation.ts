import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { AIR_NAMES, blockAtCell } from './cell-facts.ts';
import type { Cell } from './geometry.ts';
import { blocksSight, canSeeBlockAt } from './terrain.ts';

type Block = NonNullable<ReturnType<typeof blockAtCell>>;
interface RayIntersection {
  intersect(shapes: Block['shapes'], position: Vec3): unknown;
}

/** Models can use the loaded world for trip safety without receiving facts hidden behind terrain. */
export function observedBlockAt(bot: Bot, cell: Cell): ReturnType<typeof blockAtCell> {
  const position = bot.entity?.position;
  if (!position) return null;
  const eyeHeight = (bot.entity as { eyeHeight?: number }).eyeHeight ?? 1.62;
  const eye = position.offset(0, eyeHeight, 0);
  const delta = new Vec3(cell.x + 0.5, cell.y + 0.5, cell.z + 0.5).minus(eye);
  const distance = delta.norm();
  if (distance > 48) return null;
  const block = blockAtCell(bot, cell);
  if (!block) return null;
  if (!AIR_NAMES.has(block.name)) return canSeeBlockAt(bot, cell) ? block : null;
  if (distance < 1e-6) return block;
  const blocked = bot.world.raycast(eye, delta.scaled(1 / distance), distance, (hit: Block, ray?: RayIntersection) =>
    blocksSight(hit.name) && ray?.intersect(hit.shapes, hit.position) != null);
  return blocked === null ? block : null;
}
