import { defineTool } from '@pico-agent/core';
import { obj } from '@pico-agent/core/schema';
import { HomeSnapshot } from '../state.ts';

export default defineTool({
  name: 'list_devices',
  description: 'List every device in the home with its id, kind and current state.',
  parameters: obj({}),
  replay: 'safe', // a read: rerunning it after a crash is harmless
  async execute(_args, api, context) {
    const devices = await api.services.home.list();
    await api.update(HomeSnapshot, (s) => {
      for (const d of devices) s.devices[d.id] = { name: d.name, state: { ...d.state } };
    }, context);
    return { output: [{ type: 'text', text: JSON.stringify(devices) }] };
  },
});
