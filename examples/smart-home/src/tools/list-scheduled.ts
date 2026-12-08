import { defineTool } from '@pico-agent/core';
import { obj } from '@pico-agent/core/schema';

export default defineTool({
  name: 'list_scheduled',
  description: 'List what is scheduled in this conversation, with ids for cancel_scheduled.',
  parameters: obj({}),
  replay: 'safe',
  async execute(_args, api, context) {
    const scheduled = (await api.schedules(context)).map((s) => ({
      id: s.id,
      at: new Date(s.at).toLocaleString(),
      what: s.message,
      ...(s.recurring ? { recurring: s.recurring } : {}),
    }));
    return { output: [{ type: 'text', text: JSON.stringify(scheduled) }] };
  },
});
