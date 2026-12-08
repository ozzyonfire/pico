import {
  type AnyTask,
  defineExtension,
  type Extension,
  hook,
  type HookRegistration,
  type ModelRef,
  section,
  ToolTask,
} from '@earendil-works/pi-durable';
import { type RecurringSchedule, ScheduleTask, toCadence } from './schedule.ts';
import { guardApi, type PicoTool, type Services, type ToolGuard, toPiTool } from './tool.ts';

export interface AgentConfig {
  /** Lowercase name, such as "smart-home". Also the extension name stored in conversations. */
  readonly name: string;
  /** "provider/modelId", such as "anthropic/claude-sonnet-5-5". The model id may itself contain "/". */
  readonly model: string;
  /** The agent's instructions. With `loadAgent`, comes from instructions.md instead. Rendered last in the prompt. */
  readonly instructions?: string;
  /** With `loadAgent`, tools in tools/*.ts are added to these. */
  readonly tools?: readonly PicoTool<any, any, any>[];
  /** Extra system prompt sections, rendered before the instructions. */
  readonly prompt?: Readonly<Record<string, string>>;
  /** Tool rounds one run may take before it stops unanswered. Default 25. */
  readonly maxTurns?: number;
  /** Escape hatch: raw Pi hooks. */
  readonly hooks?: readonly HookRegistration[];
  /** Escape hatch: Pi task definitions (`defineTask`) the agent's tools create, such as a reminder that sleeps. */
  readonly tasks?: readonly AnyTask[];
  /**
   * Messages the agent receives on a cadence, so it can act on its own: `{ name, daily: "07:30", message }` or
   * `{ name, every: "1h", message }`. Matched to the running schedules by name on every start.
   */
  readonly schedules?: readonly RecurringSchedule[];
}

/** A validated agent. Plain data: nothing runs until `startAgent`. */
export interface AgentDefinition {
  readonly name: string;
  readonly model: ModelRef;
  readonly instructions: string | undefined;
  readonly maxTurns: number;
  readonly tools: readonly PicoTool<any, any, any>[];
  readonly prompt: Readonly<Record<string, string>>;
  readonly hooks: readonly HookRegistration[];
  readonly tasks: readonly AnyTask[];
  readonly schedules: readonly RecurringSchedule[];
}

const AGENT_NAME = /^[a-z0-9][a-z0-9-]*$/;
// A global symbol, so the check holds even if a project loads two copies of this package.
const AGENT_BRAND = Symbol.for('pico-agent.agent');

/** Whether `value` came from `defineAgent` (used by file discovery). */
export function isAgentDefinition(value: unknown): value is AgentDefinition {
  return typeof value === 'object' && value !== null && AGENT_BRAND in value;
}

/** The config that `defineAgent` turns into `definition`, for merging in more parts. */
export function toConfig(definition: AgentDefinition): AgentConfig {
  const { name, model, instructions, maxTurns, tools, prompt, hooks, tasks, schedules } = definition;
  return { name, model: `${model.provider}/${model.modelId}`, instructions, maxTurns, tools, prompt, hooks, tasks, schedules };
}

export function parseModel(model: string): ModelRef {
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) {
    throw new Error(`Model "${model}" must be "provider/modelId", such as "anthropic/claude-sonnet-5-5"`);
  }
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

export function defineAgent(config: AgentConfig): AgentDefinition {
  const name = config.name?.trim() ?? '';
  if (!AGENT_NAME.test(name)) throw new Error(`Agent name "${config.name}" must be lowercase letters, digits and "-"`);
  const model = parseModel(config.model?.trim() ?? '');
  const maxTurns = config.maxTurns ?? 25;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error(`maxTurns must be a positive integer`);

  const tools = config.tools ?? [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`Agent "${name}" has two tools named "${tool.name}"`);
    seen.add(tool.name);
    if (tool.replay !== 'safe' && tool.replay !== 'unsafe') {
      throw new Error(`Tool "${tool.name}" must declare replay: "safe" or "unsafe" (use defineTool)`);
    }
  }
  const schedules = config.schedules ?? [];
  const names = new Set<string>();
  for (const schedule of schedules) {
    toCadence(schedule);
    if (names.has(schedule.name)) throw new Error(`Agent "${name}" has two schedules named "${schedule.name}"`);
    names.add(schedule.name);
  }
  const prompt = config.prompt ?? {};
  if ('instructions' in prompt) throw new Error(`Prompt section "instructions" is reserved; use the instructions option`);

  const definition: AgentDefinition = {
    name,
    model,
    instructions: config.instructions?.trim() || undefined,
    maxTurns,
    tools,
    prompt,
    hooks: config.hooks ?? [],
    tasks: config.tasks ?? [],
    schedules,
  };
  Object.defineProperty(definition, AGENT_BRAND, { value: true });
  return Object.freeze(definition);
}

/** The Pi extension that runs `definition`, with `services` bound into its tools and guards. */
export function buildExtension(definition: AgentDefinition, services: Services): Extension {
  const guards = new Map<string, ToolGuard>();
  for (const tool of definition.tools) if (tool.guard) guards.set(tool.name, tool.guard);

  const hooks = [...definition.hooks];
  if (guards.size > 0) {
    hooks.push(
      hook(ToolTask, {
        beforeTool: (call, api, context) => guards.get(call.name)?.(call, guardApi(api, services), context),
      }),
    );
  }

  return defineExtension({
    name: definition.name,
    tools: definition.tools.map((tool) => toPiTool(tool, services)),
    sections: Object.entries(definition.prompt).map(([key, text]) => section(key, () => text)),
    hooks,
    tasks: [ScheduleTask, ...definition.tasks],
  });
}
