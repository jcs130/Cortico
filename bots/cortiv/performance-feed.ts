import type { World } from 'cortico/core/types.ts';

type Source = World & { readPerformanceActivity?(): unknown | Promise<unknown> };
type Stage = World & { publishPerformanceActivity?(sample: unknown): void };

/** A transient World-to-stage observation. It never enters the event store or a model request. */
export function performanceFeed(worlds: readonly World[], enabled: () => boolean) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let owner: object | undefined;
  let pending = false;
  let advertised = false;

  function unavailable(stage: Stage): void {
    if (!advertised) return;
    advertised = false;
    stage.publishPerformanceActivity?.({
      source: 'minecraft', observedAt: Date.now(), mode: 'unavailable', activityId: 'unavailable',
    });
  }

  async function sample(active: object): Promise<void> {
    const stage = worlds.find(world => world.id === 'avatar-stage') as Stage | undefined;
    if (!stage?.publishPerformanceActivity) return;
    if (!enabled()) { unavailable(stage); return; }
    if (pending) return;
    const source = worlds.find(world => world.id === 'minecraft') as Source | undefined;

    pending = true;
    try {
      const value = await source?.readPerformanceActivity?.();
      if (active !== owner) return;
      if (!enabled() || value == null) { unavailable(stage); return; }
      advertised = true;
      stage.publishPerformanceActivity(value);
    } catch {
      if (active === owner) unavailable(stage);
    } finally {
      pending = false;
    }
  }

  return {
    start() {
      if (timer) return;
      const active = {};
      owner = active;
      timer = setInterval(() => void sample(active), 5_000);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      owner = undefined;
    },
  };
}
