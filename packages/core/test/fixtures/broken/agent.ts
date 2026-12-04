import { defineAgent } from '../../../src/index.ts';

export default defineAgent({ name: 'broken', model: 'faux/model', instructions: 'Inline instructions.' });
