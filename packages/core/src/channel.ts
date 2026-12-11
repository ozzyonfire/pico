// Channels: an agent talks to people where they already are, such as a Telegram chat.
//
// A channel is the transport only: it turns a platform message into `receive()` and sends what Pico hands it. Pico owns
// the rest, durably, in one agent-wide document (`pico.channels`):
//
// - Routing: an address (a chat id) talks in the conversation keyed `<channel>:<address>`. Output for a conversation
//   under that prefix (answers, schedule deliveries, approval requests) goes back to that address.
// - Inbound: a message is recorded with its request id (`<channel>:<address>:<message id>`) before `receive()`
//   resolves, so a channel acknowledges the platform only after that; a redelivered message is recognized and dropped.
// - Outbound: each recorded message stays in the document until its answer is sent. A restart follows it again with
//   the same request id, which attaches to the original run in Pi, so an answer in flight when the process died is
//   still sent, and the model is not asked twice. Delivery is at least once: a crash after a send and before its
//   record is removed sends it again. `OutboundMessage.requestId` is stable across those resends, to dedupe by.
// - The allow-list is enforced here, for every channel, in and out.

import type { Context } from '@earendil-works/chord/context';
import { defineDoc, type Harness } from '@earendil-works/pi-durable';
import { ApprovalsDoc, type PendingApproval } from './approval.ts';
import { keyLookup } from './keys.ts';
import type { AskResult, RunningAgent } from './runtime.ts';
import { SchedulesDoc } from './schedule.ts';

/** What Pico hands a channel to send to an address. */
export type OutboundMessage =
  /** The agent's answer to a message from this address, or to a schedule delivered in its conversation. */
  | {
      readonly type: 'answer';
      readonly text: string;
      /** Stable across resends of this answer: dedupe by it where the platform allows. */
      readonly requestId: string;
      /** The platform id of the message it answers; undefined for a schedule's. */
      readonly replyTo: string | undefined;
    }
  /** A tool call waits for a person. Show `approval.message`, and call `decide(address, approval.id, ...)` with the answer. */
  | { readonly type: 'approval'; readonly approval: PendingApproval }
  /** A short note from Pico itself, such as "Approved." or why a chat is refused. */
  | { readonly type: 'notice'; readonly text: string };

/** A message that arrived from the platform. */
export interface InboundMessage {
  /** Where it came from and where answers go, such as a chat id. */
  readonly address: string;
  /** The platform's id for this message, unique per address: makes redelivery safe. */
  readonly id: string;
  readonly text: string;
}

/** What `receive()` did with a message. Acknowledge it to the platform in every case. */
export type ReceiveResult = 'accepted' | 'duplicate' | 'refused' | 'command';

export interface ChannelContext {
  /** The channel's name. */
  readonly name: string;
  /** Aborted when the agent closes: stop polling. */
  readonly signal: AbortSignal;
  /**
   * Hand Pico a message. Resolves once it is recorded (or recognized as a duplicate), long before the answer: the
   * answer comes through `send`. Acknowledge the message to the platform only after this resolves.
   *
   * Besides questions for the agent, it understands "yes"/"no" when exactly one approval waits in this conversation,
   * and "/stop", which stops the answer being written.
   */
  receive(message: InboundMessage): Promise<ReceiveResult>;
  /**
   * Answer approval `id` from `address`, such as a button press. False when the address is not allowed, the approval
   * is not waiting any more, or it belongs to another conversation.
   */
  decide(address: string, id: string, approved: boolean): Promise<boolean>;
  /** Whether `address` is on the allow-list. */
  allowed(address: string): boolean;
  /** The conversation key for `address`: `<channel>:<address>`. Use it as a schedule's `conversation`. */
  key(address: string): string;
  /** Report a problem (it goes to `StartOptions.onChannelError`). Never put secrets in it. */
  report(error: unknown): void;
  /** Escape hatch to the running agent. */
  readonly agent: RunningAgent;
}

/** A started channel. */
export interface ChannelConnection {
  /** Send `message` to `address`. Throw to have Pico retry. */
  send(address: string, message: OutboundMessage): Promise<void>;
  /** Called when the agent closes, after `signal` is aborted. */
  close?(): Promise<void>;
}

/** The result of a channel's own configuration check, for `pico doctor`. */
export interface ChannelCheck {
  readonly status: 'ok' | 'warn' | 'fail';
  readonly message: string;
  readonly fix?: string;
}

