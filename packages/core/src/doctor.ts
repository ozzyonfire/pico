// Configuration diagnostics: what `pico doctor` checks, and the cheap model checks `startAgent` runs before it opens a
// store, so a missing credential or a misspelt provider is reported at start with its fix, not at the first ask.

import { constants, existsSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Models } from '@earendil-works/pi-ai/models';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import type { ModelRef } from '@earendil-works/pi-durable';
import { type AgentDefinition, parseModel } from './agent.ts';
import type { PicoChannel } from './channel.ts';
import { FileCredentialStore } from './credentials.ts';
import { AgentLoadError, loadAgent, loadServices } from './load.ts';
import { type RecurringSchedule, toCadence } from './schedule.ts';
import type { PicoSkill } from './skill.ts';
import type { PicoSubagent } from './subagent.ts';
import type { PicoTool } from './tool.ts';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface CheckResult {
  /** Short label, such as "credentials". */
  readonly name: string;
  readonly status: CheckStatus;
  readonly message: string;
  /** What to do about a warning or failure. */
  readonly fix?: string;
}

const ok = (name: string, message: string): CheckResult => ({ name, status: 'ok', message });
const warn = (name: string, message: string, fix?: string): CheckResult => ({ name, status: 'warn', message, ...(fix ? { fix } : {}) });
const fail = (name: string, message: string, fix?: string): CheckResult => ({ name, status: 'fail', message, ...(fix ? { fix } : {}) });
const skip = (name: string, message: string): CheckResult => ({ name, status: 'skip', message });
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const DOCTOR_HINT = 'Run "pico doctor" to check the whole configuration.';

/** A configuration problem found before the agent starts, with its fix in the message. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

// --- Node ---

export const MIN_NODE = '22.19.0';

export function checkNode(version = process.versions.node): CheckResult {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const [needMajor = 0, needMinor = 0] = MIN_NODE.split('.').map(Number);
  if (major > needMajor || (major === needMajor && minor >= needMinor)) return ok('node', `Node ${version}`);
  // 22.19 is the first 22.x that strips TypeScript types without a flag, which is how agents load.
  return fail('node', `Node ${version} is too old; Pico needs ${MIN_NODE} or newer`, 'Install Node 22.19+ (for example `nvm install 22`)');
}

// --- Agent directory ---

const AGENT_FILES = ['agent.ts', 'agent.mts', 'agent.js', 'agent.mjs'];

export function checkAgentFile(dir: string): CheckResult {
  if (!existsSync(dir)) return fail('agent file', `No directory ${dir}`, 'Pass the agent directory: `pico doctor path/to/agent`');
  const found = AGENT_FILES.filter((file) => existsSync(join(dir, file)));
  if (found.length === 0) {
    return fail('agent file', `No agent file in ${dir} (looked for ${AGENT_FILES.join(', ')}, also in src/)`, 'Create agent.ts with `export default defineAgent({ name, model })`, or scaffold a project with `pico new <dir>`');
  }
  if (found.length > 1) return fail('agent file', `More than one agent file in ${dir}: ${found.join(', ')}`, 'Keep one of them');
  return ok('agent file', join(dir, found[0]!));
}

/** `loadAgent`, as a check: each `AgentLoadError` issue becomes a line with its file. */
export async function checkLoad(dir: string): Promise<{ result: CheckResult; agent?: AgentDefinition }> {
  try {
    const agent = await loadAgent(dir);
    const tools = agent.tools.length === 1 ? '1 tool' : `${agent.tools.length} tools`;
    const skills = agent.skills.length === 0 ? '' : agent.skills.length === 1 ? ', 1 skill' : `, ${agent.skills.length} skills`;
    const subagents = agent.subagents.length === 0 ? '' : agent.subagents.length === 1 ? ', 1 subagent' : `, ${agent.subagents.length} subagents`;
    return { result: ok('agent', `${agent.name} loads (${tools}${skills}${subagents})`), agent };
  } catch (error) {
    return { result: fail('agent', loadErrorText(error), 'Fix each file listed above; `pico dev` shows the same errors as you save') };
  }
}

function loadErrorText(error: unknown): string {
  if (error instanceof AgentLoadError) return `does not load:\n${error.issues.map((i) => `    ${i.path}: ${i.message}`).join('\n')}`;
  return `does not load: ${errorText(error)}`;
}

