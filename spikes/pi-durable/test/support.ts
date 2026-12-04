import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux';
import type { Conversation, ModelRef } from '@earendil-works/pi-durable';

export const context = BACKGROUND_CONTEXT;

/** A scripted model: each request takes the next response. No network, no credentials. */
export function scriptedModels(responses: FauxResponseStep[]) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const m = faux.getModel();
  const model: ModelRef = { provider: m.provider, modelId: m.id };
  return { faux, models, model };
}

export interface TranscriptLine {
  kind: string;
  role?: string;
  text: string;
  isError?: boolean;
}

/** The conversation's entries, oldest first, reduced to what tests assert on. */
export async function transcript(root: Conversation): Promise<TranscriptLine[]> {
  const lines: TranscriptLine[] = [];
  let cursor;
  do {
    const page = await root.entries({ order: 'ascending' }, 100, cursor, context);
    for (const entry of page.items) {
      for (const message of entry.model ?? []) {
        const text =
          typeof message.content === 'string'
            ? message.content
            : message.content
                .map((block) =>
                  block.type === 'text' ? block.text : block.type === 'toolCall' ? `call:${block.name}(${JSON.stringify(block.arguments)})` : '',
                )
                .join('');
        lines.push({
          kind: entry.kind,
          role: message.role,
          text,
          ...(message.role === 'toolResult' ? { isError: message.isError } : {}),
        });
      }
    }
    cursor = page.next;
  } while (cursor);
  return lines;
}
