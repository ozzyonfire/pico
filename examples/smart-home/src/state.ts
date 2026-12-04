import { defineState } from '@pico-agent/core';

// Both are about the household, not one chat, so every conversation shares them (scope: 'agent').

/** Whether the agent may change devices. Read-only until the household opts in. */
export const HomePolicy = defineState<{ allowWrites: boolean }>({
  name: 'smart-home.policy',
  version: 1,
  initial: () => ({ allowWrites: false }),
  scope: 'agent',
});

type Reading = Record<string, string | number | boolean>;

/** The device states the agent last saw. A dashboard can watch this without parsing the transcript. */
export const HomeSnapshot = defineState<{ devices: Record<string, { name: string; state: Reading }> }>({
  name: 'smart-home.snapshot',
  version: 1,
  initial: () => ({ devices: {} }),
  scope: 'agent',
});
