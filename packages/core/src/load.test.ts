import { describe, expect, it } from 'vitest';
import { AgentLoadError, loadAgent, loadServices } from './index.ts';

const fixture = (name: string) => new URL(`../test/fixtures/${name}/`, import.meta.url);

describe('loadAgent', () => {
  it('loads agent.ts, instructions.md and tools/ in a fixed order', async () => {
    const agent = await loadAgent(fixture('good'));
    expect(agent.name).toBe('good');
    expect(agent.instructions).toBe('You are a test agent.');
    // agent.ts tools first, then tools/ sorted by file name; _helper.ts is skipped.
    expect(agent.tools.map((t) => t.name)).toEqual(['inline', 'alpha', 'zeta']);
    expect(agent.tools[2]?.description).toBe('Last alphabetically.');
  });

  it('reports every problem with its file', async () => {
    const error = await loadAgent(fixture('broken')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentLoadError);
    expect((error as AgentLoadError).issues).toEqual([
      { path: 'instructions.md', message: 'agent.ts also sets instructions; keep them in one place' },
      { path: 'tools/b.ts', message: 'tool name "same" is already used in tools/a.ts' },
      { path: 'tools/c.ts', message: expect.stringContaining('default export must be defineTool') },
      { path: 'tools/d.ts', message: expect.stringContaining('boom') },
    ]);
  });

  it('requires an agent file', async () => {
    await expect(loadAgent(fixture('empty'))).rejects.toThrow(/no agent file/);
  });
});

describe('loadServices', () => {
  const dir = (name: string) => new URL(`../test/fixtures/services/${name}/`, import.meta.url);

  it('builds services from a factory or takes an object', async () => {
    expect(await loadServices(dir('factory'))).toEqual({ greeting: 'hello' });
    expect(await loadServices(dir('object'))).toEqual({ greeting: 'object' });
  });

  it('is undefined without services.ts or without a default export', async () => {
    expect(await loadServices(fixture('good'))).toBeUndefined();
    expect(await loadServices(dir('types-only'))).toBeUndefined();
  });

  it('reports a factory that returns something else', async () => {
    const error = await loadServices(dir('bad')).catch((e: unknown) => e);
    expect((error as AgentLoadError).issues).toEqual([{ path: 'services.ts', message: expect.stringContaining('must be an object') }]);
  });
});
