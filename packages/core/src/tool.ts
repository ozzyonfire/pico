import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { HookApi, JsonObject, ToolExecutionApi, ToolHookCall, ToolRegistration, Tx } from '@earendil-works/pi-durable';
import { type ApprovalPolicy, approvalId, forget, withApproval } from './approval.ts';
import { DELEGATE, keyLookup } from './keys.ts';
import { addSchedule, cancelIn, listSchedules, type ScheduledMessage, type ScheduleOptions } from './schedule.ts';
import { readState, type State, stateDraft } from './state.ts';
import type { DelegateDetails, DelegateResult } from './subagent.ts';

/**
 * What tools receive as `api.services`: clients and configuration supplied by `startAgent({ services })`, so tests can
 * pass fakes. Declare its shape once per project:
 *
 * ```ts
 * declare module '@pico-agent/core' {
 *   interface Services { home: HomeClient }
 * }
 * ```
 */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by projects
export interface Services {}

/** Reads application state as seen from the calling conversation, whatever the state's scope. */
export interface StateReader {
  /** The state's value, or its initial value if never written. */
  read<T extends JsonObject>(state: State<T>, context: Context): Promise<Readonly<T>>;
}

/** Pi's tool API plus the agent's services and state helpers. */
export type ToolApi<TDetails extends JsonValue = JsonValue, C extends JsonValue = JsonValue> = ToolExecutionApi<TDetails, C> &
  StateReader & {
    readonly services: Services;
    /** Change state in a commit of its own. */
    update<T extends JsonObject>(state: State<T>, change: (draft: T) => void | Promise<void>, context: Context): Promise<void>;
    /** The writable draft of `state` inside your own `api.commit(tx => ...)`, to change it with other writes. */
    draft<T extends JsonObject>(tx: Tx, state: State<T>): Promise<T>;
    /**
     * Send this conversation a message later, so the agent speaks first then, as for a reminder. It holds no process
     * while it waits and survives restarts.
     */
    schedule(options: ScheduleOptions, context: Context): Promise<ScheduledMessage>;
    /** This conversation's pending schedules, soonest first. */
    schedules(context: Context): Promise<ScheduledMessage[]>;
    /** Cancel one of this conversation's schedules. False when none is pending under `id`. */
    cancelSchedule(id: string, context: Context): Promise<boolean>;
    /**
     * Hand `task` to a subagent and wait for its answer, as the model's `delegate` does. A nested call of this one: a
     * replay-safe tool that reruns after a crash gets the same delegation back instead of starting another. Not
     * available inside subagents, which do not delegate.
     */
    delegate(subagent: string, task: string, context: Context): Promise<DelegateResult>;
  };

/** Pi's hook API plus the agent's services and a state reader. */
export type GuardApi = HookApi & StateReader & { readonly services: Services };

/** Why a guard refused a call; the model sees it as the tool's error result. */
export type GuardResult = undefined | { readonly block: string };

/**
 * Decides whether a call may run, before Pi records its intent. Use it for approval boundaries, such as "writes are
 * disabled". `call.arguments` are the model's raw arguments, before validation.
 */
export type ToolGuard = (call: ToolHookCall, api: GuardApi, context: Context) => GuardResult | Promise<GuardResult>;

type PiExecute<P extends object, D extends JsonValue, C extends JsonValue> = ToolRegistration<P, D, C>['execute'];
type Args<P extends object> = Parameters<PiExecute<P, JsonValue, JsonValue>>[0];

/**
 * A Pico tool: a Pi tool whose crash behaviour is an explicit choice, and whose `api` carries the agent's services.
 *
 * - `replay: "safe"`: rerun after a crash. Only for reads, or for writes that carry their own idempotency key.
 * - `replay: "unsafe"`: never rerun; after a crash the model is told the call was interrupted.
 */
export type PicoTool<TParameters extends object = object, TDetails extends JsonValue = JsonValue, C extends JsonValue = JsonValue> = Omit<
  ToolRegistration<TParameters, TDetails, C>,
  'execute' | 'cancel' | 'replay'
