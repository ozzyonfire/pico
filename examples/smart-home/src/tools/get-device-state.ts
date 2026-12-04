import { defineTool } from '@pico-agent/core';
import { obj, str } from '@pico-agent/core/schema';
import { HomeSnapshot } from '../state.ts';

export default defineTool({
  name: 'get_device_state',
  description: 'Read the current state of one device.',
  parameters: obj({ id: str({ description: 'Device id, for example light.kitchen' }) }),
  replay: 'safe',
  async execute({ id }, api, context) {
    const device = await api.services.home.get(id);
    if (!device) return { output: [{ type: 'text', text: `No device named ${id}. Use list_devices.` }], isError: true };
    await api.commit(async (tx) => {
      (await tx.doc(HomeSnapshot, api.conversationId)).devices[id] = { name: device.name, state: { ...device.state } };
    }, context);
    return { output: [{ type: 'text', text: JSON.stringify(device) }] };
  },
});
