import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AgentEvent, type ApprovalPolicy, defineAgent, defineTool, type PendingApproval, type RunningAgent, startAgent, type ToolApi } from './index.ts';
import { bool, obj, str } from './schema.ts';
import { answer, scriptedModels, toolCalls } from './testing.ts';

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

type Ctx = { messages: { role: string; content: unknown }[] };
const lastToolResult = (ctx: Ctx) => JSON.stringify(ctx.messages.at(-1)?.content);

describe('approvals', () => {
  let dir: string;
  let running: RunningAgent | undefined;
  let ran: string[];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-approval-'));
    ran = [];
  });
  afterEach(async () => {
    await running?.close().catch(() => {});
    running = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  const sendEmail = (approval: true | ApprovalPolicy<{ to: string; urgent: boolean }, ToolApi>) =>
    defineTool({
      name: 'send_email',
      description: 'Send an email',
      parameters: obj({ to: str(), urgent: bool() }),
      replay: 'unsafe',
      approval,
      async execute({ to }) {
        ran.push(to);
        return { output: [{ type: 'text', text: `sent to ${to}` }] };
      },
    });

  async function start(tool: ReturnType<typeof sendEmail>, responses: Parameters<typeof scriptedModels>[0], db?: string) {
    const scripted = scriptedModels(responses);
    running = await startAgent(defineAgent({ name: 'mailer', model: scripted.model, tools: [tool] }), {
      storage: db ? { sqlite: db } : 'memory',
      models: scripted.models,
    });
    return running;
  }

  it('waits for approval, tells the client, and runs once approved', async () => {
    let seen = '';
    const agent = await start(
      sendEmail({ message: ({ to }) => `Email ${to}?` }),
      [
        toolCalls(['send_email', { to: 'ann@example.com', urgent: false }]),
        (ctx: Ctx) => {
          seen = lastToolResult(ctx);
          return answer('Sent.');
        },
      ],
    );
    const alice = await agent.conversation('alice');
    const events: AgentEvent[] = [];
    const asked = alice.ask('email ann', { onEvent: (e) => events.push(e) });

    const requested = await until(async () => events.find((e) => e.type === 'approval_requested'));
    const approval = (requested as { approval: PendingApproval }).approval;
    expect(approval).toMatchObject({ tool: 'send_email', message: 'Email ann@example.com?', conversation: 'alice' });
    expect(approval.args).toEqual({ to: 'ann@example.com', urgent: false });
    expect(await agent.approvals()).toEqual([approval]);
    expect(ran).toEqual([]);

    expect(await agent.approve(approval.id)).toBe(true);
    expect(await asked).toEqual({ status: 'done', text: 'Sent.' });
    expect(ran).toEqual(['ann@example.com']);
    expect(seen).toContain('sent to ann@example.com');
    expect(await agent.approvals()).toEqual([]);
    expect(await agent.approve(approval.id)).toBe(false); // already answered
  });

  it('tells the model when a person denies, with their note', async () => {
    let seen = '';
    const agent = await start(sendEmail(true), [
      toolCalls(['send_email', { to: 'bob@example.com', urgent: true }]),
      (ctx: Ctx) => {
        seen = lastToolResult(ctx);
        return answer('Not sent.');
      },
    ]);
    const asked = agent.ask('email bob');
    const [approval] = await until(async () => {
      const pending = await agent.approvals();
      return pending.length ? pending : undefined;
    });
    expect(approval!.conversation).toBeUndefined(); // the main conversation
    expect(await agent.deny(approval!.id, 'not today')).toBe(true);
    expect(await asked).toEqual({ status: 'done', text: 'Not sent.' });
    expect(ran).toEqual([]);
    expect(seen).toContain('denied send_email');
    expect(seen).toContain('not today');
  });

  it('runs at once when `when` says no approval is needed', async () => {
    const agent = await start(sendEmail({ when: ({ urgent }) => !urgent }), [
      toolCalls(['send_email', { to: 'cat@example.com', urgent: true }]),
      answer('Sent.'),
    ]);
    expect(await agent.ask('urgent email to cat')).toEqual({ status: 'done', text: 'Sent.' });
    expect(ran).toEqual(['cat@example.com']);
  });

  it('gives up when nobody answers in time', async () => {
    let seen = '';
    const agent = await start(sendEmail({ timeoutMs: 200 }), [
      toolCalls(['send_email', { to: 'dan@example.com', urgent: false }]),
      (ctx: Ctx) => {
        seen = lastToolResult(ctx);
        return answer('Nobody answered.');
      },
    ]);
    expect(await agent.ask('email dan')).toEqual({ status: 'done', text: 'Nobody answered.' });
    expect(seen).toContain('Nobody approved send_email in time');
    expect(ran).toEqual([]);
    expect(await agent.approvals()).toEqual([]);
  });

  it('keeps waiting across a restart and can be approved by the next process', async () => {
    const db = join(dir, 'agent.sqlite');
    const tool = sendEmail(true);
    let agent = await start(tool, [toolCalls(['send_email', { to: 'eve@example.com', urgent: false }])], db);
    const asked = agent.ask('email eve', { requestId: 'r1' }).catch(() => undefined);
    await until(async () => ((await agent.approvals()).length ? true : undefined));
    await agent.close();
    await asked;

    agent = await start(tool, [answer('Sent after all.')], db);
    const [approval] = await agent.approvals();
    expect(approval?.tool).toBe('send_email');
    expect(await agent.approve(approval!.id)).toBe(true);
    expect(await agent.ask('email eve', { requestId: 'r1' })).toEqual({ status: 'done', text: 'Sent after all.' });
    expect(ran).toEqual(['eve@example.com']);
  });

  it('rejects a bad timeout', () => {
    expect(() => sendEmail({ timeoutMs: 0 })).toThrow(/timeoutMs/);
  });
});
