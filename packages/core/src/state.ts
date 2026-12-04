import { type ConversationDocToken, defineDoc, type JsonObject } from '@earendil-works/pi-durable';

export interface StateDefinition<T extends JsonObject> {
  /** Stable, namespaced name, such as "smart-home.policy". Stored data is keyed by it: never rename it casually. */
  readonly name: string;
  /** Bump when the shape changes incompatibly. */
  readonly version: number;
  readonly initial: () => T;
}

/** A conversation's typed application state. It commits atomically with the transcript, and UIs can watch it. */
export type State<T extends JsonObject> = ConversationDocToken<T>;

const initials = new WeakMap<object, () => JsonObject>();

/** The initial value of a state defined with `defineState`. */
export function initialState<T extends JsonObject>(state: State<T>): T {
  const initial = initials.get(state);
  if (!initial) throw new Error('Not a state from defineState()');
  return initial() as T;
}

/**
 * Per-conversation application state with Pico's defaults: keep the latest value only, and copy it into forks.
 * For other choices, use Pi's `defineDoc` directly.
 */
export function defineState<T extends JsonObject>({ name, version, initial }: StateDefinition<T>): State<T> {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`State name "${name}" must be lowercase, like "my-agent.settings"`);
  if (name.startsWith('pi.')) throw new Error(`State name "${name}" uses the reserved "pi." prefix`);
  const token = defineDoc<T>({
    kind: name,
    version,
    scope: 'conversation',
    history: 'latest',
    fork: 'current',
    initial,
    checkpointWhen: () => false,
  });
  initials.set(token, initial);
  return token;
}
