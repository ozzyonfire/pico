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
    expect(() => defineState({ name: 'pico.conversation-keys', version: 1, initial: () => ({}) })).toThrow(/reserved/);
    expect(() => defineState({ name: 'x', version: 1, initial: () => ({}), scope: 'global' as never })).toThrow(/scope/);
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

describe('conversations', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-conversations-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const Notes = defineState<{ owner: string }>({ name: 'test.notes', version: 1, initial: () => ({ owner: '' }) });

  /** A response that records how many user turns the model saw, then answers. */
  const counting = (turns: number[], text: string) => (ctx: { messages: { role: string }[] }) => {
    turns.push(ctx.messages.filter((m) => m.role === 'user').length);
    return answer(text);
  };

  it('keeps a separate transcript and state per key, across restarts', async () => {
    const db = join(dir, 'agent.sqlite');
    const turns: number[] = [];
    const first = scriptedModels([counting(turns, 'a1'), counting(turns, 'b1'), counting(turns, 'main1')]);
    let running = await startAgent(defineAgent({ name: 'c', model: first.model }), { storage: { sqlite: db }, models: first.models });

    const alice = await running.conversation('alice');
    const bob = await running.conversation('bob');
    expect(await alice.ask('hi')).toEqual({ status: 'done', text: 'a1' });
    expect(await bob.ask('hi')).toEqual({ status: 'done', text: 'b1' });
    expect(await running.ask('hi')).toEqual({ status: 'done', text: 'main1' });
    await alice.update(Notes, (n) => {
      n.owner = 'alice';
    });
    expect(await bob.read(Notes)).toEqual({ owner: '' });
    expect(await running.conversations()).toEqual(['alice', 'bob']);
    await running.close();

    const second = scriptedModels([counting(turns, 'a2')]);
    running = await startAgent(defineAgent({ name: 'c', model: second.model }), { storage: { sqlite: db }, models: second.models });
    const again = await running.conversation('alice');
    expect(again.pi.id).toBe(alice.pi.id);
    expect(await again.ask('back')).toEqual({ status: 'done', text: 'a2' });
    expect(await again.read(Notes)).toEqual({ owner: 'alice' });
    expect(await running.conversations()).toEqual(['alice', 'bob']);
    await running.close();

    expect(turns).toEqual([1, 1, 1, 2]); // each conversation saw only its own turns
  });

  it('gives tools the conversation they run in', async () => {
    const owners: number[] = [];
    const whoami = defineTool({
      name: 'whoami',
      description: 'Report the conversation',
      parameters: obj({}),
      replay: 'safe',
      execute: async (_args, api) => {
        owners.push(api.conversationId);
        return { output: [{ type: 'text', text: 'ok' }] };
      },
    });
    const scripted = scriptedModels([toolCalls(['whoami', {}]), answer('done'), toolCalls(['whoami', {}]), answer('done')]);
    const running = await startAgent(defineAgent({ name: 't', model: scripted.model, tools: [whoami] }), {
      storage: 'memory',
      models: scripted.models,
    });
    const x = await running.conversation('x');
    await x.ask('go');
    await running.ask('go');
    expect(owners).toEqual([x.pi.id, (await running.conversation()).pi.id]);
    expect(owners[0]).not.toBe(owners[1]);
    await running.close();
  });

  it('opens one conversation per key, even when opened concurrently', async () => {
    const scripted = scriptedModels([]);
    const running = await startAgent(defineAgent({ name: 'k', model: scripted.model }), { storage: 'memory', models: scripted.models });
    const [a, b] = await Promise.all([running.conversation('same'), running.conversation('same')]);
    expect(a).toBe(b);
    expect(await running.conversations()).toEqual(['same']);
    await expect(running.conversation('')).rejects.toThrow(/key/);
    await expect(running.conversation('x'.repeat(257))).rejects.toThrow(/key/);
    await running.close();
  });

  it('shares agent state across conversations, in tools and guards too', async () => {
    const db = join(dir, 'agent.sqlite');
    const Policy = defineState<{ allowed: boolean }>({ name: 'test.policy', version: 1, initial: () => ({ allowed: false }), scope: 'agent' });
    const Seen = defineState<{ count: number }>({ name: 'test.seen', version: 1, initial: () => ({ count: 0 }) });
    const act = defineTool({
      name: 'act',
      description: 'Act if allowed',
      parameters: obj({}),
      replay: 'safe',
      guard: async (_call, api, context) => ((await api.read(Policy, context)).allowed ? undefined : { block: 'not allowed' }),
      execute: async (_args, api, context) => {
        await api.update(Seen, (s) => {
          s.count += 1;
        }, context);
        await api.commit(async (tx) => {
          (await api.draft(tx, Policy)).allowed = false; // one use per approval
        }, context);
        return { output: [{ type: 'text', text: 'acted' }] };
      },
    });
    const results: string[] = [];
    const recordResult = (ctx: { messages: { role: string; content?: unknown }[] }) => {
      const last = ctx.messages.at(-1);
      results.push(last?.role === 'toolResult' ? JSON.stringify(last.content) : '');
      return answer('ok');
    };
    const scripted = scriptedModels([toolCalls(['act', {}]), recordResult, toolCalls(['act', {}]), recordResult]);
    let running = await startAgent(defineAgent({ name: 'p', model: scripted.model, tools: [act] }), {
      storage: { sqlite: db },
      models: scripted.models,
    });
    const alice = await running.conversation('alice');
    const bob = await running.conversation('bob');

    await alice.ask('act'); // blocked: nobody allowed it yet
    await bob.update(Policy, (p) => {
      p.allowed = true;
    });
    expect(await alice.read(Policy)).toEqual({ allowed: true }); // bob's change is alice's too
    await alice.ask('act'); // allowed, and the tool turns the policy off again
    expect(results[0]).toContain('not allowed');
    expect(results[1]).toContain('acted');
    expect(await running.read(Policy)).toEqual({ allowed: false });
    expect(await alice.read(Seen)).toEqual({ count: 1 });
    expect(await bob.read(Seen)).toEqual({ count: 0 }); // conversation state stays separate
    await running.close();

    const again = scriptedModels([]);
    running = await startAgent(defineAgent({ name: 'p', model: again.model, tools: [act] }), { storage: { sqlite: db }, models: again.models });
    await running.update(Policy, (p) => {
      p.allowed = true;
    });
    expect(await (await running.conversation('bob')).read(Policy)).toEqual({ allowed: true });
    await running.close();
  });
});
