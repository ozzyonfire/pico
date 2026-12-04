import { defineTool } from '../../../../src/index.ts';
import { obj } from '../../../../src/schema.ts';
import { suffix } from './_helper.ts';

export default defineTool({
  name: 'zeta',
  description: `Last alphabetically${suffix}`,
  parameters: obj({}),
  replay: 'unsafe',
  execute: async () => ({}),
});
