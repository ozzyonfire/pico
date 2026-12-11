import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import {
  type Conversation,
  type ConversationId,
  createRegistry,
  type EntryRecord,
  Harness,
  type JsonObject,
  LiveDoc,
  MemoryStorage,
  type Report,
  type Storage,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { type AgentDefinition, buildExtensions, parseModel } from './agent.ts';
import { FileCredentialStore } from './credentials.ts';
import { preflightModel } from './doctor.ts';
import { startChannels } from './channel.ts';
import { ApprovalSignal, ApprovalsDoc, approvalId, type PendingApproval, toPending } from './approval.ts';
import { type AgentEvent, LiveEvents, type ToolDetailsSource, withToolDetails } from './events.ts';
import { conversationInit } from './hooks.ts';
import { SubagentEvents, type SubagentEventSource } from './subagent.ts';
import { ConversationKeys, keyLookup } from './keys.ts';
import {
  addSchedule,
  cancelIn,
  type Delivery,
  listSchedules,
  reconcileIn,
  type ScheduledMessage,
  type ScheduleOptions,
  SchedulesDoc,
  toCadence,
  toDelivery,
} from './schedule.ts';
import { readState, type State, stateDraft } from './state.ts';
import type { Services } from './tool.ts';

export type StorageOption = 'memory' | { readonly sqlite: string } | Storage;

export interface StartOptions {
  /** Default: SQLite at `.pico/<agent name>.sqlite`. Only one process may open a store at a time. */
  readonly storage?: StorageOption;
  /**
   * Default: every built-in pi-ai provider, with credentials saved by `pico login` (~/.pico/credentials.json), or else
   * from the environment, such as ANTHROPIC_API_KEY.
   */
  readonly models?: Models;
  readonly context?: Context;
  readonly onReport?: (report: Report) => void;
  /** Overrides the agent's model, as "provider/modelId" (for tests, or a --model flag). */
  readonly model?: string;
  /** Passed to every tool, guard and hook as `api.services`. */
  readonly services?: Services;
  /** Start the agent's channels (default true). False runs it without them, as tests and one-off scripts may want. */
  readonly channels?: boolean;
  /** A channel's problem, such as a failed send or poll. Default: printed to stderr. Never contains a channel's token. */
  readonly onChannelError?: (channel: string, error: unknown) => void;
}

export type AskResult =
  | { readonly status: 'done'; readonly text: string }
  | { readonly status: 'unanswered'; readonly reason: string; readonly detail?: string };

export interface AskOptions {
  /** Makes the ask idempotent: a retry with the same id (even after a restart) waits on the original. */
  readonly requestId?: string;
  /** Live progress: text as the model writes it, and tool calls as they start and end. Must not throw. */
  readonly onEvent?: (event: AgentEvent) => void;
}

/** A message of a conversation's history, as a client shows it. */
export interface HistoryMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

/** What `stream()` yields: live progress, then the result. */
export type StreamEvent = AgentEvent | { readonly type: 'done'; readonly result: AskResult };

/** One conversation of a running agent: its own transcript and its own application state. */
export interface AgentConversation {
  /** The key it was opened with; undefined for the main conversation. */
  readonly key: string | undefined;
  /** Escape hatch to the Pi conversation. */
  readonly pi: Conversation;
  /** Submit a message and wait for the final answer. */
  ask(message: string, options?: AskOptions): Promise<AskResult>;
  /** `ask`, as live events ending with `{ type: "done", result }`. */
  stream(message: string, options?: Omit<AskOptions, 'onEvent'>): AsyncIterable<StreamEvent>;
  /** The latest `limit` (default 50) user and assistant messages with text, oldest first. */
  history(options?: { readonly limit?: number }): Promise<HistoryMessage[]>;
  /** Read application state as this conversation sees it (its initial value if never written). */
  read<T extends JsonObject>(state: State<T>): Promise<Readonly<T>>;
  /** Change application state in one atomic commit. Agent-scoped state changes for every conversation. */
  update<T extends JsonObject>(state: State<T>, change: (draft: T) => void): Promise<void>;
  /** Send this conversation a message later, so the agent speaks first then. Survives restarts. */
  schedule(options: ScheduleOptions): Promise<ScheduledMessage>;
  /**
   * Stop what this conversation is doing: the answer being written, tool calls running or waiting (their approvals are
   * withdrawn), and messages queued behind them. Their asks settle `unanswered` with reason `aborted`. Resolves once the
   * conversation is idle; a no-op when it already is. A running tool is told through `context.abortSignal`; one that
   * ignores it delays this until it returns.
   */
  stop(): Promise<void>;
}

export interface RunningAgent extends AgentConversation {
  readonly definition: AgentDefinition;
  /** The model it runs with, as "provider/modelId": the definition's, or `StartOptions.model`. */
  readonly model: string;
  /** Escape hatch to the full Pi Durable API. */
  readonly harness: Harness;
  /**
   * The conversation for `key`, such as a user, chat or thread id, created the first time the key is used and found
   * again after a restart. Without a key, the main conversation (the one `ask`, `read` and `update` use).
   */
  conversation(key?: string): Promise<AgentConversation>;
  /** Keys of every keyed conversation, sorted. */
  conversations(): Promise<string[]>;
  /** Tool calls waiting for a person, oldest first. */
  approvals(): Promise<PendingApproval[]>;
  /** Let a waiting call run. False when no call waits under `id` (answered, stopped or expired). */
  approve(id: string, note?: string): Promise<boolean>;
  /** Refuse a waiting call; the model is told, with `note` if given. False as for `approve`. */
  deny(id: string, note?: string): Promise<boolean>;
  /** Pending schedules of every conversation (one-off and recurring), soonest first. */
  schedules(): Promise<ScheduledMessage[]>;
  /**
   * Cancel a pending schedule. False when none is pending under `id`. A recurring schedule declared in the code comes
   * back on the next start; remove it from the code to stop it for good.
   */
  cancelSchedule(id: string): Promise<boolean>;
  /**
   * Call `listener` for each schedule that delivers from now on, so a client can show what the agent does on its own:
   * follow the answer with `(await conversation(d.conversation)).ask(d.message, { requestId: d.requestId })`. Returns
   * a function that stops listening.
   */
  onDelivery(listener: (delivery: Delivery) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}


const MAX_KEY_LENGTH = 256;
/** How many of a conversation's latest entries are searched for a tool call's arguments and result. */
const TOOL_DETAILS_WINDOW = 100;

type Message = NonNullable<EntryRecord['model']>[number];

/** The text a model message shows, ignoring tool calls and thinking. */
function textOf(message: Message): string {
  if (typeof message.content === 'string') return message.content;
  return message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
}

async function openStorage(option: StorageOption | undefined, agentName: string): Promise<Storage> {
  if (option === 'memory') return new MemoryStorage();
  if (option === undefined || 'sqlite' in option) {
    const path = resolve(option?.sqlite ?? `.pico/${agentName}.sqlite`);
    await mkdir(dirname(path), { recursive: true });
    return openNodeSqliteStorage(path);
  }
  return option;
}

/**
 * Open the agent's store, install its code, and continue any run a previous process left unfinished.
 */
export async function startAgent(definition: AgentDefinition, options: StartOptions = {}): Promise<RunningAgent> {
  const context = options.context ?? BACKGROUND_CONTEXT;
  const registry = createRegistry();
  const services = options.services ?? ({} as Services);
  const extensions = buildExtensions(definition, services);
  for (const extension of [extensions.main, ...extensions.subagents]) registry.install(extension);

  const model = options.model === undefined ? definition.model : parseModel(options.model);
  const models = options.models ?? builtinModels({ credentials: new FileCredentialStore() });
  // Fail here, with the fix, rather than at the first ask. Credentials are checked only for the default models: code
  // that passes its own may authenticate in ways a check cannot see.
  await preflightModel(model, models, { checkAuth: options.models === undefined });
  for (const subagent of definition.subagents) {
    if (subagent.model) await preflightModel(parseModel(subagent.model), models, { checkAuth: options.models === undefined });
  }

  const storage = await openStorage(options.storage, definition.name);
  const harness = await Harness.open(storage, { models, registry, onReport: options.onReport }, context);
  const agent = {
    model,
    instructions: definition.instructions ?? null,
    maxTurns: definition.maxTurns,
    // Subagents' extensions are installed for their own conversations only.
    ...(extensions.subagents.length > 0 ? { extensions: { remove: extensions.subagents } } : {}),
  };
  const main = await harness.root(context, { agent, init: conversationInit(definition.on, services, undefined) });
  // `root()` applies `agent` only when it creates the conversation; the code is the source of truth on every start,
  // so an edited instructions.md or model takes effect. Pi writes a new system entry only if the prompt changed.
  await main.configure(agent, context);

  const wrap = (key: string | undefined, conversation: Conversation): AgentConversation => {
    async function settle(message: string, requestId: string | undefined): Promise<AskResult> {
      const submission = await conversation.submit({ type: 'input', content: message, requestId }, context);
      const settled = await submission.wait(context);
      if (settled.status !== 'done' || settled.type !== 'input') {
        if (settled.status !== 'unanswered') return { status: 'unanswered', reason: 'not an input' };
        const detail = typeof settled.detail === 'string' ? settled.detail : settled.detail === undefined ? undefined : JSON.stringify(settled.detail);
        return { status: 'unanswered', reason: settled.reason, ...(detail === undefined ? {} : { detail }) };
      }
      const page = await conversation.entries({ minEntryId: settled.answer, maxEntryId: settled.answer }, 1, undefined, context);
      return { status: 'done', text: (page.items[0]?.model ?? []).map(textOf).join('') };
    }
    const self: AgentConversation = {
      key,
      pi: conversation,
      async ask(message, askOptions = {}) {
        const { onEvent } = askOptions;
        // Watch before submitting, so no progress is missed.
        const detailed = onEvent ? withToolDetails((event) => emitWithApprovals(event, onEvent), toolDetails(conversation)) : undefined;
        const events = detailed ? new LiveEvents(detailed.emit) : undefined;
        const subagents = detailed && definition.subagents.length > 0 ? new SubagentEvents(detailed.emit, subagentSource) : undefined;
        const watch = events ? await harness.watchDoc(LiveDoc, conversation.id, context) : undefined;
        watch?.start(async (call) => {
          if (call.kind !== 'value') return;
          await subagents?.update(call.value);
          events!.update(call.value);
        });
        let result: AskResult;
        try {
          result = await settle(message, askOptions.requestId);
        } finally {
          await watch?.stop();
          await subagents?.close();
        }
        events?.finish(result.status === 'done' ? result.text : undefined);
        await detailed?.drained();
        return result;
      },
      stream(message, streamOptions = {}) {
        return toStream((onEvent) => self.ask(message, { ...streamOptions, onEvent }));
      },
      async history({ limit = 50 } = {}) {
        const newestFirst: HistoryMessage[] = [];
        let cursor: Parameters<Conversation['entries']>[2];
        do {
          const page = await conversation.entries({ order: 'descending' }, 100, cursor, context);
          for (const entry of page.items) {
            for (const message of [...(entry.model ?? [])].reverse()) {
              if (message.role !== 'user' && message.role !== 'assistant') continue;
              const text = textOf(message);
              if (text && newestFirst.length < limit) newestFirst.push({ role: message.role, text });
            }
          }
          cursor = page.next;
        } while (cursor && newestFirst.length < limit);
        return newestFirst.reverse();
      },
      async read(state) {
        return readState(harness, state, conversation.id, context);
      },
      async update(state, change) {
        await conversation.commit(async (tx) => change(await stateDraft(tx, state, conversation.id)), context);
      },
      async stop() {
        await conversation.abort(context);
      },
      async schedule(options) {
        const scheduled = await conversation.commit((tx) => addSchedule(tx, conversation.id, options, Date.now()), context);
        return { ...scheduled, conversation: key };
      },
    };
    return self;
  };

  function opening(key: string): Promise<AgentConversation> {
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH || key === '__proto__') {
      return Promise.reject(new Error(`Conversation key must be a string of 1-${MAX_KEY_LENGTH} characters`));
    }
    let pending = opened.get(key);
    if (!pending) {
      pending = open(key);
      opened.set(key, pending);
      pending.catch(() => opened.delete(key));
    }
    return pending;
  }

  // Opening a key is check-then-create, so opens of one key are serialized here; this process is the store's only
  // writer. Each key is configured once per process, like the main conversation on start.
  const opened = new Map<string, Promise<AgentConversation>>();
  async function open(key: string): Promise<AgentConversation> {
    const known = (await harness.snapshot(ConversationKeys, context))?.byKey[key];
    let conversation = known === undefined ? undefined : await harness.conversation(known as unknown as ConversationId, context);
    if (conversation === undefined) {
      const created = conversationInit(definition.on, services, key);
      conversation = await harness.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent,
          init: async (tx, id) => {
            (await tx.doc(ConversationKeys)).byKey[key] = id;
            await created?.(tx, id);
          },
        },
        context,
      );
    } else {
      await conversation.configure(agent, context);
    }
    return wrap(key, conversation);
  }

  /** Reads tool calls' arguments and results from the conversation's latest entries, where a running ask's calls are. */
  function toolDetails(conversation: Conversation): ToolDetailsSource {
    const recent = async <T>(find: (message: Message) => T | undefined): Promise<T | undefined> => {
      const page = await conversation.entries({ order: 'descending' }, TOOL_DETAILS_WINDOW, undefined, context);
      for (const entry of page.items) {
        for (const message of entry.model ?? []) {
          const found = find(message);
          if (found !== undefined) return found;
        }
      }
      return undefined;
    };
    return {
      args: (callId) =>
        recent((message) => {
          if (message.role !== 'assistant') return undefined;
          for (const block of message.content) if (block.type === 'toolCall' && block.id === callId) return block.arguments;
          return undefined;
        }),
      result: (callId) =>
        recent((message) =>
          message.role === 'toolResult' && message.toolCallId === callId ? { content: message.content, isError: message.isError } : undefined,
        ),
    };
  }

  const subagentSource: SubagentEventSource = {
    async watch(conversationId, listener) {
      const watch = await harness.watchDoc(LiveDoc, conversationId as unknown as ConversationId, context);
      watch?.start(async (call) => {
        if (call.kind === 'value') listener(call.value);
      });
      return async () => {
        await watch?.stop();
      };
    },
    read: async (conversationId) => harness.snapshot(LiveDoc, conversationId as unknown as ConversationId, context),
    details(conversationId) {
      const opened = harness.conversation(conversationId as unknown as ConversationId, context);
      const source = opened.then((conversation) => conversation && toolDetails(conversation));
      return {
        args: async (callId) => (await source)?.args(callId),
        result: async (callId) => (await source)?.result(callId),
      };
    },
  };

  const keyOf = () => keyLookup(harness, context);
  async function pendingApproval(id: string): Promise<PendingApproval | undefined> {
    const stored = (await harness.snapshot(ApprovalsDoc, context))?.pending[id];
    return stored && toPending(id, stored, await keyOf());
  }
  // A waiting tool call that recorded an approval is a question for a person: say so after the wait itself.
  function emitWithApprovals(event: AgentEvent, onEvent: (event: AgentEvent) => void): void {
    onEvent(event);
    // A subagent's call that waits is asked about like the agent's own.
    const waiting = event.type === 'subagent' ? event.event : event;
    if (waiting.type !== 'tool_waiting') return;
    void pendingApproval(approvalId(waiting.taskId as never)).then(
      (approval) => approval && onEvent({ type: 'approval_requested', approval }),
      () => {},
    );
  }
  async function decide(id: string, approved: boolean, note: string | undefined): Promise<boolean> {
    if (!/^\d+$/.test(id)) return false;
    const value = note === undefined ? { approved } : { approved, note };
    const result = await harness.signal(Number(id) as never, ApprovalSignal, 'approval', value, context);
    if (result === 'delivered') return true;
    // Nothing waits under this id any more: drop a record its call left behind.
    await harness.commit(async (tx) => {
      delete (await tx.doc(ApprovalsDoc)).pending[id];
    }, context);
    return false;
  }

  const mainConversation = wrap(undefined, main);
  harness.resume();

  // Make the running recurring schedules match the code.
  const declared: Parameters<typeof reconcileIn>[1][number][] = [];
  for (const schedule of definition.schedules) {
    const conversationId = schedule.conversation === undefined ? main.id : (await opening(schedule.conversation)).pi.id;
    declared.push({ cadence: toCadence(schedule), message: schedule.message, key: schedule.conversation, conversationId });
  }
  const live = async (id: string) => {
    const task = await harness.getTask(Number(id) as never, context);
    return task !== undefined && task.state.status !== 'terminal' && task.state.status !== 'completing';
  };
  const liveness = new Map<string, boolean>();
  for (const { id } of Object.values((await harness.snapshot(SchedulesDoc, context))?.recurring ?? {})) liveness.set(id, await live(id));
  await harness.commit((tx) => reconcileIn(tx, declared, async (id) => liveness.get(id) ?? false, Date.now()), context);

  const running: RunningAgent = {
    ...mainConversation,
    definition,
    model: `${model.provider}/${model.modelId}`,
    harness,
    conversation: (key) => (key === undefined ? Promise.resolve(mainConversation) : opening(key)),
    async conversations() {
      return Object.keys((await harness.snapshot(ConversationKeys, context))?.byKey ?? {}).sort();
    },
    async approvals() {
      const pending = (await harness.snapshot(ApprovalsDoc, context))?.pending ?? {};
      const key = await keyOf();
      return Object.entries(pending)
        .map(([id, stored]) => toPending(id, stored, key))
        .sort((a, b) => a.requestedAt - b.requestedAt);
    },
    approve: (id, note) => decide(id, true, note),
    deny: (id, note) => decide(id, false, note),
    schedules: () => listSchedules(harness, context),
    cancelSchedule: (id) => harness.commit((tx) => cancelIn(tx, id), context),
    async onDelivery(listener) {
      const watch = await harness.watchDoc(SchedulesDoc, context);
      if (!watch) throw new Error('Cannot watch schedules');
      // Only deliveries from now on.
      let seen = (await harness.snapshot(SchedulesDoc, context))?.seq ?? 0;
      watch.start(async (call) => {
        if (call.kind !== 'value') return;
        const { recent, seq } = call.value;
        const fresh = recent.filter((d) => d.seq > seen);
        seen = seq;
        if (fresh.length === 0) return;
        const key = await keyOf();
        for (const delivery of fresh) {
          try {
            listener(toDelivery(delivery, key));
          } catch {
            // A listener must not stop the others.
          }
        }
      });
      return async () => {
        await watch.stop();
      };
    },
    async close() {
      await stopChannels();
      await harness.close(context);
    },
  };
  let stopChannels = async () => {};
  if (definition.on.start) {
    try {
      await definition.on.start({ services, agent: running });
    } catch (error) {
      await harness.close(context).catch(() => {});
      throw error;
    }
  }
  if (options.channels !== false && definition.channels.length > 0) {
    const onError = options.onChannelError ?? ((channel, error) => console.error(`[${channel}] ${error instanceof Error ? error.message : String(error)}`));
    try {
      stopChannels = await startChannels(running, definition.channels, { context, onError });
    } catch (error) {
      await harness.close(context).catch(() => {});
      throw error;
    }
  }
  return running;
}

/** Turn a callback-style ask into an async iterable of its events, ending with the result. */
function toStream(run: (onEvent: (event: AgentEvent) => void) => Promise<AskResult>): AsyncIterable<StreamEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      const queue: StreamEvent[] = [];
      let wake: (() => void) | undefined;
      let failure: { error: unknown } | undefined;
      let finished = false;
      const push = (event: StreamEvent) => {
        queue.push(event);
        wake?.();
      };
      run(push).then(
        (result) => push({ type: 'done', result }),
        (error) => {
          failure = { error };
          wake?.();
        },
      ).finally(() => {
        finished = true;
      });
      for (;;) {
        const next = queue.shift();
        if (next) {
          yield next;
          if (next.type === 'done') return;
          continue;
        }
        if (failure) throw failure.error;
        if (finished && queue.length === 0) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    },
  };
}
