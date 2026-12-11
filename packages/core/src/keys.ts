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

/** The tool that hands a task to a subagent. */
export const DELEGATE = 'delegate';

/**
 * Written on a subagent's conversation when it is created: which subagent it is, and the conversation it works for, so
 * an approval its tools ask for is attributed to the parent's conversation.
 */
export const SubagentLink = defineDoc<{ subagent: string; parent: number }>({
  kind: 'pico.subagent',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => ({ subagent: '', parent: -1 }),
  checkpointWhen: () => false,
});
