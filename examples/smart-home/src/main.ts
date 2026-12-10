// Chat with the smart-home agent in a terminal, against a simulated home.
//
//   pnpm pico login openai-codex                     sign in with ChatGPT (or another subscription), once
//   PICO_MODEL=openai-codex/gpt-6-sol pnpm --filter @pico-agent/example-smart-home start
//   ANTHROPIC_API_KEY=... pnpm --filter @pico-agent/example-smart-home start   (or an API key; the default model)
//
// Conversations are stored in .pico/smart-home.sqlite: quit, start again, and they carry on. `/as <key>` switches to
// the conversation for that key (a user or chat id, in a real channel); `/as` goes back to the main one.
// Scheduled work (`do_later`, the evening check) shows up here as it happens, with the agent's answer.

import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { type AgentConversation, loadAgent, startAgent } from '@pico-agent/core';
import { FileAuditLog } from './audit.ts';
import { SimulatedHome } from './home.ts';
import { HomePolicy, HomeSnapshot } from './state.ts';

const agent = await loadAgent(new URL('.', import.meta.url));
const running = await startAgent(agent, {
  services: { home: new SimulatedHome(), audit: new FileAuditLog('.pico/smart-home-audit.jsonl') },
  onReport: (report) => console.error(`[pi] ${report.kind}`),
});

const dim = (text: string) => (process.stdout.isTTY ? `\x1b[2m${text}\x1b[22m` : text);

const rl = createInterface({ input: process.stdin, output: process.stdout });
let current: AgentConversation = running;
const policy = await current.read(HomePolicy);
console.log(`smart-home on ${agent.model.provider}/${agent.model.modelId}. Writes are ${policy.allowWrites ? 'on' : 'off'}.`);
console.log('Commands: /as [key], /writes on|off, /devices, /scheduled, /quit\n');

// The async iterator buffers lines that arrive while an answer is pending (rl.question() would drop them).
const lines = rl[Symbol.asyncIterator]();
const nextLine = async () => {
  const next = await lines.next();
  return next.done ? '' : next.value;
};

// Print an answer as it is written, and each tool call as it runs (dimmed). `ask` answers an approval question; without
// it (the agent acting on its own while the prompt owns the next line), approvals wait for /writes or another client.
async function show(conversation: AgentConversation, message: string, requestId: string, ask?: () => Promise<string>) {
  for await (const event of conversation.stream(message, { requestId })) {
    if (event.type === 'text') process.stdout.write(event.text);
    else if (event.type === 'message_start') process.stdout.write('\n');
    else if (event.type === 'text_reset') process.stdout.write('\n[retrying]\n');
    else if (event.type === 'tool_start') process.stdout.write(`${dim(`[${event.name}]`)}\n`);
    else if (event.type === 'approval_requested') {
      if (!ask) {
        process.stdout.write(dim(`[waiting for approval: ${event.approval.message}]\n`));
        continue;
      }
      // With writes off, set_light waits for a person. The answer is the next line typed.
      process.stdout.write(`${event.approval.message} [y/N] `);
      const yes = /^y(es)?$/i.test((await ask()).trim());
      await (yes ? running.approve(event.approval.id) : running.deny(event.approval.id));
    } else if (event.type === 'done') {
      if (event.result.status === 'done') process.stdout.write('\n');
      else console.log(`(no answer: ${event.result.detail ?? event.result.reason})`);
    }
  }
}

// One answer on screen at a time: the person's, or one the agent gives on its own when something scheduled comes due.
let turn: Promise<unknown> = Promise.resolve();
const exclusive = (run: () => Promise<void>) => (turn = turn.then(run, run).catch((error) => console.error(error)));
await running.onDelivery((delivery) => {
  void exclusive(async () => {
    if (process.stdout.isTTY) process.stdout.write('\r\x1b[K'); // clear the prompt line
    console.log(dim(`[${delivery.recurring ?? 'scheduled'}: ${delivery.message}]`));
    // Following the delivery's request id shows the run the schedule started, rather than asking again.
    await show(await running.conversation(delivery.conversation), delivery.message, delivery.requestId);
    rl.prompt();
  });
});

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
    if (line === '/scheduled') {
      const scheduled = await running.schedules();
      for (const s of scheduled) console.log(`${s.id}  ${new Date(s.at).toLocaleString()}  ${s.message}${s.recurring ? dim(` (${s.recurring})`) : ''}`);
      if (!scheduled.length) console.log('Nothing is scheduled.');
      rl.prompt();
      continue;
    }
    const conversation = current;
    await exclusive(() => show(conversation, line, randomUUID(), nextLine));
    rl.prompt();
  }
} finally {
  rl.close();
  await running.close();
}
