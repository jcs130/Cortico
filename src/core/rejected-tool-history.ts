import type { ContextRecord } from '../protocol/open-responses/context.ts';
import { UNKNOWN_TOOL, unknownToolReceipt } from './markers.ts';

/**
 * A non-dispatched call is a poor demonstration. Retain the newest rejection of
 * each spelling with its original call and response. Project only the next
 * input. The session, transcript and audit trail remain append-only.
 */
export function compactUnknownCalls(
  records: readonly ContextRecord[],
  names: readonly string[],
): readonly ContextRecord[] {
  let count=0;
  for (const {item} of records) {
    if (item.type === 'function_call_output' && typeof item.output === 'string'
        && item.output.startsWith(UNKNOWN_TOOL) && ++count === 2) break;
  }
  if (count < 2) return records;
  const ids = new Map<string,number>();
  const duplicates = new Set<string>();
  const eligible: { start:number; end:number; name:string; id:string }[] = [];
  const paired = new Set<string>();
  const known = new Set(names);
  for (const [index,{ item, context }] of records.entries()) {
    if (item.type === 'function_call') {
      if (ids.has(item.call_id) || paired.has(item.call_id)) duplicates.add(item.call_id);
      ids.set(item.call_id,index);
      continue;
    }
    if (item.type !== 'function_call_output') continue;
    const id = item.call_id;
    if (paired.has(id)) duplicates.add(id);
    paired.add(id);
    const start = ids.get(id);
    if (start === undefined || !id || context.blobs?.length || context.frame || context.worldReceipt !== null) continue;
    const call = records[start].item;
    if (call.type !== 'function_call' || typeof item.output !== 'string' || !item.output.startsWith(UNKNOWN_TOOL)) continue;
    // Only the dispatcher may tag an unknown call. Legacy receipts lack that
    // tag. Accept only the exact historical diagnostic of an unregistered
    // spelling with a matching suggestion, never a free-form tool response.
    if (!context.unknownTool && (known.has(call.name) || item.output === UNKNOWN_TOOL
        || item.output !== unknownToolReceipt(call.name,names))) continue;
    eligible.push({start,end:index,name:call.name,id});
  }
  const skipped = new Set<number>();
  const seen = new Set<string>();
  for (const candidate of eligible.reverse()) {
    if (duplicates.has(candidate.id)) continue;
    if (seen.has(candidate.name)) {
      skipped.add(candidate.start);
      skipped.add(candidate.end);
    } else seen.add(candidate.name);
  }
  return skipped.size ? records.filter((_,i)=>!skipped.has(i)) : records;
}
