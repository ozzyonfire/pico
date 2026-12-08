import type { Context } from '@earendil-works/chord/context';
import { type ConversationId, type DocumentReader, defineDoc } from '@earendil-works/pi-durable';

/** Maps conversation keys to Pi conversation ids. Session-scoped: one per store. */
export const ConversationKeys = defineDoc<{ byKey: Record<string, number> }>({
  kind: 'pico.conversation-keys',
  version: 1,
  scope: 'session',
  initial: () => ({ byKey: {} }),
  checkpointWhen: () => false,
});

/** A lookup from conversation id to its key (undefined for the main conversation). */
export async function keyLookup(reader: DocumentReader, context: Context): Promise<(id: ConversationId) => string | undefined> {
  const byKey = (await reader.snapshot(ConversationKeys, context))?.byKey ?? {};
  const keys = new Map(Object.entries(byKey).map(([key, id]) => [id, key]));
  return (id) => keys.get(id as unknown as number);
}
