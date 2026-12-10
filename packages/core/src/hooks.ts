// Lifecycle hooks: typed callbacks for points in an agent's life, so common needs (an audit log, context for the model,
// initial state) don't require raw Pi hooks. Each is built on a Pi hook or on Pico's own start-up, and runs as often as
// that point does: Pi re-runs work cut off by a crash, so most hooks are at-least-once. The guarantee is on each hook.

import type { Context } from '@earendil-works/chord/context';
import {
  type ConversationId,
  type GenerationHooks,
  GenerationTask,
  hook,
  type HookApi as PiHookApi,
  type HookRegistration,
  type JsonObject,
  type RunSummary,
  type ToolExecutionResult,
  type ToolHookCall,
  ToolTask,
  type Tx,
} from '@earendil-works/pi-durable';
import { keyLookup } from './keys.ts';
import type { RunningAgent } from './runtime.ts';
import { type State, stateDraft } from './state.ts';
import { type GuardApi, guardApi, type Services } from './tool.ts';

/** What hooks that run inside a conversation get: Pi's hook API (committed reads only), the services and `read(state)`. */
export type HookApi = GuardApi;

export interface StartApi {
  readonly services: Services;
  readonly agent: RunningAgent;
}

export interface ConversationCreatedApi {
  readonly services: Services;
  /** The writable draft of `state` in the creating commit, as this conversation sees it. */
  draft<T extends JsonObject>(state: State<T>): Promise<T>;
}

type Hook<E, R = void> = (event: E, api: HookApi, context: Context) => R | Promise<R>;

/**
 * Typed lifecycle hooks, given as `defineAgent({ on })` or in hooks.ts. Raw Pi hooks stay available as
 * `defineAgent({ hooks })`. `conversation` in an event is the conversation's key, undefined for the main one.
 */
export interface AgentHooks {
  /**
   * Each time `startAgent` has opened the store and made the schedules match the code, before it returns. Once per
   * start (every `pico dev` restart too), not once per agent: work left by the previous process may already be
   * running. A throw fails `startAgent`.
   */
  readonly start?: (api: StartApi) => void | Promise<void>;
  /**
   * Inside the commit that creates a conversation (the main one, or a new key), to give it initial state. Exactly once
   * per conversation: if it throws, the conversation is not created. Not for conversations created before the hook
   * existed. Keep it to state writes; it holds the store's commit line while it runs.
   */
  readonly conversationCreated?: (event: { readonly conversation: string | undefined }, api: ConversationCreatedApi) => void | Promise<void>;
  /**
   * Before each model request of a run (every tool round and retry), to give the model context, such as the time or a
   * device's state. Returned text is put before the newest user message for that request only: it is not stored in
   * the transcript, and later runs don't see it. Keep it quick. A throw is reported and the request goes without it.
   */
  readonly beforeRequest?: Hook<{ readonly conversation: string | undefined; readonly input: string }, string | undefined>;
  /**
   * After a run answered: the answer is committed and the ask has returned. At least once: a crash before the run ends
   * runs it again. Not after a failed or aborted run. A throw is reported and ignored.
   */
  readonly afterRun?: Hook<{ readonly conversation: string | undefined; readonly answer: string; readonly reason: RunSummary['reason'] }>;
  /**
   * Before a tool call runs, after guards passed it, to record it. At least once: a crash before Pi records the call
   * runs it again. For a tool with `approval`, before it waits. Use a guard to refuse; a throw here blocks the call.
   */
  readonly beforeTool?: Hook<{ readonly conversation: string | undefined; readonly call: ToolHookCall }>;
  /**
   * Before a call's result is committed, to record it. At least once: a crash before the commit runs it again (and a
   * replay-safe tool too). Sees every result, also blocked, interrupted and aborted calls (`result.diagnostics`).
   * Dedupe by `call.id`. A throw is reported and ignored; the result stands.
   */
  readonly afterTool?: Hook<{ readonly conversation: string | undefined; readonly call: ToolHookCall; readonly result: ToolExecutionResult }>;
}

