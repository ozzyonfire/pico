import { defineAgent } from '../../../src/index.ts';
import { obj } from '../../../src/schema.ts';
import { defineTool } from '../../../src/index.ts';

const inline = defineTool({
  name: 'inline',
  description: 'Declared in agent.ts',
  parameters: obj({}),
  replay: 'safe',
  execute: async () => ({}),
});

export default defineAgent({ name: 'good', model: 'faux/model', tools: [inline] });
