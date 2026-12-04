// M0 checklist (docs/roadmap.md): tool execution, persisted sessions, document watches, restart recovery.

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { MemoryStorage, type Report } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HomePolicy, HomeSnapshot, openSmartHome } from '../src/agent.ts';
import { SimulatedHome } from '../src/home.ts';
import { context, scriptedModels, transcript } from './support.ts';

const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: 'toolUse' });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pico-spike-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('tool execution', () => {
  it('runs a read tool and answers from its result', async () => {
    const home = new SimulatedHome();
    const { models, model } = scriptedModels([
      toolUse(fauxToolCall('get_device_state', { id: 'climate.hallway' })),
      fauxAssistantMessage('The hallway is 20.5°C.'),
    ]);
    const { harness, root } = await openSmartHome({ storage: new MemoryStorage(), models, model, home, context });

    const settled = await (await root.submit({ type: 'input', content: 'How warm is the hallway?' }, context)).wait(context);

    expect(settled.status).toBe('done');
    expect(home.calls.get).toBe(1);
    const lines = await transcript(root);
    expect(lines.find((l) => l.role === 'toolResult')).toMatchObject({ isError: false, text: expect.stringContaining('20.5') });
    expect(lines.at(-1)).toMatchObject({ role: 'assistant', text: 'The hallway is 20.5°C.' });
    await harness.close(context);
  });

  it('blocks writes under the default read-only policy, and allows them after opt-in', async () => {
    const home = new SimulatedHome();
    const { models, model } = scriptedModels([
      toolUse(fauxToolCall('set_light', { id: 'light.kitchen', on: true })),
      fauxAssistantMessage('I am not allowed to.'),
      toolUse(fauxToolCall('set_light', { id: 'light.kitchen', on: true })),
      fauxAssistantMessage('Done.'),
    ]);
    const { harness, root } = await openSmartHome({ storage: new MemoryStorage(), models, model, home, context });

    await (await root.submit({ type: 'input', content: 'Kitchen light on' }, context)).wait(context);
    expect(home.calls.set).toBe(0);
    expect((await transcript(root)).find((l) => l.role === 'toolResult')).toMatchObject({
      isError: true,
      text: expect.stringContaining('read-only'),
    });

    await root.commit(async (tx) => {
      (await tx.doc(HomePolicy, root.id)).allowWrites = true;
    }, context);
    await (await root.submit({ type: 'input', content: 'Kitchen light on, please' }, context)).wait(context);
    expect(home.calls.set).toBe(1);
    expect((await home.get('light.kitchen'))?.state.on).toBe(true);
    await harness.close(context);
  });
});

describe('persisted sessions', () => {
  it('keeps the transcript and app documents across close and reopen (SQLite)', async () => {
    const db = join(dir, 'session.sqlite');
    {
      const { models, model } = scriptedModels([toolUse(fauxToolCall('list_devices', {})), fauxAssistantMessage('4 devices.')]);
      const { harness, root } = await openSmartHome({ storage: await openNodeSqliteStorage(db), models, model, home: new SimulatedHome(), context });
      await (await root.submit({ type: 'input', content: 'What is in the house?' }, context)).wait(context);
      await harness.close(context);
    }
    {
      const { models, model } = scriptedModels([]);
      const { harness, root } = await openSmartHome({ storage: await openNodeSqliteStorage(db), models, model, home: new SimulatedHome(), context });
      const lines = await transcript(root);
      expect(lines.map((l) => l.role)).toEqual(['user', 'system', 'assistant', 'toolResult', 'assistant']);
      expect(lines.at(-1)?.text).toBe('4 devices.');
      const snapshot = await harness.snapshot(HomeSnapshot, root.id, context);
      expect(Object.keys(snapshot?.devices ?? {})).toHaveLength(4);
      await harness.close(context);
    }
  });

  it('deduplicates a retried submission by requestId', async () => {
    const { models, model } = scriptedModels([fauxAssistantMessage('Hi.')]);
    const { harness, root } = await openSmartHome({ storage: new MemoryStorage(), models, model, home: new SimulatedHome(), context });
    const first = await root.submit({ type: 'input', content: 'Hello', requestId: 'req-1' }, context);
    const again = await root.submit({ type: 'input', content: 'Hello', requestId: 'req-1' }, context);
    expect(again.id).toBe(first.id);
    await first.wait(context);
    expect((await transcript(root)).filter((l) => l.role === 'user')).toHaveLength(1);
    await harness.close(context);
  });
});

