// pico serve [dir]: serve an agent's HTTP API (see server.ts). Set PICO_TOKEN to require a bearer token.

import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadAgent, loadServices } from '../load.ts';
import { startAgent } from '../runtime.ts';
import { serveAgent } from '../server.ts';
import { projectRoot, resolveAgentDir } from './dev.ts';

export async function serveCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { port: { type: 'string' }, host: { type: 'string' }, model: { type: 'string' }, storage: { type: 'string' } },
  });
  if (positionals.length > 1) throw new Error('Usage: pico serve [dir] [--port 3000] [--host 127.0.0.1] [--model provider/id] [--storage path]');
  const dir = resolveAgentDir(positionals[0] ?? '.');
  const port = values.port === undefined ? 3000 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Bad port ${values.port}`);

  const agent = await loadAgent(dir);
  const services = await loadServices(dir);
  const running = await startAgent(agent, {
    storage: { sqlite: values.storage ?? join(projectRoot(dir), '.pico', `${agent.name}.sqlite`) },
    ...(values.model ? { model: values.model } : {}),
    ...(services ? { services } : {}),
  });
  const token = process.env.PICO_TOKEN || undefined;
  let server: Awaited<ReturnType<typeof serveAgent>>;
  try {
    server = await serveAgent(running, { port, ...(values.host ? { host: values.host } : {}), ...(token ? { token } : {}) });
  } catch (error) {
    await running.close();
    throw error;
  }
  const channels = agent.channels.length > 0 ? `; channels: ${agent.channels.map((c) => c.name).join(', ')}` : '';
  console.log(`${agent.name} on ${server.url}${token ? ' (bearer token required)' : ''}${channels}`);

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.close();
  await running.close();
}