export async function checkServices(dir: string): Promise<CheckResult> {
  try {
    const services = await loadServices(dir);
    if (services === undefined) return ok('services', 'none (no services.ts, or no default export)');
    return ok('services', `services.ts builds ${Object.keys(services).join(', ') || 'an empty object'}`);
  } catch (error) {
    return fail('services', loadErrorText(error), 'services.ts must default-export an object, or a function that returns one without throwing');
  }
}

// --- Model and credentials ---

/** Parse "provider/modelId" and find it in `models`: a provider must be known, an unknown model id only warns. */
export function checkModel(model: string, models: Models): CheckResult {
  let ref: ModelRef;
  try {
    ref = parseModel(model);
  } catch (error) {
    return fail('model', errorText(error), 'Set model in agent.ts (or --model) to "provider/modelId"');
  }
  const providerError = unknownProvider(ref, models);
  if (providerError) return fail('model', providerError.message, providerError.fix);
  if (!models.getModel(ref.provider, ref.modelId)) {
    const ids = models.getModels(ref.provider).map((m) => m.id);
    const near = closest(ref.modelId, ids);
    return warn(
      'model',
      `${model}: "${ref.modelId}" is not in ${ref.provider}'s model list; requests may fail`,
      near ? `Did you mean "${ref.provider}/${near}"?` : `Known ${ref.provider} models: ${ids.slice(0, 8).join(', ')}${ids.length > 8 ? ', ...' : ''}`,
    );
  }
  return ok('model', model);
}

function unknownProvider(ref: ModelRef, models: Models): { message: string; fix: string } | undefined {
  if (models.getProvider(ref.provider)) return undefined;
  const ids = models.getProviders().map((p) => p.id);
  const near = closest(ref.provider, ids);
  return {
    message: `Unknown model provider "${ref.provider}" (model ${ref.provider}/${ref.modelId})`,
    fix: near ? `Did you mean "${near}/${ref.modelId}"?` : `Known providers: ${ids.join(', ')}`,
  };
}

/** How to give `provider` a credential: `pico login` where it has a sign-in, and the environment variables it reads. */
export async function credentialFix(models: Models, providerId: string): Promise<string> {
  const provider = models.getProvider(providerId);
  const ways: string[] = [];
  if (provider?.auth.oauth) ways.push(`run \`pico login ${providerId}\``);
  const vars = await envVarsOf(models, providerId);
  if (vars.length > 0) ways.push(`set ${vars.join(' or ')}`);
  if (ways.length === 0) ways.push(`configure ${provider?.auth.apiKey?.name ?? `credentials for ${providerId}`}`);
  const text = ways.join(', or ');
  return text[0]!.toUpperCase() + text.slice(1);
}

/**
 * The environment variables a provider's api-key auth reads. pi-ai does not export them, so ask the provider itself:
 * run its side-effect-free check (or its resolve, for providers without one) against an environment that records the
 * names it is asked for and has none of them.
 */
async function envVarsOf(models: Models, providerId: string): Promise<string[]> {
  const apiKey = models.getProvider(providerId)?.auth.apiKey;
  if (!apiKey) return [];
  const asked: string[] = [];
  const ctx = {
    env: async (name: string) => {
      if (!asked.includes(name)) asked.push(name);
      return undefined;
    },
    fileExists: async () => false,
  };
  const signal = AbortSignal.timeout(1000);
  try {
    await (apiKey.check ? apiKey.check({ ctx, signal }) : apiKey.resolve({ ctx, signal }));
  } catch {
    // Only the names matter.
  }
  // Providers also read settings such as a region or an organization id; offer the variables that hold a key.
  const keys = asked.filter((name) => name.endsWith('_API_KEY'));
  if (keys.length > 0) return keys;
  const tokens = asked.filter((name) => /(KEY|TOKEN)$/.test(name));
  return tokens.length > 0 ? tokens : asked;
}

