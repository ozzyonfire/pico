// File discovery (Node only): an agent directory is
//
//   agent.ts          default export: defineAgent({ name, model, ... })     required
//   instructions.md   the agent's instructions                               optional
//   tools/*.ts        default export: defineTool({ ... }), one per file      optional
//   services.ts       default export: () => services, for `pico dev`         optional (loadServices)
//
// Discovery is deterministic (files sorted by name), and every problem is reported with the file it is in, all at once.
// In tools/, files starting with "_" or "." are helpers and are skipped, as are tests and declaration files.

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type AgentDefinition, defineAgent, isAgentDefinition, toConfig } from './agent.ts';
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
  const toolSources = new Map<string, string>(tools.map((tool) => [tool.name, rel(agentPath)]));
  const toolsDir = join(root, 'tools');
  const toolsKind = await exists(toolsDir);
  if (toolsKind === 'file') issues.push({ path: 'tools', message: 'must be a directory' });
  if (toolsKind === 'dir') {
    const files = (await readdir(toolsDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && isModule(entry.name) && !isSkipped(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const file of files) {
      const path = join(toolsDir, file);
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
      const other = toolSources.get(tool.name);
      if (other) {
        issues.push({ path: rel(path), message: `tool name "${tool.name}" is already used in ${other}` });
        continue;
      }
      toolSources.set(tool.name, rel(path));
      tools.push(tool);
    }
  }

  if (issues.length > 0) throw new AgentLoadError(root, issues);
  try {
    return defineAgent({ ...config, instructions, tools });
  } catch (error) {
    throw new AgentLoadError(root, [{ path: rel(agentPath), message: error instanceof Error ? error.message : String(error) }]);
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