describe('document watches', () => {
  it('delivers app document changes made by tools', async () => {
    const { models, model } = scriptedModels([
      toolUse(fauxToolCall('get_device_state', { id: 'light.living_room' })),
      fauxAssistantMessage('On.'),
    ]);
    const { harness, root } = await openSmartHome({ storage: new MemoryStorage(), models, model, home: new SimulatedHome(), context });
    // The document must exist before it can be watched; watchDoc does not create it.
    await root.commit(async (tx) => void (await tx.doc(HomeSnapshot, root.id)), context);
    const watch = await harness.watchDoc(HomeSnapshot, root.id, context);
    if (!watch) throw new Error('expected a watch');
    const seen: string[][] = [];
    watch.start(async (call) => {
      if (call.kind === 'value') seen.push(Object.keys(call.value.devices));
    });

    await (await root.submit({ type: 'input', content: 'Living room?' }, context)).wait(context);
    await watch.stop();

    expect(seen).toContainEqual(['light.living_room']);
    await harness.close(context);
  });
});

describe('restart recovery (SIGKILL mid-tool)', () => {
  const child = fileURLToPath(new URL('./crash-child.ts', import.meta.url));

  async function crashDuringTool(db: string, mode: 'get' | 'set') {
    const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', child, db, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk) => (stderr += chunk));
    await new Promise<void>((resolve, reject) => {
      proc.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('IN_TOOL')) resolve();
      });
      proc.on('exit', (code) => reject(new Error(`child exited early (${code}): ${stderr}`)));
    });
    proc.kill('SIGKILL');
    await new Promise((resolve) => proc.once('exit', resolve));
  }

  async function recover(db: string) {
    const home = new SimulatedHome();
    const reports: Report[] = [];
    const { models, model } = scriptedModels([fauxAssistantMessage('Recovered.')]);
    const { harness, root } = await openSmartHome({
      storage: await openNodeSqliteStorage(db),
      models,
      model,
      home,
      context,
      onReport: (r) => reports.push(r),
    });
    harness.resume();
    // The same requestId finds the submission the dead process admitted.
    const settled = await (await root.submit({ type: 'input', content: 'Go', requestId: 'crash-1' }, context)).wait(context);
    const lines = await transcript(root);
    await harness.close(context);
    return { home, settled, lines, reports };
  }

  it('reruns a replay-safe read after the process dies', async () => {
    const db = join(dir, 'crash-get.sqlite');
    await crashDuringTool(db, 'get');
    const { home, settled, lines } = await recover(db);

    expect(settled.status).toBe('done');
    expect(home.calls.get).toBe(1); // ran again in the new process
    expect(lines.filter((l) => l.role === 'user')).toHaveLength(1);
    expect(lines.find((l) => l.role === 'toolResult')).toMatchObject({ isError: false });
    expect(lines.at(-1)?.text).toBe('Recovered.');
  }, 30_000);

  it('does not rerun an unsafe write; the model sees it as interrupted', async () => {
    const db = join(dir, 'crash-set.sqlite');
    await crashDuringTool(db, 'set');
    const { home, settled, lines, reports } = await recover(db);

    expect(settled.status).toBe('done');
    expect(home.calls.set).toBe(0); // never silently retried
    expect(lines.find((l) => l.role === 'toolResult')).toMatchObject({
      isError: true,
      text: expect.stringContaining('was interrupted and may have partially run'),
    });
    expect(lines.at(-1)?.text).toBe('Recovered.');
    expect(reports.map((r) => r.kind)).not.toContain('storage_failed');
  }, 30_000);
});
