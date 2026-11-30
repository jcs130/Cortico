import type { SkillCall } from './skills.ts';

export interface PerformanceActivity {
  readonly source: 'minecraft';
  readonly observedAt: number;
  readonly mode: 'idle' | 'travel' | 'busy' | 'unavailable';
  readonly activityId: string;
  readonly scopeId: string;
}

export function isTravelStep(step: Readonly<SkillCall> | null): boolean {
  if (!step) return false;
  if (step.skill === 'goto') return !step.dryRun;
  if (step.skill === 'find') return step.direction !== undefined;
  if (step.skill === 'ride') return !step.off && step.to !== undefined;
  return step.skill === 'goto_player' || step.skill === 'follow';
}
