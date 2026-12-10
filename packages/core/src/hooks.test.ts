import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentLoadError, type AgentHooks, defineAgent, defineHooks, defineState, defineTool, loadAgent, type RunningAgent, type Services, startAgent } from './index.ts';
import { obj, str } from './schema.ts';
import { answer, scriptedModels, toolCalls } from './testing.ts';

// Services are typed per project; here they are just a log.
const logOf = (services: Services) => (services as unknown as { log: string[] }).log;

const Profile = defineState<{ greeting: string }>({ name: 'test.profile', version: 1, initial: () => ({ greeting: '' }) });

const echo = defineTool({
  name: 'echo',
  description: 'Echo text',
  parameters: obj({ text: str() }),
  replay: 'safe',
  execute: async ({ text }) => ({ output: [{ type: 'text', text }] }),
});
const blocked = defineTool({
  name: 'blocked',
  description: 'Always refused',
  parameters: obj({}),
  replay: 'safe',
  guard: () => ({ block: 'not allowed' }),
  execute: async () => ({ output: [{ type: 'text', text: 'ran' }] }),
});
const approved = defineTool({
  name: 'approved',
  description: 'Needs a person',
  parameters: obj({}),
  replay: 'unsafe',
  approval: true,
  execute: async () => ({ output: [{ type: 'text', text: 'done it' }] }),
});

const userText = (ctx: { messages: { role: string; content: unknown }[] }) =>
  JSON.stringify(ctx.messages.filter((m) => m.role === 'user').at(-1)?.content);

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Hooks that write what they see to `services.log`. */
function logging(extra: AgentHooks = {}): AgentHooks {
  return {
    start: ({ services }) => void logOf(services).push('start'),
    conversationCreated: async ({ conversation }, api) => {
      logOf(api.services).push(`created ${conversation ?? 'main'}`);
      (await api.draft(Profile)).greeting = `hello ${conversation ?? 'main'}`;
    },
    afterRun: ({ conversation, answer, reason }, api) => void logOf(api.services).push(`afterRun ${conversation ?? 'main'} ${reason}: ${answer}`),
    beforeTool: ({ call }, api) => void logOf(api.services).push(`beforeTool ${call.name}`),
    afterTool: ({ call, result }, api) =>
      void logOf(api.services).push(`afterTool ${call.name}${result.isError ? ' (error)' : ''}: ${JSON.stringify(result.output)}`),
    ...extra,
  };
}

