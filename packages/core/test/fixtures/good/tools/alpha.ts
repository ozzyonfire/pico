import { defineTool } from '../../../../src/index.ts';
import { obj } from '../../../../src/schema.ts';

export default defineTool({
  name: 'alpha',
  description: 'First alphabetically',
  parameters: obj({}),
  replay: 'safe',
  execute: async () => ({}),
});
