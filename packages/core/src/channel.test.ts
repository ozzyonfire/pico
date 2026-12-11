import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ChannelsDoc } from './channel.ts';
import { checkChannels } from './doctor.ts';
import { defineAgent, defineChannel, defineTool, loadAgent, type RunningAgent, startAgent } from './index.ts';
import { obj, str } from './schema.ts';
import { split, telegram } from './telegram.ts';
import { answer, type FakeTelegram, fakeTelegram, scriptedModels, toolCalls } from './testing.ts';

const TOKEN = '123456:SECRET-token';
const CHAT = 42;

async function until<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('telegram channel', () => {
  let dir: string;
  let db: string;
  let running: RunningAgent | undefined;
  let bot: FakeTelegram;
  let errors: string[];
  let ran: string[];

  const setLight = defineTool({
    name: 'set_light',
    description: 'Turn a light on or off',
    parameters: obj({ id: str(), state: str() }),
    replay: 'unsafe',
    approval: { message: ({ id, state }) => `Turn ${state} ${id}?` },
    async execute({ id, state }) {
      ran.push(`${id}=${state}`);
      return { output: [{ type: 'text', text: `${id} is ${state}` }] };
    },
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-channel-'));
    db = join(dir, 'agent.sqlite');
    bot = fakeTelegram();
    errors = [];
    ran = [];
  });
  afterEach(async () => {
    await running?.close().catch(() => {});
    running = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  async function start(responses: Parameters<typeof scriptedModels>[0], allow: readonly number[] | 'anyone' = [CHAT]) {
    const scripted = scriptedModels(responses);
    const channel = telegram({ allow, token: TOKEN, fetch: bot.fetch, pollSeconds: 1 });
    running = await startAgent(defineAgent({ name: 'home', model: scripted.model, tools: [setLight], channels: [channel] }), {
      storage: { sqlite: db },
      models: scripted.models,
      onChannelError: (_channel, error) => errors.push(error instanceof Error ? error.message : String(error)),
    });
    return { running, scripted };
  }

  const texts = () => bot.sent.map((m) => m.text);

  it('answers a chat in its own conversation, in reply to the message', async () => {
    const { running, scripted } = await start([answer('Hello from home')]);
    const id = bot.say(CHAT, 'hi');
    const reply = await bot.waitFor((sent) => sent.find((m) => m.text === 'Hello from home'));
    expect(reply).toMatchObject({ chat_id: CHAT, reply_parameters: { message_id: id } });
    expect(await running.conversations()).toEqual(['telegram:42']);
    expect(await (await running.conversation('telegram:42')).history()).toEqual([
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'Hello from home' },
    ]);
    expect(scripted.remaining()).toBe(0);
    expect(bot.tokens).toEqual(new Set([TOKEN]));
  });

  it('drops a redelivered message instead of asking again', async () => {
    const { scripted } = await start([answer('once')]);
    bot.say(CHAT, 'hi');
    await bot.waitFor((sent) => sent.find((m) => m.text === 'once'));
    bot.redeliver(bot.lastUpdateId);
    await until(() => (bot.calls.filter((c) => c.method === 'getUpdates').length > 3 ? true : undefined));
    await wait(100);
    expect(texts()).toEqual(['once']);
    expect(scripted.remaining()).toBe(0);
  });

  it('refuses chats that are not allowed, telling them their id, and sends them nothing else', async () => {
    const { running, scripted } = await start([answer('secret')], [CHAT]);
    bot.say(7, 'open the door');
    bot.say(7, 'please');
    await bot.waitFor((sent) => sent.find((m) => m.chat_id === 7));
    await wait(100);
    expect(bot.sent).toHaveLength(1);
    expect(bot.sent[0]!.text).toContain('Its id is 7');
    expect(await running.conversations()).toEqual([]);
    expect(scripted.remaining()).toBe(1);

    // A schedule in a conversation of a chat that is not allowed is not sent there either.
    await (await running.conversation('telegram:7')).schedule({ message: 'Say the code', inMs: 10 });
    await until(async () => ((await running.schedules()).length === 0 ? true : undefined));
    await wait(100);
    expect(bot.sent).toHaveLength(1);
  });

  it('asks for approval with buttons, and runs the tool once it is pressed', async () => {
    await start([toolCalls(['set_light', { id: 'porch', state: 'on' }]), answer('The porch light is on.')], [CHAT, 43]);
    bot.say(CHAT, 'porch light on');
    const ask = await bot.waitFor((sent) => sent.find((m) => m.reply_markup));
    expect(ask.text).toBe('Approval needed: Turn on porch?');
    const buttons = ask.reply_markup!.inline_keyboard[0];
    expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Approve', 'Deny']);
    expect(ran).toEqual([]);

    // A chat that is not allowed cannot answer it, nor can another allowed chat.
    bot.press(7, ask.message_id, buttons[0].callback_data);
    await until(() => bot.callbackAnswers[0]);
    expect(bot.callbackAnswers[0]).toMatchObject({ text: 'Not allowed here' });
    bot.press(43, ask.message_id, buttons[0].callback_data);
    await until(() => bot.callbackAnswers[1]);
    expect(bot.callbackAnswers[1]).toMatchObject({ text: 'No longer waiting' });
    expect(ran).toEqual([]);

    bot.press(CHAT, ask.message_id, buttons[0].callback_data);
    await bot.waitFor((sent) => sent.find((m) => m.text === 'The porch light is on.'));
    expect(ran).toEqual(['porch=on']);
    expect(bot.callbackAnswers.at(-1)).toMatchObject({ text: 'Approved' });
    expect(texts()).toContain('Approval needed: Turn on porch?\n\n✅ Approved');

    // Pressing again changes nothing.
    bot.press(CHAT, ask.message_id, buttons[0].callback_data);
    await until(() => (bot.callbackAnswers.length === 4 ? true : undefined));
    expect(bot.callbackAnswers.at(-1)).toMatchObject({ text: 'No longer waiting' });
    expect(ran).toEqual(['porch=on']);
  });

  it('takes "no" as the answer when one approval waits, instead of a message for the agent', async () => {
    const { scripted } = await start([toolCalls(['set_light', { id: 'porch', state: 'on' }]), answer('Left it off.')]);
    bot.say(CHAT, 'porch light on');
    await bot.waitFor((sent) => sent.find((m) => m.reply_markup));
    bot.say(CHAT, 'No');
    await bot.waitFor((sent) => sent.find((m) => m.text === 'Left it off.'));
    expect(texts()).toContain('Denied: Turn on porch?');
    expect(ran).toEqual([]);
    expect(scripted.remaining()).toBe(0);
  });

  it('sends what a schedule makes the agent say in a chat\'s conversation', async () => {
    const { running } = await start([answer('Time to stretch!')]);
    await (await running.conversation('telegram:42')).schedule({ message: 'Remind the user to stretch.', inMs: 20 });
    const sent = await bot.waitFor((all) => all.find((m) => m.text === 'Time to stretch!'));
    expect(sent).toMatchObject({ chat_id: CHAT, reply_parameters: undefined });
  });

  it('stops the answer being written on /stop', async () => {
    const slowModels = scriptedModels([answer('x'.repeat(4000))], { tokensPerSecond: 50 });
    running = await startAgent(defineAgent({ name: 'home', model: slowModels.model, channels: [telegram({ allow: [CHAT], token: TOKEN, fetch: bot.fetch })] }), {
      storage: { sqlite: db },
      models: slowModels.models,
    });
    bot.say(CHAT, 'write a lot');
    await until(async () => ((await running!.conversations()).length > 0 ? true : undefined));
    await wait(100);
    bot.say(CHAT, '/stop');
    await bot.waitFor((sent) => sent.find((m) => m.text === 'Stopped.'));
    await wait(200);
    expect(texts()).toEqual(['Stopped.']);
  });

  it('after a restart, sends an answer the previous process could not', async () => {
    const first = await start([answer('Survived')]);
    bot.fail('sendMessage', 1000);
    bot.say(CHAT, 'hi');
    await until(() => (bot.calls.some((c) => c.method === 'sendMessage') ? true : undefined));
    expect(first.scripted.remaining()).toBe(0);
    await first.running.close();
    running = undefined;
    expect(bot.sent).toEqual([]);

    bot.fail('sendMessage', 0);
    // No model responses this time: the answer comes from the store, not a second model call.
    const second = await start([]);
    await bot.waitFor((sent) => sent.find((m) => m.text === 'Survived'));
    // Sent, so no longer pending.
    await until(async () => {
      const doc = await second.running.harness.snapshot(ChannelsDoc, BACKGROUND_CONTEXT);
      return Object.keys(doc?.channels.telegram?.pending ?? { x: 1 }).length === 0 ? true : undefined;
    });
    expect(texts()).toEqual(['Survived']);
    expect(errors.some((e) => e.includes(TOKEN))).toBe(false);
  });

  it('keeps an approval answerable from the chat across a restart', async () => {
    const first = await start([toolCalls(['set_light', { id: 'door', state: 'unlocked' }])]);
    bot.say(CHAT, 'unlock the door');
    const ask = await bot.waitFor((sent) => sent.find((m) => m.reply_markup));
    await first.running.close();
    running = undefined;

    await start([answer('The door is unlocked.')]);
    await wait(100);
    // Sent once, not again by the new process.
    expect(bot.sent.filter((m) => m.reply_markup)).toHaveLength(1);
    bot.press(CHAT, ask.message_id, ask.reply_markup!.inline_keyboard[0][0].callback_data);
    await bot.waitFor((sent) => sent.find((m) => m.text === 'The door is unlocked.'));
    expect(ran).toEqual(['door=unlocked']);
  });

  it('retries a failed send, and never puts the token in an error', async () => {
    const scripted = scriptedModels([answer('Retried')]);
    running = await startAgent(
      defineAgent({ name: 'home', model: scripted.model, channels: [telegram({ allow: [CHAT], token: TOKEN, fetch: bot.fetch, pollSeconds: 1 })] }),
      { storage: 'memory', models: scripted.models, onChannelError: (_c, e) => errors.push(String(e)) },
    );
    bot.fail('sendMessage', 1);
    bot.say(CHAT, 'hi');
    await bot.waitFor((sent) => sent.find((m) => m.text === 'Retried'), 5000);
    expect(errors).toEqual([expect.stringContaining('Telegram sendMessage failed (500)')]);
  });
});

describe('telegram configuration', () => {
  it('fails to start without a token, saying where it goes', async () => {
    const scripted = scriptedModels([]);
    const previous = process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_BOT_TOKEN;
    try {
      await expect(
        startAgent(defineAgent({ name: 'home', model: scripted.model, channels: [telegram({ allow: [1] })] }), { storage: 'memory', models: scripted.models }),
      ).rejects.toThrow(/TELEGRAM_BOT_TOKEN/);
      // Without channels it starts.
      const running = await startAgent(defineAgent({ name: 'home', model: scripted.model, channels: [telegram({ allow: [1] })] }), {
        storage: 'memory',
        models: scripted.models,
        channels: false,
      });
      await running.close();
    } finally {
      if (previous !== undefined) process.env.TELEGRAM_BOT_TOKEN = previous;
    }
  });

  it('is checked by doctor: the token, the allow-list, and getMe with live', async () => {
    const bot = fakeTelegram({ username: 'house_bot' });
    expect(await checkChannels([])).toEqual([{ name: 'channels', status: 'ok', message: 'none' }]);
    expect(await checkChannels([telegram({ allow: [1], token: '' })])).toMatchObject([{ name: 'channel telegram', status: 'fail', fix: expect.stringMatching(/BotFather/) }]);
    expect(await checkChannels([telegram({ allow: [1, 2], token: TOKEN, fetch: bot.fetch })])).toMatchObject([{ status: 'ok', message: 'token set, 2 allowed chats' }]);
    expect(bot.calls).toEqual([]);
    expect(await checkChannels([telegram({ allow: [1], token: TOKEN, fetch: bot.fetch })], true)).toMatchObject([{ status: 'ok', message: '@house_bot, 1 allowed chat' }]);
    expect(await checkChannels([telegram({ allow: [], token: TOKEN, fetch: bot.fetch })])).toMatchObject([{ status: 'warn', fix: expect.stringMatching(/chat id/) }]);
    expect(await checkChannels([telegram({ allow: 'anyone', token: TOKEN, fetch: bot.fetch })])).toMatchObject([{ status: 'warn', message: expect.stringMatching(/anyone/) }]);

    // A network error that quotes the URL does not leak the token.
    const leaky = (async (url: string) => {
      throw new Error(`request to ${url} failed`);
    }) as unknown as typeof fetch;
    const [result] = await checkChannels([telegram({ allow: [1], token: TOKEN, fetch: leaky })], true);
    expect(result).toMatchObject({ status: 'fail' });
    expect(result!.message).not.toContain(TOKEN);
    expect(result!.message).toContain('<token>');
  });

  it('splits long text into Telegram-sized messages', () => {
    expect(split('short')).toEqual(['short']);
    const long = `${'a'.repeat(3000)}\n${'b'.repeat(3000)}`;
    expect(split(long)).toEqual(['a'.repeat(3000), 'b'.repeat(3000)]);
    expect(split('c'.repeat(9000)).map((c) => c.length)).toEqual([4096, 4096, 808]);
  });

  it('requires an allow-list and unique names', () => {
    expect(() => defineChannel({ name: 'x', start: () => ({ send: async () => {} }) } as never)).toThrow(/allow/);
    expect(() => defineChannel({ name: 'Bad Name', allow: [], start: () => ({ send: async () => {} }) })).toThrow(/lowercase/);
    const scripted = scriptedModels([]);
    expect(() => defineAgent({ name: 'a', model: scripted.model, channels: [telegram({ allow: [] }), telegram({ allow: [] })] })).toThrow(/two channels named "telegram"/);
  });
});

describe('channels/*.ts discovery', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-channels-load-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('loads one channel per file, and reports duplicates and other exports with their files', async () => {
    const core = new URL('./index.ts', import.meta.url).href;
    const tg = new URL('./telegram.ts', import.meta.url).href;
    await mkdir(join(dir, 'channels'), { recursive: true });
    await writeFile(join(dir, 'agent.ts'), `import { defineAgent } from '${core}';\nexport default defineAgent({ name: 'a', model: 'faux/faux-1' });\n`);
    await writeFile(join(dir, 'channels', 'telegram.ts'), `import { telegram } from '${tg}';\nexport default telegram({ allow: [1] });\n`);
    await writeFile(join(dir, 'channels', '_helper.ts'), `export const x = 1;\n`);
    expect((await loadAgent(dir)).channels.map((c) => c.name)).toEqual(['telegram']);

    await writeFile(join(dir, 'channels', 'again.ts'), `import { telegram } from '${tg}';\nexport default telegram({ allow: [1] });\n`);
    await writeFile(join(dir, 'channels', 'wrong.ts'), `export default 1;\n`);
    await expect(loadAgent(dir)).rejects.toMatchObject({
      issues: [
        { path: join('channels', 'telegram.ts'), message: 'channel name "telegram" is already used in channels/again.ts' },
        { path: join('channels', 'wrong.ts'), message: expect.stringMatching(/defineChannel/) },
      ],
    });
  });
});

