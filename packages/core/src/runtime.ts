import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import {
  type Conversation,
  type EntryRecord,
  createRegistry,
  Harness,
  type JsonObject,
  MemoryStorage,
  type Report,
  type Storage,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { type AgentDefinition, buildExtension, parseModel } from './agent.ts';
import { initialState, type State } from './state.ts';
import type { Services } from './tool.ts';

export type StorageOption = 'memory' | { readonly sqlite: string } | Storage;

export interface StartOptions {
  /** Default: SQLite at `.pico/<agent name>.sqlite`. Only one process may open a store at a time. */
  readonly storage?: StorageOption;
  /** Default: every built-in pi-ai provider, with credentials from the environment. */
  readonly models?: Models;
  readonly context?: Context;
  readonly onReport?: (report: Report) => void;
  /** Overrides the agent's model, as "provider/modelId" (for tests, or a --model flag). */
  readonly model?: string;
  /** Passed to every tool and guard as `api.services`. */
  readonly services?: Services;
}

export type AskResult =
  | { readonly status: 'done'; readonly text: string }
  | { readonly status: 'unanswered'; readonly reason: string; readonly detail?: string };

export interface AskOptions {
  /** Makes the ask idempotent: a retry with the same id (even after a restart) waits on the original. */
  readonly requestId?: string;
}

export interface RunningAgent {
  readonly definition: AgentDefinition;
  /** The agent's main conversation. */
  readonly conversation: Conversation;
  /** Escape hatch to the full Pi Durable API. */
  readonly harness: Harness;
  /** Submit a message and wait for the final answer. */
  ask(message: string, options?: AskOptions): Promise<AskResult>;
  /** Read the conversation's application state (its initial value if never written). */
  read<T extends JsonObject>(state: State<T>): Promise<Readonly<T>>;
  /** Change application state in one atomic commit. */
  update<T extends JsonObject>(state: State<T>, change: (draft: T) => void): Promise<void>;
  close(): Promise<void>;
}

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
  registry.install(buildExtension(definition, options.services ?? ({} as Services)));

  const storage = await openStorage(options.storage, definition.name);
  const harness = await Harness.open(storage, { models: options.models ?? builtinModels(), registry, onReport: options.onReport }, context);
  const model = options.model === undefined ? definition.model : parseModel(options.model);
  const agent = { model, instructions: definition.instructions ?? null, maxTurns: definition.maxTurns };
  const conversation = await harness.root(context, { agent });
  // `root()` applies `agent` only when it creates the conversation; the code is the source of truth on every start,
  // so an edited instructions.md or model takes effect. Pi writes a new system entry only if the prompt changed.
  await conversation.configure(agent, context);
  harness.resume();

  return {
    definition,
    conversation,
    harness,
    async ask(message, askOptions = {}) {
      const submission = await conversation.submit({ type: 'input', content: message, requestId: askOptions.requestId }, context);
      const settled = await submission.wait(context);
      if (settled.status !== 'done' || settled.type !== 'input') {
        if (settled.status !== 'unanswered') return { status: 'unanswered', reason: 'not an input' };
        const detail = typeof settled.detail === 'string' ? settled.detail : settled.detail === undefined ? undefined : JSON.stringify(settled.detail);
        return { status: 'unanswered', reason: settled.reason, ...(detail === undefined ? {} : { detail }) };
      }
      const page = await conversation.entries({ minEntryId: settled.answer, maxEntryId: settled.answer }, 1, undefined, context);
      const text = (page.items[0]?.model ?? []).map(textOf).join('');
      return { status: 'done', text };
    },
    async read(state) {
      return (await harness.snapshot(state, conversation.id, context)) ?? initialState(state);
    },
    async update(state, change) {
      await conversation.commit(async (tx) => change((await tx.doc(state, conversation.id)) as never), context);
    },
    close: () => harness.close(context),
  };
}
