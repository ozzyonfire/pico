import { describe, expect, it } from 'vitest';
import { defineAgent, defineTool } from './index.js';

describe('declarations', () => {
  it('preserves agent configuration', () => {
    const agent = { name: 'test', model: 'provider/model' };
    expect(defineAgent(agent)).toBe(agent);
  });
  it('rejects empty names', () => {
    expect(() => defineAgent({ name: '', model: 'test' })).toThrow();
  });
  it('preserves tool execution', async () => {
    const tool = defineTool({ description: 'Echo', execute: async (input: string) => input });
    expect(await tool.execute('hello')).toBe('hello');
  });
});
