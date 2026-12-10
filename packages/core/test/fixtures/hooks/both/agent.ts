import { defineAgent } from '../../../../src/index.ts';

export default defineAgent({ name: 'both', model: 'faux/model', on: { afterRun: () => {} } });