> & {
  readonly replay: 'safe' | 'unsafe';
  readonly guard?: ToolGuard;
  /**
   * Wait for a person to approve a call before it runs (`true`: every call). The call holds no process while it waits
   * and survives restarts; `RunningAgent.approvals()` lists it and `approve()`/`deny()` answer it. Unlike `guard`,
   * which refuses at once, this asks.
   */
  readonly approval?: true | ApprovalPolicy<Args<TParameters>, ToolApi<TDetails, C>>;
  execute(args: Args<TParameters>, api: ToolApi<TDetails, C>, context: Context): ReturnType<PiExecute<TParameters, TDetails, C>>;
  cancel?(args: Args<TParameters>, api: ToolApi<TDetails, C>, context: Context): Promise<void>;
};

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
// A global symbol, so the check holds even if a project loads two copies of this package.
const TOOL_BRAND = Symbol.for('pico-agent.tool');

/** Whether `value` came from `defineTool` (used by file discovery). */
export function isPicoTool(value: unknown): value is PicoTool<any, any, any> {
  return typeof value === 'object' && value !== null && TOOL_BRAND in value;
}

export function defineTool<TParameters extends object, TDetails extends JsonValue = JsonValue, C extends JsonValue = JsonValue>(
  tool: PicoTool<TParameters, TDetails, C>,
): PicoTool<TParameters, TDetails, C> {
  if (!TOOL_NAME.test(tool.name)) {
    throw new Error(`Tool name "${tool.name}" must be 1-64 letters, digits, "_" or "-"`);
  }
  if (tool.replay !== 'safe' && tool.replay !== 'unsafe') {
    throw new Error(`Tool "${tool.name}" must declare replay: "safe" or "unsafe"`);
  }
  const timeoutMs = typeof tool.approval === 'object' ? tool.approval.timeoutMs : undefined;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error(`Tool "${tool.name}" approval timeoutMs must be a positive number`);
  }
  Object.defineProperty(tool, TOOL_BRAND, { value: true });
  return tool;
}

/** Pi's tool api with Pico's additions. Pi's api is a plain object, documented as safe to spread. */
function toolApi(api: ToolExecutionApi, services: Services): ToolApi {
  return {
    ...api,
    services,
    read: (state, context) => readState(api, state, api.conversationId, context),
    update: (state, change, context) =>
      api.commit(async (tx) => {
        await change(await stateDraft(tx, state, api.conversationId));
      }, context),
    draft: (tx, state) => stateDraft(tx, state, api.conversationId),
    async schedule(options, context) {
      const scheduled = await api.commit((tx) => addSchedule(tx, api.conversationId, options, api.now()), context);
      return { ...scheduled, conversation: (await keyLookup(api, context))(api.conversationId) };
    },
    schedules: (context) => listSchedules(api, context, api.conversationId),
    cancelSchedule: (id, context) => api.commit((tx) => cancelIn(tx, id, api.conversationId), context),
    async delegate(subagent, task, context) {
      const result = await api.executeTool(DELEGATE, { subagent, task }, context);
      const details = result.details as DelegateDetails | undefined;
      if (details && 'status' in details) {
        return details.status === 'done'
          ? { status: 'done', text: details.text }
          : { status: 'unanswered', reason: details.reason, ...(details.detail ? { detail: details.detail } : {}) };
      }
      // The call never reached a subagent: unknown name, or no `delegate` here (inside a subagent).
      const detail = result.diagnostics.map((d) => d.message).join('; ');
      return { status: 'unanswered', reason: 'failed', ...(detail ? { detail } : {}) };
    },
  };
}

/** Pi's hook api with Pico's additions. */
export function guardApi(api: HookApi, services: Services): GuardApi {
  return { ...api, services, read: (state, context) => readState(api, state, api.conversationId, context) };
}

/** The Pi tool that runs `tool` with Pico's additions to its api. */
export function toPiTool(tool: PicoTool<any, any, any>, services: Services): ToolRegistration {
  const { guard: _guard, approval, execute, cancel, ...rest } = tool;
  const picoApi = (api: ToolExecutionApi) => toolApi(api, services);
  const run = (args: any, api: ToolExecutionApi, context: Context) => execute(args, picoApi(api), context);
  if (!approval) {
    return {
      ...rest,
      execute: run,
      ...(cancel ? { cancel: (args, api, context) => cancel(args, picoApi(api), context) } : {}),
    } as ToolRegistration;
  }
  return {
    ...rest,
    execute: withApproval(tool.name, approval === true ? {} : approval, (args, _api, context) => execute(args, _api, context), picoApi),
    // A call stopped while it waits no longer needs an answer.
    cancel: async (args, api, context) => {
      await forget(api, approvalId(api.taskId), context);
      await cancel?.(args, picoApi(api), context);
    },
  } as ToolRegistration;
}
