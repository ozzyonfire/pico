import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { HookApi, ToolExecutionApi, ToolHookCall, ToolRegistration } from '@earendil-works/pi-durable';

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

/** Pi's tool API plus the agent's services. */
export type ToolApi<TDetails extends JsonValue = JsonValue, C extends JsonValue = JsonValue> = ToolExecutionApi<TDetails, C> & {
  readonly services: Services;
};

/** Pi's hook API plus the agent's services. */
export type GuardApi = HookApi & { readonly services: Services };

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
  Object.defineProperty(tool, TOOL_BRAND, { value: true });
  return tool;
}

/** The Pi tool that runs `tool` with `services` added to its api. */
export function toPiTool(tool: PicoTool<any, any, any>, services: Services): ToolRegistration {
  const { guard: _guard, execute, cancel, ...rest } = tool;
  return {
    ...rest,
    // Pi's api is a plain object, documented as safe to spread.
    execute: (args, api, context) => execute(args, { ...api, services }, context),
    ...(cancel ? { cancel: (args, api, context) => cancel(args, { ...api, services }, context) } : {}),
  } as ToolRegistration;
}
