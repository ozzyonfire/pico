import { defineState } from '../../../src/index.ts';

export const Counter = defineState<{ count: number }>({ name: 'upgrade.counter', version: 1, initial: () => ({ count: 0 }) });
export const Policy = defineState<{ allowWrites: boolean }>({
  name: 'upgrade.policy',
  version: 1,
  initial: () => ({ allowWrites: false }),
  scope: 'agent',
});
