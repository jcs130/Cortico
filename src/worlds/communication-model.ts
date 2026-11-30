import { createSpecialistGateway, normalizeSpecialistModel, type SpecialistResponse } from './specialist-model.ts';

export type CommunicationRole = 'game' | 'bilibili';

export interface CommunicationModel {
  model: string;
  draft(input: { instruction: string; payload: string }, signal?: AbortSignal): Promise<SpecialistResponse>;
}

const SETTINGS = {
  game: { model: 'CORTICO_MINECRAFT_COMMUNICATION_MODEL', effort: 'CORTICO_MINECRAFT_COMMUNICATION_REASONING', label: '游戏交流' },
  bilibili: { model: 'CORTICO_BILIBILI_COMMUNICATION_MODEL', effort: 'CORTICO_BILIBILI_COMMUNICATION_REASONING', label: '弹幕交流' },
} as const;

/** Each reply receives one bounded channel batch and no main session messages or tools. */
export function loadCommunicationModel(role: CommunicationRole, env: NodeJS.ProcessEnv = process.env): CommunicationModel | null {
  const settings = SETTINGS[role];
  if (!env[settings.model]?.trim()) return null;
  const model = normalizeSpecialistModel(env[settings.model], settings.model);
  const effort = env[settings.effort]?.trim();
  const ask = createSpecialistGateway(env, 'CORTICO_COMMUNICATION_URL', 'CORTICO_COMMUNICATION_KEY_ENV', settings.label);
  return {
    model,
    async draft({ instruction, payload }, signal) {
      if (!instruction.trim() || instruction.length > 3_000 || !payload.trim() || payload.length > 5_000) {
        throw new Error(settings.label + '请求超出短对话预算');
      }
      return ask({
        model, effort, instruction,
        content: [{ type: 'input_text', text: payload }],
        timeoutMs: 9_000, maxOutputTokens: 480, maxTextChars: 1_400, json: true,
      }, signal);
    },
  };
}
