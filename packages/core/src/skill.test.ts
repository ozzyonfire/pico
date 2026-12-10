import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context as ModelContext } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentLoadError, defineAgent, defineSkill, defineTool, loadAgent, startAgent } from './index.ts';
import { obj, str } from './schema.ts';
import { LoadedSkills, parseSkillFile } from './skill.ts';
import { answer, scriptedModels, toolCalls } from './testing.ts';

// Agent files in temp dirs cannot resolve '@pico-agent/core', so they import this checkout by path.
const CORE = new URL('./index.ts', import.meta.url).href;

let runs = 0;
const away = defineTool({
  name: 'set_away',
  description: 'Mark the home as away',
  parameters: obj({ until: str() }),
  replay: 'safe',
  execute: async ({ until }) => {
    runs++;
    return { output: [{ type: 'text', text: `away until ${until}` }] };
  },
});
const vacation = defineSkill({
  name: 'vacation-mode',
  description: 'Use when the household leaves for days.',
  instructions: 'Ask for the return date, then call set_away.',
  tools: [away],
});
const tips = defineSkill({ name: 'tips', description: 'Energy saving tips.', instructions: 'Suggest lowering the heating by 1°C.' });

const agent = (model: string) => defineAgent({ name: 'house', model, instructions: 'Be brief.', skills: [vacation, tips] });

/**
 * What a scripted step saw: the offered tool names, the prompt sections and the last tool result's text. Pi sends the
 * prompt and tool set as system messages that later ones change, so replay them in order.
 */
function observe(seen: { tools: string[]; system: string; result: string }[]) {
  return (ctx: ModelContext) => {
    const tools: string[] = [];
    const sections: Record<string, string> = {};
    for (const m of ctx.messages) {
      if (m.role !== 'system') continue;
      for (const [key, text] of Object.entries(m.sections ?? {})) if (text === null) delete sections[key]; else sections[key] = text;
      for (const t of m.toolsAdded ?? []) tools.push(t.name);
      for (const t of m.toolsRemoved ?? []) tools.splice(tools.indexOf(t.name), 1);
    }
    // The newest message after a tool round; a load may be followed by the system message that adds its tools.
    const last = ctx.messages.filter((m) => m.role !== 'system').at(-1);
    seen.push({
      tools,
      system: Object.values(sections).join('\n'),
      result: last?.role === 'toolResult' ? last.content.map((c) => (c.type === 'text' ? c.text : '')).join('') : '',
    });
  };
}

describe('defineSkill', () => {
  it('validates skills', () => {
    expect(() => defineSkill({ name: 'Bad', description: 'x', instructions: 'x' })).toThrow(/Skill name/);
    expect(() => defineSkill({ name: 'a', description: ' ', instructions: 'x' })).toThrow(/description/);
    expect(() => defineSkill({ name: 'a', description: 'one\ntwo', instructions: 'x' })).toThrow(/one line/);
    expect(() => defineSkill({ name: 'a', description: 'x', instructions: '' })).toThrow(/instructions/);
    expect(() => defineSkill({ name: 'a', description: 'x', instructions: 'x', tools: [away, away] })).toThrow(/two tools/);
  });

  it('keeps names unique across the agent', () => {
    expect(() => defineAgent({ name: 'x', model: 'a/b', skills: [tips, tips] })).toThrow(/two skills named "tips"/);
    expect(() => defineAgent({ name: 'x', model: 'a/b', tools: [away], skills: [vacation] })).toThrow(/set_away/);
    const loadSkill = defineTool({ ...away, name: 'load_skill' });
    expect(() => defineAgent({ name: 'x', model: 'a/b', tools: [loadSkill], skills: [tips] })).toThrow(/reserved/);
    expect(() => defineAgent({ name: 'x', model: 'a/b', prompt: { skills: 'x' }, skills: [tips] })).toThrow(/reserved/);
    expect(() => defineAgent({ name: 'x', model: 'a/b', skills: [{ ...tips }] })).toThrow(/defineSkill/);
  });

  it('parses SKILL.md frontmatter', () => {
    expect(parseSkillFile('---\nname: a\ndescription: "Quoted: yes"\n---\nBody\n')).toEqual({
      fields: { name: 'a', description: 'Quoted: yes' },
      body: 'Body\n',
    });
    expect(() => parseSkillFile('No frontmatter')).toThrow(/frontmatter/);
    expect(() => parseSkillFile('---\njust text\n---\n')).toThrow(/key: value/);
  });
});

