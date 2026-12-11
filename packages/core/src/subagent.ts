// Subagents: an agent hands a focused job to another agent, with its own instructions, tools and model, and gets the
// answer back as a tool result.
//
// This is Pi's subagent pattern with the wiring done: each subagent is a Pi extension of its own, and the `delegate`
// tool creates a child conversation owned by its tool task, selects only that extension, submits the task with
// `notify`, and parks on Pi's `SubmissionSettled` signal. The call holds no process while the child works; after a
// restart the child's run continues where it was, and its settling wakes the parked call. Because the child is owned by
// the call, stopping the parent stops the child (and withdraws its approvals).

import {
  type ConversationId,
  configure,
  defineExtension,
  type EntryRecord,
  type Extension,
  hook,
  type LiveState,
  type ModelRef,
  SubmissionSettled,
  ToolTask,
} from '@earendil-works/pi-durable';
import { obj, oneOf, str } from '@earendil-works/pi-schema';
import { type AgentEvent, LiveEvents, type ToolDetailsSource, withToolDetails } from './events.ts';
import { DELEGATE, SubagentLink } from './keys.ts';
import { guardApi, defineTool, type PicoTool, type Services, type ToolGuard, toPiTool } from './tool.ts';

export interface SubagentConfig {
  /** Lowercase name, such as "energy-auditor": what the model passes to `delegate`. */
  readonly name: string;
  /** One line that tells the parent's model when to delegate to it. */
  readonly description: string;
  /** The subagent's own system prompt. It sees nothing of the parent's prompt or conversation. */
  readonly instructions: string;
  /** Its tools; the only ones it has. They may be the same tool objects the parent uses. */
  readonly tools?: readonly PicoTool<any, any, any>[];
  /** "provider/modelId"; default the parent's model. */
  readonly model?: string;
  /** Tool rounds one task may take; default the parent's `maxTurns`. */
  readonly maxTurns?: number;
  /**
   * Give up on a task after this long: the subagent is stopped and the parent's model told. Default none: a task ends
   * when the subagent answers, reaches `maxTurns`, or the parent is stopped. Its approvals count against this time.
   */
  readonly timeoutMs?: number;
}

export interface PicoSubagent {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly tools: readonly PicoTool<any, any, any>[];
  readonly model: string | undefined;
  readonly maxTurns: number | undefined;
  readonly timeoutMs: number | undefined;
}

/** What a delegated task came to: the subagent's answer, or why there is none. Same shape as an ask's result. */
export type DelegateResult =
  | { readonly status: 'done'; readonly text: string }
  | { readonly status: 'unanswered'; readonly reason: string; readonly detail?: string };

/** What the `delegate` tool reports as its `details`: which child conversation works on the task, and how it ended. */
export type DelegateDetails = { subagent: string; conversationId: number } & ({} | DelegateResult);

export { DELEGATE };
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const BRAND = Symbol.for('pico-agent.subagent');
const SETTLED_KEY = 'answered';

/** Whether `value` came from `defineSubagent`. */
export function isPicoSubagent(value: unknown): value is PicoSubagent {
  return typeof value === 'object' && value !== null && BRAND in value;
}

export function defineSubagent(config: SubagentConfig): PicoSubagent {
  const name = config.name?.trim() ?? '';
  if (!NAME.test(name)) throw new Error(`Subagent name "${config.name}" must be lowercase letters, digits and "-"`);
  const description = config.description?.trim() ?? '';
  if (!description) throw new Error(`Subagent "${name}" needs a description`);
  if (description.includes('\n')) throw new Error(`Subagent "${name}" description must be one line`);
  const instructions = config.instructions?.trim() ?? '';
  if (!instructions) throw new Error(`Subagent "${name}" needs instructions`);
  const model = config.model?.trim() || undefined;
  if (model !== undefined) parseModelRef(model);
  const { maxTurns, timeoutMs } = config;
  if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || maxTurns < 1)) throw new Error(`Subagent "${name}" maxTurns must be a positive integer`);
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw new Error(`Subagent "${name}" timeoutMs must be positive`);
  const tools = config.tools ?? [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`Subagent "${name}" has two tools named "${tool.name}"`);
    seen.add(tool.name);
    if (tool.replay !== 'safe' && tool.replay !== 'unsafe') {
      throw new Error(`Tool "${tool.name}" of subagent "${name}" must declare replay: "safe" or "unsafe" (use defineTool)`);
    }
    if (tool.name === DELEGATE) throw new Error(`Subagent "${name}" cannot have a tool named "${DELEGATE}": subagents do not delegate`);
  }
  const subagent: PicoSubagent = { name, description, instructions, tools, model, maxTurns, timeoutMs };
  Object.defineProperty(subagent, BRAND, { value: true });
  return Object.freeze(subagent);
}

