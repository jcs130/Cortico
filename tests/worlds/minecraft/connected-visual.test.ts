import type { Bot } from 'mineflayer';
import { describe, expect, it, vi } from 'vitest';
import { createConnectedVisual, connectedVisualToolDecls } from '../../../src/worlds/minecraft/connected-visual.ts';
import type { ToolCallContext } from '../../../src/core/types.ts';

const ctx = { role: 'main' } as ToolCallContext;
const bot = {} as Bot;
const visible = { kind: 'voxels', format: 'visible', coverage: { invisibleCount: 12 } };

function fixture(viewerAssetsDir?: string) {
  let scope: string | undefined = 'known-world';
  const captured = new Uint8Array([137, 80, 78, 71]);
  const sdk = {
    SPATIAL_QUERY_SCHEMA: {
      properties: { bounds: { type: 'array' }, cursor: { type: 'string' }, sites: { type: 'array', maxItems: 4 } },
    },
    observeSpatial: vi.fn((_bot, query) => query.mode === 'sites'
      ? { kind: 'sites', sites: query.sites.map((at: number[]) => ({ at, target: null })) }
      : { ...visible, consumedCursor: query.cursor }),
    createBorrowedVisual: vi.fn(({ current }: { current: () => unknown }) => ({
      async capture(args: { signal?: AbortSignal }) {
        if (!current() || args.signal?.aborted) return { status: 'failed', reason: 'not-ready', text: 'No current scene.' };
        return { status: 'captured', text: 'Observed first-person scene.', png: captured };
      },
      cancel() {},
    })),
  };
  const services = { sdk, profile: { viewerAssetsDir } };
  const adapter = createConnectedVisual(services, () => scope ? bot : null,
    () => scope ? { bot, scope, viewerUrl: 'http://127.0.0.1:1234/' } : null);
  return {
    services, sdk, adapter, captured,
    disconnect() { scope = undefined; },
    tool(name: string, acceptsPng = true) { return adapter.tools(acceptsPng).find(t => t.name === name)!; },
  };
}

describe('connected Minecraft observations', () => {
  it('offers available read-only capabilities only', () => {
    expect(connectedVisualToolDecls(undefined)).toEqual([]);
    expect(fixture().adapter.tools(true).map(t => t.name)).toEqual(['mc_observe']);
    expect(fixture('assets').adapter.tools(true).map(t => t.name)).toEqual(['mc_observe', 'mc_review_view']);
  });

  it('uses visible geometry, accepts an explicit cursor, and rejects dense reads before the SDK is called', async () => {
    const f = fixture();
    const observe = f.tool('mc_observe');
    const result = await observe.handler({ mode: 'voxels', format: 'visible', cursor: 'opaque' }, ctx);
    expect(JSON.parse(result as string)).toEqual({ ...visible, consumedCursor: 'opaque' });
    expect(await observe.handler({ format: 'dense' }, ctx)).toMatchObject({ failed: true });
    expect(f.sdk.observeSpatial).toHaveBeenCalledTimes(1);
    f.disconnect();
    expect(await observe.handler({}, ctx)).toMatchObject({ failed: true });
    expect(f.sdk.observeSpatial).toHaveBeenCalledTimes(1);
  });

  it('declares local camp coverage and asks the SDK to omit the unattached cleanup skill', async () => {
    const f = fixture('assets');
    const observeCampLayout = vi.fn(() => ({ scannedBounds: [-4, 60, -4, 4, 65, 4], unknownCells: 230 }));
    const adapter = createConnectedVisual(
      { ...f.services, sdk: { ...f.sdk, observeCampLayout } }, () => bot, () => null,
    );
    const observe = adapter.tools(true).find(t => t.name === 'mc_observe')!;
    expect(observe.description).toContain('只看脚下附近');
    expect(observe.description).toContain('mc_review_view');
    const outcome = JSON.parse(await observe.handler({ mode: 'camp' }, ctx) as string);
    expect(outcome).toMatchObject({ unknownCells: 230 });
    expect(observeCampLayout).toHaveBeenCalledWith(bot, { cleanupAvailable: false });
  });

  it('reads absolute sites without converting unknown into air or mixing it with volume cursors', async () => {
    const f = fixture();
    const observe = f.tool('mc_observe');
    const sites = [[-27, 63, 14]];
    expect(observe.parameters).toMatchObject({ properties: { sites: { maxItems: 4 } } });
    expect(JSON.parse(await observe.handler({ mode: 'sites', sites }, ctx) as string)).toEqual({
      kind: 'sites', sites: [{ at: sites[0], target: null }],
    });
    for (const args of [
      { mode: 'sites' },
      { mode: 'sites', sites, cursor: 'opaque' },
      { mode: 'sites', sites, format: 'visible' },
      { sites },
      { bounds: [0, 0, 0, 0, 0, 0], cursor: 'opaque' },
      { mode: 'rays' },
    ]) {
      expect(await observe.handler(args, ctx)).toMatchObject({ failed: true });
    }
    expect(f.sdk.observeSpatial).toHaveBeenCalledTimes(1);
  });

  it('lends the same capture to a separately routed image model without requiring a legacy tool receipt', async () => {
    const f = fixture('assets');
    await expect(f.adapter.capture({ forceImage: false })).resolves.toEqual({
      status: 'captured', text: 'Observed first-person scene.', png: f.captured,
    });
    await expect(fixture().adapter.capture({ forceImage: true })).resolves.toMatchObject({
      status: 'failed', reason: 'unavailable',
    });
    const signal = AbortSignal.abort();
    await expect(f.adapter.capture({ forceImage: true, signal })).resolves.toMatchObject({ status: 'failed' });
  });

  it('attaches the SDK’s PNG bytes only for an image-capable caller with a current scene', async () => {
    const f = fixture('assets');
    const review = f.tool('mc_review_view');
    expect(await f.tool('mc_review_view', false).handler({}, ctx)).toMatchObject({ text: expect.stringContaining('外观尚未评估') });
    expect(await review.handler({ force_image: 'true' }, ctx)).toMatchObject({ failed: true });
    expect(await review.handler({}, ctx)).toMatchObject({
      text: 'Observed first-person scene.',
      blobs: [{ mime: 'image/png', bytes: f.captured, fallbackText: expect.stringContaining('外观尚未评估') }],
    });
    const signal = AbortSignal.abort();
    expect(await review.handler({}, { ...ctx, signal })).toMatchObject({ failed: true, text: 'No current scene.' });
    f.disconnect();
    expect(await review.handler({}, ctx)).toMatchObject({ failed: true });
  });
});
