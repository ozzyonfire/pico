import type { Context } from '@earendil-works/chord/context';
import {
  type ConversationDocToken,
  type ConversationId,
  type DocumentReader,
  defineDoc,
  type JsonObject,
  type SessionDocToken,
  type Tx,
} from '@earendil-works/pi-durable';

/**
 * Where state lives:
 * - `"conversation"` (default): each conversation has its own copy, such as what one chat has seen.
 * - `"agent"`: one copy shared by all of the agent's conversations, such as a household-wide setting.
 */
export type StateScope = 'conversation' | 'agent';

export interface StateDefinition<T extends JsonObject> {
  /** Stable, namespaced name, such as "smart-home.policy". Stored data is keyed by it: never rename it casually. */
  readonly name: string;
  /** Bump when the shape changes incompatibly. */
  readonly version: number;
  readonly initial: () => T;
  /** Default "conversation". Changing it later starts from `initial` again: the two scopes are stored separately. */
  readonly scope?: StateScope;
}

/** State each conversation has its own copy of. */
export type ConversationState<T extends JsonObject> = ConversationDocToken<T>;
/** State shared by all of an agent's conversations. */
export type AgentState<T extends JsonObject> = SessionDocToken<T>;
/** Typed application state. It commits atomically with the transcript, and UIs can watch it. */
export type State<T extends JsonObject> = ConversationState<T> | AgentState<T>;

const meta = new WeakMap<object, { readonly initial: () => JsonObject; readonly scope: StateScope }>();

function metaOf(state: State<JsonObject>) {
  const found = meta.get(state);
  if (!found) throw new Error('Not a state from defineState()');
  return found;
}

/** The initial value of a state defined with `defineState`. */
export function initialState<T extends JsonObject>(state: State<T>): T {
  return metaOf(state as State<JsonObject>).initial() as T;
}

export function stateScope(state: State<JsonObject>): StateScope {
  return metaOf(state).scope;
}

/**
 * Application state with Pico's defaults: keep the latest value only, and (for conversation state) copy it into forks.
 * For other choices, use Pi's `defineDoc` directly.
 */
export function defineState<T extends JsonObject>(definition: StateDefinition<T> & { readonly scope: 'agent' }): AgentState<T>;
export function defineState<T extends JsonObject>(
  definition: StateDefinition<T> & { readonly scope?: 'conversation' },
): ConversationState<T>;
export function defineState<T extends JsonObject>({ name, version, initial, scope = 'conversation' }: StateDefinition<T>): State<T> {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`State name "${name}" must be lowercase, like "my-agent.settings"`);
  if (name.startsWith('pi.') || name.startsWith('pico.')) throw new Error(`State name "${name}" uses a reserved prefix`);
  if (scope !== 'conversation' && scope !== 'agent') throw new Error(`State "${name}" scope must be "conversation" or "agent"`);
  const token =
    scope === 'agent'
      ? defineDoc<T>({ kind: name, version, scope: 'session', initial, checkpointWhen: () => false })
      : defineDoc<T>({
          kind: name,
          version,
          scope: 'conversation',
          history: 'latest',
          fork: 'current',
          initial,
          checkpointWhen: () => false,
        });
  meta.set(token, { initial, scope });
  return token;
}

/** Read `state` as seen from `conversationId`, or its initial value if never written. */
export async function readState<T extends JsonObject>(
  reader: DocumentReader,
  state: State<T>,
  conversationId: ConversationId,
  context: Context,
): Promise<Readonly<T>> {
  const value =
    stateScope(state as State<JsonObject>) === 'agent'
      ? await reader.snapshot(state as AgentState<T>, context)
      : await reader.snapshot(state as ConversationState<T>, conversationId, context);
  return value ?? initialState(state);
}

/** The writable draft of `state` in commit `tx`, as seen from `conversationId`. */
export async function stateDraft<T extends JsonObject>(tx: Tx, state: State<T>, conversationId: ConversationId): Promise<T> {
  const draft =
    stateScope(state as State<JsonObject>) === 'agent'
      ? await tx.doc(state as AgentState<T>)
      : await tx.doc(state as ConversationState<T>, conversationId);
  return draft as T;
}
