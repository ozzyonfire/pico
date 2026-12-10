import { describe, expect, it } from 'vitest';
import { type AgentEvent, defineAgent, defineTool, startAgent } from './index.ts';
import { obj, str } from './schema.ts';
import { answer, scriptedModels, toolCalls } from './testing.ts';

async function until<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('stop', () => {
  it('stops a tool call that is running, and the conversation answers again afterwards', async () => {
    let finished = false;
    const slow = defineTool({
      name: 'slow',
      description: 'Takes a while',
      parameters: obj({}),
      replay: 'safe',
      execute: async (_args, _api, context) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000);
          context.abortSignal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          });
        });
        finished = true;
        return { output: [{ type: 'text', text: 'done' }] };
      },
    });
    const scripted = scriptedModels([toolCalls(['slow', {}]), answer('never'), answer('Still here.')]);
    const running = await startAgent(defineAgent({ name: 'st', model: scripted.model, tools: [slow] }), { storage: 'memory', models: scripted.models });
    const events: AgentEvent[] = [];
    const asked = running.ask('go', { onEvent: (e) => events.push(e) });
    await until(() => events.find((e) => e.type === 'tool_start'));

    const started = Date.now();
    await running.stop();
    expect(await asked).toMatchObject({ status: 'unanswered', reason: 'aborted' });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(finished).toBe(false);

    scripted.script([answer('Still here.')]);
    expect(await running.ask('hello?')).toMatchObject({ status: 'done' });
    await running.close();
  });

  it('withdraws an approval its stopped call was waiting for', async () => {
    let ran = false;
    const risky = defineTool({
      name: 'risky',
      description: 'Needs approval',
      parameters: obj({ what: str() }),
      replay: 'unsafe',
      approval: true,
      execute: async () => {
        ran = true;
        return { output: [{ type: 'text', text: 'ran' }] };
      },
    });
    const scripted = scriptedModels([toolCalls(['risky', { what: 'x' }]), answer('never')]);
    const running = await startAgent(defineAgent({ name: 'ap', model: scripted.model, tools: [risky] }), { storage: 'memory', models: scripted.models });
    const asked = running.ask('go');
    const [approval] = await until(async () => {
      const pending = await running.approvals();
      return pending.length ? pending : undefined;
    });

    await running.stop();
    expect(await asked).toMatchObject({ status: 'unanswered', reason: 'aborted' });
    expect(await running.approvals()).toEqual([]);
    expect(await running.approve(approval!.id)).toBe(false);
    expect(ran).toBe(false);
    await running.close();
  });

  it('stops an answer while the model is writing it', async () => {
    const long = 'word '.repeat(400);
    const scripted = scriptedModels([answer(long)], { tokensPerSecond: 50 });
    const running = await startAgent(defineAgent({ name: 'wr', model: scripted.model }), { storage: 'memory', models: scripted.models });
    const events: AgentEvent[] = [];
    const asked = running.ask('write a lot', { onEvent: (e) => events.push(e) });
    await until(() => events.find((e) => e.type === 'text'));
    await running.stop();
    expect(await asked).toMatchObject({ status: 'unanswered', reason: 'aborted' });
    await running.close();
  });

  it('does nothing when the conversation is idle', async () => {
    const scripted = scriptedModels([answer('Hi.')]);
    const running = await startAgent(defineAgent({ name: 'idle', model: scripted.model }), { storage: 'memory', models: scripted.models });
    await running.stop();
    expect(await running.ask('hi')).toEqual({ status: 'done', text: 'Hi.' });
    await running.close();
  });
});