/** Whether `models` (by default, the store from `pico login` and the environment) has a credential for the provider. */
export async function checkCredentials(providerId: string, models: Models): Promise<CheckResult> {
  if (!models.getProvider(providerId)) return skip('credentials', `unknown provider "${providerId}"`);
  let found: Awaited<ReturnType<Models['checkAuth']>>;
  try {
    found = await models.checkAuth(providerId);
  } catch (error) {
    return fail('credentials', `could not read credentials for ${providerId}: ${errorText(error)}`, `Check ${new FileCredentialStore().path}, or run \`pico login ${providerId}\` again`);
  }
  if (!found) return fail('credentials', `none for ${providerId}`, await credentialFix(models, providerId));
  return ok('credentials', `${providerId} via ${found.source ?? (found.type === 'oauth' ? 'OAuth' : 'API key')}`);
}

/**
 * What `startAgent` checks before it opens a store: the provider is known and, when `checkAuth` is set, has a
 * credential. Throws a `ConfigError` whose message says how to fix it.
 */
export async function preflightModel(ref: ModelRef, models: Models, options: { checkAuth?: boolean } = {}): Promise<void> {
  const unknown = unknownProvider(ref, models);
  if (unknown) throw new ConfigError(`${unknown.message}. ${unknown.fix}\n${DOCTOR_HINT}`);
  if (!options.checkAuth) return;
  let found: Awaited<ReturnType<Models['checkAuth']>>;
  try {
    found = await models.checkAuth(ref.provider);
  } catch {
    // A store that cannot be read is reported by the request that needs it, with pi-ai's own error.
    return;
  }
  if (!found) {
    throw new ConfigError(`No credentials for ${ref.provider} (model ${ref.provider}/${ref.modelId}). ${await credentialFix(models, ref.provider)}.\n${DOCTOR_HINT}`);
  }
}

/** One tiny real request. Costs a few tokens, so `pico doctor` runs it only with --live. */
export async function checkLive(model: string, models: Models): Promise<CheckResult> {
  const ref = parseModel(model);
  const found = models.getModel(ref.provider, ref.modelId);
  if (!found) return skip('live call', `${model} is not a known model`);
  try {
    const reply = await models.completeSimple(
      found,
      { messages: [{ role: 'user', content: 'Reply with the single word OK.', timestamp: Date.now() }] },
      { maxTokens: 16, maxRetries: 0, timeoutMs: 30_000, signal: AbortSignal.timeout(60_000) },
    );
    if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
      return fail('live call', `${model} failed: ${reply.errorMessage ?? reply.stopReason}`, 'Check the credential and that your account can use this model');
    }
    const text = reply.content.map((block) => (block.type === 'text' ? block.text : '')).join('').trim();
    return ok('live call', `${model} answered${text ? ` "${text.slice(0, 40)}"` : ''}`);
  } catch (error) {
    return fail('live call', `${model} failed: ${errorText(error)}`, 'Check the credential and that your account can use this model');
  }
}

// --- Storage ---

/** The store's directory is writable (or can be created), and an existing store opens. */
export async function checkStorage(path: string): Promise<CheckResult> {
  // The nearest existing directory is where the store, or its missing parents, would be created.
  let dir = dirname(path);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  try {
    if (!(await stat(dir)).isDirectory()) return fail('storage', `${dir} is not a directory`, `Remove ${dir}, or pass --storage`);
    await access(dir, constants.W_OK);
  } catch {
    return fail('storage', `${dir} is not writable`, `Make it writable (chmod u+w ${dir}), or pass --storage <path>`);
  }
  if (!existsSync(path)) return ok('storage', `${path} (created on first start)`);
  try {
    if (!(await stat(path)).isFile()) return fail('storage', `${path} is not a file`, `Remove it, or pass --storage`);
    await access(path, constants.R_OK | constants.W_OK);
  } catch {
    return fail('storage', `${path} is not readable and writable`, `chmod u+rw ${path}`);
  }
  // Pi keeps the store in WAL mode, and the last connection to close removes the -wal file: one that exists means
  // another process has the store open, or one crashed (which the next start recovers from). Look before opening it.
  const held = existsSync(`${path}-wal`);
  // Only a SELECT. Not read-only: a read-only connection cannot remove the -wal and -shm files it creates on close,
  // which would litter the directory and look like another process on the next check.
  try {
    const db = new DatabaseSync(path, { timeout: 1000 });
    try {
      db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
    } finally {
      db.close();
    }
  } catch (error) {
    return fail('storage', `${path} does not open as SQLite: ${errorText(error)}`, 'Move the file aside to start fresh (this loses its conversations), or pass --storage');
  }
  if (held) {
    return warn('storage', `${path} looks open in another process`, 'Only one process may use a store at a time: stop the other `pico dev`/`pico serve`, or pass --storage');
  }
  return ok('storage', path);
}

