// Child process for the crash tests: starts a run whose tool call hangs, prints IN_TOOL, and waits to be SIGKILLed.
// Usage: node crash-child.ts <sqlite path> <get|set>

import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { HomePolicy, openSmartHome } from '../src/agent.ts';
import { SimulatedHome } from '../src/home.ts';
import { context, scriptedModels } from './support.ts';

const [dbPath, mode] = process.argv.slice(2);
if (!dbPath || (mode !== 'get' && mode !== 'set')) throw new Error('usage: crash-child.ts <db> <get|set>');

const hang = () => {
  process.stdout.write('IN_TOOL\n');
  return new Promise<never>(() => {});
};
const home = new SimulatedHome(undefined, { onGet: hang, onSet: hang });
const call =
  mode === 'get'
    ? fauxToolCall('get_device_state', { id: 'climate.hallway' })
    : fauxToolCall('set_light', { id: 'light.kitchen', on: true });
const { models, model } = scriptedModels([fauxAssistantMessage(call, { stopReason: 'toolUse' })]);

const { root } = await openSmartHome({ storage: await openNodeSqliteStorage(dbPath), models, model, home, context });
if (mode === 'set') {
  await root.commit(async (tx) => {
    (await tx.doc(HomePolicy, root.id)).allowWrites = true;
  }, context);
}
await root.submit({ type: 'input', content: 'Go', requestId: 'crash-1' }, context);
await new Promise(() => {}); // the parent kills us mid-tool
