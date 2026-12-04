import { defineTool } from '@pico-agent/core';
import { bool, obj, str } from '@pico-agent/core/schema';
import { HomePolicy, HomeSnapshot } from '../state.ts';

export default defineTool({
  name: 'set_light',
  description: 'Turn a light on or off. Only works when the household has enabled writes.',
  parameters: obj({ id: str({ description: 'Light id, for example light.kitchen' }), on: bool() }),
  // A write: never silently rerun after a crash. The model is told the call was interrupted instead.
  replay: 'unsafe',
  // The approval boundary. Runs before the call is recorded, so a refused call never touches the home.
  async guard(_call, api, context) {
    const policy = await api.snapshot(HomePolicy, api.conversationId, context);
    return policy?.allowWrites ? undefined : { block: 'Writes are disabled. The household must enable them first.' };
  },
  async execute({ id, on }, api, context) {
    // Saved before the external call, so any retry of this call reuses the same key.
    const key = await api.memo('idempotency-key', crypto.randomUUID(), context);
    const device = await api.services.home.setLight(id, on, key);
    await api.commit(async (tx) => {
      (await tx.doc(HomeSnapshot, api.conversationId)).devices[id] = { name: device.name, state: { ...device.state } };
    }, context);
    return { output: [{ type: 'text', text: JSON.stringify(device) }] };
  },
});