// --- Declarations ---

export function checkSchedules(schedules: readonly RecurringSchedule[]): CheckResult {
  if (schedules.length === 0) return ok('schedules', 'none');
  const problems: string[] = [];
  const names = new Set<string>();
  for (const schedule of schedules) {
    try {
      toCadence(schedule);
    } catch (error) {
      problems.push(errorText(error));
    }
    if (names.has(schedule.name)) problems.push(`two schedules are named "${schedule.name}"`);
    names.add(schedule.name);
  }
  if (problems.length > 0) return fail('schedules', problems.join('; '), 'Fix schedules in agent.ts: `{ name, message, every: "15m" }` or `{ name, message, daily: "07:30" }`');
  return ok('schedules', schedules.map((s) => s.name).join(', '));
}

export function checkTools(tools: readonly PicoTool<any, any, any>[]): CheckResult {
  if (tools.length === 0) return ok('tools', 'none');
  const problems: string[] = [];
  const names = new Set<string>();
  for (const tool of tools) {
    if (names.has(tool.name)) problems.push(`two tools are named "${tool.name}"`);
    names.add(tool.name);
    if (tool.replay !== 'safe' && tool.replay !== 'unsafe') problems.push(`"${tool.name}" must declare replay: "safe" or "unsafe"`);
    const timeoutMs = typeof tool.approval === 'object' ? tool.approval.timeoutMs : undefined;
    if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      problems.push(`"${tool.name}" approval timeoutMs must be a positive number of milliseconds`);
    }
  }
  if (problems.length > 0) return fail('tools', problems.join('; '), 'Fix the tools in tools/*.ts; defineTool checks these as well');
  return ok('tools', tools.map((t) => t.name).join(', '));
}

// Listed in every prompt, so a long one costs tokens on every request.
const LONG_DESCRIPTION = 200;

/** Loading already validated skills (with their files); this summarizes them and flags what costs every request. */
export function checkSkills(skills: readonly PicoSkill[]): CheckResult {
  if (skills.length === 0) return ok('skills', 'none');
  const long = skills.filter((skill) => skill.description.length > LONG_DESCRIPTION).map((skill) => skill.name);
  const summary = skills.map((skill) => (skill.tools.length > 0 ? `${skill.name} (${skill.tools.map((t) => t.name).join(', ')})` : skill.name)).join(', ');
  if (long.length > 0) {
    return warn('skills', `${summary}; long descriptions: ${long.join(', ')}`, `Every prompt lists each description: keep them under ${LONG_DESCRIPTION} characters, and put details in the SKILL.md body`);
  }
  return ok('skills', summary);
}

/**
 * One line per channel: its own check (such as a token being set), or that it has none. `live` lets a channel call its
 * platform, as Telegram's getMe does; that is free, unlike a model call.
 */
export async function checkChannels(channels: readonly PicoChannel[], live = false): Promise<CheckResult[]> {
  if (channels.length === 0) return [ok('channels', 'none')];
  const results: CheckResult[] = [];
  for (const channel of channels) {
    const name = `channel ${channel.name}`;
    let result: CheckResult;
    try {
      const checked = channel.check ? await channel.check({ live }) : { status: 'ok' as const, message: 'no check of its own' };
      result = { name, ...checked };
    } catch (error) {
      result = fail(name, `check failed: ${errorText(error)}`);
    }
    if (result.status === 'ok' && channel.allow !== 'anyone' && channel.allow.length === 0) {
      result = warn(name, `${result.message}; no addresses are allowed`, 'Add chat ids to allow; a refused chat is told its id');
    }
    results.push(result);
  }
  return results;
}

/**
 * Each subagent with its model and tools. A subagent with a model of its own gets the model checks, and a credentials
 * check when its provider is not the agent's (whose credentials are checked already).
 */