function parseModelRef(model: string): ModelRef {
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) throw new Error(`Model "${model}" must be "provider/modelId"`);
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

/** The Pi extension a subagent's conversations select: its tools (and their guards), nothing of the parent's. */
export function subagentExtension(agent: string, subagent: PicoSubagent, services: Services): Extension {
  const guards = new Map<string, ToolGuard>();
  for (const tool of subagent.tools) if (tool.guard) guards.set(tool.name, tool.guard);
  return defineExtension({
    name: `${agent}:${subagent.name}`,
    tools: subagent.tools.map((tool) => toPiTool(tool, services)),
    hooks:
      guards.size > 0
        ? [hook(ToolTask, { beforeTool: (call, api, context) => guards.get(call.name)?.(call, guardApi(api, services), context) })]
        : [],
  });
}

type Message = NonNullable<EntryRecord['model']>[number];
const textOf = (message: Message) =>
  typeof message.content === 'string' ? message.content : message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

/**
 * The `delegate` tool. Replay-safe: a rerun after a crash finds the child it created (by ownership) and the submission
 * it made (by request id), so a task is never started twice.
 */
export function delegateTool(subagents: readonly PicoSubagent[], extensions: ReadonlyMap<string, Extension>): PicoTool<any, any, any> {
  const byName = new Map(subagents.map((subagent) => [subagent.name, subagent]));
  const list = subagents.map((subagent) => `- ${subagent.name}: ${subagent.description}`).join('\n');
  return defineTool({
    name: DELEGATE,
    description: `Hand a self-contained task to a subagent and get its answer back. The subagent sees only the task you write, not this conversation, so include everything it needs.\n${list}`,
    parameters: obj({
      subagent: oneOf(subagents.map((subagent) => subagent.name) as [string, ...string[]], { description: 'Which subagent' }),
      task: str({ description: 'The task, with everything the subagent needs to know' }),
    }),
    replay: 'safe',
    async execute({ subagent: name, task }, api, context) {
      const subagent = byName.get(String(name));
      if (!subagent) throw new Error(`No subagent named "${name}". Subagents: ${[...byName.keys()].join(', ')}`);
      const settled = await api.readSignal(SubmissionSettled, SETTLED_KEY, context);

      if (settled === undefined) {
        // A fresh call, or a rerun of one a crash cut off before it parked.
        const child = await api.commit(async (tx) => {
          const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
          if (existing !== undefined) return existing.id;
          const created = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } });
          // A task-owned conversation starts as a copy of the parent's agent; replace what makes it the parent.
          await configure(tx, created.id, {
            extensions: [extensions.get(subagent.name)!],
            tools: null,
            modelTools: null,
            instructions: subagent.instructions,
            ...(subagent.model ? { model: parseModelRef(subagent.model) } : {}),
            ...(subagent.maxTurns ? { maxTurns: subagent.maxTurns } : {}),
          });
          Object.assign(await tx.doc(SubagentLink, created.id), { subagent: subagent.name, parent: api.conversationId as unknown as number });
          return created.id;
        }, context);
        const details: DelegateDetails = { subagent: subagent.name, conversationId: child as unknown as number };
        // Lets a UI follow the child while the call waits.
        await api.details(details, context);
        const conversation = await api.conversation(child, context);
        await conversation!.submit(
          { type: 'input', content: String(task), requestId: 'pico.delegate', notify: { taskId: api.taskId, key: SETTLED_KEY } },
          context,
        );
        return {
          kind: 'sleep',
          signals: [SubmissionSettled.key(SETTLED_KEY)],
          checkpoint: details,
          ...(subagent.timeoutMs === undefined ? {} : { until: api.now() + subagent.timeoutMs }),
        };
      }

      const { conversationId } = api.checkpoint as DelegateDetails;
      const finish = (result: DelegateResult) => {
        const details: DelegateDetails = { subagent: subagent.name, conversationId, ...result };
        const text = result.status === 'done' ? result.text : `${subagent.name} did not finish: ${result.reason}${result.detail ? ` (${result.detail})` : ''}`;
        return { output: [{ type: 'text' as const, text }], details, isError: result.status !== 'done' };
      };
      if (settled.kind !== 'value') {
        // Out of time: stop the child, which withdraws what it waits for.
        await (await api.conversation(conversationId as unknown as ConversationId, context))?.abort(context);
        return finish({ status: 'unanswered', reason: 'timeout', detail: `no answer within ${subagent.timeoutMs} ms` });
      }
      const record = settled.value;
      if (record.status !== 'done' || record.type !== 'input') {
        const detail = 'detail' in record && record.detail !== undefined ? (typeof record.detail === 'string' ? record.detail : JSON.stringify(record.detail)) : undefined;
        return finish({ status: 'unanswered', reason: 'reason' in record && record.reason ? record.reason : 'unanswered', ...(detail ? { detail } : {}) });
      }
      const answer = await api.commit((tx) => tx.entry(record.answer), context);
      return finish({ status: 'done', text: (answer?.model ?? []).map(textOf).join('') });
    },
  });
}

