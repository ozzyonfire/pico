// pico dev [dir]: chat with an agent directory, restarting its process when a file in it changes.
//
// The chat (this process) keeps the terminal; the agent runs in a child process (worker.ts) that loads the directory
// fresh on every start. A change made while an answer is being written restarts the agent after that answer. If the
// agent process dies mid-answer, the chat starts a new one and asks again with the same request id: Pi continues the
// interrupted run instead of starting a second one.

import { type ChildProcess, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, type FSWatcher, watch } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import type { PendingApproval } from '../approval.ts';
import type { AgentEvent } from '../events.ts';
import type { AskResult } from '../runtime.ts';
import type { Delivery, ScheduledMessage } from '../schedule.ts';
import type { FromWorker, ToWorker, WorkerOptions } from './protocol.ts';

const WORKER = new URL('./worker.ts', import.meta.url);
const AGENT_FILES = ['agent.ts', 'agent.mts', 'agent.js', 'agent.mjs'];
const RESTART_DEBOUNCE_MS = 150;

const tty = process.stdout.isTTY;
const dim = (text: string) => (tty ? `\x1b[2m${text}\x1b[22m` : text);
const red = (text: string) => (tty ? `\x1b[31m${text}\x1b[39m` : text);

/** `path` relative to the working directory when it is inside it, else absolute. */
function shortPath(path: string): string {
  const rel = relative(process.cwd(), path);
  return rel && !rel.startsWith('..') ? rel : path;
}

/** The agent directory: `dir`, or its src/ when the agent lives there (a project made by `pico new`). */
export function resolveAgentDir(dir: string): string {
  const root = resolve(dir);
  const hasAgent = (d: string) => AGENT_FILES.some((f) => existsSync(join(d, f)));
  if (!hasAgent(root) && hasAgent(join(root, 'src'))) return join(root, 'src');
  return root;
}

/** The nearest directory at or above `dir` with a package.json, else `dir`: where .pico/ goes. */
export function projectRoot(dir: string): string {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, 'package.json'))) return d;
    if (dirname(d) === d) return dir;
  }
}

interface Pending {
  readonly ask: Extract<ToWorker, { type: 'ask' }>;
  readonly onEvent: (event: AgentEvent) => void;
  readonly resolve: (result: AskResult) => void;
  readonly reject: (error: Error) => void;
}

/** One agent process at a time, restarted on demand; asks survive a crash by being sent again. */
class Agent {
  #child: ChildProcess | undefined;
  #state: 'starting' | 'ready' | 'broken' | 'stopped' = 'stopped';
  #ready: Promise<void> = Promise.resolve();
  #nextId = 1;
  readonly #pending = new Map<number, Pending>();
  readonly #replies = new Map<number, (value: any) => void>();

  readonly options: WorkerOptions;
  readonly log: (line: string) => void;
  /** Called when a schedule delivers: the agent is answering on its own. */
  onDelivery: (delivery: Delivery) => void = () => {};

  constructor(options: WorkerOptions, log: (line: string) => void) {
    this.options = options;
    this.log = log;
  }

  get busy(): boolean {
    return this.#pending.size > 0;
  }