export interface ChannelConfig {
  /** Lowercase letters, digits and "-", such as "telegram". Prefixes the keys of its conversations. */
  readonly name: string;
  /**
   * Addresses (chat ids) that may talk to the agent and receive its output; `"anyone"` opens the channel to everyone
   * who can reach it. Required, so an open channel is a decision rather than a default. Others are refused, and told
   * their address so it can be added.
   */
  readonly allow: readonly (string | number)[] | 'anyone';
  /** Connect to the platform and start receiving. Throwing fails `startAgent`. */
  start(context: ChannelContext): ChannelConnection | Promise<ChannelConnection>;
  /** Check the configuration for `pico doctor`; `live` may call the platform (for free). */
  check?(options: { readonly live: boolean }): ChannelCheck | Promise<ChannelCheck>;
}

/** A validated channel, from `defineChannel`. */
export interface PicoChannel extends Omit<ChannelConfig, 'allow'> {
  readonly allow: readonly string[] | 'anyone';
}

const CHANNEL_NAME = /^[a-z0-9][a-z0-9-]*$/;
// A global symbol, so the check holds even if a project loads two copies of this package.
const CHANNEL_BRAND = Symbol.for('pico-agent.channel');

export function defineChannel(config: ChannelConfig): PicoChannel {
  if (!CHANNEL_NAME.test(config.name ?? '')) throw new Error(`Channel name "${config.name}" must be lowercase letters, digits and "-"`);
  if (typeof config.start !== 'function') throw new Error(`Channel "${config.name}" needs start(context)`);
  const { allow } = config;
  if (allow !== 'anyone' && !Array.isArray(allow)) {
    throw new Error(`Channel "${config.name}" needs allow: a list of addresses (chat ids), or "anyone"`);
  }
  const channel: PicoChannel = { ...config, allow: allow === 'anyone' ? 'anyone' : allow.map((a) => String(a).trim()).filter(Boolean) };
  Object.defineProperty(channel, CHANNEL_BRAND, { value: true });
  return Object.freeze(channel);
}

/** Whether `value` came from `defineChannel` (used by file discovery). */
export function isPicoChannel(value: unknown): value is PicoChannel {
  return typeof value === 'object' && value !== null && CHANNEL_BRAND in value;
}

/** Channel names are unique. */
export function checkChannels(agent: string, channels: readonly PicoChannel[]): void {
  const names = new Set<string>();
  for (const channel of channels) {
    if (!isPicoChannel(channel)) throw new Error(`Channels must come from defineChannel`);
    if (names.has(channel.name)) throw new Error(`Agent "${agent}" has two channels named "${channel.name}"`);
    names.add(channel.name);
  }
}

// --- Durable state ---

type Pending = { readonly address: string; readonly message: string; readonly replyTo?: string };
type ChannelRecord = {
  /** Messages whose answers are not sent yet, by request id. */
  pending: Record<string, Pending>;
  /** Request ids handled lately, newest last, to drop redeliveries. */
  recent: string[];
  /** The schedule delivery sequence number handled last. */
  deliveries: number;
  /** Approvals already sent, by id. */
  announced: Record<string, number>;
};

export const ChannelsDoc = defineDoc<{ channels: Record<string, ChannelRecord> }>({
  kind: 'pico.channels',
  version: 1,
  scope: 'session',
  initial: () => ({ channels: {} }),
  checkpointWhen: () => false,
});

const RECENT = 500;
/** Waits before each retry of a failed send; after the last, the message is dropped and reported. */
const RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000];

const YES = /^(y|yes|yep|ok|okay|approve|approved|allow|sure)[.!]?$/i;
const NO = /^(n|no|nope|deny|denied|refuse|cancel)[.!]?$/i;

function remember(record: ChannelRecord, requestId: string): void {
  record.recent.push(requestId);
  record.recent.splice(0, Math.max(0, record.recent.length - RECENT));
}

export interface ChannelsOptions {
  readonly context: Context;
  readonly onError: (channel: string, error: unknown) => void;
  /** For tests: the waits between send retries. */
  readonly retryDelaysMs?: readonly number[];
}

