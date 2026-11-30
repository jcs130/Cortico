import type { RunPhase } from '../../core/types.ts';
import type { QueueStatus, SkillCall, TaskReport } from './executor.ts';

export type ViewerPhase = Pick<RunPhase, 'state' | 'round' | 'enteredAt'>;

const phaseTitles: Record<RunPhase['state'], string> = {
  idle: '等待新事件',
  delivering: '接收最新事件',
  model: '等待模型输出',
  tools: '调用工具',
  backoff: '等待模型重试',
  handoff: '整理上下文',
};

const skillTitles: Partial<Record<SkillCall['skill'], string>> = {
  goto: '赶路', tunnel: '挖通道', excavate: '挖掘', surface: '出水或上升脱困',
  collect: '采集', stow: '存物', take: '取物', craft: '合成', smelt: '烧炼',
  equip: '换装', ride: '乘载具', attack: '攻击', use: '使用物品', probe: '查看环境',
  chat: '发出聊天',
};

export function viewerPhase(phase: ViewerPhase) {
  return {
    id: 'current-phase', kind: 'phase', source: 'system2',
    status: phase.state === 'idle' ? 'unknown' : 'running',
    title: phaseTitles[phase.state], at: phase.enteredAt, round: phase.round,
  };
}

export function viewerAdmission(taskId: number, steps: readonly SkillCall[], at: string) {
  const labels = steps.slice(0, 5).map(step => skillTitles[step.skill] ?? step.skill);
  return {
    id: `admitted-${taskId}`, kind: 'tool', status: 'accepted', source: 'unknown',
    title: labels.join('、') + (steps.length > labels.length ? `等 ${steps.length} 步` : ''),
    at, taskId,
  };
}

export function viewerTaskReport(report: TaskReport, at: string) {
  if (report.taskId === undefined || report.kind === 'reflex') return null;
  const [title, status] = {
    done: ['动作完成', 'completed'],
    partial: ['部分完成', 'unknown'],
    blocked: ['动作受阻', 'failed'],
    superseded: ['动作被替换', 'cancelled'],
    cancelled: ['动作取消', 'cancelled'],
  }[report.kind];
  return { id: `finished-${report.taskId}`, kind: 'execution', source: 'unknown', status, title, at, taskId: report.taskId };
}

export function viewerBody(queue: QueueStatus, now: number) {
  const running = queue.running;
  const status = running ? 'running' : queue.waiting.length ? 'accepted' : 'unknown';
  const title = queue.hold ? '身体 · 暂时接管' : running ? '身体 · 执行中'
    : queue.waiting.length ? '身体 · 等待开始' : '身体 · 暂无任务';
  const text = running ? `任务 #${running.id} · 第 ${running.stepIndex + 1}/${running.stepCount} 步`
    : queue.waiting.length ? `队列 ${queue.waiting.length} 项` : undefined;
  return {
    id: 'current-body', kind: 'phase', source: 'unknown', status, title, text,
    at: new Date(running ? now - running.elapsedMs : now).toISOString(),
    result: { schema: 'body-status/v1', expiresAt: new Date(now + 8_000).toISOString() },
  };
}