describe('lifecycle hooks', () => {
  let dir: string;
  let running: RunningAgent | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-hooks-'));
  });
  afterEach(async () => {
    await running?.close().catch(() => {});
    running = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it('runs around runs and tool calls, with services and the conversation key', async () => {
    const log: string[] = [];
    const scripted = scriptedModels([toolCalls(['echo', { text: 'hi' }]), answer('Said hi.'), answer('Hello, kitchen.')]);
    const agent = defineAgent({ name: 'hooked', model: scripted.model, tools: [echo], on: logging() });
    running = await startAgent(agent, { storage: 'memory', models: scripted.models, services: { log } as never });

    expect(await running.ask('say hi')).toEqual({ status: 'done', text: 'Said hi.' });
    const kitchen = await running.conversation('kitchen');
    await kitchen.ask('hello');
    await until(async () => (log.some((l) => l.startsWith('afterRun kitchen')) ? true : undefined));

    expect(log).toEqual([
      'created main',
      'start',
      'beforeTool echo',
      'afterTool echo: [{"type":"text","text":"hi"}]',
      'afterRun main answer: Said hi.',
      'created kitchen',
      'afterRun kitchen answer: Hello, kitchen.',
    ]);
    expect(await running.read(Profile)).toEqual({ greeting: 'hello main' });
    expect(await kitchen.read(Profile)).toEqual({ greeting: 'hello kitchen' });
  });

  it('sees guarded calls only after the guard: beforeTool skips them, afterTool gets the block', async () => {
    const log: string[] = [];
    const scripted = scriptedModels([toolCalls(['blocked', {}]), answer('Refused.')]);
    const on = logging({
      afterTool: ({ call, result }, api) => void logOf(api.services).push(`afterTool ${call.name}: ${result.diagnostics?.map((d) => d.code).join()}`),
    });
    const agent = defineAgent({ name: 'guarded', model: scripted.model, tools: [blocked], on });
    running = await startAgent(agent, { storage: 'memory', models: scripted.models, services: { log } as never });

    await running.ask('try it');
    expect(log.filter((l) => l.includes('Tool'))).toEqual(['afterTool blocked: blocked']);
  });

  it('adds context before each model request, without storing it', async () => {
    const seen: string[] = [];
    let round = 0;
    const scripted = scriptedModels([
      (ctx) => {
        seen.push(userText(ctx));
        return toolCalls(['echo', { text: 'x' }]);
      },
      (ctx) => {
        seen.push(userText(ctx));
        return answer('Done.');
      },
    ]);
    const agent = defineAgent({
      name: 'context',
      model: scripted.model,
      tools: [echo],
      on: { beforeRequest: ({ conversation, input }) => `[round ${++round}, ${conversation ?? 'main'}, input "${input}"]` },
    });
    running = await startAgent(agent, { storage: 'memory', models: scripted.models });

    await running.ask('what time is it?');
    expect(seen).toEqual([
      JSON.stringify([
        { type: 'text', text: '[round 1, main, input "what time is it?"]' },
        { type: 'text', text: 'what time is it?' },
      ]),
      JSON.stringify([
        { type: 'text', text: '[round 2, main, input "what time is it?"]' },
        { type: 'text', text: 'what time is it?' },
      ]),
    ]);
    expect(await running.history()).toEqual([
      { role: 'user', text: 'what time is it?' },
      { role: 'assistant', text: 'Done.' },
    ]);
  });

  it('skips afterRun for a run that ended unanswered', async () => {
    const log: string[] = [];
    const scripted = scriptedModels([toolCalls(['echo', { text: 'a' }])]);
    const agent = defineAgent({ name: 'limited', model: scripted.model, tools: [echo], maxTurns: 1, on: logging() });
    running = await startAgent(agent, { storage: 'memory', models: scripted.models, services: { log } as never });

    expect(await running.ask('loop')).toMatchObject({ status: 'unanswered', reason: 'turn_limit' });
    expect(log.some((l) => l.startsWith('afterRun'))).toBe(false);
  });

  it('reports a throwing afterTool and keeps the result; a throwing beforeTool blocks the call', async () => {
    const reports: string[] = [];
    const scripted = scriptedModels([toolCalls(['echo', { text: 'kept' }]), (ctx) => answer(JSON.stringify(ctx.messages.at(-1)))]);
    const agent = defineAgent({
      name: 'throws',
      model: scripted.model,
      tools: [echo],
      on: {
        afterTool: () => {
          throw new Error('audit down');
        },
      },
    });
    running = await startAgent(agent, { storage: 'memory', models: scripted.models, onReport: (r) => reports.push(String(r.error)) });
    const result = await running.ask('echo');
    expect(result).toMatchObject({ status: 'done', text: expect.stringContaining('kept') });
    expect(reports.join()).toContain('audit down');
    await running.close();

    const second = scriptedModels([toolCalls(['echo', { text: 'never' }]), (ctx) => answer(JSON.stringify(ctx.messages.at(-1)))]);
    const strict = defineAgent({
      name: 'strict',
      model: second.model,
      tools: [echo],
      on: {
        beforeTool: () => {
          throw new Error('cannot record');
        },
      },
    });
    running = await startAgent(strict, { storage: 'memory', models: second.models, onReport: () => {} });
    const blockedResult = await running.ask('echo');
    expect(blockedResult).toMatchObject({ status: 'done' });
    expect(blockedResult.status === 'done' && blockedResult.text).not.toContain('never"');
  });

  it('fails startAgent when start throws', async () => {
    const scripted = scriptedModels();
    const agent = defineAgent({
      name: 'bad-start',
      model: scripted.model,
      on: {
        start: () => {
          throw new Error('no config');
        },
      },
    });
    await expect(startAgent(agent, { storage: 'memory', models: scripted.models })).rejects.toThrow('no config');
  });

  it('across a restart: start runs again, conversationCreated does not, and the resumed call reaches the new hooks', async () => {
    const db = join(dir, 'agent.sqlite');
    const firstLog: string[] = [];
    const first = scriptedModels([toolCalls(['approved', {}])]);
    const agent = (model: string) => defineAgent({ name: 'restart', model, tools: [approved], on: logging() });
    running = await startAgent(agent(first.model), { storage: { sqlite: db }, models: first.models, services: { log: firstLog } as never });
    const pending = running.ask('do it', { requestId: 'r1' }).catch(() => undefined);
    await until(async () => ((await running!.approvals()).length ? true : undefined));
    await running.close(); // the process goes away while the call waits for a person
    await pending;
    expect(firstLog).toEqual(['created main', 'start', 'beforeTool approved']);

    const secondLog: string[] = [];
    const second = scriptedModels([answer('Done it.')]);
    running = await startAgent(agent(second.model), { storage: { sqlite: db }, models: second.models, services: { log: secondLog } as never });
    const [approval] = await running.approvals();
    expect(await running.approve(approval!.id)).toBe(true);
    expect(await running.ask('do it', { requestId: 'r1' })).toEqual({ status: 'done', text: 'Done it.' });
    await until(async () => (secondLog.some((l) => l.startsWith('afterRun')) ? true : undefined));

    // The call passed its hooks before it parked, so beforeTool does not run again; its result is new.
    expect(secondLog).toEqual(['start', 'afterTool approved: [{"type":"text","text":"done it"}]', 'afterRun main answer: Done it.']);
  });
});

describe('hooks.ts', () => {
  const fixture = (name: string) => new URL(`../test/fixtures/hooks/${name}/`, import.meta.url);

  it('loads defineHooks from hooks.ts', async () => {
    const agent = await loadAgent(fixture('file'));
    expect(Object.keys(agent.on)).toEqual(['afterRun']);
  });

  it('reports hooks in both agent.ts and hooks.ts, and a plain object', async () => {
    const both = await loadAgent(fixture('both')).catch((e: unknown) => e);
    expect((both as AgentLoadError).issues).toEqual([{ path: 'hooks.ts', message: 'agent.ts also sets on; keep hooks in one place' }]);
    const plain = await loadAgent(fixture('plain')).catch((e: unknown) => e);
    expect(plain).toBeInstanceOf(AgentLoadError);
    expect((plain as AgentLoadError).issues).toEqual([{ path: 'hooks.ts', message: 'default export must be defineHooks({ ... })' }]);
  });

  it('rejects unknown hook names', () => {
    expect(() => defineHooks({ afterAnswer: () => {} } as AgentHooks)).toThrow(/Unknown hook "afterAnswer"/);
    expect(() => defineAgent({ name: 'typo', model: 'faux/model', on: { onStart: () => {} } as AgentHooks })).toThrow(/Unknown hook/);
  });
});
