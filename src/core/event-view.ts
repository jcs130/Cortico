import type { EventEnvelope, World } from './types.ts';

/** Only the producer can shorten its own external text. Archive, receipts and media stay intact. */
export function eventView(
  delivered: readonly EventEnvelope[],
  worlds: readonly World[],
  report: (source: string, error: unknown) => void,
): readonly EventEnvelope[] {
  let view: readonly EventEnvelope[] = delivered;
  for (const world of worlds) {
    if (!world.projectEventBatch) continue;
    const inputs = delivered.filter(e => e.source === world.id && e.origin === 'external' && !e.blobs?.length);
    if (!inputs.length) continue;
    try {
      const projection = world.projectEventBatch(inputs.map(e => ({ ...e })));
      if (!projection.size) continue;
      const allowed = new Set(inputs);
      view = view.flatMap(e => {
        if (!allowed.has(e)) return [e];
        const text = projection.get(e.cursor);
        if (text === null) return [];
        return typeof text === 'string' && text.trim() && text !== e.text ? [{ ...e, text }] : [e];
      });
    } catch (error) { report(world.id, error); }
  }
  return view;
}
