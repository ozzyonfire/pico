// File discovery (Node only): an agent directory is
//
//   agent.ts          default export: defineAgent({ name, model, ... })     required
//   instructions.md   the agent's instructions                               optional
//   tools/*.ts        default export: defineTool({ ... }), one per file      optional
//   skills/<name>/SKILL.md        frontmatter name/description, then the instructions   optional
//   skills/<name>/tools/*.ts      the skill's tools, as tools/*.ts                      optional
//   subagents/<name>/AGENT.md     frontmatter description (and name, model, tools), then the instructions   optional
//   subagents/<name>/tools/*.ts   the subagent's own tools, as tools/*.ts                                    optional
//   hooks.ts          default export: defineHooks({ ... })                   optional
//   channels/*.ts     default export: defineChannel (or telegram({ ... })), one per file   optional
//   services.ts       default export: () => services, for `pico dev`         optional (loadServices)
//
// Discovery is deterministic (files sorted by name), and every problem is reported with the file it is in, all at once.
// In tools/ and channels/, files starting with "_" or "." are helpers and are skipped, as are tests and declaration files; so are
// directories in skills/ and subagents/ starting with "_" or ".".

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type AgentDefinition, defineAgent, isAgentDefinition, toConfig } from './agent.ts';
import { isPicoChannel, type PicoChannel } from './channel.ts';
import { defineSkill, type PicoSkill, parseSkillFile } from './skill.ts';
import { defineSubagent, type PicoSubagent } from './subagent.ts';
import { type AgentHooks, isAgentHooks } from './hooks.ts';
import { isPicoTool, type PicoTool, type Services } from './tool.ts';

export interface LoadIssue {
  /** Relative to the agent directory. */
  readonly path: string;
  readonly message: string;
}

export class AgentLoadError extends Error {
  readonly issues: readonly LoadIssue[];
  constructor(dir: string, issues: readonly LoadIssue[]) {
    super(`Could not load the agent in ${dir}:\n${issues.map((i) => `  ${i.path}: ${i.message}`).join('\n')}`);
    this.name = 'AgentLoadError';
    this.issues = issues;
  }
}

const MODULE_EXTENSIONS = ['.ts', '.mts', '.js', '.mjs'];
const AGENT_FILES = MODULE_EXTENSIONS.map((ext) => `agent${ext}`);
const SERVICES_FILES = MODULE_EXTENSIONS.map((ext) => `services${ext}`);
const HOOKS_FILES = MODULE_EXTENSIONS.map((ext) => `hooks${ext}`);

const isModule = (file: string) => MODULE_EXTENSIONS.some((ext) => file.endsWith(ext));
const isSkipped = (file: string) =>
  file.startsWith('_') || file.startsWith('.') || /\.(test|spec)\.[mc]?[jt]s$/.test(file) || /\.d\.[mc]?ts$/.test(file);

async function exists(path: string): Promise<'file' | 'dir' | undefined> {
  try {
    const s = await stat(path);
    return s.isDirectory() ? 'dir' : s.isFile() ? 'file' : undefined;
  } catch {
    return undefined;
  }
}

