import { type Example, object } from './messages.ts';
import { validateSlice, type TraceSlice } from './replay.ts';

/** A run may resume with events and assistant calls from a prior process.
 * A full call ID is already in the output. Keep no message bodies here. */
export function splitBoundary() {
  const seen = { train: new Set<string>(), val: new Set<string>() };
  return (row: Example) => {
    const ids = ['input:' + row.prompt.inputSha256];
    for (const msg of [...row.messages, ...(row.rejected ?? [])]) {
      for (const call of msg.tool_calls ?? []) ids.push('call:' + call.id);
    }
    const other = seen[row.split === 'train' ? 'val' : 'train'];
    if (ids.some(id => other.has(id))) return false;
    for (const id of ids) seen[row.split].add(id);
    return true;
  };
}

export type RunPin = Required<Pick<TraceSlice, 'run' | 'systemPromptSha256' | 'toolSchemaSha256'>>;

/** Pin distinct prompt/menu versions in one export so split checks span releases. */
export function pinnedRuns(raw: unknown, common: TraceSlice) {
  if (raw === undefined) return;
  if (common.run || common.systemPromptSha256 || common.toolSchemaSha256) {
    throw Error('run pins conflict with individual version filters');
  }
  if (!Array.isArray(raw) || !raw.length) throw Error('expected a nonempty run pin list');
  const pins = new Map<string,RunPin>();
  for (const row of raw) {
    if (!object(row) || Object.keys(row).length !== 3 || typeof row.run !== 'string' ||
        typeof row.systemPromptSha256 !== 'string' || typeof row.toolSchemaSha256 !== 'string') {
      throw Error('expected run, systemPromptSha256 and toolSchemaSha256');
    }
    const pin = {run:row.run, systemPromptSha256:row.systemPromptSha256, toolSchemaSha256:row.toolSchemaSha256};
    validateSlice(pin);
    if (pins.has(pin.run)) throw Error('multiple pins for one run');
    pins.set(pin.run, pin);
  }
  return pins;
}
