// pico dev in a terminal: the chat, drawn with pi-tui (`--no-tui` keeps plain lines). The agent process, restarts and
// the IPC protocol are dev.ts's; this file is only the front end: streamed markdown answers, a line per tool call, a
// spinner while the agent works, approvals answered from a list, and slash commands with completion.

import { randomUUID } from 'node:crypto';
import { relative } from 'node:path';
import {
  type AutocompleteItem,
  CombinedAutocompleteProvider,
  type Component,
  Container,
  Box,
  Editor,
  Loader,
  Markdown,
  type MarkdownTheme,
  matchesKey,
  ProcessTerminal,
  type TUI,
  truncateToWidth,
  SelectList,
  type SelectListTheme,
  type SlashCommand,
  Spacer,
  Text,
  TruncatedText,
  TuiMainScreen,
} from '@earendil-works/pi-tui';
import type { PendingApproval } from '../approval.ts';
import type { AgentEvent } from '../events.ts';
import type { AskResult, HistoryMessage } from '../runtime.ts';
import type { Delivery, ScheduledMessage } from '../schedule.ts';
import { Agent, restartOnChange, serialized } from './dev.ts';
import type { WorkerOptions } from './protocol.ts';

const sgr = (open: number | string, close: number) => (text: string) => `\x1b[${open}m${text}\x1b[${close}m`;
const bold = sgr(1, 22);
const dim = sgr(2, 22);
const italic = sgr(3, 23);
const underline = sgr(4, 24);
const strike = sgr(9, 29);
const red = sgr(31, 39);
const green = sgr(32, 39);
const yellow = sgr(33, 39);
const blue = sgr(34, 39);
const magenta = sgr(35, 39);
const cyan = sgr(36, 39);

const markdownTheme: MarkdownTheme = {
  heading: (t) => bold(cyan(t)),
  link: (t) => underline(blue(t)),
  linkUrl: dim,
  code: yellow,
  codeBlock: (t) => t,
  codeBlockBorder: dim,
  quote: italic,
  quoteBorder: dim,
  hr: dim,
  listBullet: cyan,
  bold,
  italic,
  strikethrough: strike,
  underline,
};

const selectTheme: SelectListTheme = {
  selectedPrefix: cyan,
  selectedText: (t) => bold(cyan(t)),
  description: dim,
  scrollInfo: dim,
  noMatch: dim,
};

/** How many earlier messages a conversation shows when the chat opens it. */
const HISTORY_LIMIT = 20;

/** What the chat needs from the agent: dev.ts's `Agent` (a child process), or an agent in this process in tests. */
export interface ChatAgent {
  readonly info: { readonly name: string; readonly model: string } | undefined;
  onDelivery: (delivery: Delivery) => void;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(reason: string): Promise<void>;
  /** Stop what the conversation for `key` is doing; resolves once it is idle. */
  interrupt(key: string | undefined): Promise<void>;
  ask(key: string | undefined, message: string, onEvent: (event: AgentEvent) => void, requestId?: string): Promise<AskResult>;
  history(key: string | undefined, limit: number): Promise<HistoryMessage[]>;
  conversations(): Promise<string[]>;
  approvals(): Promise<PendingApproval[]>;
  decide(approval: string, approved: boolean, note?: string): Promise<boolean>;
  schedules(): Promise<ScheduledMessage[]>;
  cancelSchedule(schedule: string): Promise<boolean>;
}

export interface ChatOptions {
  readonly tui: TUI;
  /** The agent directory: the header names it, and Tab completes file paths in it. */
  readonly dir: string;
  /** Makes the agent; `log` and `output` add lines to the transcript. */
  readonly agent: (log: (line: string) => void, output: (text: string) => void) => ChatAgent;
  /** Called after each answer the person asked for (dev.ts applies file changes then). */
  readonly afterAnswer?: () => Promise<void>;
  /** Called once the agent has started, with a function that refreshes the footer (after a restart, say). */
  readonly started?: (refresh: () => void) => void;
}

