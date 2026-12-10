import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripTerminalSequences, type Terminal, TuiMainScreen } from '@earendil-works/pi-tui';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defineAgent, defineTool, type RunningAgent, startAgent } from '../index.ts';
import { obj, str } from '../schema.ts';
import { answer, scriptedModels, toolCalls } from '../testing.ts';
import { type ChatAgent, runChat } from './tui.ts';

const ENTER = '\r';
const DOWN = '\x1b[B';
const CTRL_C = '\x03';
const ESC = '\x1b';

/** A terminal that keeps what the TUI writes nowhere and lets the test type. */
class FakeTerminal implements Terminal {
  #onInput: (data: string) => void = () => {};
  start(onInput: (data: string) => void): void {
    this.#onInput = onInput;
  }
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(): void {}
  get columns() {
    return 80;
  }
  get rows() {
    return 40;
  }
  get kittyProtocolActive() {
    return false;
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
  /** Types `text` a key at a time, as a person would. */
  type(text: string): void {
    for (const ch of text) this.#onInput(ch);
  }
  key(data: string): void {
    this.#onInput(data);
  }
}

/** The chat's agent, run in this process instead of a child process. */
function inProcess(running: RunningAgent): ChatAgent {
  return {
    info: { name: running.definition.name, model: running.model },
    onDelivery: () => {},
    start: async () => {},
    stop: async () => {},
    restart: async () => {},
    interrupt: async (key) => (await running.conversation(key)).stop(),
    ask: async (key, message, onEvent, requestId) =>
      (await running.conversation(key)).ask(message, { onEvent, ...(requestId ? { requestId } : {}) }),
    history: async (key, limit) => (await running.conversation(key)).history({ limit }),
    conversations: () => running.conversations(),
    approvals: () => running.approvals(),
    decide: (id, approved, note) => (approved ? running.approve(id, note) : running.deny(id, note)),
    schedules: () => running.schedules(),
    cancelSchedule: (id) => running.cancelSchedule(id),
  };
}

async function until(check: () => boolean, what: string, screen: () => string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; the screen:\n${screen()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('pico dev terminal UI', () => {
  let dir: string;
  let running: RunningAgent | undefined;
  let sent: string[];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-tui-'));
    sent = [];
  });
  afterEach(async () => {
    await running?.close().catch(() => {});
    running = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  const sendEmail = defineTool({
    name: 'send_email',
    description: 'Send an email',
    parameters: obj({ to: str() }),
    replay: 'unsafe',
    approval: { message: ({ to }) => `Email ${to}?` },
    async execute({ to }) {
      sent.push(to);
      return { output: [{ type: 'text', text: `sent to ${to}` }] };
    },
  });

  /** Starts the agent and the chat; `seed` runs against the agent first (to leave history, say). */
  async function open(responses: Parameters<typeof scriptedModels>[0], seed?: (agent: RunningAgent) => Promise<void>) {
    const scripted = scriptedModels(responses);
    running = await startAgent(defineAgent({ name: 'mailer', model: scripted.model, tools: [sendEmail] }), {
      storage: 'memory',
      models: scripted.models,
    });
    await seed?.(running);
    const terminal = new FakeTerminal();
    const tui = new TuiMainScreen(terminal);
    const agent = inProcess(running);
    const done = runChat({ tui, dir, agent: () => agent });
    const screen = () => stripTerminalSequences(tui.render(80).join('\n'));
    const waitFor = (text: string) => until(() => screen().includes(text), JSON.stringify(text), screen);
    await waitFor('ctrl+c quits');
    return { terminal, screen, waitFor, done };
  }

  it('streams the answer, shows tool calls, and runs a call once approved from the list', async () => {
    const chat = await open([toolCalls(['send_email', { to: 'ann@example.com' }]), answer('**Sent** it.')]);
    chat.terminal.type('email ann');
    chat.terminal.key(ENTER);

    await chat.waitFor('Approval needed Email ann@example.com?');
    expect(chat.screen()).toContain('› email ann');
    expect(chat.screen()).toContain('◌ send_email to=ann@example.com waiting');
    expect(sent).toEqual([]);

    chat.terminal.key(ENTER); // the list starts on Approve
    await chat.waitFor('Sent it.'); // markdown: the bold markers are gone
    expect(chat.screen()).toContain('✓ approved: Email ann@example.com?');
    expect(chat.screen()).toContain('✓ send_email to=ann@example.com');
    expect(chat.screen()).toContain('└ sent to ann@example.com');
    expect(chat.screen()).not.toContain('Approval needed');
    expect(sent).toEqual(['ann@example.com']);

    chat.terminal.key(CTRL_C);
    await chat.done;
  });

  it('denies from the list and the agent is told', async () => {
    const chat = await open([toolCalls(['send_email', { to: 'bob@example.com' }]), answer('Not sent.')]);
    chat.terminal.type('email bob');
    chat.terminal.key(ENTER);
    await chat.waitFor('Approval needed');
    chat.terminal.key(DOWN);
    chat.terminal.key(ENTER);
    await chat.waitFor('Not sent.');
    expect(chat.screen()).toContain('✗ denied: Email bob@example.com?');
    expect(sent).toEqual([]);
    chat.terminal.key(CTRL_C);
    await chat.done;
  });

  it('stops the answer on esc, withdrawing the approval it waited for', async () => {
    const chat = await open([toolCalls(['send_email', { to: 'cy@example.com' }]), answer('Back.')]);
    chat.terminal.type('email cy');
    chat.terminal.key(ENTER);
    await chat.waitFor('Approval needed');
    expect(chat.screen()).toContain('(esc to stop)');

    chat.terminal.key(ESC);
    await chat.waitFor('⏹ stopped');
    expect(chat.screen()).toContain('✗ send_email to=cy@example.com');
    expect(chat.screen()).toContain('└ Tool send_email was aborted');
    expect(chat.screen()).not.toContain('Approval needed');
    expect(chat.screen()).not.toContain('esc to stop');
    expect(await running!.approvals()).toEqual([]);
    expect(sent).toEqual([]);

    chat.terminal.type('/stop'); // nothing runs now
    chat.terminal.key(ENTER);
    await chat.waitFor('nothing to stop');

    chat.terminal.type('still there?');
    chat.terminal.key(ENTER);
    await chat.waitFor('Back.');
    chat.terminal.key(CTRL_C);
    await chat.done;
  });

  it('shows earlier messages when it opens a conversation', async () => {
    const chat = await open([answer('Hello from before.'), answer('Keyed hello.')], async (agent) => {
      await agent.ask('hi earlier');
      await (await agent.conversation('alice')).ask('hi alice');
    });
    await chat.waitFor('Hello from before.');
    expect(chat.screen()).toContain('── earlier ──');
    expect(chat.screen()).toContain('› hi earlier');
    expect(chat.screen()).not.toContain('hi alice');

    chat.terminal.type('/as alice');
    chat.terminal.key(ENTER);
    await chat.waitFor('Keyed hello.');
    expect(chat.screen()).toContain('› hi alice');
    expect(chat.screen()).toContain('conversation "alice" · /help');
    chat.terminal.key(CTRL_C);
    await chat.done;
  });

  it('answers slash commands and quits on ctrl+c with an empty editor', async () => {
    const chat = await open([]);
    chat.terminal.type('/help');
    chat.terminal.key(ENTER);
    await chat.waitFor('/approve <id>');
    chat.terminal.type('/nope');
    chat.terminal.key(ENTER);
    await chat.waitFor('Unknown command /nope');

    chat.terminal.type('half typed');
    chat.terminal.key(CTRL_C); // clears the editor first
    await new Promise((resolve) => setTimeout(resolve, 50));
    let quit = false;
    void chat.done.then(() => (quit = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(quit).toBe(false);
    chat.terminal.key(CTRL_C);
    await chat.done;
  });
});
