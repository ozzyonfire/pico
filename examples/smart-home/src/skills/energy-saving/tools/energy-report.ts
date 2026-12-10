import { defineTool } from '@pico-agent/core';
import { obj } from '@pico-agent/core/schema';

// Offered to the model only once the energy-saving skill is loaded in its conversation.
export default defineTool({
  name: 'energy_report',
  description: 'Lights that are on, and heating targets beside the outdoor temperature.',
  parameters: obj({}),
  replay: 'safe', // a read
  async execute(_args, api) {
    const devices = await api.services.home.list();
    const lightsOn = devices.filter((d) => d.kind === 'light' && d.state.on === true).map((d) => ({ id: d.id, name: d.name }));
    const heating = devices.filter((d) => d.kind === 'thermostat').map((d) => ({ id: d.id, name: d.name, target: d.state.target, current: d.state.current }));
    const outdoor = devices.find((d) => d.kind === 'sensor' && d.id.includes('outdoor'))?.state;
    return { output: [{ type: 'text', text: JSON.stringify({ lightsOn, heating, outdoor }) }] };
  },
});
