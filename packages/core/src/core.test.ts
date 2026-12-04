import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defineAgent, defineState, defineTool, parseModel, startAgent } from './index.ts';
import { obj, str } from './schema.ts';
import { answer, scriptedModels, toolCalls } from './testing.ts';

const echo = defineTool({
  name: 'echo',
  description: 'Echo text back',
  parameters: obj({ text: str() }),
  replay: 'safe',
  execute: async ({ text }) => ({ output: [{ type: 'text', text }] }),
});

describe('declarations', () => {
  it('parses provider/model, keeping slashes in the model id', () => {
    expect(parseModel('openrouter/anthropic/claude-sonnet-5-5')).toEqual({ provider: 'openrouter', modelId: 'anthropic/claude-sonnet-5-5' });
    expect(() => parseModel('claude')).toThrow(/provider\/modelId/);
  });

  it('rejects invalid agents', () => {
    expect(() => defineAgent({ name: '', model: 'a/b' })).toThrow(/name/);
    expect(() => defineAgent({ name: 'Bad Name', model: 'a/b' })).toThrow(/name/);
    expect(() => defineAgent({ name: 'x', model: 'a/b', tools: [echo, echo] })).toThrow(/two tools named "echo"/);
    expect(() => defineAgent({ name: 'x', model: 'a/b', prompt: { instructions: 'no' } })).toThrow(/reserved/);
    expect(() => defineAgent({ name: 'x', model: 'a/b', maxTurns: 0 })).toThrow(/maxTurns/);
  });

  it('requires tools to choose a replay policy', () => {
    const untyped = { name: 'oops', description: '', parameters: obj({}), execute: async () => ({}) };
    expect(() => defineTool(untyped as never)).toThrow(/replay/);
    expect(() => defineAgent({ name: 'x', model: 'a/b', tools: [untyped as never] })).toThrow(/replay/);
    expect(() => defineTool({ ...echo, name: 'has space' })).toThrow(/Tool name/);
  });

  it('rejects reserved state names', () => {
    expect(() => defineState({ name: 'pi.live', version: 1, initial: () => ({}) })).toThrow(/reserved/);
  });
});

describe('startAgent', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-core-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('asks, runs tools and returns the answer', async () => {
    const scripted = scriptedModels([toolCalls(['echo', { text: 'pong' }]), answer('pong')]);
    const agent = defineAgent({ name: 'echoer', model: scripted.model, tools: [echo] });
    const running = await startAgent(agent, { storage: 'memory', models: scripted.models });

    expect(await running.ask('ping')).toEqual({ status: 'done', text: 'pong' });
    await running.close();
  });

  it('blocks a call when its guard refuses', async () => {
    const Settings = defineState<{ allowed: boolean }>({ name: 'test.settings', version: 1, initial: () => ({ allowed: false }) });
    const guarded = defineTool({
      ...echo,
      name: 'guarded',
      guard: async (_call, api, context) =>
        (await api.snapshot(Settings, api.conversationId, context))?.allowed ? undefined : { block: 'not allowed' },
    });
    let seen = '';
    const scripted = scriptedModels([
      toolCalls(['guarded', { text: 'x' }]),
      (ctx) => {
        const last = ctx.messages.at(-1);
        seen = last?.role === 'toolResult' ? JSON.stringify(last.content) : '';
        return answer('ok');
      },
    ]);
    const running = await startAgent(defineAgent({ name: 'g', model: scripted.model, tools: [guarded] }), {
      storage: 'memory',
      models: scripted.models,
    });

    expect(await running.read(Settings)).toEqual({ allowed: false });
    await running.ask('try');
    expect(seen).toContain('not allowed');

    await running.update(Settings, (s) => {
      s.allowed = true;
    });
    expect(await running.read(Settings)).toEqual({ allowed: true });
    await running.close();
  });

  it('applies edited instructions on restart and keeps history', async () => {
    const db = join(dir, 'agent.sqlite');
    const prompts: string[] = [];
    const userTurns: number[] = [];
    const record = (text: string) => (ctx: { messages: { role: string }[] }) => {
      prompts.push(JSON.stringify(ctx.messages.filter((m) => m.role === 'system')));
      userTurns.push(ctx.messages.filter((m) => m.role === 'user').length);
      return answer(text);
    };

    const first = scriptedModels([record('one')]);
    let running = await startAgent(defineAgent({ name: 'r', model: first.model, instructions: 'Be brief.' }), {
      storage: { sqlite: db },
      models: first.models,
    });
    await running.ask('hi');
    await running.close();

    const second = scriptedModels([record('two')]);
    running = await startAgent(defineAgent({ name: 'r', model: second.model, instructions: 'Be very brief.' }), {
      storage: { sqlite: db },
      models: second.models,
    });
    expect(await running.ask('again')).toEqual({ status: 'done', text: 'two' });
    await running.close();

    expect(prompts[0]).toContain('Be brief.');
    expect(prompts[1]).toContain('Be very brief.');
    expect(userTurns).toEqual([1, 2]); // the second process saw the first conversation
  });

  it('passes services to tools and guards', async () => {
    const seen: unknown[] = [];
    const probe = defineTool({
      name: 'probe',
      description: 'Record the services',
      parameters: obj({}),
      replay: 'safe',
      guard: (_call, api) => {
        seen.push(['guard', api.services]);
        return undefined;
      },
      execute: async (_args, api) => {
        seen.push(['execute', api.services]);
        return { output: [{ type: 'text', text: typeof api.commit }] };
      },
    });
    const services = { marker: 42 } as never;
    const scripted = scriptedModels([toolCalls(['probe', {}]), answer('ok')]);
    const running = await startAgent(defineAgent({ name: 's', model: scripted.model, tools: [probe] }), {
      storage: 'memory',
      models: scripted.models,
      services,
    });
    await running.ask('go');
    expect(seen).toEqual([
      ['guard', services],
      ['execute', services],
    ]);
    await running.close();
  });

  it('makes asks idempotent with a requestId', async () => {
    const scripted = scriptedModels([answer('once')]);
    const running = await startAgent(defineAgent({ name: 'i', model: scripted.model }), { storage: 'memory', models: scripted.models });
    const [a, b] = await Promise.all([running.ask('hi', { requestId: 'r1' }), running.ask('hi', { requestId: 'r1' })]);
    expect(a).toEqual({ status: 'done', text: 'once' });
    expect(b).toEqual(a);
    expect(scripted.remaining()).toBe(0);
    await running.close();
  });
});
