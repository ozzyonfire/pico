// The agent process of `pico dev`: loads the agent directory fresh, runs it, and answers the chat over IPC. The chat
// restarts this process when files change, so every start sees the current code.

import { join } from 'node:path';
import { loadAgent, loadServices } from '../load.ts';
import { startAgent } from '../runtime.ts';
import type { FromWorker, ToWorker, WorkerOptions } from './protocol.ts';

const send = (message: FromWorker) => process.send?.(message);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const options = JSON.parse(process.env.PICO_DEV_WORKER ?? '{}') as WorkerOptions;

let running: Awaited<ReturnType<typeof startAgent>>;
let storage: string;
try {
  const agent = await loadAgent(options.dir);
  const services = await loadServices(options.dir);
  storage = options.storage ?? join(options.storageDir, `${agent.name}.sqlite`);
  running = await startAgent(agent, {
    storage: { sqlite: storage },
    ...(options.model ? { model: options.model } : {}),
    ...(services ? { services } : {}),
  });
} catch (error) {
  send({ type: 'load_error', message: errorText(error) });
  process.exit(0);
}

await running.onDelivery((delivery) => send({ type: 'delivery', delivery }));
send({ type: 'ready', name: running.definition.name, model: running.model, tools: running.definition.tools.map((t) => t.name), storage });

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await running.close().catch(() => {});
  process.exit(0);
}
process.on('disconnect', close);

process.on('message', async (message: ToWorker) => {
  switch (message.type) {
    case 'close':
      return close();
    case 'conversations':
      send({ type: 'conversations', id: message.id, keys: await running.conversations() });
      return;
    case 'history': {
      // Reading must not create a keyed conversation: a key nobody has used yet has no history.
      const exists = message.key === undefined || (await running.conversations()).includes(message.key);
      const messages = exists ? await (await running.conversation(message.key)).history({ limit: message.limit }) : [];
      send({ type: 'history', id: message.id, messages });
      return;
    }
    case 'stop':
      // Stopping must not create a keyed conversation: one nobody has used has nothing to stop.
      if (message.key === undefined || (await running.conversations()).includes(message.key)) {
        await (await running.conversation(message.key)).stop();
      }
      send({ type: 'stopped', id: message.id });
      return;
    case 'approvals':
      send({ type: 'approvals', id: message.id, approvals: await running.approvals() });
      return;
    case 'schedules':
      send({ type: 'schedules', id: message.id, schedules: await running.schedules() });
      return;
    case 'cancel_schedule':
      send({ type: 'decided', id: message.id, ok: await running.cancelSchedule(message.schedule) });
      return;
    case 'decide': {
      const ok = message.approved ? await running.approve(message.approval, message.note) : await running.deny(message.approval, message.note);
      send({ type: 'decided', id: message.id, ok });
      return;
    }
    case 'ask':
      try {
        const conversation = await running.conversation(message.key);
        const result = await conversation.ask(message.message, {
          requestId: message.requestId,
          onEvent: (event) => send({ type: 'event', id: message.id, event }),
        });
        send({ type: 'result', id: message.id, result });
      } catch (error) {
        send({ type: 'failed', id: message.id, message: errorText(error) });
      }
  }
});
