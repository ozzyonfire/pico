import { defineTool } from '@pico-agent/core';
import { obj, str } from '@pico-agent/core/schema';

export default defineTool({
  name: 'cancel_scheduled',
  description: 'Cancel something scheduled in this conversation, by the id list_scheduled or do_later gave.',
  parameters: obj({ id: str() }),
  replay: 'safe',
  async execute({ id }, api, context) {
    const ok = await api.cancelSchedule(id, context);
    return { output: [{ type: 'text', text: ok ? `Cancelled ${id}.` : `Nothing is scheduled under ${id}.` }], ...(ok ? {} : { isError: true }) };
  },
});
