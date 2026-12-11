// Live progress of an ask, from Pi's `pi.live` document. Pi commits the answer being generated and the state of each
// tool call there about every 100ms; this turns successive values into events a UI can render.
//
// Watches fold changes made while a listener is busy, so a short-lived state can be skipped: a tool call may first be
// seen already done (both events are still sent), and the end of a message may never be seen as a partial. `finish`
// sends the rest of the final answer, so the text events always add up to the answer.

import type { LiveState } from '@earendil-works/pi-durable';
import type { PendingApproval } from './approval.ts';

export type AgentEvent =
  /** More text of the message the model is writing. */
  | { readonly type: 'text'; readonly text: string }
  /** The model wrote a new message (after a tool round): text that follows starts a new message. */
  | { readonly type: 'message_start' }
  /** Discard the current message's text so far: its request is being retried, or the provider rewrote it. */
  | { readonly type: 'text_reset' }
  /** A model request failed and will be tried again. */
  | { readonly type: 'retry'; readonly attempt: number; readonly error?: string }
  /** A tool call started; `args` are what the model called it with (absent if they could not be read). */
  | { readonly type: 'tool_start'; readonly callId: string; readonly name: string; readonly args?: Readonly<Record<string, unknown>> }
  /** A tool call is waiting (for a person, a signal or a time) and holds no process meanwhile. */
  | { readonly type: 'tool_waiting'; readonly callId: string; readonly name: string; readonly taskId: number }
  /**
   * A tool call of a subagent at work on a `delegate` call (`callId`): its `tool_start`, `tool_waiting` or `tool_end`.
   * The delegation itself starts and ends as the parent's `delegate` tool call; an approval a subagent's tool asks for
   * comes as a plain `approval_requested`, with `approval.subagent` set.
   */
  | { readonly type: 'subagent'; readonly callId: string; readonly subagent: string; readonly event: AgentEvent }
  /** A tool call waits for a person: answer with `approve(approval.id)` or `deny(approval.id)`. */
  | { readonly type: 'approval_requested'; readonly approval: PendingApproval }
  /**
   * A tool call ended. `result` is the start of what it returned (up to RESULT_PREVIEW_LENGTH characters, for a status
   * line) and `isError` whether it failed; both are absent if the result could not be read.
   */
  | {
      readonly type: 'tool_end';
      readonly callId: string;
      readonly name: string;
      readonly result?: string;
      readonly isError?: boolean;
    };

/** How much of a tool's result `tool_end` carries. */
export const RESULT_PREVIEW_LENGTH = 200;

/** Where the details of a tool call are read from: the conversation's stored entries. */
export interface ToolDetailsSource {
  args(callId: string): Promise<Readonly<Record<string, unknown>> | undefined>;
  result(callId: string): Promise<{ readonly content: unknown; readonly isError: boolean } | undefined>;
}

/** The text of a tool result's content, shortened for a status line. */
export function resultPreview(content: unknown): string {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? (content as Block[]) : [];
  const text = blocks
    .map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : b.type === 'image' ? '[image]' : ''))
    .join(' ')
    // Pi wraps its own notes on a result, such as an abort, in <harness> tags: a status line shows only the note.
    .replace(/<\/?harness>/g, ' ')
    .replace(/^\s*\[error\]/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > RESULT_PREVIEW_LENGTH ? `${text.slice(0, RESULT_PREVIEW_LENGTH - 1)}…` : text;
}

/**
 * Adds each tool call's arguments to `tool_start` and a preview of its result to `tool_end`, reading them from
 * `source`. Events keep their order: each waits for the ones before it. `drained()` resolves once all are sent.
 */
export function withToolDetails(emit: (event: AgentEvent) => void, source: ToolDetailsSource) {
  let tail: Promise<void> = Promise.resolve();
  const detail = async (event: AgentEvent): Promise<AgentEvent> => {
    if (event.type === 'tool_start') {
      const args = await source.args(event.callId).catch(() => undefined);
      return args === undefined ? event : { ...event, args };
    }
    if (event.type === 'tool_end') {
      const result = await source.result(event.callId).catch(() => undefined);
      return result === undefined ? event : { ...event, result: resultPreview(result.content), isError: result.isError };
    }
    return event;
  };
  return {
    emit(event: AgentEvent): void {
      const detailed = detail(event);
      tail = tail.then(async () => emit(await detailed)).catch(() => {});
    },
    drained: (): Promise<void> => tail,
  };
}