/**
 * Follows the subagents a conversation's `delegate` calls run, for an ask's events: for each call, a watch on the
 * child's `pi.live`, whose tool calls are sent as `subagent` events. Their order holds: a call's last subagent events
 * are sent before the parent's `tool_end` for it, because `update` waits for them before the parent's events go out.
 */
export class SubagentEvents {
  readonly #emit: (event: AgentEvent) => void;
  readonly #child: SubagentEventSource;
  readonly #followed = new Map<string, { stop: Promise<() => Promise<void>>; finish: () => Promise<void>; done: boolean }>();

  constructor(emit: (event: AgentEvent) => void, child: SubagentEventSource) {
    this.#emit = emit;
    this.#child = child;
  }

  /** The parent's `pi.live` changed. */
  async update(live: Readonly<LiveState>): Promise<void> {
    for (const slot of live.tools ?? []) {
      if (slot.name !== DELEGATE) continue;
      const details = slot.details as DelegateDetails | undefined;
      if (typeof details?.conversationId !== 'number') continue;
      let followed = this.#followed.get(slot.callId);
      if (!followed) {
        followed = this.#follow(slot.callId, details);
        this.#followed.set(slot.callId, followed);
      }
      if (slot.status === 'done' && !followed.done) {
        followed.done = true;
        await followed.finish();
      }
    }
  }

  /** The ask settled: stop following. */
  async close(): Promise<void> {
    for (const followed of this.#followed.values()) {
      if (followed.done) continue;
      followed.done = true;
      await followed.finish();
    }
  }

  #follow(callId: string, { subagent, conversationId }: DelegateDetails) {
    const detailed = withToolDetails((event) => {
      if (event.type === 'tool_start' || event.type === 'tool_waiting' || event.type === 'tool_end') {
        this.#emit({ type: 'subagent', callId, subagent, event });
      }
    }, this.#child.details(conversationId));
    const events = new LiveEvents(detailed.emit);
    const stop = this.#child.watch(conversationId, (live) => events.update(live)).catch(() => async () => {});
    return {
      stop,
      done: false,
      finish: async () => {
        await (await stop)();
        // What the watch folded away before it stopped.
        const last = await this.#child.read(conversationId).catch(() => undefined);
        if (last) events.update(last);
        events.finish(undefined);
        await detailed.drained();
      },
    };
  }
}

/** How `SubagentEvents` reads a subagent's conversation. */
export interface SubagentEventSource {
  watch(conversationId: number, listener: (live: Readonly<LiveState>) => void): Promise<() => Promise<void>>;
  read(conversationId: number): Promise<Readonly<LiveState> | undefined>;
  details(conversationId: number): ToolDetailsSource;
}
