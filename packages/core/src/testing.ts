// Test helpers: a scripted model, so agent tests need no network or credentials.
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, type FauxResponseStep, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';

export { fauxText as text };

/** A model turn that calls tools: `toolCalls(["get_state", { id: "x" }], ...)`. */
export function toolCalls(...calls: [name: string, args: Record<string, unknown>][]) {
  return fauxAssistantMessage(
    calls.map(([name, args]) => fauxToolCall(name, args as never)),
    { stopReason: 'toolUse' },
  );
}

/** A final answer. */
export function answer(text: string) {
  return fauxAssistantMessage(text);
}

/**
 * Models that answer from a script, one response per request. Pass `model` as the agent's model:
 * `defineAgent({ ...config, model: scripted.model })`.
 */
export function scriptedModels(responses: FauxResponseStep[] = []) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const m = faux.getModel();
  return {
    models,
    model: `${m.provider}/${m.id}`,
    /** Add responses for later requests, for example after a restart. */
    script: (more: FauxResponseStep[]) => faux.appendResponses(more),
    remaining: () => faux.getPendingResponseCount(),
  };
}
