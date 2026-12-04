import { defineTool } from '../../../../src/index.ts';
import { obj } from '../../../../src/schema.ts';

export default defineTool({ name: 'same', description: 'Duplicate name', parameters: obj({}), replay: 'safe', execute: async () => ({}) });
