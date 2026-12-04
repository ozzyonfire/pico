// The smart-home agent written directly against Pi Durable 1.7.0, with no Pico layer. Whatever turns out to be
// boilerplate here is what Pico's conventions (agent.ts, tools/*.ts, instructions.md) should generate.

import type { Context } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  createRegistry,
  defineDoc,
  defineExtension,
  defineTool,
  Harness,
  hook,
  type ModelRef,
  type Report,
  section,
  type Storage,
  ToolTask,
} from '@earendil-works/pi-durable';
import { bool, obj, str } from '@earendil-works/pi-schema';
import type { SimulatedHome } from './home.ts';

// --- Application documents -------------------------------------------------------------------------------------

/** Write policy per conversation. Read-only by default; writes need an explicit opt-in (architecture.md). */
export const HomePolicy = defineDoc<{ allowWrites: boolean }>({
  kind: 'pico.home.policy',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => ({ allowWrites: false }),
  checkpointWhen: () => false,
});

/** The last device states the agent observed: app state a UI can watch without parsing the transcript. */
export const HomeSnapshot = defineDoc<{ devices: Record<string, { name: string; state: Record<string, string | number | boolean> }> }>({
  kind: 'pico.home.snapshot',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => ({ devices: {} }),
  checkpointWhen: () => false,
});

// --- Tools ------------------------------------------------------------------------------------------------------

const text = (value: string) => [{ type: 'text' as const, text: value }];

export function createSmartHomeExtension(home: SimulatedHome) {
  const listDevices = defineTool({
    name: 'list_devices',
    description: 'List every device in the home with its current state.',
    parameters: obj({}),
    replay: 'safe', // a pure read: rerunning after a crash is harmless
    async execute(_args, api, context) {
      const devices = await home.list();
      await api.commit(async (tx) => {
        const snapshot = await tx.doc(HomeSnapshot, api.conversationId);
        for (const d of devices) snapshot.devices[d.id] = { name: d.name, state: { ...d.state } };
      }, context);
      return { output: text(JSON.stringify(devices)) };
    },
  });

  const getDeviceState = defineTool({
    name: 'get_device_state',
    description: 'Read the current state of one device by id.',
    parameters: obj({ id: str({ description: 'Device id, for example light.kitchen' }) }),
    replay: 'safe',
    async execute({ id }, api, context) {
      const device = await home.get(id);
      if (!device) return { output: text(`No device named ${id}`), isError: true };
      await api.commit(async (tx) => {
        (await tx.doc(HomeSnapshot, api.conversationId)).devices[id] = { name: device.name, state: { ...device.state } };
      }, context);
      return { output: text(JSON.stringify(device)) };
    },
  });

  const setLight = defineTool({
    name: 'set_light',
    description: 'Turn a light on or off.',
    parameters: obj({ id: str(), on: bool() }),
    // Not replay-safe: an interrupted write is reported to the model as `interrupted`, never silently retried.
    replay: 'unsafe',
    async execute({ id, on }, api, context) {
      // Memoized before the external call, so a retry of this call reuses the same key.
      const key = await api.memo('set_light.key', `${api.taskId}`, context);
      const device = await home.setLight(id, on, key);
      return { output: text(JSON.stringify(device)) };
    },
  });

  return defineExtension({
    name: 'smart-home',
    tools: [listDevices, getDeviceState, setLight],
    sections: [
      // "instructions" is reserved: Pi renders the conversation's own `instructions` last under that key.
      section('home-assistant', () => 'You are a home assistant. Read device state with tools; never guess it.', {
        tag: false,
      }),
    ],
    hooks: [
      hook(ToolTask, {
        // The approval boundary: writes are blocked unless the conversation's policy allows them.
        async beforeTool(call, api, context) {
          if (call.name !== 'set_light') return undefined;
          const policy = await api.snapshot(HomePolicy, api.conversationId, context);
          return policy?.allowWrites ? undefined : { block: 'Writes are disabled by the home policy (read-only).' };
        },
      }),
    ],
  });
}

// --- Opening the agent ------------------------------------------------------------------------------------------

export interface OpenSmartHomeOptions {
  storage: Storage;
  models: Models;
  model: ModelRef;
  home: SimulatedHome;
  context: Context;
  onReport?: (report: Report) => void;
}

export async function openSmartHome({ storage, models, model, home, context, onReport }: OpenSmartHomeOptions) {
  const registry = createRegistry();
  registry.install(createSmartHomeExtension(home));
  const harness = await Harness.open(storage, { models, registry, onReport }, context);
  const root = await harness.root(context, { agent: { model, maxTurns: 10 } });
  return { harness, root };
}
