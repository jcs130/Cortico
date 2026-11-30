import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

type Block = NonNullable<ReturnType<Bot['blockAt']>>;
const DIG_REACH = 5.1;
type ShapeIterator = { intersect(shapes: number[][], position: Vec3): { pos: Vec3 } | null };
type ShapeRaycast = {
  raycast(origin: Vec3, direction: Vec3, range: number, match: (block: Block, iterator: ShapeIterator) => boolean): Block | null;
};

function columnsLoaded(bot: Bot, origin: Vec3, target: Vec3): boolean {
  const delta = target.minus(origin);
  const crossings = [0, 1];
  for (const axis of ['x', 'z'] as const) {
    const start = Math.floor(origin[axis] / 16);
    const end = Math.floor(target[axis] / 16);
    if (start !== end) crossings.push((Math.max(start, end) * 16 - origin[axis]) / delta[axis]);
  }
  crossings.sort((a, b) => a - b);
  return crossings.every((end, i) => {
    if (i === 0) return true;
    const middle = (crossings[i - 1] + end) / 2;
    return bot.world.getColumnAt(origin.plus(delta.scaled(middle))) != null;
  });
}

/** Physical reach includes glass and uses live geometry. Empty target shapes (e.g. grass)
 * can be selected; empty shapes belonging to other cells do not block the swing. */
export function canReachDig(bot: Bot, block: Block): boolean {
  const entity = bot.entity;
  if (!entity?.position || block.diggable === false) return false;
  const point = block.position;
  const eye = entity.position.offset(0, (entity as { eyeHeight?: number }).eyeHeight ?? 1.62, 0);
  const center = point.offset(0.5, 0.5, 0.5);
  if (eye.distanceTo(center) > DIG_REACH) return false;
  const world = bot.world as unknown as ShapeRaycast;
  const samples = [
    center,
    ...block.shapes.flatMap(([x0, y0, z0, x1, y1, z1]) => {
      const x = (x0 + x1) / 2, y = (y0 + y1) / 2, z = (z0 + z1) / 2;
      return [point.offset(x, y, z),
        point.offset((x0 + x) / 2, y, z), point.offset((x1 + x) / 2, y, z),
        point.offset(x, (y0 + y) / 2, z), point.offset(x, (y1 + y) / 2, z),
        point.offset(x, y, (z0 + z) / 2), point.offset(x, y, (z1 + z) / 2)];
    }),
  ];
  return samples.some(sample => {
    const direction = sample.minus(eye);
    const length = direction.norm();
    if (length < 1e-6) return true;
    if (length > DIG_REACH || !columnsLoaded(bot, eye, sample)) return false;
    const hit = world.raycast(eye, direction.scaled(1 / length), length, (cell, iterator) => {
      return (cell.position.equals(point) && cell.shapes.length === 0)
        || iterator.intersect(cell.shapes, cell.position) != null;
    });
    return hit?.position.equals(point) === true;
  });
}
