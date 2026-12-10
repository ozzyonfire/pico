import { defineHooks } from '@pico-agent/core';

// An audit log of device changes. afterTool sees every set_light result, also a denied, refused or interrupted one,
// so the log records attempts as well as changes.
export default defineHooks({
  async afterTool({ call, result, conversation }, api) {
    if (call.name !== 'set_light') return;
    const { id, on } = call.arguments as { id: string; on: boolean };
    const text = (result.output ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('');
    await api.services.audit.record({
      at: new Date(api.now()).toISOString(),
      callId: call.id,
      conversation,
      device: id,
      on,
      // What the model was told: the device's new state, a denial, or why the call did not run.
      result: result.diagnostics?.[0]?.code ?? text,
      isError: result.isError === true,
    });
  },
});