export async function checkSubagents(subagents: readonly PicoSubagent[], agentModel: string | undefined, models: Models): Promise<CheckResult> {
  if (subagents.length === 0) return ok('subagents', 'none');
  const parts: string[] = [];
  const problems: CheckResult[] = [];
  const agentProvider = agentModel?.split('/')[0];
  for (const subagent of subagents) {
    const model = subagent.model ?? agentModel ?? 'the agent\'s model';
    const tools = subagent.tools.length > 0 ? subagent.tools.map((t) => t.name).join(', ') : 'no tools';
    parts.push(`${subagent.name} (${model}; ${tools})`);
    if (!subagent.model) continue;
    const modelResult = checkModel(subagent.model, models);
    if (modelResult.status !== 'ok') problems.push({ ...modelResult, message: `${subagent.name}: ${modelResult.message}` });
    const provider = subagent.model.split('/')[0]!;
    if (modelResult.status === 'fail' || provider === agentProvider) continue;
    const credentials = await checkCredentials(provider, models);
    if (credentials.status !== 'ok') problems.push({ ...credentials, message: `${subagent.name}: ${credentials.message}` });
  }
  const summary = parts.join(', ');
  const worst = problems.find((p) => p.status === 'fail') ?? problems.find((p) => p.status === 'warn');
  if (!worst) return ok('subagents', summary);
  const message = `${summary}; ${problems.map((p) => p.message).join('; ')}`;
  return worst.status === 'fail' ? fail('subagents', message, worst.fix) : warn('subagents', message, worst.fix);
}

// --- All checks ---

export interface DoctorOptions {
  /** The agent directory, already resolved (with src/) as `pico dev` does. */
  readonly dir: string;
  /** Where the SQLite store goes; default `.pico/<agent name>.sqlite` in `storageDir`. */
  readonly storage?: string;
  readonly storageDir?: string;
  /** Overrides the agent's model, as `--model` does. */
  readonly model?: string;
  /** Make one real model request. */
  readonly live?: boolean;
  /** Default: pi-ai's built-in providers, with credentials from `pico login` and the environment. */
  readonly models?: Models;
  readonly nodeVersion?: string;
}

/** Run every check in order. Checks that depend on an earlier one that failed are skipped. */
export async function runDoctor(options: DoctorOptions): Promise<CheckResult[]> {
  const { dir } = options;
  const results: CheckResult[] = [checkNode(options.nodeVersion)];
  const file = checkAgentFile(dir);
  results.push(file);
  if (file.status === 'fail') return results;

  const { result: loaded, agent } = await checkLoad(dir);
  results.push(loaded, await checkServices(dir));

  const models = options.models ?? builtinModels({ credentials: new FileCredentialStore() });
  const model = options.model ?? (agent ? `${agent.model.provider}/${agent.model.modelId}` : undefined);
  if (model === undefined) {
    results.push(skip('model', 'the agent does not load'), skip('credentials', 'the agent does not load'));
  } else {
    const modelResult = checkModel(model, models);
    results.push(modelResult);
    if (modelResult.status === 'fail') results.push(skip('credentials', 'the model is not valid'));
    else results.push(await checkCredentials(parseModel(model).provider, models));
  }

  if (agent) {
    const storage = options.storage ?? join(options.storageDir ?? join(dir, '.pico'), `${agent.name}.sqlite`);
    results.push(await checkStorage(storage), checkSchedules(agent.schedules), checkTools(agent.tools), checkSkills(agent.skills));
    results.push(...(await checkChannels(agent.channels, options.live)));
    results.push(await checkSubagents(agent.subagents, model, models));
  } else {
    for (const name of ['storage', 'schedules', 'tools', 'skills', 'channels', 'subagents']) results.push(skip(name, 'the agent does not load'));
  }

  if (options.live) {
    const ready = model !== undefined && results.every((r) => r.status !== 'fail');
    results.push(ready ? await checkLive(model, models) : skip('live call', 'fix the failures above first'));
  }
  return results;
}

// --- Helpers ---

/** The candidate nearest to `word` by edit distance, if it is close enough to be a likely typo. */
export function closest(word: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Math.max(2, Math.floor(word.length / 3)) + 1;
  for (const candidate of candidates) {
    const d = distance(word.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}