/** pico dev in a terminal: the agent in a child process that restarts when the directory changes. */
export async function runTui(dir: string, options: WorkerOptions): Promise<void> {
  let agent!: Agent;
  let changes: ReturnType<typeof restartOnChange> | undefined;
  try {
    await runChat({
      tui: new TuiMainScreen(new ProcessTerminal()),
      dir,
      agent: (log, output) => (agent = new Agent(options, log, output)),
      afterAnswer: () => changes?.apply() ?? Promise.resolve(),
      started: (refresh) => {
        changes = restartOnChange(dir, agent, { after: refresh });
      },
    });
  } finally {
    changes?.close();
  }
}

/** Runs the chat on `options.tui` until the person quits; then stops the agent and the TUI. */
export async function runChat(options: ChatOptions): Promise<void> {
  const { tui, dir } = options;
  const transcript = new Container();
  const status = new Container();
  const promptArea = new Container();
  const footer = new Container(); // holds one TruncatedText, replaced on change
  let key: string | undefined;
  /** The conversation an answer is being written in, while one is. */
  let answering: { readonly conversation: string | undefined; stopping: boolean } | undefined;

  /** Adds lines to the transcript (log lines, command output, the agent process's own output). */
  const note = (text: string) => {
    transcript.addChild(new Text(text, 1, 0));
    tui.requestRender();
  };
  let partial = '';
  const output = (chunk: string) => {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop()!;
    for (const line of lines) note(dim(`│ ${line}`));
  };
  const agent = options.agent(note, output);

  const updateFooter = () => {
    const info = agent.info;
    const where = key === undefined ? 'main conversation' : `conversation "${key}"`;
    footer.clear();
    footer.addChild(new TruncatedText(dim(`${info ? `${info.name} · ${info.model} · ` : ''}${where} · /help · ctrl+c quits`), 1, 0));
    tui.requestRender();
  };

  // Spinner while the agent works; its message says on what.
  const loader = new Loader(tui, cyan, dim, 'Thinking…');
  const working = (message: string | undefined) => {
    status.clear();
    if (message === undefined) loader.stop();
    else {
      loader.setMessage(`${message}  ${answering?.stopping ? '' : '(esc to stop)'}`.trimEnd());
      status.addChild(loader);
      loader.start();
    }
    tui.requestRender();
  };

  // --- approvals: one at a time, in a list that takes the keyboard until answered or dismissed ---
  const approvals: PendingApproval[] = [];
  const showApproval = () => {
    promptArea.clear();
    const approval = approvals[0];
    if (!approval) {
      tui.setFocus(editor);
      tui.requestRender();
      return;
    }
    const notes = [approval.subagent && `subagent "${approval.subagent}"`, approval.conversation !== undefined && `conversation "${approval.conversation}"`].filter(Boolean);
    const where = notes.length ? dim(` (${notes.join(', ')})`) : '';
    const list = new SelectList(
      [
        { value: 'approve', label: 'Approve', description: 'let the call run' },
        { value: 'deny', label: 'Deny', description: 'the agent is told no' },
      ],
      2,
      selectTheme,
    );
    const answered = async (approved: boolean | undefined) => {
      approvals.shift();
      if (approved === undefined) {
        note(dim(`left waiting: /approve ${approval.id} or /deny ${approval.id}`));
      } else {
        const ok = await agent.decide(approval.id, approved);
        note(ok ? dim(approved ? `✓ approved: ${approval.message}` : `✗ denied: ${approval.message}`) : red('already answered'));
      }
      showApproval();
    };
    list.onSelect = (item) => void answered(item.value === 'approve');
    list.onCancel = () => void answered(undefined);
    promptArea.addChild(new Spacer(1));
    promptArea.addChild(new Text(`${bold(yellow('Approval needed'))} ${approval.message}${where}`, 1, 0));
    const box = new Box(1, 0);
    box.addChild(list);
    promptArea.addChild(box);
    tui.setFocus(list);
    tui.requestRender();
  };
  const requestApproval = (approval: PendingApproval) => {
    if (approvals.some((a) => a.id === approval.id)) return;
    approvals.push(approval);
    if (approvals.length === 1) showApproval();
  };

  // --- one answer at a time: the person's, or one the agent gives on its own when a schedule delivers ---
  const exclusive = serialized();
  const chat = async (conversation: string | undefined, message: string, heading: Component, requestId?: string) => {
    transcript.addChild(new Spacer(1));
    transcript.addChild(heading);
    answering = { conversation, stopping: false };
    working('Thinking…');

    let answer: Markdown | undefined;
    let text = '';
    const tools = new Map<string, ToolLine>();
    const onEvent = (event: AgentEvent) => {
      switch (event.type) {
        case 'message_start':
          answer = undefined;
          text = '';
          working('Thinking…');
          break;
        case 'text':
          if (!answer) {
            answer = new Markdown('', 1, 0, markdownTheme);
            transcript.addChild(answer);
          }
          text += event.text;
          answer.setText(text);
          working('Writing…');
          break;
        case 'text_reset':
          text = '';
          answer?.setText('');
          break;
        case 'retry':
          note(dim(`request failed${event.error ? `: ${event.error}` : ''}; trying again (attempt ${event.attempt})`));
          break;
        case 'tool_start': {
          const line = new ToolLine(event.name, event.args);
          tools.set(event.callId, line);
          transcript.addChild(line);
          working(`Running ${event.name}…`);
          break;
        }
        case 'tool_waiting':
          tools.get(event.callId)?.set('waiting');
          working(`${event.name} is waiting…`);
          break;
        case 'approval_requested':
          requestApproval(event.approval);
          working('Waiting for approval…');
          break;
        case 'tool_end':
          tools.get(event.callId)?.set(event.isError ? 'failed' : 'done', event.result);
          working('Thinking…');
          break;
        case 'subagent': {
          // A subagent's tool calls, indented under the delegate call.
          const inner = event.event;
          const key = `${event.callId}>${'callId' in inner ? inner.callId : ''}`;
          if (inner.type === 'tool_start') {
            const line = new ToolLine(`${event.subagent} › ${inner.name}`, inner.args, '   ');
            tools.set(key, line);
            transcript.addChild(line);
            working(`${event.subagent} is running ${inner.name}…`);
          } else if (inner.type === 'tool_waiting') tools.get(key)?.set('waiting');
          else if (inner.type === 'tool_end') tools.get(key)?.set(inner.isError ? 'failed' : 'done', inner.result);
          break;
        }
      }
      tui.requestRender();
    };

    try {
      const result = await agent.ask(conversation, message, onEvent, requestId);
      if (result.status === 'unanswered' && result.reason === 'aborted') note(yellow('⏹ stopped'));
      else if (result.status === 'unanswered') note(red(`(no answer: ${result.detail ?? result.reason})`));
    } catch (error) {
      note(red(error instanceof Error ? error.message : String(error)));
    } finally {
      answering = undefined;
      working(undefined);
    }
  };

  /** Stop the answer being written; approvals its calls wait for are withdrawn, so their prompts go too. */
  const stopAnswer = async () => {
    const current = answering;
    if (!current || current.stopping) return;
    current.stopping = true;
    working('Stopping…');
    const stale = approvals.filter((a) => a.conversation === current.conversation);
    for (const approval of stale) approvals.splice(approvals.indexOf(approval), 1);
    if (stale.length) showApproval();
    await agent.interrupt(current.conversation);
  };
  const you = (line: string) => new Text(`${bold(cyan('›'))} ${bold(line)}`, 1, 0);

  /** The latest messages of the conversation for `conversation`, as the chat would have shown them. */
  const showHistory = async (conversation: string | undefined) => {
    const messages = await agent.history(conversation, HISTORY_LIMIT);
    if (messages.length === 0) return;
    transcript.addChild(new Spacer(1));
    transcript.addChild(new Text(dim(`── earlier${messages.length === HISTORY_LIMIT ? ` (last ${HISTORY_LIMIT} messages)` : ''} ──`), 1, 0));
    for (const message of messages) {
      if (message.role === 'user') {
        transcript.addChild(new Spacer(1));
        transcript.addChild(you(message.text));
      } else transcript.addChild(new Markdown(message.text, 1, 0, markdownTheme));
    }
    tui.requestRender();
  };

  agent.onDelivery = (delivery: Delivery) => {
    const where = delivery.conversation === undefined ? '' : ` in "${delivery.conversation}"`;
    const label = delivery.recurring ? `schedule ${delivery.recurring}` : 'scheduled';
    const heading = new Text(`${bold(magenta('⏰'))} ${dim(`${label}${where}:`)} ${delivery.message}`, 1, 0);
    void exclusive(() => chat(delivery.conversation, delivery.message, heading, delivery.requestId));
  };

  // --- the editor and its commands ---
  const commands: SlashCommand[] = [
    {
      name: 'as',
      description: 'switch conversation (no key: the main one)',
      argumentHint: '[key]',
      getArgumentCompletions: async (prefix) => complete(await agent.conversations(), prefix),
    },
    { name: 'conversations', description: 'list conversation keys' },
    { name: 'approvals', description: 'list tool calls waiting for approval' },
    {
      name: 'approve',
      description: 'let a waiting call run',
      argumentHint: '<id>',
      getArgumentCompletions: async (prefix) => complete((await agent.approvals()).map((a) => [a.id, a.message]), prefix),
    },
    {
      name: 'deny',
      description: 'refuse a waiting call; the agent is told why',
      argumentHint: '<id> [why]',
      getArgumentCompletions: async (prefix) => complete((await agent.approvals()).map((a) => [a.id, a.message]), prefix),
    },
    { name: 'schedules', description: 'list scheduled messages' },
    {
      name: 'cancel',
      description: 'cancel a scheduled message',
      argumentHint: '<id>',
      getArgumentCompletions: async (prefix) => complete((await agent.schedules()).map((s) => [s.id, s.message]), prefix),
    },
    { name: 'stop', description: 'stop the answer being written (or press esc)' },
    { name: 'restart', description: 'restart the agent' },
    { name: 'help', description: 'list commands' },
    { name: 'quit', description: 'leave' },
  ];
  const editor = new Editor(tui, { borderColor: dim, selectList: selectTheme }, { paddingX: 1 });
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, dir));

  let quit!: () => void;
  const quitting = new Promise<void>((resolve) => {
    quit = resolve;
  });

  const command = async (line: string) => {
    const [name, ...rest] = line.slice(1).split(/\s+/);
    const arg = rest.join(' ');
    switch (name) {
      case 'quit':
      case 'exit':
        return quit();
      case 'help': {
        const usage = commands.map((c) => `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''}`);
        const width = Math.max(...usage.map((u) => u.length));
        return note(commands.map((c, i) => `${usage[i]!.padEnd(width)}  ${dim(c.description ?? '')}`).join('\n'));
      }
      case 'as':
        key = arg || undefined;
        updateFooter();
        note(dim(key === undefined ? 'main conversation' : `conversation "${key}"`));
        return showHistory(key);
      case 'conversations': {
        const keys = await agent.conversations();
        return note(keys.length ? keys.join('\n') : dim('no keyed conversations yet'));
      }
      case 'approvals': {
        const pending = await agent.approvals();
        for (const approval of pending) requestApproval(approval);
        return note(pending.length ? `${pending.length} waiting` : dim('nothing waits for approval'));
      }
      case 'approve':
      case 'deny': {
        const [id, ...why] = rest;
        if (!id) return note(red(`Usage: /${name} <id>`));
        const ok = await agent.decide(id, name === 'approve', why.join(' ') || undefined);
        const index = approvals.findIndex((a) => a.id === id);
        if (index === 0) {
          approvals.shift();
          showApproval();
        } else if (index > 0) approvals.splice(index, 1);
        return note(ok ? dim(name === 'approve' ? 'approved' : 'denied') : red(`Nothing waits for approval under ${id}.`));
      }
      case 'schedules': {
        const pending = await agent.schedules();
        return note(
          pending.length
            ? pending.map((s) => `${s.id}  ${new Date(s.at).toLocaleString()}  ${s.message}${s.recurring ? dim(` (recurring "${s.recurring}")`) : ''}`).join('\n')
            : dim('nothing is scheduled'),
        );
      }
      case 'cancel':
        return note((await agent.cancelSchedule(arg)) ? dim('cancelled') : red(`Nothing is scheduled under ${arg}.`));
      case 'stop':
        if (!answering) return note(dim('nothing to stop'));
        return stopAnswer();
      case 'restart':
        await agent.restart('restarted');
        return updateFooter();
      default:
        return note(red(`Unknown command /${name}; /help lists them.`));
    }
  };

  editor.onSubmit = (raw) => {
    const line = raw.trim();
    if (!line) return;
    editor.addToHistory(raw);
    editor.setText('');
    if (line.startsWith('/')) {
      void command(line).catch((error) => note(red(String(error))));
      return;
    }
    const conversation = key;
    void exclusive(() => chat(conversation, line, you(line))).then(() => options.afterAnswer?.());
  };

  tui.addInputListener((data) => {
    if (matchesKey(data, 'ctrl+c')) {
      if (editor.getText()) editor.setText('');
      else quit();
      return { consume: true };
    }
    // Esc stops the answer, unless it closes the editor's completion list first.
    if (matchesKey(data, 'escape') && answering && !editor.isShowingAutocomplete()) {
      void stopAnswer().catch((error) => note(red(String(error))));
      return { consume: true };
    }
    if (matchesKey(data, 'ctrl+d') && !editor.getText()) {
      quit();
      return { consume: true };
    }
    return undefined;
  });

  tui.addChild(new Text(dim(`pico dev ${relative(process.cwd(), dir) || '.'}`), 1, 0));
  tui.addChild(transcript);
  tui.addChild(status);
  tui.addChild(promptArea);
  tui.addChild(new Spacer(1));
  tui.addChild(editor);
  tui.addChild(footer);
  tui.setFocus(editor);
  updateFooter();
  tui.start();

  try {
    await agent.start();
    updateFooter();
    options.started?.(updateFooter);
    await showHistory(key);
    for (const approval of await agent.approvals()) requestApproval(approval); // left waiting by an earlier session
    await quitting;
  } finally {
    loader.stop();
    tui.stop();
    await agent.stop();
  }
}

