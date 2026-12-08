// Chat with the smart-home agent in a terminal, against a simulated home.
//
//   pnpm pico login openai-codex                     sign in with ChatGPT (or another subscription), once
//   PICO_MODEL=openai-codex/gpt-6-sol pnpm --filter @pico-agent/example-smart-home start
//   ANTHROPIC_API_KEY=... pnpm --filter @pico-agent/example-smart-home start   (or an API key; the default model)
//
// Conversations are stored in .pico/smart-home.sqlite: quit, start again, and they carry on. `/as <key>` switches to
// the conversation for that key (a user or chat id, in a real channel); `/as` goes back to the main one.

import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { type AgentConversation, loadAgent, startAgent } from '@pico-agent/core';
import { SimulatedHome } from './home.ts';
import { HomePolicy, HomeSnapshot } from './state.ts';

const agent = await loadAgent(new URL('.', import.meta.url));
const running = await startAgent(agent, {
  services: { home: new SimulatedHome() },
  onReport: (report) => console.error(`[pi] ${report.kind}`),
});

const rl = createInterface({ input: process.stdin, output: process.stdout });
let current: AgentConversation = running;
const policy = await current.read(HomePolicy);
console.log(`smart-home on ${agent.model.provider}/${agent.model.modelId}. Writes are ${policy.allowWrites ? 'on' : 'off'}.`);
console.log('Commands: /as [key], /writes on|off, /devices, /quit\n');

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
    if (line === '/as' || line.startsWith('/as ')) {
      const key = line.slice(3).trim() || undefined;
      current = await running.conversation(key);
      const known = await running.conversations();
      console.log(`Now in ${key ? `conversation "${key}"` : 'the main conversation'}. Keys: ${known.join(', ') || '(none)'}`);
      rl.prompt();
      continue;
    }
    if (line === '/writes on' || line === '/writes off') {
      await current.update(HomePolicy, (p) => {
        p.allowWrites = line.endsWith('on');
      });
      console.log(`Writes are ${line.endsWith('on') ? 'on' : 'off'}.`);
      rl.prompt();
      continue;
    }
    if (line === '/devices') {
      console.log(JSON.stringify((await current.read(HomeSnapshot)).devices, null, 2));
      rl.prompt();
      continue;
    }
    const result = await current.ask(line, { requestId: randomUUID() });
    console.log(result.status === 'done' ? result.text : `(no answer: ${result.detail ?? result.reason})`);
    rl.prompt();
  }
} finally {
  rl.close();
  await running.close();
}