type Block = { readonly type: string; readonly text?: unknown };

function textOf(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Block[]).map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
}

export class LiveEvents {
  readonly #emit: (event: AgentEvent) => void;
  /** Which message the text so far belongs to: run task, tool round, attempt. */
  #message: { run: number; turn: number; attempt: number } | undefined;
  #sent = '';
  #retried = new Set<string>();
  readonly #tools = new Map<string, boolean>(); // callId → done
  readonly #names = new Map<string, string>();
  readonly #waiting = new Set<string>(); // callIds whose current wait was reported

  constructor(emit: (event: AgentEvent) => void) {
    this.#emit = emit;
  }

  update(live: Readonly<LiveState>): void {
    const run = live.run;
    const generation = live.generation;

    if (run && generation) {
      const id = { run: Number(run.taskId), turn: run.turns, attempt: generation.attempt };
      const previous = this.#message;
      if (generation.retry) this.#retry(`${id.run}/${id.turn}/${id.attempt}`, id.attempt + 1, generation.retry.error);
      if (previous && (previous.run !== id.run || previous.turn !== id.turn)) {
        this.#startMessage();
      } else if (previous && previous.attempt !== id.attempt) {
        this.#retry(`${previous.run}/${previous.turn}/${previous.attempt}`, id.attempt);
        this.#reset();
      }
      this.#message = id;
      if (generation.message) this.#text(textOf(generation.message));
    }

    for (const slot of live.tools ?? []) {
      const done = this.#tools.get(slot.callId);
      if (done === undefined) {
        this.#names.set(slot.callId, slot.name);
        this.#emit({ type: 'tool_start', callId: slot.callId, name: slot.name });
      }
      const waiting = slot.status === 'sleeping' || slot.status === 'waiting';
      if (waiting && !this.#waiting.has(slot.callId) && slot.taskId !== undefined) {
        this.#waiting.add(slot.callId);
        this.#emit({ type: 'tool_waiting', callId: slot.callId, name: slot.name, taskId: Number(slot.taskId) });
      } else if (!waiting) this.#waiting.delete(slot.callId);
      if (slot.status === 'done' && done !== true) this.#emit({ type: 'tool_end', callId: slot.callId, name: slot.name });
      this.#tools.set(slot.callId, slot.status === 'done');
    }
  }

  /** The ask settled with `answer`: send what the partials did not show, and end tool calls whose end was folded away. */
  finish(answer: string | undefined): void {
    for (const [callId, done] of this.#tools) {
      if (done) continue;
      this.#tools.set(callId, true);
      this.#emit({ type: 'tool_end', callId, name: this.#names.get(callId) ?? '' });
    }
    if (answer === undefined) return;
    if (answer.startsWith(this.#sent)) {
      if (answer.length > this.#sent.length) this.#emit({ type: 'text', text: answer.slice(this.#sent.length) });
    } else {
      // The partials showed an earlier message (or nothing of this one): the answer is a message of its own.
      if (this.#sent) this.#emit({ type: 'message_start' });
      if (answer) this.#emit({ type: 'text', text: answer });
    }
    this.#sent = answer;
  }

  #text(text: string): void {
    if (text.startsWith(this.#sent)) {
      if (text.length > this.#sent.length) this.#emit({ type: 'text', text: text.slice(this.#sent.length) });
    } else {
      // Providers may rewrite a block when it ends; restart the message rather than send text that does not add up.
      this.#reset();
      if (text) this.#emit({ type: 'text', text });
    }
    this.#sent = text;
  }

  #reset(): void {
    if (this.#sent) this.#emit({ type: 'text_reset' });
    this.#sent = '';
  }

  #startMessage(): void {
    if (this.#sent) this.#emit({ type: 'message_start' });
    this.#sent = '';
  }

  #retry(key: string, attempt: number, error?: string): void {
    if (this.#retried.has(key)) return;
    this.#retried.add(key);
    this.#emit({ type: 'retry', attempt, ...(error === undefined ? {} : { error }) });
  }
}
