// Pi's waiting primitives, used through Pico across restarts: a tool that parks until a person approves (a signal),
// and a reminder task that sleeps and then speaks into its conversation (a schedule).

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineSignal, defineTask, LiveDoc, type TaskId } from '@earendil-works/pi-durable';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defineAgent, defineTool, type RunningAgent, startAgent } from './index.ts';
import { bool, num, obj, str } from './schema.ts';
import { answer, scriptedModels, toolCalls } from './testing.ts';

const HOUR = 60 * 60 * 1000;
const context = BACKGROUND_CONTEXT;

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const lastUserText = (ctx: { messages: { role: string; content: unknown }[] }) => JSON.stringify(ctx.messages.filter((m) => m.role === 'user').at(-1)?.content);
const lastToolResult = (ctx: { messages: { role: string; content: unknown }[] }) => JSON.stringify(ctx.messages.at(-1)?.content);

describe('waiting across restarts', () => {
  let dir: string;
  let running: RunningAgent | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-durable-'));
  });
  afterEach(async () => {
    await running?.close().catch(() => {});
    running = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it('parks a tool until a person approves, even across a restart', async () => {
    const Approval = defineSignal({ name: 'test.approval', version: 1, schema: obj({ approved: bool() }) });
    const calls: TaskId[] = [];
    let freshRuns = 0;
    const deleteFile = defineTool({
      name: 'delete_file',
      description: 'Delete a file, once a person approves',
      parameters: obj({ path: str() }),
      replay: 'unsafe',
      async execute({ path }, api, ctx) {
        calls.push(api.taskId);
        const approval = await api.readSignal(Approval, 'approval', ctx);
        if (approval?.kind === 'value') {
          return { output: [{ type: 'text', text: approval.value.approved ? `deleted ${path}` : 'the person said no' }] };
        }
        if (approval) return { output: [{ type: 'text', text: 'nobody answered in time' }], isError: true };
        freshRuns += 1;
        // Wait, holding no process, until the approval arrives or an hour passes.
        return { kind: 'sleep', signals: [Approval.key('approval')], until: api.now() + HOUR };
      },
    });
    const agent = (model: string) => defineAgent({ name: 'approve', model, tools: [deleteFile] });
    const db = join(dir, 'agent.sqlite');

    const first = scriptedModels([toolCalls(['delete_file', { path: '/tmp/x' }])]);
    running = await startAgent(agent(first.model), { storage: { sqlite: db }, models: first.models });
    const pending = running.ask('delete /tmp/x', { requestId: 'r1' }).catch(() => undefined);
    const main = (await running.conversation()).pi.id;
    await until(async () => ((await running!.harness.snapshot(LiveDoc, main, context))?.tools?.[0]?.status === 'sleeping' ? true : undefined));
    await running.close(); // the process goes away while the call waits
    await pending;

    let toolResult = '';
    const second = scriptedModels([
      (ctx) => {
        toolResult = lastToolResult(ctx);
        return answer('Deleted.');
      },
    ]);
    running = await startAgent(agent(second.model), { storage: { sqlite: db }, models: second.models });
    expect(await running.harness.signal(calls[0]!, Approval, 'approval', { approved: true }, context)).toBe('delivered');
    // Asking again with the same request id waits on the original run, which the approval woke.
    expect(await running.ask('delete /tmp/x', { requestId: 'r1' })).toEqual({ status: 'done', text: 'Deleted.' });
    expect(toolResult).toContain('deleted /tmp/x');
    expect(freshRuns).toBe(1); // the restart ran no tool code; only the approval woke it
    expect(await running.harness.signal(calls[0]!, Approval, 'approval', { approved: false }, context)).not.toBe('delivered');
  });

  it('runs a reminder after a restart and lets the agent speak first', async () => {
    const Reminder = defineTask<{ text: string; at: number }, { phase: 'wait' } | { phase: 'deliver' }, null>({
      name: 'test.reminder',
      version: 1,
      initial: () => ({ phase: 'wait' }),
      phases: {
        wait: (task, runtime, ctx) => runtime.sleepUntil(task.input.at, { phase: 'deliver' }, ctx),
        deliver: async (task, runtime, ctx) => {
          const handle = (await runtime.conversation(runtime.conversationId, ctx))!;
          await runtime.commit(async (tx) => {
            await handle.admit(tx, { type: 'input', content: `Reminder: ${task.input.text}`, requestId: `reminder-${task.id}` });
            return { status: 'terminal', outcome: { status: 'completed', result: null } };
          }, ctx);
        },
      },
      abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
    });
    const remindMe = defineTool({
      name: 'remind_me',
      description: 'Remind the user of something later',
      parameters: obj({ text: str(), inMs: num() }),
      replay: 'unsafe',
      async execute({ text, inMs }, api, ctx) {
        await api.commit(async (tx) => {
          await tx.createTask(Reminder, { text, at: api.now() + inMs }, { ownership: { kind: 'conversation' }, background: true });
        }, ctx);
        return { output: [{ type: 'text', text: 'Reminder set.' }] };
      },
    });
    const agent = (model: string) => defineAgent({ name: 'remind', model, tools: [remindMe], tasks: [Reminder] });
    const db = join(dir, 'agent.sqlite');

    const first = scriptedModels([toolCalls(['remind_me', { text: 'stretch', inMs: 300 }]), answer('I will remind you.')]);
    running = await startAgent(agent(first.model), { storage: { sqlite: db }, models: first.models });
    expect(await running.ask('remind me to stretch')).toEqual({ status: 'done', text: 'I will remind you.' });
    await running.close(); // down when the reminder comes due
    running = undefined;
    await new Promise((resolve) => setTimeout(resolve, 500));

    let prompt = '';
    const second = scriptedModels([
      (ctx) => {
        prompt = lastUserText(ctx);
        return answer('Time to stretch!');
      },
    ]);
    running = await startAgent(agent(second.model), { storage: { sqlite: db }, models: second.models });
    const history = await until(async () => {
      const messages = await running!.history();
      return messages.at(-1)?.text === 'Time to stretch!' ? messages : undefined;
    });
    expect(prompt).toContain('Reminder: stretch');
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });
});
