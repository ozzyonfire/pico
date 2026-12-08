import { defineTool } from '@pico-agent/core';
import { bool, obj, str } from '@pico-agent/core/schema';
import { HomePolicy, HomeSnapshot } from '../state.ts';

export default defineTool({
  name: 'set_light',
  description: 'Turn a light on or off. Unless the household has enabled writes, a person must approve each change first.',
  parameters: obj({ id: str({ description: 'Light id, for example light.kitchen' }), on: bool() }),
  // A write: never silently rerun after a crash. The model is told the call was interrupted instead.
  replay: 'unsafe',
  // The approval boundary: with writes off, a person approves each change. The call waits, holding no process and
  // surviving restarts, until someone answers; the home is not touched before then.
  approval: {
    when: async (_args, api, context) => !(await api.read(HomePolicy, context)).allowWrites,
    message: ({ id, on }) => `Turn ${on ? 'on' : 'off'} ${id}?`,
    timeoutMs: 10 * 60 * 1000,
  },
  async execute({ id, on }, api, context) {
    // Saved before the external call, so any retry of this call reuses the same key.
    const key = await api.memo('idempotency-key', crypto.randomUUID(), context);
    const device = await api.services.home.setLight(id, on, key);
    await api.update(HomeSnapshot, (s) => {
      s.devices[id] = { name: device.name, state: { ...device.state } };
    }, context);
    return { output: [{ type: 'text', text: JSON.stringify(device) }] };
  },
});
