import { defineAgent, loadAgent, startAgent } from '@pico-agent/core';
import { telegram } from '@pico-agent/core/telegram';
import { answer, fakeTelegram, scriptedModels, toolCalls } from '@pico-agent/core/testing';
import { expect, it } from 'vitest';
import { MemoryAuditLog } from '../src/audit.ts';
import { SimulatedHome } from '../src/home.ts';

const HOUSEHOLD = 1001;

// The agent as agent.ts declares it with TELEGRAM_BOT_TOKEN set, but talking to a fake Bot API: no network.
it('asks for approval in Telegram, and changes the light once it is approved there', async () => {
  const loaded = await loadAgent(new URL('../src/', import.meta.url));
  const scripted = scriptedModels([toolCalls(['set_light', { id: 'light.kitchen', on: true }]), answer('The kitchen light is on.')]);
  const bot = fakeTelegram();
  const agent = defineAgent({
    name: loaded.name,
    model: scripted.model,
    instructions: loaded.instructions,
    tools: loaded.tools,
    skills: loaded.skills,
    on: loaded.on,
    channels: [telegram({ allow: [HOUSEHOLD], token: 'test-token', fetch: bot.fetch, pollSeconds: 1 })],
  });
  const home = new SimulatedHome();
  const running = await startAgent(agent, { services: { home, audit: new MemoryAuditLog() }, storage: 'memory', models: scripted.models });
  try {
    // A stranger is refused, and the agent never sees the message.
    bot.say(666, 'unlock everything');
    await bot.waitFor((sent) => sent.find((m) => m.chat_id === 666));

    bot.say(HOUSEHOLD, 'Turn on the kitchen light');
    const ask = await bot.waitFor((sent) => sent.find((m) => m.reply_markup));
    expect(ask).toMatchObject({ chat_id: HOUSEHOLD, text: 'Approval needed: Turn on light.kitchen?' });
    expect(home.calls.set).toBe(0);

    bot.press(HOUSEHOLD, ask.message_id, ask.reply_markup!.inline_keyboard[0][0].callback_data);
    await bot.waitFor((sent) => sent.find((m) => m.text === 'The kitchen light is on.'));
    expect(home.calls.set).toBe(1);
    expect(await running.conversations()).toEqual([`telegram:${HOUSEHOLD}`]);
  } finally {
    await running.close();
  }
});
