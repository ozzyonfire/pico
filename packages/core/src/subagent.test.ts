import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context as ModelContext } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentLoadError,
  type AgentEvent,
  defineAgent,
  defineSubagent,
  defineTool,
  loadAgent,
  type PendingApproval,
  type RunningAgent,
  startAgent,
} from './index.ts';
import { obj, str } from './schema.ts';
import { answer, scriptedModels, toolCalls } from './testing.ts';

const CORE = new URL('./index.ts', import.meta.url).href;

async function until<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

type Seen = { tools: string[]; system: string; users: string[]; result: string };
/** What a scripted request saw: offered tools, prompt, user messages, and the last tool result. */
function observe(seen: Seen[]) {
  return (ctx: ModelContext) => {
    const tools: string[] = [];
    const sections: Record<string, string> = {};
    for (const m of ctx.messages) {
      if (m.role !== 'system') continue;
      for (const [key, text] of Object.entries(m.sections ?? {})) if (text === null) delete sections[key]; else sections[key] = text;
      for (const t of m.toolsAdded ?? []) tools.push(t.name);
      for (const t of m.toolsRemoved ?? []) tools.splice(tools.indexOf(t.name), 1);
    }
    const text = (content: unknown) =>
      typeof content === 'string' ? content : (content as { type: string; text?: string }[]).map((c) => (c.type === 'text' ? c.text : '')).join('');
    const last = ctx.messages.filter((m) => m.role !== 'system').at(-1);
    seen.push({
      tools,
      system: Object.values(sections).join('\n'),
      users: ctx.messages.filter((m) => m.role === 'user').map((m) => text(m.content)),
      result: last?.role === 'toolResult' ? text(last.content) : '',
    });
  };
}
const see = (seen: Seen[], then: ReturnType<typeof answer>) => (ctx: ModelContext) => {
  observe(seen)(ctx);
  return then;
};

let reads: string[] = [];
let switched: string[] = [];
const readMeter = defineTool({
  name: 'read_meter',
  description: 'Read the energy meter',
  parameters: obj({ room: str() }),
  replay: 'safe',
  execute: async ({ room }) => {
    reads.push(room);
    return { output: [{ type: 'text', text: `${room}: 3 kWh` }] };
  },
});
const switchOff = defineTool({
  name: 'switch_off',
  description: 'Switch a device off',
  parameters: obj({ device: str() }),
  replay: 'unsafe',
  approval: { message: ({ device }) => `Switch off ${device}?` },
  execute: async ({ device }) => {
    switched.push(device);
    return { output: [{ type: 'text', text: `${device} is off` }] };
  },
});
const chat = defineTool({
  name: 'chat_only',
  description: 'A tool only the parent has',
  parameters: obj({}),
  replay: 'safe',
  execute: async () => ({ output: [{ type: 'text', text: 'hi' }] }),
});
const auditor = defineSubagent({
  name: 'auditor',
  description: 'Audits energy use',
  instructions: 'You audit energy. Read the meters.',
  tools: [readMeter, switchOff],
});
const house = (model: string, extra: Partial<Parameters<typeof defineAgent>[0]> = {}) =>
  defineAgent({ name: 'house', model, instructions: 'You run the house.', tools: [chat], subagents: [auditor], ...extra });

