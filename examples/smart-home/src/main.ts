// Chat with the smart-home agent in a terminal, against a simulated home.
//
//   ANTHROPIC_API_KEY=... pnpm --filter @pico-agent/example-smart-home start
//   PICO_MODEL=openai/gpt-6-sol pnpm ... start     (any "provider/modelId" pi-ai knows)
//
// The conversation is stored in .pico/smart-home.sqlite: quit, start again, and it carries on.

import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { loadAgent, startAgent } from '@pico-agent/core';
import { SimulatedHome } from './home.ts';
import { HomePolicy, HomeSnapshot } from './state.ts';

const agent = await loadAgent(new URL('.', import.meta.url));
const running = await startAgent(agent, {
  services: { home: new SimulatedHome() },
  onReport: (report) => console.error(`[pi] ${report.kind}`),
});

const rl = createInterface({ input: process.stdin, output: process.stdout });
const policy = await running.read(HomePolicy);
console.log(`smart-home on ${agent.model.provider}/${agent.model.modelId}. Writes are ${policy.allowWrites ? 'on' : 'off'}.`);
console.log('Commands: /writes on|off, /devices, /quit\n');

rl.setPrompt('> ');
rl.prompt();
try {
  // The async iterator buffers lines that arrive while an answer is pending (rl.question() would drop them).
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) {
      rl.prompt();
      continue;
    }
    if (line === '/quit') break;
    if (line === '/writes on' || line === '/writes off') {
      await running.update(HomePolicy, (p) => {
        p.allowWrites = line.endsWith('on');
      });
      console.log(`Writes are ${line.endsWith('on') ? 'on' : 'off'}.`);
      rl.prompt();
      continue;
    }
    if (line === '/devices') {
      console.log(JSON.stringify((await running.read(HomeSnapshot)).devices, null, 2));
      rl.prompt();
      continue;
    }
    const result = await running.ask(line, { requestId: randomUUID() });
    console.log(result.status === 'done' ? result.text : `(no answer: ${result.detail ?? result.reason})`);
    rl.prompt();
  }
} finally {
  rl.close();
  await running.close();
}
