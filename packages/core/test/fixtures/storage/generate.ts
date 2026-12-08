// Writes a store with the Pi version installed now, for the upgrade test (src/upgrade.test.ts):
//
//   node --disable-warning=ExperimentalWarning test/fixtures/storage/generate.ts
//
// Run it before bumping Pi, and commit the new pi-<version>.sqlite, so every later version is tested against it.

import { createRequire } from 'node:module';
import { rm } from 'node:fs/promises';
import { defineAgent, startAgent } from '../../../src/index.ts';
import { answer, scriptedModels } from '../../../src/testing.ts';
import { Counter, Policy } from './states.ts';

const require = createRequire(import.meta.url);
const { version } = require('@earendil-works/pi-durable/package.json') as { version: string };
const path = new URL(`pi-${version}.sqlite`, import.meta.url).pathname;
await rm(path, { force: true });

const scripted = scriptedModels([answer('main answer'), answer('alice answer')]);
const running = await startAgent(defineAgent({ name: 'upgrade', model: scripted.model, instructions: 'Be brief.' }), {
  storage: { sqlite: path },
  models: scripted.models,
});
await running.ask('hello from main');
const alice = await running.conversation('alice');
await alice.ask('hello from alice');
await alice.update(Counter, (c) => {
  c.count = 3;
});
await running.update(Policy, (p) => {
  p.allowWrites = true;
});
await running.close();
console.log(`wrote ${path}`);
