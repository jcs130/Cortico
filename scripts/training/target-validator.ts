import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import type { Example } from './messages.ts';
import { digest } from './redaction.ts';

/** Validate the exported payload after redaction. Scanner instances live for one export only. */
export function targetValidator() {
  const cache = new Map<string, ValidateFunction | null>();
  function validator(schema: object): ValidateFunction | null {
    const key = digest(JSON.stringify(schema));
    if (cache.has(key)) return cache.get(key)!;
    // Avoid cross-version $id resolution and unbounded caches. No remote loaders or async validators.
    let validate: ValidateFunction | null = null;
    try {
      const compiled = new Ajv2020({ strict: false, validateFormats: false, logger: false, ownProperties: true }).compile(schema);
      if (!('$async' in compiled)) validate = compiled;
    } catch { /* Unsupported drafts and unresolved references are not training evidence. */ }
    if (cache.size >= 256) cache.delete(cache.keys().next().value!);
    cache.set(key, validate);
    return validate;
  }

  return (row: Example): 'bad_tool_schema' | 'invalid_sft_arguments' | undefined => {
    const tools = new Map<string, ValidateFunction>();
    for (const { function: tool } of row.tools) {
      const check = validator(tool.parameters as object);
      if (!check) return 'bad_tool_schema';
      tools.set(tool.name, check);
    }
    // Historical actions may have used another menu. Invalid *rejected* calls are intentional.
    if (row.kind === 'sft') {
      for (const message of row.messages.slice(row.targetStart)) {
        for (const call of message.tool_calls ?? []) {
          const check = tools.get(call.function.name);
          try {
            if (!check || check(JSON.parse(call.function.arguments)) !== true) return 'invalid_sft_arguments';
          } catch { return 'invalid_sft_arguments'; }
        }
      }
    }
  };
}
