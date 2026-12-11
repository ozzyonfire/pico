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
import { checkChannels, type PicoChannel } from './channel.ts';
import { type AgentHooks, piHooks, validateHooks } from './hooks.ts';
import { type RecurringSchedule, ScheduleTask, toCadence } from './schedule.ts';
import { isPicoSkill, LOAD_SKILL, loadSkillTool, type PicoSkill, skillsSection, skillTools } from './skill.ts';
import { DELEGATE } from './keys.ts';
import { delegateTool, isPicoSubagent, type PicoSubagent, subagentExtension } from './subagent.ts';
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
  /** Lifecycle hooks: `{ start, conversationCreated, beforeRequest, afterRun, beforeTool, afterTool }`. Or hooks.ts. */
  readonly on?: AgentHooks;
  /** Escape hatch: Pi task definitions (`defineTask`) the agent's tools create, such as a reminder that sleeps. */
  readonly tasks?: readonly AnyTask[];
  /**
   * Messages the agent receives on a cadence, so it can act on its own: `{ name, daily: "07:30", message }` or
   * `{ name, every: "1h", message }`. Matched to the running schedules by name on every start.
   */
  readonly schedules?: readonly RecurringSchedule[];
  /** Instructions and tools the model loads when it needs them. With `loadAgent`, skills/<name>/SKILL.md are added to these. */
  readonly skills?: readonly PicoSkill[];
  /** Where people reach the agent besides `ask`, such as Telegram. With `loadAgent`, channels/*.ts are added to these. */
  readonly channels?: readonly PicoChannel[];
  /** Agents it can hand a task to with the `delegate` tool. With `loadAgent`, subagents/<name>/AGENT.md are added to these. */
  readonly subagents?: readonly PicoSubagent[];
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
  readonly on: AgentHooks;
  readonly tasks: readonly AnyTask[];
  readonly schedules: readonly RecurringSchedule[];
  readonly skills: readonly PicoSkill[];
  readonly channels: readonly PicoChannel[];
  readonly subagents: readonly PicoSubagent[];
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
  const { name, model, instructions, maxTurns, tools, prompt, hooks, on, tasks, schedules, skills, channels, subagents } = definition;
  return { name, model: `${model.provider}/${model.modelId}`, instructions, maxTurns, tools, prompt, hooks, on, tasks, schedules, skills, channels, subagents };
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
  const skills = config.skills ?? [];
  checkSkills(name, tools, skills);
  const subagents = config.subagents ?? [];
  checkSubagents(name, tools, skills, subagents);
  const schedules = config.schedules ?? [];
  const names = new Set<string>();
  for (const schedule of schedules) {
    toCadence(schedule);
    if (names.has(schedule.name)) throw new Error(`Agent "${name}" has two schedules named "${schedule.name}"`);
    names.add(schedule.name);
  }
  const on = config.on ?? {};
  validateHooks(on);
  const channels = config.channels ?? [];
  checkChannels(name, channels);
  const prompt = config.prompt ?? {};
  if ('instructions' in prompt) throw new Error(`Prompt section "instructions" is reserved; use the instructions option`);
  if (skills.length > 0 && 'skills' in prompt) throw new Error(`Prompt section "skills" is reserved for the list of skills`);

  const definition: AgentDefinition = {
    name,
    model,
    instructions: config.instructions?.trim() || undefined,
    maxTurns,
    tools,
    prompt,
    hooks: config.hooks ?? [],
    on,
    tasks: config.tasks ?? [],
    schedules,
    skills,
    channels,
    subagents,
  };
  Object.defineProperty(definition, AGENT_BRAND, { value: true });
  return Object.freeze(definition);
}

/**
 * The Pi extensions that run `definition`, with `services` bound into their tools and guards: the agent's own, first,
 * then one per subagent, which only subagents' conversations select.
 */
export function buildExtensions(definition: AgentDefinition, services: Services): { main: Extension; subagents: Extension[] } {
  const subagents = new Map(definition.subagents.map((subagent) => [subagent.name, subagentExtension(definition.name, subagent, services)]));
  const main = buildExtension(definition, services, subagents.size > 0 ? [delegateTool(definition.subagents, subagents)] : []);
  return { main, subagents: [...subagents.values()] };
}

function buildExtension(definition: AgentDefinition, services: Services, extra: readonly PicoTool<any, any, any>[]): Extension {
  const { skills } = definition;
  const tools = [...definition.tools, ...(skills.length > 0 ? [...skillTools(skills), loadSkillTool(skills)] : []), ...extra];
  const guards = new Map<string, ToolGuard>();
  for (const tool of tools) if (tool.guard) guards.set(tool.name, tool.guard);

  const hooks = [...definition.hooks];
  if (guards.size > 0) {
    hooks.push(
      hook(ToolTask, {
        beforeTool: (call, api, context) => guards.get(call.name)?.(call, guardApi(api, services), context),
      }),
    );
  }
  hooks.push(...piHooks(definition.on, services));

  return defineExtension({
    name: definition.name,
    tools: tools.map((tool) => toPiTool(tool, services)),
    sections: [
      ...(skills.length > 0 ? [skillsSection(skills)] : []),
      ...Object.entries(definition.prompt).map(([key, text]) => section(key, () => text)),
    ],
    hooks,
    tasks: [ScheduleTask, ...definition.tasks],
  });
}

/** Skill names and tool names are unique across the agent; `load_skill` is reserved once there are skills. */
function checkSkills(agent: string, tools: readonly PicoTool<any, any, any>[], skills: readonly PicoSkill[]): void {
  if (skills.length === 0) return;
  const owner = new Map<string, string>(tools.map((tool) => [tool.name, `agent "${agent}"`]));
  if (owner.has(LOAD_SKILL)) throw new Error(`Tool name "${LOAD_SKILL}" is reserved for loading skills`);
  const names = new Set<string>();
  for (const skill of skills) {
    if (!isPicoSkill(skill)) throw new Error(`Skills must come from defineSkill`);
    if (names.has(skill.name)) throw new Error(`Agent "${agent}" has two skills named "${skill.name}"`);
    names.add(skill.name);
    for (const tool of skill.tools) {
      if (tool.name === LOAD_SKILL) throw new Error(`Tool name "${LOAD_SKILL}" is reserved for loading skills`);
      const other = owner.get(tool.name);
      if (other) throw new Error(`Tool "${tool.name}" of skill "${skill.name}" has the name of a tool of ${other}`);
      owner.set(tool.name, `skill "${skill.name}"`);
    }
  }
}

/** Subagent names are unique, and `delegate` is reserved once there are subagents. A subagent's tools are its own. */
function checkSubagents(agent: string, tools: readonly PicoTool<any, any, any>[], skills: readonly PicoSkill[], subagents: readonly PicoSubagent[]): void {
  if (subagents.length === 0) return;
  if (tools.some((tool) => tool.name === DELEGATE) || skills.some((skill) => skill.tools.some((tool) => tool.name === DELEGATE))) {
    throw new Error(`Tool name "${DELEGATE}" is reserved for handing tasks to subagents`);
  }
  const names = new Set<string>();
  for (const subagent of subagents) {
    if (!isPicoSubagent(subagent)) throw new Error(`Subagents must come from defineSubagent`);
    if (names.has(subagent.name)) throw new Error(`Agent "${agent}" has two subagents named "${subagent.name}"`);
    names.add(subagent.name);
  }
}
