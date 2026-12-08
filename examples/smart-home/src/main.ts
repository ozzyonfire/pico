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

const dim = (text: string) => (process.stdout.isTTY ? `\x1b[2m${text}\x1b[22m` : text);

const rl = createInterface({ input: process.stdin, output: process.stdout });
let current: AgentConversation = running;
const policy = await current.read(HomePolicy);
console.log(`smart-home on ${agent.model.provider}/${agent.model.modelId}. Writes are ${policy.allowWrites ? 'on' : 'off'}.`);
console.log('Commands: /as [key], /writes on|off, /devices, /quit\n');

// The async iterator buffers lines that arrive while an answer is pending (rl.question() would drop them).
const lines = rl[Symbol.asyncIterator]();
const nextLine = async () => {
  const next = await lines.next();
  return next.done ? '' : next.value;
};

rl.setPrompt('> ');
rl.prompt();
try {
  for await (const raw of { [Symbol.asyncIterator]: () => lines }) {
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
    // Print the answer as it is written, and each tool call as it runs (dimmed).
    for await (const event of current.stream(line, { requestId: randomUUID() })) {
      if (event.type === 'text') process.stdout.write(event.text);
      else if (event.type === 'message_start') process.stdout.write('\n');
      else if (event.type === 'text_reset') process.stdout.write('\n[retrying]\n');
      else if (event.type === 'tool_start') process.stdout.write(`${dim(`[${event.name}]`)}\n`);
      else if (event.type === 'approval_requested') {
        // With writes off, set_light waits for a person. The answer is the next line typed.
        process.stdout.write(`${event.approval.message} [y/N] `);
        const yes = /^y(es)?$/i.test((await nextLine()).trim());
        await (yes ? running.approve(event.approval.id) : running.deny(event.approval.id));
      }
      else if (event.type === 'done') {
        if (event.result.status === 'done') process.stdout.write('\n');
        else console.log(`(no answer: ${event.result.detail ?? event.result.reason})`);
      }
    }
    rl.prompt();
  }
} finally {
  rl.close();
  await running.close();
}
