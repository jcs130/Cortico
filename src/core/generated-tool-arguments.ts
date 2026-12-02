/** Provider evidence that one fresh model-generated argument object failed JSON Schema. */
export interface GeneratedToolArgumentsFailure {
  toolName?: string;
  instancePath?: readonly (string | number)[];
  keyword?: string;
}

export const GENERATED_TOOL_ARGUMENTS_ERROR = 'The model generated arguments that failed the declared tool JSON Schema.';

export function toolArgumentsCorrection(failure: GeneratedToolArgumentsFailure, tools: readonly { name: string }[]): string | undefined {
  const { toolName, instancePath, keyword } = failure;
  if (!toolName || !tools.some(tool => tool.name === toolName)) return undefined;
  const path = instancePath === undefined ? '' : ' at ' + (instancePath.length ? '/' + instancePath.join('/') : 'the argument root');
  const constraint = keyword ? ' (' + keyword + ')' : '';
  return 'The model service rejected the generated arguments for ' + toolName + path + constraint
    + '. Use its declared schema to correct the arguments if this call is still needed.';
}
