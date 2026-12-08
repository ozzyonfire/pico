// Stores written by earlier Pi versions must open with the installed one, keeping their conversations, keys and state.
// Fixtures come from test/fixtures/storage/generate.ts, run before each Pi bump.

import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Counter, Policy } from '../test/fixtures/storage/states.ts';
import { defineAgent, startAgent } from './index.ts';
import { answer, scriptedModels } from './testing.ts';

const fixtures = fileURLToPath(new URL('../test/fixtures/storage/', import.meta.url));
const stores = (await readdir(fixtures)).filter((file) => file.endsWith('.sqlite')).sort();

describe('stores from earlier Pi versions', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-upgrade-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('has at least one fixture', () => {
    expect(stores.length).toBeGreaterThan(0);
  });

  it.each(stores)('opens %s and carries on', async (file) => {
    const path = join(dir, file);
    await copyFile(join(fixtures, file), path); // a copy: opening it upgrades it in place
    const userTurns: number[] = [];
    const scripted = scriptedModels([
      (ctx) => {
        userTurns.push(ctx.messages.filter((m) => m.role === 'user').length);
        return answer('still here');
      },
    ]);
    const running = await startAgent(defineAgent({ name: 'upgrade', model: scripted.model, instructions: 'Be brief.' }), {
      storage: { sqlite: path },
      models: scripted.models,
    });
    expect(await running.conversations()).toEqual(['alice']);
    expect(await running.read(Policy)).toEqual({ allowWrites: true });
    const alice = await running.conversation('alice');
    expect(await alice.read(Counter)).toEqual({ count: 3 });
    expect(await running.read(Counter)).toEqual({ count: 0 });
    expect(await alice.ask('still there?')).toEqual({ status: 'done', text: 'still here' });
    expect(userTurns).toEqual([2]); // alice's earlier turn survived
    await running.close();
  });
});
