import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineAgent } from './agent.ts';
import { formatResults } from './cli/doctor.ts';
import { FileCredentialStore } from './credentials.ts';
import {
  ConfigError,
  checkAgentFile,
  checkCredentials,
  checkLive,
  checkLoad,
  checkModel,
  checkNode,
  checkSchedules,
  checkServices,
  checkSkills,
  checkSubagents,
  checkStorage,
  checkTools,
  closest,
  runDoctor,
} from './doctor.ts';
import { startAgent } from './runtime.ts';
import { answer, scriptedModels } from './testing.ts';
import { defineSkill } from './skill.ts';
import { defineSubagent } from './subagent.ts';
import { defineTool } from './tool.ts';

// Agent files in temp dirs cannot resolve '@pico-agent/core', so they import this checkout by path.
const CORE = new URL('./index.ts', import.meta.url).href;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pico-doctor-'));
  vi.stubEnv('PICO_HOME', join(dir, 'home'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await chmod(dir, 0o700).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

async function agentDir(files: Record<string, string>, model = 'faux/faux-1'): Promise<string> {
  const root = join(dir, 'agent');
  await mkdir(join(root, 'tools'), { recursive: true });
  await writeFile(join(root, 'agent.ts'), `import { defineAgent } from '${CORE}';\nexport default defineAgent({ name: 'doc', model: '${model}' });\n`);
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  return root;
}

const tool = (name: string) =>
  `import { defineTool } from '${CORE}';\nexport default defineTool({ name: '${name}', description: 'x', parameters: { type: 'object', properties: {} }, replay: 'safe', execute: async () => ({ output: [] }) });\n`;

/** pi-ai's built-in providers with an empty credential store and only `env` as the environment. */
function isolatedModels(env: Record<string, string> = {}) {
  return builtinModels({
    credentials: new FileCredentialStore(join(dir, 'credentials.json')),
    authContext: { env: async (name) => env[name], fileExists: async () => false },
  });
}

describe('checkNode', () => {
  it('needs 22.19 or newer', () => {
    expect(checkNode('22.19.0').status).toBe('ok');
    expect(checkNode('24.1.0').status).toBe('ok');
    expect(checkNode('22.18.3')).toMatchObject({ status: 'fail', message: expect.stringMatching(/22\.19/) });
    expect(checkNode('20.11.0').status).toBe('fail');
  });
});

describe('checkAgentFile', () => {
  it('finds exactly one agent file', async () => {
    expect(checkAgentFile(join(dir, 'missing'))).toMatchObject({ status: 'fail', message: expect.stringMatching(/No directory/) });
    expect(checkAgentFile(dir)).toMatchObject({ status: 'fail', fix: expect.stringMatching(/pico new/) });
    await writeFile(join(dir, 'agent.ts'), '');
    expect(checkAgentFile(dir).status).toBe('ok');
    await writeFile(join(dir, 'agent.js'), '');
    expect(checkAgentFile(dir)).toMatchObject({ status: 'fail', message: expect.stringMatching(/more than one/i) });
  });
});

describe('checkLoad and checkServices', () => {
  it('loads a good agent', async () => {
    const root = await agentDir({ 'tools/ping.ts': tool('ping') });
    const { result, agent } = await checkLoad(root);
    expect(result).toMatchObject({ status: 'ok', message: 'doc loads (1 tool)' });
    expect(agent?.tools.map((t) => t.name)).toEqual(['ping']);
  });

  it('lists every load issue with its file', async () => {
    const root = await agentDir({ 'tools/a.ts': tool('same'), 'tools/b.ts': tool('same'), 'tools/c.ts': 'export default 1;\n' });
    const { result, agent } = await checkLoad(root);
    expect(agent).toBeUndefined();
    expect(result.status).toBe('fail');
    expect(result.message).toMatch(/tools\/b\.ts: tool name "same" is already used in tools\/a\.ts/);
    expect(result.message).toMatch(/tools\/c\.ts: default export must be defineTool/);
  });

  it('reports a services factory that throws', async () => {
    // A directory per case: Node caches an imported module by its path.
    const services = async (name: string, text?: string) => {
      const root = join(dir, name);
      await mkdir(root);
      if (text) await writeFile(join(root, 'services.ts'), text);
      return checkServices(root);
    };
    expect((await services('none')).status).toBe('ok');
    expect(await services('good', 'export default () => ({ home: {} });\n')).toMatchObject({ status: 'ok', message: expect.stringMatching(/home/) });
    expect(await services('bad', "export default () => { throw new Error('HOME_URL is not set'); };\n")).toMatchObject({
      status: 'fail',
      message: expect.stringMatching(/services\.ts: .*HOME_URL is not set/),
    });
  });
});

describe('checkModel', () => {
  const models = builtinModels();
  it('parses the model and finds its provider', () => {
    expect(checkModel('anthropic/claude-sonnet-5-5', models).status).toBe('ok');
    expect(checkModel('claude', models)).toMatchObject({ status: 'fail', message: expect.stringMatching(/provider\/modelId/) });
    expect(checkModel('antropic/claude-sonnet-5-5', models)).toMatchObject({
      status: 'fail',
      message: expect.stringMatching(/Unknown model provider "antropic"/),
      fix: 'Did you mean "anthropic/claude-sonnet-5-5"?',
    });
  });

  it('only warns about a model id it does not know', () => {
    expect(checkModel('anthropic/claude-sonet-5-5', models)).toMatchObject({ status: 'warn', fix: 'Did you mean "anthropic/claude-sonnet-5-5"?' });
    expect(checkModel('anthropic/something-new', models).status).toBe('warn');
  });
});

describe('checkCredentials', () => {
  it('fails with the env var and login hint when nothing is configured', async () => {
    expect(await checkCredentials('cerebras', isolatedModels())).toMatchObject({ status: 'fail', fix: 'Set CEREBRAS_API_KEY' });
    expect(await checkCredentials('anthropic', isolatedModels())).toMatchObject({ status: 'fail', fix: 'Run `pico login anthropic`, or set ANTHROPIC_API_KEY' });
    expect((await checkCredentials('openai-codex', isolatedModels())).fix).toMatch(/pico login openai-codex/);
  });

  it('finds a key in the environment or the credential store', async () => {
    expect(await checkCredentials('cerebras', isolatedModels({ CEREBRAS_API_KEY: 'k' }))).toMatchObject({ status: 'ok', message: 'cerebras via CEREBRAS_API_KEY' });
    await writeFile(join(dir, 'credentials.json'), JSON.stringify({ cerebras: { type: 'api_key', key: 'k' } }));
    expect((await checkCredentials('cerebras', isolatedModels())).status).toBe('ok');
  });

  it('reports a credentials file it cannot read', async () => {
    await writeFile(join(dir, 'credentials.json'), '{ not json');
    expect((await checkCredentials('cerebras', isolatedModels())).status).toBe('fail');
  });
});

describe('startup errors', () => {
  it('startAgent refuses a provider without credentials before it opens the store', async () => {
    vi.stubEnv('CEREBRAS_API_KEY', '');
    const store = join(dir, 'store', 'x.sqlite');
    const start = startAgent(defineAgent({ name: 'x', model: 'cerebras/gpt-oss-120b' }), { storage: { sqlite: store } });
    await expect(start).rejects.toThrow(ConfigError);
    await expect(start).rejects.toThrow(/No credentials for cerebras .*Set CEREBRAS_API_KEY\.\nRun "pico doctor"/s);
    expect(existsSync(store)).toBe(false);
  });

  it('startAgent refuses an unknown provider', async () => {
    const scripted = scriptedModels();
    const start = startAgent(defineAgent({ name: 'x', model: 'fuax/faux-1' }), { models: scripted.models, storage: 'memory' });
    await expect(start).rejects.toThrow(/Unknown model provider "fuax".*Did you mean "faux\/faux-1"\?\nRun "pico doctor"/s);
  });
});

describe('checkStorage', () => {
  it('accepts a store that does not exist yet in a writable place', async () => {
    expect(await checkStorage(join(dir, '.pico', 'a.sqlite'))).toMatchObject({ status: 'ok', message: expect.stringMatching(/created on first start/) });
    expect(existsSync(join(dir, '.pico'))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('fails when the directory is not writable', async () => {
    await chmod(dir, 0o500);
    expect(await checkStorage(join(dir, '.pico', 'a.sqlite'))).toMatchObject({ status: 'fail', message: expect.stringMatching(/not writable/) });
  });

  it('fails on a file that is not SQLite', async () => {
    await writeFile(join(dir, 'a.sqlite'), 'this is not a database, just text that is long enough to have a header');
    expect(await checkStorage(join(dir, 'a.sqlite'))).toMatchObject({ status: 'fail', message: expect.stringMatching(/does not open as SQLite/) });
  });

  it('opens a real store, and warns while another process has it open', async () => {
    const path = join(dir, 'a.sqlite');
    const scripted = scriptedModels();
    const running = await startAgent(defineAgent({ name: 'a', model: scripted.model }), { models: scripted.models, storage: { sqlite: path } });
    expect(await checkStorage(path)).toMatchObject({ status: 'warn', message: expect.stringMatching(/open in another process/) });
    await running.close();
    expect(await checkStorage(path)).toMatchObject({ status: 'ok', message: path });
  });
});

describe('checkSchedules and checkTools', () => {
  it('validates schedules', () => {
    expect(checkSchedules([]).status).toBe('ok');
    expect(checkSchedules([{ name: 'm', daily: '07:30', message: 'hi' }])).toMatchObject({ status: 'ok', message: 'm' });
    const bad = checkSchedules([
      { name: 'm', daily: '25:00', message: 'hi' },
      { name: 'n', every: '5 minutes', message: 'hi' },
      { name: 'n', every: '5m', message: 'hi' },
      { name: 'z', daily: '07:00', timeZone: 'Mars/Olympus', message: 'hi' },
    ]);
    expect(bad.status).toBe('fail');
    expect(bad.message).toMatch(/"m" daily "25:00"/);
    expect(bad.message).toMatch(/"n" every "5 minutes"/);
    expect(bad.message).toMatch(/two schedules are named "n"/);
    expect(bad.message).toMatch(/Mars\/Olympus/);
  });

  it('validates tools', () => {
    const good = defineTool({ name: 'a', description: 'x', parameters: { type: 'object', properties: {} }, replay: 'safe', execute: async () => ({ output: [] }) });
    expect(checkTools([good])).toMatchObject({ status: 'ok', message: 'a' });
    // Plain objects, as code that skips defineTool would pass.
    const bad = checkTools([
      good,
      { ...good },
      { ...good, name: 'b', replay: undefined },
      { ...good, name: 'c', approval: { timeoutMs: -1 } },
    ] as never);
    expect(bad.status).toBe('fail');
    expect(bad.message).toMatch(/two tools are named "a"/);
    expect(bad.message).toMatch(/"b" must declare replay/);
    expect(bad.message).toMatch(/"c" approval timeoutMs/);
  });
});

describe('checkSkills', () => {
  it('lists skills with their tools, and warns about long descriptions', () => {
    const away = defineTool({ name: 'set_away', description: 'x', parameters: { type: 'object', properties: {} }, replay: 'safe', execute: async () => ({ output: [] }) });
    const vacation = defineSkill({ name: 'vacation', description: 'Away from home.', instructions: 'x', tools: [away] });
    expect(checkSkills([])).toMatchObject({ status: 'ok', message: 'none' });
    expect(checkSkills([vacation])).toMatchObject({ status: 'ok', message: 'vacation (set_away)' });
    const wordy = defineSkill({ name: 'wordy', description: 'x'.repeat(201), instructions: 'x' });
    expect(checkSkills([vacation, wordy])).toMatchObject({ status: 'warn', message: expect.stringContaining('long descriptions: wordy') });
  });
});

describe('checkSubagents', () => {
  it('lists subagents with their models and tools, and checks a model of their own', async () => {
    const scripted = scriptedModels();
    const ping = defineTool({ name: 'ping', description: 'x', parameters: { type: 'object', properties: {} }, replay: 'safe', execute: async () => ({ output: [] }) });
    const helper = defineSubagent({ name: 'helper', description: 'Helps.', instructions: 'Help.', tools: [ping] });
    expect(await checkSubagents([], scripted.model, scripted.models)).toMatchObject({ status: 'ok', message: 'none' });
    expect(await checkSubagents([helper], scripted.model, scripted.models)).toMatchObject({ status: 'ok', message: `helper (${scripted.model}; ping)` });
    const lost = defineSubagent({ name: 'lost', description: 'x', instructions: 'x', model: 'nowhere/model' });
    expect(await checkSubagents([helper, lost], scripted.model, scripted.models)).toMatchObject({ status: 'fail', message: expect.stringContaining('lost: ') });
    const keyless = defineSubagent({ name: 'keyless', description: 'x', instructions: 'x', model: 'cerebras/gpt-oss-120b' });
    expect(await checkSubagents([keyless], scripted.model, isolatedModels())).toMatchObject({ status: 'fail', fix: 'Set CEREBRAS_API_KEY' });
  });
});

describe('runDoctor', () => {
  it('passes a good agent, and makes no model call without live', async () => {
    const root = await agentDir({ 'tools/ping.ts': tool('ping'), 'services.ts': 'export default { x: 1 };\n' });
    const scripted = scriptedModels([answer('OK')]);
    const results = await runDoctor({ dir: root, models: scripted.models, nodeVersion: '22.19.0' });
    expect(results.map((r) => [r.name, r.status])).toEqual([
      ['node', 'ok'],
      ['agent file', 'ok'],
      ['agent', 'ok'],
      ['services', 'ok'],
      ['model', 'ok'],
      ['credentials', 'ok'],
      ['storage', 'ok'],
      ['schedules', 'ok'],
      ['tools', 'ok'],
      ['skills', 'ok'],
      ['channels', 'ok'],
      ['subagents', 'ok'],
    ]);
    expect(results.find((r) => r.name === 'storage')?.message).toContain(join(root, '.pico', 'doc.sqlite'));
    expect(scripted.remaining()).toBe(1);

    const live = await runDoctor({ dir: root, models: scripted.models, live: true });
    expect(live.at(-1)).toMatchObject({ name: 'live call', status: 'ok', message: 'faux/faux-1 answered "OK"' });
    expect(scripted.remaining()).toBe(0);
  });

  it('stops after a missing agent file, and skips what a failed load leaves unknown', async () => {
    expect((await runDoctor({ dir, models: builtinModels() })).map((r) => r.status)).toEqual(['ok', 'fail']);
    const root = await agentDir({ 'tools/bad.ts': 'export default 1;\n' });
    const results = await runDoctor({ dir: root, models: builtinModels(), live: true });
    expect(results.filter((r) => r.status === 'skip').map((r) => r.name)).toEqual(['model', 'credentials', 'storage', 'schedules', 'tools', 'skills', 'channels', 'subagents', 'live call']);
  });

  it('checks the model from --model, and reports missing credentials', async () => {
    const root = await agentDir({});
    const results = await runDoctor({ dir: root, model: 'cerebras/gpt-oss-120b', models: isolatedModels() });
    expect(results.find((r) => r.name === 'credentials')).toMatchObject({ status: 'fail', fix: 'Set CEREBRAS_API_KEY' });
  });
});

describe('checkLive and output', () => {
  it('reports a failed call', async () => {
    const scripted = scriptedModels([]);
    expect((await checkLive(scripted.model, scripted.models)).status).toBe('fail');
  });

  it('prints one line per check, with fixes', () => {
    const text = formatResults([
      { name: 'node', status: 'ok', message: 'Node 22.19.0' },
      { name: 'credentials', status: 'fail', message: 'none for x', fix: 'Set X_API_KEY' },
      { name: 'model', status: 'warn', message: 'unknown id', fix: 'Did you mean y?' },
    ]);
    expect(text.split('\n')).toEqual([
      '  ok    node         Node 22.19.0',
      '  fail  credentials  none for x',
      '                     fix: Set X_API_KEY',
      '  warn  model        unknown id',
      '                     fix: Did you mean y?',
      '',
      '1 problem to fix, 1 warning.',
    ]);
  });

  it('suggests only near matches', () => {
    expect(closest('antropic', ['anthropic', 'openai'])).toBe('anthropic');
    expect(closest('zzz', ['anthropic', 'openai'])).toBeUndefined();
  });
});