describe('skills at runtime', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-skill-'));
    runs = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('lists skills in the prompt and offers their tools only once loaded', async () => {
    const seen: { tools: string[]; system: string; result: string }[] = [];
    const scripted = scriptedModels([
      (ctx) => (observe(seen)(ctx), toolCalls(['load_skill', { name: 'vacation-mode' }])),
      (ctx) => (observe(seen)(ctx), toolCalls(['set_away', { until: 'Sunday' }])),
      (ctx) => (observe(seen)(ctx), answer('Away until Sunday.')),
    ]);
    const running = await startAgent(agent(scripted.model), { storage: 'memory', models: scripted.models });
    expect(await running.ask('We leave tomorrow')).toEqual({ status: 'done', text: 'Away until Sunday.' });

    expect(seen[0]!.system).toContain('- vacation-mode: Use when the household leaves for days.');
    expect(seen[0]!.system).toContain('- tips: Energy saving tips.');
    expect(seen[0]!.system).not.toContain('call set_away');
    expect(seen[0]!.tools).toEqual(['load_skill']);
    expect(seen[1]!.result).toContain('Ask for the return date, then call set_away.');
    expect(seen[1]!.tools).toEqual(['load_skill', 'set_away']);
    expect(seen[2]!.result).toBe('away until Sunday');
    await running.close();
  });

  it('refuses a skill tool the conversation has not loaded', async () => {
    const seen: { tools: string[]; system: string; result: string }[] = [];
    const scripted = scriptedModels([toolCalls(['set_away', { until: 'Sunday' }]), (ctx) => (observe(seen)(ctx), answer('ok'))]);
    const running = await startAgent(agent(scripted.model), { storage: 'memory', models: scripted.models });
    await running.ask('Go away');
    expect(seen[0]!.result).toMatch(/set_away is not available/);
    expect(runs).toBe(0);
    await running.close();
  });

  it('keeps skills loaded across a restart, and per conversation', async () => {
    const db = join(dir, 'agent.sqlite');
    const first = scriptedModels([toolCalls(['load_skill', { name: 'vacation-mode' }]), answer('Loaded.')]);
    let running = await startAgent(agent(first.model), { storage: { sqlite: db }, models: first.models });
    await running.ask('We leave tomorrow');
    await running.close();

    const seen: { tools: string[]; system: string; result: string }[] = [];
    const second = scriptedModels([
      // No load this time: the tool is still offered.
      (ctx) => (observe(seen)(ctx), toolCalls(['set_away', { until: 'Sunday' }])),
      (ctx) => (observe(seen)(ctx), toolCalls(['load_skill', { name: 'vacation-mode' }])),
      (ctx) => (observe(seen)(ctx), answer('Done.')),
      // Another conversation starts without it.
      (ctx) => (observe(seen)(ctx), answer('Hi.')),
    ]);
    running = await startAgent(agent(second.model), { storage: { sqlite: db }, models: second.models });
    expect(await running.ask('Until Sunday')).toEqual({ status: 'done', text: 'Done.' });
    expect(seen[0]!.tools).toEqual(['load_skill', 'set_away']);
    expect(seen[1]!.result).toBe('away until Sunday');
    // Loading again changes nothing, but repeats the instructions in case a compaction dropped them.
    expect(seen[2]!.result).toMatch(/already loaded[\s\S]*Ask for the return date/);
    expect(runs).toBe(1);
    expect(await running.harness.snapshot(LoadedSkills, running.pi.id, BACKGROUND_CONTEXT)).toEqual({ loaded: ['vacation-mode'] });

    const other = await running.conversation('guest');
    await other.ask('Hello');
    expect(seen[3]!.tools).toEqual(['load_skill']);
    await running.close();
  });

  it('rejects an unknown skill', async () => {
    const seen: { tools: string[]; system: string; result: string }[] = [];
    const scripted = scriptedModels([toolCalls(['load_skill', { name: 'nope' }]), (ctx) => (observe(seen)(ctx), answer('ok'))]);
    const running = await startAgent(agent(scripted.model), { storage: 'memory', models: scripted.models });
    await running.ask('?');
    expect(seen[0]!.result).toMatch(/No skill named "nope". Skills: vacation-mode, tips/);
    await running.close();
  });
});