  start(reason?: string): Promise<void> {
    this.#state = 'starting';
    let settle!: () => void;
    this.#ready = new Promise((resolve) => {
      settle = resolve;
    });
    const child = fork(WORKER, [], {
      env: { ...process.env, PICO_DEV_WORKER: JSON.stringify(this.options) },
      execArgv: ['--disable-warning=ExperimentalWarning'],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    this.#child = child;
    child.on('message', (message: FromWorker) => {
      switch (message.type) {
        case 'ready':
          this.#state = 'ready';
          this.log(
            dim(
              `${reason ? `[${reason}] ` : ''}${message.name} on ${message.model}` +
                ` · tools: ${message.tools.join(', ') || 'none'} · ${shortPath(message.storage)}`,
            ),
          );
          for (const pending of this.#pending.values()) child.send(pending.ask); // asks a crash interrupted
          settle();
          return;
        case 'load_error':
          this.#state = 'broken';
          this.log(red(`The agent did not start:\n${message.message}`));
          this.log(dim('Fix it and save; the agent restarts on its own.'));
          settle();
          return;
        case 'event':
          this.#pending.get(message.id)?.onEvent(message.event);
          return;
        case 'result':
          this.#pending.get(message.id)?.resolve(message.result);
          this.#pending.delete(message.id);
          return;
        case 'failed':
          this.#pending.get(message.id)?.reject(new Error(message.message));
          this.#pending.delete(message.id);
          return;
        case 'conversations':
          this.#replies.get(message.id)?.(message.keys);
          this.#replies.delete(message.id);
          return;
        case 'delivery':
          this.onDelivery(message.delivery);
          return;
        case 'schedules':
          this.#replies.get(message.id)?.(message.schedules);
          this.#replies.delete(message.id);
          return;
        case 'approvals':
          this.#replies.get(message.id)?.(message.approvals);
          this.#replies.delete(message.id);
          return;
        case 'decided':
          this.#replies.get(message.id)?.(message.ok);
          this.#replies.delete(message.id);
      }
    });
    child.on('exit', (code, signal) => {
      if (this.#child !== child) return; // replaced on purpose
      this.#child = undefined;
      if (this.#state === 'stopped') return;
      settle();
      if (this.#pending.size > 0) {
        this.log(red(`[the agent process exited (${signal ?? code}); restarting it to finish the answer]`));
        void this.start();
      } else if (this.#state !== 'broken') {
        this.#state = 'broken';
        this.log(red(`[the agent process exited (${signal ?? code}); save a file or type /restart to start it again]`));
      }
    });
    return this.#ready;
  }

  async stop(): Promise<void> {
    const child = this.#child;
    this.#state = 'stopped';
    this.#child = undefined;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.send({ type: 'close' } satisfies ToWorker);
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(timer);
  }

  async restart(reason: string): Promise<void> {
    await this.stop();
    await this.start(reason);
  }

  /** With the `requestId` of a run already going (a schedule's delivery), follows that run instead of asking again. */
  async ask(key: string | undefined, message: string, onEvent: (event: AgentEvent) => void, requestId: string = randomUUID()): Promise<AskResult> {
    await this.#ready;
    if (this.#state !== 'ready' || !this.#child) throw new Error('The agent is not running; fix the error above and save.');
    const ask = { type: 'ask', id: this.#nextId++, message, requestId, ...(key === undefined ? {} : { key }) } as const;
    return new Promise<AskResult>((resolve, reject) => {
      this.#pending.set(ask.id, { ask, onEvent, resolve, reject });
      this.#child!.send(ask);
    });
  }

  conversations(): Promise<string[]> {
    return this.#request<string[]>((id) => ({ type: 'conversations', id }), []);
  }

  approvals(): Promise<PendingApproval[]> {
    return this.#request<PendingApproval[]>((id) => ({ type: 'approvals', id }), []);
  }

  schedules(): Promise<ScheduledMessage[]> {
    return this.#request<ScheduledMessage[]>((id) => ({ type: 'schedules', id }), []);
  }

  cancelSchedule(schedule: string): Promise<boolean> {
    return this.#request<boolean>((id) => ({ type: 'cancel_schedule', id, schedule }), false);
  }

  decide(approval: string, approved: boolean, note?: string): Promise<boolean> {
    return this.#request<boolean>((id) => ({ type: 'decide', id, approval, approved, ...(note ? { note } : {}) }), false);
  }

  async #request<T>(message: (id: number) => ToWorker, fallback: T): Promise<T> {
    await this.#ready;
    if (this.#state !== 'ready' || !this.#child) return fallback;
    const id = this.#nextId++;
    return new Promise<T>((resolve) => {
      this.#replies.set(id, resolve);
      this.#child!.send(message(id));
    });
  }
}

export async function devCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { model: { type: 'string' }, storage: { type: 'string' } },
  });
  if (positionals.length > 1) throw new Error('Usage: pico dev [dir] [--model provider/id] [--storage path]');
  const dir = resolveAgentDir(positionals[0] ?? '.');
  if (!existsSync(dir)) throw new Error(`No directory ${dir}`);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Iterate from now: lines typed (or piped) while the agent starts are kept, not dropped.
  const lines = rl[Symbol.asyncIterator]();
  let key: string | undefined;
  const prompt = () => {
    rl.setPrompt(key === undefined ? '> ' : `${key}> `);
    rl.prompt();
  };
  const log = (line: string) => {
    process.stdout.write(`${line}\n`);
  };

  const agent = new Agent(
    {
      dir,
      storageDir: join(projectRoot(dir), '.pico'),
      ...(values.model ? { model: values.model } : {}),
      ...(values.storage ? { storage: resolve(values.storage) } : {}),
    },
    log,
  );

  // Restart on changes; while an answer is being written, after it.
  let changed: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  const applyChanges = async () => {
    if (!changed || agent.busy) return;
    const file = changed;
    changed = undefined;
    process.stdout.write('\n');
    await agent.restart(`${file} changed`);
    prompt();
  };
  const watcher: FSWatcher = watch(dir, { recursive: true }, (_event, file) => {
    if (!file) return;
    const parts = file.split(/[\\/]/);
    if (parts.some((p) => p === 'node_modules' || p.startsWith('.'))) return;
    changed = file;
    clearTimeout(timer);
    timer = setTimeout(applyChanges, RESTART_DEBOUNCE_MS);
  });

  // One answer on screen at a time: the person's, or one the agent gives on its own when a schedule delivers.
  let turn: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const next = turn.then(run, run);
    turn = next.catch(() => {});
    return next;
  };
  agent.onDelivery = (delivery) => {
    void exclusive(async () => {
      if (tty) process.stdout.write('\r\x1b[K'); // clear the prompt line
      const where = delivery.conversation === undefined ? '' : ` in "${delivery.conversation}"`;
      log(dim(`[${delivery.recurring ? `schedule ${delivery.recurring}` : 'scheduled'}${where}: ${delivery.message}]`));
      // No inline approval prompt: the chat loop owns the next typed line. /approve answers instead.
      await chat(agent, delivery.conversation, delivery.message, undefined, delivery.requestId);
      prompt();
    });
  };

  log(dim(`pico dev ${relative(process.cwd(), dir) || '.'} · /help for commands`));
  await agent.start();
  prompt();

  try {
    for await (const raw of { [Symbol.asyncIterator]: () => lines }) {
      const line = raw.trim();
      if (line === '/quit' || line === '/exit') break;
      if (!line) {
        prompt();
        continue;
      }
      if (line === '/help') {
        log(`/as [key]        switch to the conversation for key (none: the main one)
/conversations   list conversation keys
/approvals       list tool calls waiting for approval
/approve <id>    let a waiting call run
/deny <id> [why] refuse it; the agent is told why
/schedules       list scheduled messages
/cancel <id>     cancel one
/restart         restart the agent
/quit            leave`);
      } else if (line === '/as' || line.startsWith('/as ')) {
        key = line.slice(3).trim() || undefined;
        log(dim(key === undefined ? 'main conversation' : `conversation "${key}"`));
      } else if (line === '/conversations') {
        const keys = await agent.conversations();
        log(keys.length ? keys.join('\n') : dim('no keyed conversations yet'));
      } else if (line === '/approvals') {
        const pending = await agent.approvals();
        log(pending.length ? pending.map(describeApproval).join('\n') : dim('nothing waits for approval'));
      } else if (line.startsWith('/approve ') || line.startsWith('/deny ')) {
        const [command, id, ...why] = line.split(/\s+/);
        const ok = await agent.decide(id!, command === '/approve', why.join(' ') || undefined);
        log(ok ? dim(command === '/approve' ? 'approved' : 'denied') : red(`Nothing waits for approval under ${id}.`));
      } else if (line === '/schedules') {
        const pending = await agent.schedules();
        log(pending.length ? pending.map(describeSchedule).join('\n') : dim('nothing is scheduled'));
      } else if (line.startsWith('/cancel ')) {
        const id = line.slice('/cancel '.length).trim();
        log((await agent.cancelSchedule(id)) ? dim('cancelled') : red(`Nothing is scheduled under ${id}.`));
      } else if (line === '/restart') {
        await agent.restart('restarted');
      } else if (line.startsWith('/')) {
        log(red(`Unknown command ${line.split(' ')[0]}; /help lists them.`));
      } else {
        await exclusive(() => chat(agent, key, line, () => lines.next().then((r) => (r.done ? undefined : r.value))));
        await applyChanges();
      }
      prompt();
    }
  } finally {
    watcher.close();
    clearTimeout(timer);
    rl.close();
    await agent.stop();
  }
}

function describeSchedule(schedule: ScheduledMessage): string {
  const notes = [
    schedule.recurring && `recurring "${schedule.recurring}"`,
    schedule.conversation !== undefined && `conversation "${schedule.conversation}"`,
  ].filter(Boolean);
  return `${schedule.id}  ${new Date(schedule.at).toLocaleString()}  ${schedule.message}${notes.length ? dim(` (${notes.join(', ')})`) : ''}`;
}

function describeApproval(approval: PendingApproval): string {
  const where = approval.conversation === undefined ? '' : ` (conversation "${approval.conversation}")`;
  return `${approval.id}  ${approval.message}${dim(where)}`;
}

/** Ask the person at the terminal; empty or anything but y/yes denies. */
async function askApproval(agent: Agent, approval: PendingApproval, nextLine: () => Promise<string | undefined>): Promise<void> {
  process.stdout.write(`${approval.message} [y/N] `);
  const answer = (await nextLine())?.trim().toLowerCase();
  const approved = answer === 'y' || answer === 'yes';
  const ok = await agent.decide(approval.id, approved);
  process.stdout.write(ok ? dim(approved ? '[approved]\n' : '[denied]\n') : red('[already answered]\n'));
}

async function chat(
  agent: Agent,
  key: string | undefined,
  line: string,
  nextLine: (() => Promise<string | undefined>) | undefined,
  requestId?: string,
): Promise<void> {
  let atLineStart = true;
  const write = (text: string) => {
    if (!text) return;
    process.stdout.write(text);
    atLineStart = text.endsWith('\n');
  };
  const newline = () => {
    if (!atLineStart) write('\n');
  };
  try {
    const result = await agent.ask(key, line, (event) => {
      if (event.type === 'text') write(event.text);
      else if (event.type === 'message_start') newline();
      else if (event.type === 'text_reset') {
        newline();
        write(dim('[retrying]\n'));
      } else if (event.type === 'retry') {
        newline();
        write(dim(`[request failed${event.error ? `: ${event.error}` : ''}; trying again]\n`));
      } else if (event.type === 'tool_start') {
        newline();
        write(`${dim(`[${event.name}]`)}\n`);
      } else if (event.type === 'approval_requested') {
        newline();
        if (nextLine) {
          // Answered while the ask is pending: the chat loop is waiting on this ask, so the next line is the answer.
          void askApproval(agent, event.approval, nextLine).catch(() => {});
        } else {
          write(dim(`[waiting for approval: ${event.approval.message} · /approve ${event.approval.id} or /deny ${event.approval.id}]\n`));
        }
      }
    }, requestId);
    newline();
    if (result.status === 'unanswered') write(`${red(`(no answer: ${result.detail ?? result.reason})`)}\n`);
  } catch (error) {
    newline();
    write(`${red(error instanceof Error ? error.message : String(error))}\n`);
  }
}