async function importDefault(path: string): Promise<{ value: unknown } | { error: string }> {
  try {
    const module = await import(pathToFileURL(path).href);
    return { value: module.default };
  } catch (error) {
    return { error: `failed to import: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Load the agent in `dir` (a path, or a `file:` URL such as `new URL('.', import.meta.url)`). */
export async function loadAgent(dir: string | URL): Promise<AgentDefinition> {
  const root = typeof dir === 'string' ? dir : fileURLToPath(dir);
  const issues: LoadIssue[] = [];
  const rel = (path: string) => relative(root, path) || '.';

  // agent.ts
  const agentFiles = [];
  for (const file of AGENT_FILES) if ((await exists(join(root, file))) === 'file') agentFiles.push(file);
  if (agentFiles.length === 0) throw new AgentLoadError(root, [{ path: '.', message: `no agent file (${AGENT_FILES.join(', ')})` }]);
  if (agentFiles.length > 1) {
    throw new AgentLoadError(root, [{ path: '.', message: `more than one agent file: ${agentFiles.join(', ')}` }]);
  }
  const agentPath = join(root, agentFiles[0]!);
  const imported = await importDefault(agentPath);
  if ('error' in imported) throw new AgentLoadError(root, [{ path: rel(agentPath), message: imported.error }]);
  if (!isAgentDefinition(imported.value)) {
    throw new AgentLoadError(root, [{ path: rel(agentPath), message: 'default export must be defineAgent({ ... })' }]);
  }
  const config = toConfig(imported.value);

  // instructions.md
  let instructions = config.instructions;
  const instructionsPath = join(root, 'instructions.md');
  if ((await exists(instructionsPath)) === 'file') {
    if (instructions !== undefined) {
      issues.push({ path: 'instructions.md', message: `${rel(agentPath)} also sets instructions; keep them in one place` });
    } else {
      instructions = await readFile(instructionsPath, 'utf8');
      if (!instructions.trim()) issues.push({ path: 'instructions.md', message: 'is empty' });
    }
  }

  // tools/*.ts
  const tools: PicoTool<any, any, any>[] = [...(config.tools ?? [])];
  // Tool names are unique across the agent and its skills, so one map serves both.
  const toolSources = new Map<string, string>(tools.map((tool) => [tool.name, rel(agentPath)]));
  for (const skill of config.skills ?? []) for (const tool of skill.tools) toolSources.set(tool.name, rel(agentPath));
  tools.push(...(await loadTools(join(root, 'tools'), rel, toolSources, issues)));

  // skills/<name>/SKILL.md
  const skills: PicoSkill[] = [...(config.skills ?? [])];
  const skillSources = new Map<string, string>(skills.map((skill) => [skill.name, rel(agentPath)]));
  const skillsDir = join(root, 'skills');
  const skillsKind = await exists(skillsDir);
  if (skillsKind === 'file') issues.push({ path: 'skills', message: 'must be a directory' });
  if (skillsKind === 'dir') {
    const dirs = (await readdir(skillsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
    for (const dir of dirs) {
      const skill = await loadSkill(join(skillsDir, dir), dir, rel, toolSources, issues);
      if (!skill) continue;
      const other = skillSources.get(skill.name);
      if (other) {
        issues.push({ path: rel(join(skillsDir, dir)), message: `skill name "${skill.name}" is already used in ${other}` });
        continue;
      }
      skillSources.set(skill.name, rel(join(skillsDir, dir, 'SKILL.md')));
      skills.push(skill);
    }
  }

  // subagents/<name>/AGENT.md
  const subagents: PicoSubagent[] = [...(config.subagents ?? [])];
  const subagentSources = new Map<string, string>(subagents.map((subagent) => [subagent.name, rel(agentPath)]));
  const shared = new Map([...tools, ...skills.flatMap((skill) => skill.tools)].map((tool) => [tool.name, tool]));
  for (const dir of await subdirectories(join(root, 'subagents'), rel, issues)) {
    const subagent = await loadSubagent(join(root, 'subagents', dir), dir, rel, toolSources, shared, issues);
    if (!subagent) continue;
    const other = subagentSources.get(subagent.name);
    if (other) {
      issues.push({ path: rel(join(root, 'subagents', dir)), message: `subagent name "${subagent.name}" is already used in ${other}` });
      continue;
    }
    subagentSources.set(subagent.name, rel(join(root, 'subagents', dir, 'AGENT.md')));
    subagents.push(subagent);
  }

  // hooks.ts
  let on: AgentHooks | undefined = config.on;
  const hooksFiles = [];
  for (const file of HOOKS_FILES) if ((await exists(join(root, file))) === 'file') hooksFiles.push(file);
  if (hooksFiles.length > 1) issues.push({ path: '.', message: `more than one hooks file: ${hooksFiles.join(', ')}` });
  if (hooksFiles.length === 1) {
    const path = join(root, hooksFiles[0]!);
    const result = await importDefault(path);
    if ('error' in result) issues.push({ path: rel(path), message: result.error });
    else if (!isAgentHooks(result.value)) issues.push({ path: rel(path), message: 'default export must be defineHooks({ ... })' });
    else if (Object.keys(config.on ?? {}).length > 0) issues.push({ path: rel(path), message: `${rel(agentPath)} also sets on; keep hooks in one place` });
    else on = result.value;
  }

  // channels/*.ts
  const channels: PicoChannel[] = [...(config.channels ?? [])];
  const channelSources = new Map<string, string>(channels.map((channel) => [channel.name, rel(agentPath)]));
  for (const path of await moduleFiles(join(root, 'channels'), rel, issues)) {
    const result = await importDefault(path);
    if ('error' in result) issues.push({ path: rel(path), message: result.error });
    else if (!isPicoChannel(result.value)) issues.push({ path: rel(path), message: 'default export must be defineChannel({ ... }), such as telegram({ allow })' });
    else if (channelSources.has(result.value.name)) {
      issues.push({ path: rel(path), message: `channel name "${result.value.name}" is already used in ${channelSources.get(result.value.name)}` });
    } else {
      channelSources.set(result.value.name, rel(path));
      channels.push(result.value);
    }
  }

  if (issues.length > 0) throw new AgentLoadError(root, issues);
  try {
    return defineAgent({ ...config, instructions, tools, skills, subagents, on, channels });
  } catch (error) {
    throw new AgentLoadError(root, [{ path: rel(agentPath), message: error instanceof Error ? error.message : String(error) }]);
  }
}

/** The defineTool files in `dir` (tools/*.ts), sorted by file name. `sources` maps names taken so far to their files. */
async function loadTools(
  dir: string,
  rel: (path: string) => string,
  sources: Map<string, string>,
  issues: LoadIssue[],
): Promise<PicoTool<any, any, any>[]> {
  const tools: PicoTool<any, any, any>[] = [];
  for (const path of await moduleFiles(dir, rel, issues)) {
    const result = await importDefault(path);
    if ('error' in result) {
      issues.push({ path: rel(path), message: result.error });
      continue;
    }
    if (!isPicoTool(result.value)) {
      issues.push({ path: rel(path), message: 'default export must be defineTool({ ... }); prefix helper files with "_"' });
      continue;
    }
    const tool = result.value;
    const other = sources.get(tool.name);
    if (other) {
      issues.push({ path: rel(path), message: `tool name "${tool.name}" is already used in ${other}` });
      continue;
    }
    sources.set(tool.name, rel(path));
    tools.push(tool);
  }
  return tools;
}

/** The module files in `dir`, sorted by name, without helpers and tests. */
async function moduleFiles(dir: string, rel: (path: string) => string, issues: LoadIssue[]): Promise<string[]> {
  const kind = await exists(dir);
  if (kind === 'file') issues.push({ path: rel(dir), message: 'must be a directory' });
  if (kind !== 'dir') return [];
  return (await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && isModule(entry.name) && !isSkipped(entry.name))
    .map((entry) => join(dir, entry.name))
    .sort();
}

/** One skill directory: SKILL.md and its optional tools/. Undefined (with issues) when it does not load. */
async function loadSkill(
  dir: string,
  dirName: string,
  rel: (path: string) => string,
  toolSources: Map<string, string>,
  issues: LoadIssue[],
): Promise<PicoSkill | undefined> {
  const path = join(dir, 'SKILL.md');
  const before = issues.length;
  const tools = await loadTools(join(dir, 'tools'), rel, toolSources, issues);
  if ((await exists(path)) !== 'file') {
    issues.push({ path: rel(dir), message: 'has no SKILL.md' });
    return undefined;
  }
  let parsed: ReturnType<typeof parseSkillFile>;
  try {
    parsed = parseSkillFile(await readFile(path, 'utf8'));
  } catch (error) {
    issues.push({ path: rel(path), message: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
  const { fields, body } = parsed;
  // The directory names the skill; a name in the frontmatter must agree, so the two never drift apart.
  const name = fields.name ?? dirName;
  if (name !== dirName) {
    issues.push({ path: rel(path), message: `name "${name}" must match its directory, "${dirName}"` });
    return undefined;
  }
  const unknown = Object.keys(fields).filter((key) => key !== 'name' && key !== 'description');
  if (unknown.length > 0) issues.push({ path: rel(path), message: `unknown frontmatter: ${unknown.join(', ')} (expected name, description)` });
  if (fields.description === undefined) issues.push({ path: rel(path), message: 'frontmatter needs a description: line' });
  if (issues.length > before) return undefined;
  try {
    return defineSkill({ name, description: fields.description!, instructions: body, tools });
  } catch (error) {
    issues.push({ path: rel(path), message: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

/** The directories in `dir` that are not helpers (starting with "_" or "."), sorted; none when it does not exist. */
async function subdirectories(dir: string, rel: (path: string) => string, issues: LoadIssue[]): Promise<string[]> {
  const kind = await exists(dir);
  if (kind === 'file') issues.push({ path: rel(dir), message: 'must be a directory' });
  if (kind !== 'dir') return [];
  return (await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

const SUBAGENT_FIELDS = ['name', 'description', 'model', 'tools'];

/**
 * One subagent directory: AGENT.md and its optional tools/. AGENT.md is a SKILL.md with more frontmatter: `model`, and
 * `tools`, a comma-separated list of the agent's own tools (or its skills') that the subagent may use too. Its own
 * tools come from its tools/ directory, with names unique across the agent, so a name always means one tool.
 */
async function loadSubagent(
  dir: string,
  dirName: string,
  rel: (path: string) => string,
  toolSources: Map<string, string>,
  shared: ReadonlyMap<string, PicoTool<any, any, any>>,
  issues: LoadIssue[],
): Promise<PicoSubagent | undefined> {
  const path = join(dir, 'AGENT.md');
  const before = issues.length;
  const own = await loadTools(join(dir, 'tools'), rel, toolSources, issues);
  if ((await exists(path)) !== 'file') {
    issues.push({ path: rel(dir), message: 'has no AGENT.md' });
    return undefined;
  }
  let parsed: ReturnType<typeof parseSkillFile>;
  try {
    parsed = parseSkillFile(await readFile(path, 'utf8'));
  } catch (error) {
    issues.push({ path: rel(path), message: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
  const { fields, body } = parsed;
  const name = fields.name ?? dirName;
  if (name !== dirName) {
    issues.push({ path: rel(path), message: `name "${name}" must match its directory, "${dirName}"` });
    return undefined;
  }
  const unknown = Object.keys(fields).filter((key) => !SUBAGENT_FIELDS.includes(key));
  if (unknown.length > 0) issues.push({ path: rel(path), message: `unknown frontmatter: ${unknown.join(', ')} (expected ${SUBAGENT_FIELDS.join(', ')})` });
  if (fields.description === undefined) issues.push({ path: rel(path), message: 'frontmatter needs a description: line' });
  const borrowed: PicoTool<any, any, any>[] = [];
  for (const toolName of (fields.tools ?? '').split(',').map((t) => t.trim()).filter(Boolean)) {
    const tool = shared.get(toolName);
    if (tool) borrowed.push(tool);
    else issues.push({ path: rel(path), message: `tools: "${toolName}" is not a tool of the agent (known: ${[...shared.keys()].join(', ') || 'none'})` });
  }
  if (issues.length > before) return undefined;
  try {
    return defineSubagent({ name, description: fields.description!, instructions: body, model: fields.model, tools: [...borrowed, ...own] });
  } catch (error) {
    issues.push({ path: rel(path), message: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

/** What services.ts default-exports: the services, or a function that builds them (called once per start). */
export type ServicesFactory = Services | (() => Services | Promise<Services>);

/**
 * Build the services an agent directory's services.ts provides, for running it without code of its own (`pico dev`).
 * Undefined when there is no services.ts, or it has no default export (one that only declares the `Services` type).
 */
export async function loadServices(dir: string | URL): Promise<Services | undefined> {
  const root = typeof dir === 'string' ? dir : fileURLToPath(dir);
  const found = [];
  for (const file of SERVICES_FILES) if ((await exists(join(root, file))) === 'file') found.push(file);
  if (found.length === 0) return undefined;
  if (found.length > 1) throw new AgentLoadError(root, [{ path: '.', message: `more than one services file: ${found.join(', ')}` }]);
  const path = join(root, found[0]!);
  const imported = await importDefault(path);
  if ('error' in imported) throw new AgentLoadError(root, [{ path: rel(root, path), message: imported.error }]);
  const value = imported.value;
  if (value === undefined) return undefined;
  try {
    const services = typeof value === 'function' ? await (value as () => unknown)() : value;
    if (typeof services !== 'object' || services === null) throw new Error('must be an object, or a function returning one');
    return services as Services;
  } catch (error) {
    throw new AgentLoadError(root, [{ path: rel(root, path), message: `default export ${error instanceof Error ? error.message : String(error)}` }]);
  }
}

function rel(root: string, path: string): string {
  return relative(root, path) || '.';
}