describe('loadAgent skills', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-skill-load-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function write(files: Record<string, string>): Promise<string> {
    const agentFile = `import { defineAgent } from '${CORE}';\nexport default defineAgent({ name: 'house', model: 'faux/faux-1' });\n`;
    for (const [path, text] of Object.entries({ 'agent.ts': agentFile, ...files })) {
      await mkdir(join(dir, path, '..'), { recursive: true });
      await writeFile(join(dir, path), text);
    }
    return dir;
  }
  const tool = (name: string) =>
    `import { defineTool } from '${CORE}';\nexport default defineTool({ name: '${name}', description: 'x', parameters: { type: 'object', properties: {} }, replay: 'safe', execute: async () => ({ output: [] }) });\n`;

  it('discovers skills/<name>/SKILL.md and its tools, sorted by directory', async () => {
    const root = await write({
      'skills/vacation-mode/SKILL.md': '---\ndescription: Use when the household leaves.\n---\n\nAsk for the return date.\n',
      'skills/vacation-mode/tools/set-away.ts': tool('set_away'),
      'skills/vacation-mode/tools/_helper.ts': 'export const x = 1;\n',
      'skills/energy/SKILL.md': '---\nname: energy\ndescription: Saving energy.\n---\nLower the heating.\n',
      'skills/_draft/SKILL.md': 'ignored',
    });
    const agent = await loadAgent(root);
    expect(agent.skills.map((s) => [s.name, s.description, s.instructions, s.tools.map((t) => t.name)])).toEqual([
      ['energy', 'Saving energy.', 'Lower the heating.', []],
      ['vacation-mode', 'Use when the household leaves.', 'Ask for the return date.', ['set_away']],
    ]);
    expect(agent.tools).toEqual([]);
  });

  it('reports every skill problem with its file', async () => {
    const root = await write({
      'tools/set-away.ts': tool('set_away'),
      'skills/a/SKILL.md': '---\nname: b\ndescription: x\n---\nx\n',
      'skills/c/SKILL.md': 'no frontmatter',
      'skills/d/SKILL.md': '---\ndescription: x\nwhen: always\n---\n',
      'skills/e/notes.md': 'x',
      'skills/f/SKILL.md': '---\nname: f\n---\nx\n',
      'skills/g/SKILL.md': '---\ndescription: x\n---\nx\n',
      'skills/g/tools/away.ts': tool('set_away'),
      'skills/Bad/SKILL.md': '---\ndescription: x\n---\nx\n',
    });
    const error = await loadAgent(root).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentLoadError);
    expect((error as AgentLoadError).issues).toEqual([
      { path: 'skills/Bad/SKILL.md', message: expect.stringMatching(/Skill name "Bad"/) },
      { path: 'skills/a/SKILL.md', message: 'name "b" must match its directory, "a"' },
      { path: 'skills/c/SKILL.md', message: expect.stringMatching(/must start with frontmatter/) },
      { path: 'skills/d/SKILL.md', message: 'unknown frontmatter: when (expected name, description)' },
      { path: 'skills/e', message: 'has no SKILL.md' },
      { path: 'skills/f/SKILL.md', message: 'frontmatter needs a description: line' },
      { path: 'skills/g/tools/away.ts', message: 'tool name "set_away" is already used in tools/set-away.ts' },
    ]);
  });
});
