import { expect, it } from 'vitest';
import { viewerAdmission, viewerBody, viewerPhase, viewerTaskReport } from '../../../src/worlds/minecraft/viewer-activity.ts';

const at = '2026-01-01T00:00:00Z';

it('projects the model wait and a task receipt without exposing step arguments or receipt text', () => {
  expect(viewerPhase({ state: 'model', round: 2, enteredAt: at }))
    .toMatchObject({ id: 'current-phase', status: 'running', at, round: 2 });
  const admitted = viewerAdmission(42, [{ skill: 'chat', text: 'fixture-private' }], at);
  const partial = viewerTaskReport({ kind: 'partial', taskId: 42, text: 'fixture-private' }, at);
  expect(admitted).toMatchObject({ taskId: 42, status: 'accepted', title: '发出聊天' });
  expect(partial).toMatchObject({ taskId: 42, status: 'unknown', title: '部分完成' });
  expect(JSON.stringify({ admitted, partial })).not.toContain('fixture-private');
  expect(viewerTaskReport({ kind: 'cancelled', taskId: 42, text: '' }, at)?.status).toBe('cancelled');
  expect(viewerTaskReport({ kind: 'reflex', text: '' }, at)).toBeNull();
});

it('distinguishes body ownership from steps and expires the displayed snapshot', () => {
  const now = Date.parse(at);
  const queue = { running: null, hold: 'fixture-private', waiting: [{ id: 42, label: 'fixture-private' }] };
  const record = viewerBody(queue, now);
  expect(record).toMatchObject({ id: 'current-body', title: '身体 · 暂时接管', result: { schema: 'body-status/v1' } });
  expect(Date.parse(record.result.expiresAt)).toBeGreaterThan(now);
  expect(JSON.stringify(record)).not.toContain('fixture-private');
});
