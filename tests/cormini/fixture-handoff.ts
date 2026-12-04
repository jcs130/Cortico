import {
  extractHandoffStateCard as extractCard,
  renderHandoffDelivery as renderDelivery,
  renderHandoffNote as render,
} from '../../bots/cormini/persona/handoffNote.ts';
import type { ChatMessage } from '../core/fixture-types.ts';

import { records } from '../core/fixture-protocol.ts';
export * from '../../bots/cormini/persona/handoffNote.ts';
export function renderHandoffNote(snapshot: ChatMessage[], options: Parameters<typeof render>[1]): ReturnType<typeof render> {
  return render(records(snapshot), options);
}
export function extractHandoffStateCard(snapshot: ChatMessage[], options: Parameters<typeof extractCard>[1]): ReturnType<typeof extractCard> {
  return extractCard(records(snapshot), options);
}
export function renderHandoffDelivery(
  snapshot: ChatMessage[],
  options: Parameters<typeof renderDelivery>[1],
  archive?: Parameters<typeof renderDelivery>[2],
): ReturnType<typeof renderDelivery> {
  return renderDelivery(records(snapshot), options, archive);
}
