import { isDeepStrictEqual } from 'node:util';
import type { ContextRecord } from '../protocol/open-responses/context.ts';

/**
 * Optional replay fallback for models that copy commentary across quiet wakes.
 * The loop vouches for a successful, sole, silent exit. Compare only adjacent,
 * complete four-record turns. Record identity breaks the chain on any reset.
 */
export class SilentExitHistory {
  private previous?: { receipt: ContextRecord; comment: ContextRecord };
  private readonly folded = new WeakSet<ContextRecord>();

  observe(records: readonly ContextRecord[], tool: string): void {
    if (records.length < 4) return;
    const [wake, comment, action, receipt] = records.slice(-4);
    const msg = comment.item, call = action.item, out = receipt.item;
    if (wake.item.type !== 'message' || wake.item.role !== 'user' || wake.context.frame
      || [wake, comment, action, receipt].some(r => r.context.blobs?.length || r.context.ephemeral || r.context.head)
      || msg.type !== 'message' || msg.role !== 'assistant' || msg.phase !== 'commentary'
      || msg.status !== 'completed' || !Array.isArray(msg.content) || msg.content.length !== 1
      || msg.content[0].type !== 'output_text' || !msg.content[0].text || msg.content[0].annotations?.length
      || !comment.context.responseId || comment.context.responseId !== action.context.responseId
      || comment.context.responseStatus !== 'completed' || action.context.responseStatus !== 'completed'
      || call.type !== 'function_call' || call.status !== 'completed' || call.name !== tool || call.arguments !== '{}'
      || out.type !== 'function_call_output' || out.status !== 'completed' || out.call_id !== call.call_id
      || receipt.context.worldReceipt || receipt.context.unknownTool) return;

    const last = this.previous;
    if (last && records.at(-5) === last.receipt && last.comment.item.type === 'message'
      && last.comment.context.responseId !== comment.context.responseId
      && isDeepStrictEqual(msg.content, last.comment.item.content)
      && isDeepStrictEqual(comment.context.origin, last.comment.context.origin)) {
      this.folded.add(comment);
    }
    this.previous = { receipt, comment };
  }

  // A message item may be marked completed even when the response hit its cap.
  // Keep the original for accounting and transcripts. Never split a mixed response.
  omitTruncatedProse(records: readonly ContextRecord[]): boolean {
    const id = records[0]?.context.responseId;
    if (!id || !records.every(({ context, item }) =>
      context.responseId === id && context.responseStatus === 'incomplete'
      && context.incompleteReason === 'max_output_tokens'
      && !context.blobs?.length && !context.ephemeral && !context.head && !context.frame
      && item.type === 'message' && item.role === 'assistant'
      && Array.isArray(item.content) && item.content.length > 0
      && item.content.every(part => part.type === 'output_text' && !part.annotations?.length)
    )) return false;
    for (const record of records) this.folded.add(record);
    return true;
  }

  view(records: readonly ContextRecord[]): ContextRecord[] {
    return records.filter(record => !this.folded.has(record));
  }
}
