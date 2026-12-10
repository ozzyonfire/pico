import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadAgent } from '../load.ts';
import { startAgent } from '../runtime.ts';
import { answer, scriptedModels, toolCalls } from '../testing.ts';
import { projectRoot, resolveAgentDir } from './dev.ts';
import { createProject } from './new.ts';

const CORE = fileURLToPath(new URL('../..', import.meta.url));

describe('pico new', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-new-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates a project whose agent loads and runs', async () => {
    const root = join(dir, 'My Agent');
    const files = await createProject(root);
    expect(files).toContain('src/tools/get-time.ts');

    // Stand in for `pnpm install`: link this package where the project expects it.
    await mkdir(join(root, 'node_modules', '@pico-agent'), { recursive: true });
    await symlink(CORE, join(root, 'node_modules', '@pico-agent', 'core'));

    expect(resolveAgentDir(root)).toBe(join(root, 'src'));
    expect(projectRoot(join(root, 'src'))).toBe(root);
    const agent = await loadAgent(resolveAgentDir(root));
    expect(agent.name).toBe('my-agent');
    expect(agent.tools.map((t) => t.name)).toEqual(['get_time']);
    expect(agent.skills.map((s) => s.name)).toEqual(['meeting-times']);

    const scripted = scriptedModels([toolCalls(['get_time', { timeZone: 'Asia/Tokyo' }]), answer('Late.')]);
    const running = await startAgent(agent, { model: scripted.model, models: scripted.models, storage: 'memory' });
    expect(await running.ask('time?')).toEqual({ status: 'done', text: 'Late.' });
    await running.close();
  });

  it('refuses a directory that is not empty', async () => {
    await writeFile(join(dir, 'x'), '');
    await expect(createProject(dir)).rejects.toThrow(/not empty/);
  });

  it('refuses a name that is not a valid agent name', async () => {
    await expect(createProject(join(dir, 'ok'), { name: 'Bad Name' })).rejects.toThrow(/not a valid agent name/);
  });
});