describe('defineChannel', () => {
  it('lets any transport plug in: receive, send and decide', async () => {
    const sent: [string, unknown][] = [];
    let ctx!: Parameters<Parameters<typeof defineChannel>[0]['start']>[0];
    const custom = defineChannel({
      name: 'sms',
      allow: ['+100'],
      start(context) {
        ctx = context;
        return { send: async (address, message) => void sent.push([address, message]) };
      },
    });
    const scripted = scriptedModels([answer('pong')]);
    const running = await startAgent(defineAgent({ name: 'a', model: scripted.model, channels: [custom] }), { storage: 'memory', models: scripted.models });
    try {
      expect(ctx.key('+100')).toBe('sms:+100');
      expect(await ctx.receive({ address: '+100', id: 'm1', text: 'ping' })).toBe('accepted');
      expect(await ctx.receive({ address: '+100', id: 'm1', text: 'ping' })).toBe('duplicate');
      expect(await ctx.receive({ address: '+200', id: 'm1', text: 'ping' })).toBe('refused');
      await until(() => sent.find(([, m]) => (m as { type: string }).type === 'answer'));
      expect(sent).toContainEqual(['+100', { type: 'answer', text: 'pong', requestId: 'sms:+100:m1', replyTo: 'm1' }]);
      expect(await ctx.decide('+100', '999', true)).toBe(false);
    } finally {
      await running.close();
    }
  });
});