describe('defineSubagent', () => {
  it('validates', () => {
    expect(() => defineSubagent({ name: 'Bad', description: 'x', instructions: 'y' })).toThrow(/lowercase/);
    expect(() => defineSubagent({ name: 'a', description: '', instructions: 'y' })).toThrow(/description/);
    expect(() => defineSubagent({ name: 'a', description: 'x', instructions: ' ' })).toThrow(/instructions/);
    expect(() => defineSubagent({ name: 'a', description: 'x', instructions: 'y', model: 'nope' })).toThrow(/provider\/modelId/);
    expect(() => defineSubagent({ name: 'a', description: 'x', instructions: 'y', timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => defineAgent({ name: 'h', model: 'faux/m', subagents: [auditor, auditor] })).toThrow(/two subagents/);
    const delegate = defineTool({ name: 'delegate', description: 'mine', parameters: obj({}), replay: 'safe', execute: async () => ({}) });
    expect(() => defineAgent({ name: 'h', model: 'faux/m', tools: [delegate], subagents: [auditor] })).toThrow(/reserved/);
  });
});

describe('subagents', () => {
  let dir: string;
  let running: RunningAgent | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-subagent-'));
    reads = [];
    switched = [];
  });
  afterEach(async () => {
    await running?.close().catch(() => {});
    running = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it('hands a task to a subagent with its own prompt, tools and history, and returns its answer', async () => {
    const parent: Seen[] = [];
    const child: Seen[] = [];
    const scripted = scriptedModels([
      see(parent, toolCalls(['delegate', { subagent: 'auditor', task: 'Audit the kitchen.' }])),
      see(child, toolCalls(['read_meter', { room: 'kitchen' }])),
      see(child, answer('Kitchen uses 3 kWh.')),
      see(parent, answer('The kitchen uses 3 kWh.')),
    ]);
    running = await startAgent(house(scripted.model), { storage: 'memory', models: scripted.models });
    const events: AgentEvent[] = [];
    expect(await running.ask('How much does the kitchen use?', { onEvent: (e) => events.push(e) })).toEqual({ status: 'done', text: 'The kitchen uses 3 kWh.' });
    expect(reads).toEqual(['kitchen']);

    // The parent is offered delegate (listing the subagent), never the subagent's tools.
    expect(parent[0]!.tools).toEqual(['chat_only', 'delegate']);
    // The child sees only its own instructions, its own tools and the task: nothing of the parent's conversation.
    expect(child[0]!.tools).toEqual(['read_meter', 'switch_off']);
    expect(child[0]!.system).toBe('<instructions>\nYou audit energy. Read the meters.\n</instructions>');
    expect(child[0]!.users).toEqual(['Audit the kitchen.']);
    expect(child[1]!.result).toContain('kitchen: 3 kWh');
    expect(parent[1]!.result).toBe('Kitchen uses 3 kWh.');

    // Events: the delegation is the parent's delegate call; the subagent's calls are nested under it, in order.
    const start = events.findIndex((e) => e.type === 'tool_start' && e.name === 'delegate');
    const nested = events.findIndex((e) => e.type === 'subagent' && e.event.type === 'tool_start');
    const nestedEnd = events.findIndex((e) => e.type === 'subagent' && e.event.type === 'tool_end');
    const end = events.findIndex((e) => e.type === 'tool_end' && e.name === 'delegate');
    expect(events[start]).toMatchObject({ args: { subagent: 'auditor', task: 'Audit the kitchen.' } });
    expect(events[nested]).toMatchObject({ subagent: 'auditor', event: { name: 'read_meter', args: { room: 'kitchen' } } });
    expect(events[nestedEnd]).toMatchObject({ event: { name: 'read_meter', result: 'kitchen: 3 kWh' } });
    expect(start).toBeLessThan(nested);
    expect(nested).toBeLessThan(nestedEnd);
    expect(nestedEnd).toBeLessThan(end);

    // The parent's history has no trace of the subagent's conversation.
    expect((await running.history()).map((m) => m.text)).toEqual(['How much does the kitchen use?', 'The kitchen uses 3 kWh.']);
  });

  it("asks for a subagent's approvals like the agent's own, attributed to the subagent and the parent's conversation", async () => {
    const scripted = scriptedModels([
      toolCalls(['delegate', { subagent: 'auditor', task: 'Switch off the heater.' }]),
      toolCalls(['switch_off', { device: 'heater' }]),
      answer('Heater off.'),
      answer('Done: the heater is off.'),
    ]);
    running = await startAgent(house(scripted.model), { storage: 'memory', models: scripted.models });
    const alice = await running.conversation('alice');
    const events: AgentEvent[] = [];
    const asked = alice.ask('Save energy', { onEvent: (e) => events.push(e) });
    const requested = await until(() => events.find((e) => e.type === 'approval_requested'));
    const approval = (requested as { approval: PendingApproval }).approval;
    expect(approval).toMatchObject({ tool: 'switch_off', message: 'Switch off heater?', conversation: 'alice', subagent: 'auditor' });
    expect(await running.approvals()).toEqual([approval]);
    expect(switched).toEqual([]);
    expect(await running.approve(approval.id)).toBe(true);
    expect(await asked).toEqual({ status: 'done', text: 'Done: the heater is off.' });
    expect(switched).toEqual(['heater']);
  });

  it('stops the subagent when the parent is stopped, withdrawing its approvals', async () => {
    const scripted = scriptedModels([
      toolCalls(['delegate', { subagent: 'auditor', task: 'Switch off the heater.' }]),
      toolCalls(['switch_off', { device: 'heater' }]),
    ]);
    running = await startAgent(house(scripted.model), { storage: 'memory', models: scripted.models });
    const asked = running.ask('Save energy');
    const [approval] = await until(async () => {
      const pending = await running!.approvals();
      return pending.length ? pending : undefined;
    });
    await running.stop();
    expect(await asked).toMatchObject({ status: 'unanswered', reason: 'aborted' });
    expect(await running.approvals()).toEqual([]);
    expect(await running.approve(approval!.id)).toBe(false);
    expect(switched).toEqual([]);

    scripted.script([answer('Hello again.')]);
    expect(await running.ask('hi')).toEqual({ status: 'done', text: 'Hello again.' });
  });

  it('gives up after timeoutMs and stops the subagent', async () => {
    const slow = defineSubagent({ ...auditor, name: 'slow', timeoutMs: 300 });
    let result = '';
    const scripted = scriptedModels([
      toolCalls(['delegate', { subagent: 'slow', task: 'Switch off the heater.' }]),
      toolCalls(['switch_off', { device: 'heater' }]),
      (ctx: ModelContext) => {
        result = JSON.stringify(ctx.messages.at(-1)?.content);
        return answer('The auditor ran out of time.');
      },
    ]);
    running = await startAgent(house(scripted.model, { subagents: [slow] }), { storage: 'memory', models: scripted.models });
    expect(await running.ask('Save energy')).toEqual({ status: 'done', text: 'The auditor ran out of time.' });
    expect(result).toContain('slow did not finish: timeout');
    expect(await running.approvals()).toEqual([]);
    expect(switched).toEqual([]);
  });

  it('lets a tool delegate with api.delegate; subagents cannot delegate further', async () => {
    let fromSubagent: unknown;
    const nested = defineTool({
      name: 'try_delegate',
      description: 'Tries to delegate',
      parameters: obj({}),
      replay: 'safe',
      execute: async (_args, api, context) => {
        fromSubagent = await api.delegate('auditor', 'anything', context);
        return { output: [{ type: 'text', text: 'tried' }] };
      },
    });
    const deep = defineSubagent({ name: 'deep', description: 'Tries to go deeper', instructions: 'Call try_delegate.', tools: [nested] });
    let fromTool: unknown;
    const audit = defineTool({
      name: 'audit_now',
      description: 'Runs an audit in code',
      parameters: obj({}),
      replay: 'safe',
      execute: async (_args, api, context) => {
        fromTool = await api.delegate('auditor', 'Audit the hall.', context);
        return { output: [{ type: 'text', text: 'audited' }] };
      },
    });
    const scripted = scriptedModels([
      toolCalls(['audit_now', {}]),
      toolCalls(['read_meter', { room: 'hall' }]), // the auditor, called from code
      answer('Hall: 3 kWh.'),
      toolCalls(['delegate', { subagent: 'deep', task: 'Go deeper.' }]),
      toolCalls(['try_delegate', {}]), // inside deep
      answer('Could not.'),
      answer('All done.'),
    ]);
    running = await startAgent(house(scripted.model, { tools: [audit], subagents: [auditor, deep] }), { storage: 'memory', models: scripted.models });
    expect(await running.ask('Audit')).toEqual({ status: 'done', text: 'All done.' });
    expect(fromTool).toEqual({ status: 'done', text: 'Hall: 3 kWh.' });
    expect(fromSubagent).toMatchObject({ status: 'unanswered', reason: 'failed' });
  });

  it("continues the subagent's run after a restart and resolves the parent's call, without starting it again", async () => {
    const db = join(dir, 'agent.sqlite');
    const first = scriptedModels([
      toolCalls(['delegate', { subagent: 'auditor', task: 'Switch off the heater.' }]),
      toolCalls(['switch_off', { device: 'heater' }]),
    ]);
    running = await startAgent(house(first.model), { storage: { sqlite: db }, models: first.models });
    const pending = running.ask('Save energy', { requestId: 'r1' }).catch(() => undefined);
    // The subagent's call waits for a person when the process goes away.
    await until(async () => ((await running!.approvals()).length ? true : undefined));
    await running.close();
    await pending;
    expect(first.remaining()).toBe(0);

    // The next process: only what is left to do is scripted. Starting the task again would ask the model for a
    // delegate call or a switch_off call first, and get the wrong answer.
    const child: Seen[] = [];
    const parent: Seen[] = [];
    const second = scriptedModels([see(child, answer('Heater off.')), see(parent, answer('Done: the heater is off.'))]);
    running = await startAgent(house(second.model), { storage: { sqlite: db }, models: second.models });
    const [approval] = await running.approvals();
    expect(approval).toMatchObject({ tool: 'switch_off', subagent: 'auditor' });
    expect(await running.approve(approval!.id)).toBe(true);
    expect(await running.ask('Save energy', { requestId: 'r1' })).toEqual({ status: 'done', text: 'Done: the heater is off.' });
    expect(switched).toEqual(['heater']);
    expect(second.remaining()).toBe(0);
    // The child got the task once, and its history continued where it was.
    expect(child[0]!.users).toEqual(['Switch off the heater.']);
    expect(child[0]!.result).toContain('heater is off');
    expect(parent[0]!.result).toBe('Heater off.');
  });

  it('finishes a subagent whose model request a restart cut off', async () => {
    const db = join(dir, 'agent.sqlite');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocking = defineTool({
      name: 'read_meter',
      description: 'Read the energy meter',
      parameters: obj({ room: str() }),
      replay: 'safe',
      execute: async ({ room }, _api, context) => {
        reads.push(room);
        if (reads.length === 1) {
          // The first process dies while this read runs.
          await new Promise<void>((resolve) => {
            gate.then(resolve);
            context.abortSignal?.addEventListener('abort', () => resolve());
          });
        }
        return { output: [{ type: 'text', text: `${room}: 3 kWh` }] };
      },
    });
    const sub = defineSubagent({ ...auditor, tools: [blocking] });
    const first = scriptedModels([
      toolCalls(['delegate', { subagent: 'auditor', task: 'Audit the hall.' }]),
      toolCalls(['read_meter', { room: 'hall' }]),
    ]);
    running = await startAgent(house(first.model, { subagents: [sub] }), { storage: { sqlite: db }, models: first.models });
    const pending = running.ask('Audit', { requestId: 'r1' }).catch(() => undefined);
    await until(() => (reads.length === 1 ? true : undefined));
    await running.close();
    release();
    await pending;

    const second = scriptedModels([answer('Hall: 3 kWh.'), answer('The hall uses 3 kWh.')]);
    running = await startAgent(house(second.model, { subagents: [sub] }), { storage: { sqlite: db }, models: second.models });
    expect(await running.ask('Audit', { requestId: 'r1' })).toEqual({ status: 'done', text: 'The hall uses 3 kWh.' });
    // The replay-safe read ran again (it was cut off), but nothing before it did.
    expect(reads).toEqual(['hall', 'hall']);
    expect(second.remaining()).toBe(0);
  });
});

describe('loadAgent subagents', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-subagent-load-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const tool = (name: string) =>
    `import { defineTool } from '${CORE}';\nexport default defineTool({ name: '${name}', description: 'x', parameters: { type: 'object', properties: {} }, replay: 'safe', execute: async () => ({}) });\n`;

  it('loads subagents/<name>/AGENT.md with its own tools and borrowed ones', async () => {
    await writeFile(join(dir, 'agent.ts'), `import { defineAgent } from '${CORE}';\nexport default defineAgent({ name: 'h', model: 'faux/m' });\n`);
    await mkdir(join(dir, 'tools'));
    await writeFile(join(dir, 'tools', 'list.ts'), tool('list_devices'));
    await mkdir(join(dir, 'subagents', 'planner', 'tools'), { recursive: true });
    await writeFile(join(dir, 'subagents', 'planner', 'AGENT.md'), '---\ndescription: Plans scenes\nmodel: faux/small\ntools: list_devices\n---\nPlan a scene.\n');
    await writeFile(join(dir, 'subagents', 'planner', 'tools', 'draft.ts'), tool('draft_scene'));
    const agent = await loadAgent(dir);
    expect(agent.subagents).toHaveLength(1);
    expect(agent.subagents[0]).toMatchObject({ name: 'planner', description: 'Plans scenes', model: 'faux/small', instructions: 'Plan a scene.' });
    expect(agent.subagents[0]!.tools.map((t) => t.name)).toEqual(['list_devices', 'draft_scene']);
    expect(agent.tools.map((t) => t.name)).toEqual(['list_devices']);
  });

  it('reports problems with their files', async () => {
    await writeFile(join(dir, 'agent.ts'), `import { defineAgent } from '${CORE}';\nexport default defineAgent({ name: 'h', model: 'faux/m' });\n`);
    await mkdir(join(dir, 'subagents', 'a'), { recursive: true });
    await mkdir(join(dir, 'subagents', 'b'), { recursive: true });
    await writeFile(join(dir, 'subagents', 'a', 'AGENT.md'), '---\ndescription: A\ntools: nope\ncolor: red\n---\nDo A.\n');
    const error = (await loadAgent(dir).catch((e: unknown) => e)) as AgentLoadError;
    expect(error).toBeInstanceOf(AgentLoadError);
    expect(error.issues).toEqual([
      { path: 'subagents/a/AGENT.md', message: expect.stringContaining('unknown frontmatter: color') },
      { path: 'subagents/a/AGENT.md', message: expect.stringContaining('"nope" is not a tool of the agent') },
      { path: 'subagents/b', message: 'has no AGENT.md' },
    ]);
  });
});