/** One tool call: `⏺ name args`, its state as a mark, and under it the start of what it returned. */
class ToolLine implements Component {
  #state: 'running' | 'waiting' | 'done' | 'failed' = 'running';
  #result: string | undefined;
  #lines: string[] | undefined;
  #width = 0;
  readonly #name: string;
  readonly #args: string;
  readonly #indent: string;

  constructor(name: string, args: Readonly<Record<string, unknown>> | undefined, indent = '') {
    this.#name = name;
    this.#indent = indent;
    this.#args = args ? formatArgs(args) : '';
  }

  set(state: 'waiting' | 'done' | 'failed', result?: string): void {
    this.#state = state;
    if (result !== undefined) this.#result = result;
    this.invalidate();
  }

  render(width: number): string[] {
    if (this.#lines && this.#width === width) return this.#lines;
    const mark = { running: magenta('⏺'), waiting: yellow('◌'), done: green('✓'), failed: red('✗') }[this.#state];
    const head = `${this.#indent} ${mark} ${this.#name}${this.#args ? ` ${dim(this.#args)}` : ''}${this.#state === 'waiting' ? ` ${yellow('waiting')}` : ''}`;
    const lines = [truncateToWidth(head, width)];
    if (this.#result) {
      const body = this.#state === 'failed' ? red(this.#result) : dim(this.#result);
      lines.push(truncateToWidth(`${this.#indent}   ${dim('└')} ${body}`, width));
    }
    this.#width = width;
    this.#lines = lines;
    return lines;
  }

  invalidate(): void {
    this.#lines = undefined;
  }
}

/** Arguments on one line: `id=light.kitchen on=true`, strings bare unless they hold spaces. */
function formatArgs(args: Readonly<Record<string, unknown>>): string {
  return Object.entries(args)
    .map(([key, value]) => {
      const text = typeof value === 'string' && value && !/\s/.test(value) ? value : JSON.stringify(value);
      return `${key}=${text}`;
    })
    .join(' ')
    .replace(/\s*\n\s*/g, ' ');
}

/** Argument completions: the values (with an optional description) that start with `prefix`. */
function complete(values: readonly (string | readonly [string, string])[], prefix: string): AutocompleteItem[] {
  return values
    .map((v) => (typeof v === 'string' ? { value: v, label: v } : { value: v[0], label: v[0], description: v[1] }))
    .filter((item) => item.value.startsWith(prefix));
}