/** Start `channels` for `agent`. Resolves to a function that stops them. */
export async function startChannels(agent: RunningAgent, channels: readonly PicoChannel[], options: ChannelsOptions): Promise<() => Promise<void>> {
  if (channels.length === 0) return async () => {};
  const { context, onError } = options;
  const harness: Harness = agent.harness;
  const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const abort = new AbortController();
  let closed = false;

  const keyOf = (channel: PicoChannel, address: string) => `${channel.name}:${address}`;
  const isAllowed = (channel: PicoChannel, address: string) => channel.allow === 'anyone' || channel.allow.includes(address);
  /** The address a conversation key routes to in `channel`, if it is that channel's and allowed. */
  const addressOf = (channel: PicoChannel, key: string | undefined) => {
    const prefix = `${channel.name}:`;
    if (!key?.startsWith(prefix)) return undefined;
    const address = key.slice(prefix.length);
    return isAllowed(channel, address) ? address : undefined;
  };
  const record = async <T>(channel: PicoChannel, change: (record: ChannelRecord) => T): Promise<T> =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(ChannelsDoc);
      const current = (doc.channels[channel.name] ??= { pending: {}, recent: [], deliveries: -1, announced: {} });
      return change(current);
    }, context);
  const snapshot = async (channel: PicoChannel) => (await harness.snapshot(ChannelsDoc, context))?.channels[channel.name];

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      abort.signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
    });

  const connections = new Map<string, ChannelConnection>();
  async function send(channel: PicoChannel, address: string, message: OutboundMessage): Promise<boolean> {
    const connection = connections.get(channel.name);
    if (!connection) return false;
    for (let attempt = 0; ; attempt++) {
      if (closed) return false;
      try {
        await connection.send(address, message);
        return true;
      } catch (error) {
        if (closed) return false;
        if (attempt >= retryDelays.length) {
          onError(channel.name, new Error(`gave up sending to ${address} after ${attempt + 1} tries: ${errorText(error)}`));
          return false;
        }
        onError(channel.name, error);
        await sleep(retryDelays[attempt]!);
      }
    }
  }

  // Follow a recorded message to its answer and send it. Asking again with the request id attaches to the original
  // run, so this is safe to repeat after a restart.
  const following = new Set<string>();
  function follow(channel: PicoChannel, requestId: string, pending: Pending): void {
    const id = `${channel.name}\u0000${requestId}`;
    if (following.has(id)) return;
    following.add(id);
    void (async () => {
      const conversation = await agent.conversation(keyOf(channel, pending.address));
      const result = await conversation.ask(pending.message, { requestId });
      if (closed) return;
      const text = answerText(result);
      const sent = text === undefined || (await send(channel, pending.address, { type: 'answer', text, requestId, replyTo: pending.replyTo }));
      // Not sent because the agent is closing: keep it, so the next start sends it.
      if (!sent && closed) return;
      await record(channel, (r) => {
        delete r.pending[requestId];
        remember(r, requestId);
      });
    })()
      .catch((error) => {
        if (!closed) onError(channel.name, error);
      })
      .finally(() => following.delete(id));
  }

  // Schedule deliveries and approval requests for the channels' conversations. Runs one pass at a time; a change
  // during a pass runs another after it.
  let syncing: Promise<void> | undefined;
  let again = false;
  function sync(): Promise<void> {
    if (syncing) {
      again = true;
      return syncing;
    }
    syncing = (async () => {
      do {
        again = false;
        if (closed) return;
        try {
          await syncOnce();
        } catch (error) {
          if (!closed) onError('channels', error);
        }
      } while (again);
    })().finally(() => {
      syncing = undefined;
    });
    return syncing;
  }

  async function syncOnce(): Promise<void> {
    const schedules = await harness.snapshot(SchedulesDoc, context);
    const approvals = await agent.approvals();
    const key = await keyLookup(harness, context);
    for (const channel of channels) {
      // Deliveries since the last pass become pending messages, followed like inbound ones.
      const seq = schedules?.seq ?? 0;
      const added = await record(channel, (r) => {
        const fresh: [string, Pending][] = [];
        // A channel's first start begins at the current delivery, rather than sending old ones.
        if (r.deliveries >= 0) {
          for (const delivery of schedules?.recent ?? []) {
            if (delivery.seq <= r.deliveries) continue;
            const address = addressOf(channel, key(delivery.conversationId as never));
            if (address === undefined || r.pending[delivery.requestId] || r.recent.includes(delivery.requestId)) continue;
            const pending = { address, message: delivery.message };
            r.pending[delivery.requestId] = pending;
            fresh.push([delivery.requestId, pending]);
          }
        }
        r.deliveries = Math.max(r.deliveries, seq);
        return fresh;
      });
      for (const [requestId, pending] of added) follow(channel, requestId, pending);

      // Approvals waiting in this channel's conversations that it has not sent yet.
      const announced = (await snapshot(channel))?.announced ?? {};
      const waiting = new Set<string>();
      for (const approval of approvals) {
        const address = addressOf(channel, approval.conversation);
        if (address === undefined) continue;
        waiting.add(approval.id);
        if (announced[approval.id] !== undefined) continue;
        if (await send(channel, address, { type: 'approval', approval })) {
          await record(channel, (r) => {
            r.announced[approval.id] = Date.now();
          });
        }
      }
      const answered = Object.keys(announced).filter((id) => !waiting.has(id));
      if (answered.length > 0) {
        await record(channel, (r) => {
          for (const id of answered) delete r.announced[id];
        });
      }
    }
  }

  const refusedOnce = new Set<string>();
  function contextFor(channel: PicoChannel): ChannelContext {
    return {
      name: channel.name,
      signal: abort.signal,
      agent,
      allowed: (address) => isAllowed(channel, String(address)),
      key: (address) => keyOf(channel, String(address)),
      report: (error) => onError(channel.name, error),
      async decide(address, id, approved) {
        address = String(address);
        if (!isAllowed(channel, address)) return false;
        const approval = (await agent.approvals()).find((a) => a.id === id);
        if (!approval || approval.conversation !== keyOf(channel, address)) return false;
        return approved ? agent.approve(id) : agent.deny(id);
      },
      async receive({ address, id, text }) {
        address = String(address);
        if (!isAllowed(channel, address)) {
          if (!refusedOnce.has(address)) {
            refusedOnce.add(address);
            void send(channel, address, {
              type: 'notice',
              text: `This chat may not use this agent. Its id is ${address}: add it to the "${channel.name}" channel's allow list to let it in.`,
            });
          }
          return 'refused';
        }
        const requestId = `${channel.name}:${address}:${id}`;
        const message = text.trim();
        const key = keyOf(channel, address);
        const command = message === '/stop' || YES.test(message) || NO.test(message) ? message : undefined;
        const waiting = command && command !== '/stop' ? (await agent.approvals()).filter((a) => a.conversation === key) : [];
        const isCommand = command === '/stop' || waiting.length > 0;

        // Record first: a command acts at most once, a question is answered at least once.
        const fresh = await record(channel, (r) => {
          if (r.pending[requestId] || r.recent.includes(requestId)) return false;
          if (isCommand) remember(r, requestId);
          else r.pending[requestId] = { address, message: text, replyTo: id };
          return true;
        });
        if (!fresh) return 'duplicate';
        if (!isCommand) {
          follow(channel, requestId, { address, message: text, replyTo: id });
          return 'accepted';
        }
        if (command === '/stop') {
          if ((await agent.conversations()).includes(key)) await (await agent.conversation(key)).stop();
          await send(channel, address, { type: 'notice', text: 'Stopped.' });
        } else if (waiting.length > 1) {
          await send(channel, address, { type: 'notice', text: `${waiting.length} approvals are waiting; answer each one with its buttons.` });
        } else {
          const approval = waiting[0]!;
          const approved = YES.test(command!);
          const ok = approved ? await agent.approve(approval.id) : await agent.deny(approval.id);
          await send(channel, address, { type: 'notice', text: ok ? `${approved ? 'Approved' : 'Denied'}: ${approval.message}` : 'That is no longer waiting.' });
        }
        return 'command';
      },
    };
  }

  const started: PicoChannel[] = [];
  const stop = async () => {
    if (closed) return;
    closed = true;
    abort.abort();
    for (const channel of started) {
      try {
        await connections.get(channel.name)?.close?.();
      } catch (error) {
        onError(channel.name, error);
      }
    }
    await watches.stop();
  };
  const watches = { stop: async () => {} };

  try {
    for (const channel of channels) {
      connections.set(channel.name, await channel.start(contextFor(channel)));
      started.push(channel);
      // Answers a previous process did not send.
      for (const [requestId, pending] of Object.entries((await snapshot(channel))?.pending ?? {})) follow(channel, requestId, pending);
    }
    // A document never written cannot be watched: create both before watching.
    await harness.commit(async (tx) => {
      await tx.doc(SchedulesDoc);
      await tx.doc(ApprovalsDoc);
    }, context);
    const scheduleWatch = await harness.watchDoc(SchedulesDoc, context);
    const approvalWatch = await harness.watchDoc(ApprovalsDoc, context);
    scheduleWatch?.start(async () => void sync());
    approvalWatch?.start(async () => void sync());
    watches.stop = async () => {
      await scheduleWatch?.stop();
      await approvalWatch?.stop();
      await syncing?.catch(() => {});
    };
    await sync();
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}

function answerText(result: AskResult): string | undefined {
  if (result.status === 'done') return result.text.trim() ? result.text : undefined;
  if (result.reason === 'aborted') return undefined;
  return `(No answer: ${result.detail ?? result.reason})`;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