const HOOK_NAMES: readonly (keyof AgentHooks)[] = ['start', 'conversationCreated', 'beforeRequest', 'afterRun', 'beforeTool', 'afterTool'];
// A global symbol, so the check holds even if a project loads two copies of this package.
const HOOKS_BRAND = Symbol.for('pico-agent.hooks');

/** Check `hooks` (unknown names are errors, to catch typos). For hooks.ts: `export default defineHooks({ ... })`. */
export function defineHooks(hooks: AgentHooks): AgentHooks {
  validateHooks(hooks);
  Object.defineProperty(hooks, HOOKS_BRAND, { value: true });
  return hooks;
}

/** Whether `value` came from `defineHooks` (used by file discovery). */
export function isAgentHooks(value: unknown): value is AgentHooks {
  return typeof value === 'object' && value !== null && HOOKS_BRAND in value;
}

export function validateHooks(hooks: AgentHooks): void {
  for (const [name, value] of Object.entries(hooks)) {
    if (!HOOK_NAMES.includes(name as keyof AgentHooks)) throw new Error(`Unknown hook "${name}"; hooks are ${HOOK_NAMES.join(', ')}`);
    if (value !== undefined && typeof value !== 'function') throw new Error(`Hook "${name}" must be a function`);
  }
}

async function keyOf(api: PiHookApi, context: Context): Promise<string | undefined> {
  return (await keyLookup(api, context))(api.conversationId);
}

type Message = Parameters<GenerationHooks['beforeRequest']>[0]['messages'][number];

function textOf(message: Message | undefined): string {
  if (!message || !('content' in message)) return '';
  if (typeof message.content === 'string') return message.content;
  return message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
}

/** The Pi hooks that run `hooks` inside conversations. Tool hooks go after guards, so `beforeTool` sees calls that run. */
export function piHooks(hooks: AgentHooks, services: Services): HookRegistration[] {
  const { beforeRequest, afterRun, beforeTool, afterTool } = hooks;
  const registrations: HookRegistration[] = [];
  if (beforeRequest || afterRun) {
    registrations.push(
      hook(GenerationTask, {
        ...(beforeRequest && {
          async beforeRequest(request, api, context) {
            let at = request.messages.length - 1;
            while (at >= 0 && request.messages[at]!.role !== 'user') at--;
            if (at < 0) return undefined;
            const user = request.messages[at]!;
            const extra = await beforeRequest({ conversation: await keyOf(api, context), input: textOf(user) }, guardApi(api, services), context);
            if (!extra || user.role !== 'user') return undefined;
            const content = typeof user.content === 'string' ? [{ type: 'text' as const, text: user.content }] : user.content;
            const messages = [...request.messages];
            messages[at] = { ...user, content: [{ type: 'text', text: extra }, ...content] };
            return { messages };
          },
        }),
        ...(afterRun && {
          async afterRun(run, api, context) {
            const entry = await api.entry(run.answer, context);
            const answer = (entry?.model ?? []).map(textOf).join('');
            await afterRun({ conversation: await keyOf(api, context), answer, reason: run.reason }, guardApi(api, services), context);
            return undefined;
          },
        }),
      }),
    );
  }
  if (beforeTool || afterTool) {
    registrations.push(
      hook(ToolTask, {
        ...(beforeTool && {
          async beforeTool(call, api, context) {
            await beforeTool({ conversation: await keyOf(api, context), call }, guardApi(api, services), context);
            return undefined;
          },
        }),
        ...(afterTool && {
          async afterTool(call, result, api, context) {
            await afterTool({ conversation: await keyOf(api, context), call, result }, guardApi(api, services), context);
            return undefined;
          },
        }),
      }),
    );
  }
  return registrations;
}

/** `conversationCreated` as a Pi conversation `init`, or undefined without one. */
export function conversationInit(hooks: AgentHooks, services: Services, key: string | undefined) {
  const created = hooks.conversationCreated;
  if (!created) return undefined;
  return (tx: Tx, id: ConversationId) =>
    created({ conversation: key }, { services, draft: (state) => stateDraft(tx, state, id) });
}
