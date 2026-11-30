import { expect, it } from 'vitest';
import { ConnectedWorkerBody } from '../../../src/worlds/minecraft/connected-worker.ts';
import { Executor } from '../../../src/worlds/minecraft/executor.ts';
import { fakeBot, log, nextTaskId } from './executor-harness.ts';

it('projects the admission and completion reported by the same native executor', async () => {
  const bot = fakeBot();
  const queue = new Executor({ getBot: () => bot as never, log, nextId: nextTaskId(), report: (report) => body.onTaskReport(report) });
  const body = new ConnectedWorkerBody({
    tools: () => [],
    invoke: async (_name, _args, _context, onAdmission) => queue.submit([{ skill: 'chat', text: 'fixture' }], 'append', undefined, onAdmission),
    facts: () => [{ key: 'place', text: 'fixture terrain' }],
    ready: () => true,
    queueSize: () => { const status = queue.status(); return Number(status.running !== null) + status.waiting.length; },
    log, settled: () => undefined,
  });
  const signal = AbortSignal.timeout(5000);
  try {
    const call = () => body.call('mc_do', {}, { requestId: 'fixture-call', signal });
    expect(await call()).toMatchObject({ failed: true });
    body.onSpawn();
    const accepted = (await call()).execution;
    expect(accepted?.id).toBe(`${body.journal.run}:1`);
    await expect.poll(() => body.task('task', accepted!.id)).toMatchObject({
      phase: 'completed', terminal: true, goalCompleted: false, evidence: { nativeId: 1 },
    });
    expect(bot.said).toEqual(['fixture']);
    expect(body.currentFacts().parts).toEqual([{ key: 'place', text: 'fixture terrain' }]);
    const generation = body.executionState().generation;
    const lastDecision = body.decisionSignal(signal);
    body.onDisconnect();
    expect(lastDecision.aborted).toBe(true);
    expect(body.executionState().generation).toBeGreaterThan(generation);
    expect(body.currentFacts().parts).toEqual([]);
    expect((await call()).execution).toBeUndefined();
    expect(bot.said).toEqual(['fixture']);
    body.onSpawn();
    expect(body.decisionSignal(signal).aborted).toBe(false);
    expect(lastDecision.aborted).toBe(true);
  } finally { queue.shutdown(); }
});

it('exposes exact mounted skill syntax on demand without taking the body', async () => {
  const body = new ConnectedWorkerBody({
    tools: () => [
      { name: 'mc_do', description: 'Native task', tags: ['act'], parameters: {type:'object'}, handler: async () => '' },
      { name: 'mc_scout', description: 'Native probe', tags: ['read'], parameters: {type:'object'}, handler: async () => '' },
    ],
    invoke: async () => { throw new Error('help must not enter the executor'); },
    facts: () => [], ready: () => true, queueSize: () => 0, log, settled: () => undefined,
  });
  body.onSpawn();
  expect(body.tools().map(tool => tool.name)).toContain('mc_tool_help');
  const help = (name: string, skill?: string) => body.call('mc_tool_help', { name, skill },
    { requestId: 'fixture-help', signal: AbortSignal.timeout(5000) });
  expect(await help('mc_do', 'craft')).toMatchObject({ text: expect.stringContaining('"skill":"craft"') });
  expect(await help('mc_scout', 'craft')).toMatchObject({ failed: true });
  expect(await help('mc_task_agent')).toMatchObject({ failed: true });
});
