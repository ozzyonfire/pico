import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AgentConfig, defineAgent, type Delivery, defineTool, type RunningAgent, startAgent } from './index.ts';
import { firstRun, nextRun, toCadence } from './schedule.ts';
import { num, obj, str } from './schema.ts';
import { answer, scriptedModels, toolCalls } from './testing.ts';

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
type Ctx = { messages: { role: string; content: unknown }[] };
const lastUserText = (ctx: Ctx) => JSON.stringify(ctx.messages.filter((m) => m.role === 'user').at(-1)?.content);

const remindMe = defineTool({
  name: 'remind_me',
  description: 'Remind the user of something later',
  parameters: obj({ text: str(), inMs: num() }),
  replay: 'safe',
  async execute({ text, inMs }, api, ctx) {
    const scheduled = await api.schedule({ message: `Remind the user: ${text}`, inMs, key: text }, ctx);
    return { output: [{ type: 'text', text: `Reminder ${scheduled.id} set.` }] };
  },
});
const cancelReminder = defineTool({
  name: 'cancel_reminder',
  description: 'Cancel a reminder',
  parameters: obj({ id: str() }),
  replay: 'safe',
  async execute({ id }, api, ctx) {
    return { output: [{ type: 'text', text: (await api.cancelSchedule(id, ctx)) ? 'cancelled' : 'not found' }] };
  },
});

describe('schedules', () => {
  let dir: string;
  let db: string;
  let running: RunningAgent | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-schedule-'));
    db = join(dir, 'agent.sqlite');
  });
  afterEach(async () => {
    await running?.close().catch(() => {});
    running = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  const start = async (config: Omit<AgentConfig, 'name' | 'model'>, script: Parameters<typeof scriptedModels>[0]) => {
    const scripted = scriptedModels(script);
    running = await startAgent(defineAgent({ name: 'sched', model: scripted.model, ...config }), { storage: { sqlite: db }, models: scripted.models });
    return { running, scripted };
  };

  it('lets a tool schedule a message that arrives after a restart', async () => {
    await start({ tools: [remindMe] }, [toolCalls(['remind_me', { text: 'stretch', inMs: 400 }]), answer('I will remind you.')]);
    expect(await running!.ask('remind me to stretch')).toEqual({ status: 'done', text: 'I will remind you.' });
    const [pending] = await running!.schedules();
    expect(pending).toMatchObject({ message: 'Remind the user: stretch', conversation: undefined, recurring: undefined, key: 'stretch' });
    await running!.close(); // down when it comes due
    running = undefined;
    await wait(500);

    let prompt = '';
    await start({ tools: [remindMe] }, [
      (ctx) => {
        prompt = lastUserText(ctx as Ctx);
        return answer('Time to stretch!');
      },
    ]);
    await until(async () => ((await running!.history()).at(-1)?.text === 'Time to stretch!' ? true : undefined));
    expect(prompt).toContain('Remind the user: stretch');
    expect(await running!.schedules()).toEqual([]);
  });

  it('schedules from code, reports deliveries, and lets a client follow the answer', async () => {
    await start({}, [answer('Good morning!')]);
    const conversation = await running!.conversation('alice');
    const deliveries: Delivery[] = [];
    const stop = await running!.onDelivery((d) => deliveries.push(d));
    const scheduled = await conversation.schedule({ message: 'Greet the user.', inMs: 100 });
    expect(scheduled.conversation).toBe('alice');

    const delivery = await until(() => deliveries[0]);
    expect(delivery).toMatchObject({ id: scheduled.id, message: 'Greet the user.', conversation: 'alice', recurring: undefined });
    // Asking with the delivery's request id follows the run it started, rather than asking again.
    const texts: string[] = [];
    const result = await conversation.ask(delivery.message, { requestId: delivery.requestId, onEvent: (e) => e.type === 'text' && texts.push(e.text) });
    expect(result).toEqual({ status: 'done', text: 'Good morning!' });
    expect(texts.join('')).toBe('Good morning!');
    expect((await conversation.history()).map((m) => m.role)).toEqual(['user', 'assistant']);
    await stop();
  });

  it('is idempotent by key and can be cancelled, by code or by a tool of the same conversation', async () => {
    await start({ tools: [cancelReminder] }, [toolCalls(['cancel_reminder', { id: 'placeholder' }]), answer('ok')]);
    const main = await running!.conversation();
    const first = await main.schedule({ message: 'Ping.', inMs: 60_000, key: 'ping' });
    expect((await main.schedule({ message: 'Ping.', inMs: 60_000, key: 'ping' })).id).toBe(first.id);
    const other = await (await running!.conversation('bob')).schedule({ message: 'Bob.', inMs: 60_000 });
    expect((await running!.schedules()).map((s) => s.id)).toEqual([first.id, other.id]);

    expect(await running!.cancelSchedule(first.id)).toBe(true);
    expect(await running!.cancelSchedule(first.id)).toBe(false);
    expect(await running!.cancelSchedule('nope')).toBe(false);
    await until(async () => ((await running!.schedules()).length === 1 ? true : undefined));
    expect((await running!.schedules())[0]!.id).toBe(other.id);
  });

  it('does not let a tool cancel another conversation’s schedule', async () => {
    const scripted = scriptedModels([]);
    running = await startAgent(defineAgent({ name: 'sched', model: scripted.model, tools: [cancelReminder] }), { storage: { sqlite: db }, models: scripted.models });
    const bob = await (await running.conversation('bob')).schedule({ message: 'Bob.', inMs: 60_000 });
    let result = '';
    scripted.script([
      toolCalls(['cancel_reminder', { id: bob.id }]),
      (ctx) => {
        result = JSON.stringify((ctx as Ctx).messages.at(-1)?.content);
        return answer('done');
      },
    ]);
    await running.ask('cancel it');
    expect(result).toContain('not found');
    expect((await running.schedules()).map((s) => s.id)).toEqual([bob.id]);
  });

  it('runs recurring schedules from the code, and keeps them in step with it across restarts', async () => {
    const every = (message: string) => ({ schedules: [{ name: 'tick', every: 250, message }] });
    const replies = Array.from({ length: 10 }, (_, i) => answer(`tick ${i}`));
    await start(every('Tick.'), replies);
    const [tick] = await running!.schedules();
    expect(tick).toMatchObject({ message: 'Tick.', recurring: 'tick' });
    const deliveries: Delivery[] = [];
    await running!.onDelivery((d) => deliveries.push(d));
    await until(() => (deliveries.length >= 2 ? true : undefined));
    expect(new Set(deliveries.map((d) => d.requestId)).size).toBe(deliveries.length);
    expect(deliveries.every((d) => d.id === tick!.id && d.recurring === 'tick')).toBe(true);
    await running!.close();

    // Same code: the same schedule keeps running.
    await start(every('Tick.'), replies);
    expect((await running!.schedules()).map((s) => s.id)).toEqual([tick!.id]);
    await running!.close();

    // Changed: replaced.
    await start(every('Tock.'), replies);
    const [tock] = await running!.schedules();
    expect(tock).toMatchObject({ message: 'Tock.', recurring: 'tick' });
    expect(tock!.id).not.toBe(tick!.id);
    await running!.close();

    // Removed: stopped.
    await start({}, replies);
    await until(async () => ((await running!.schedules()).length === 0 ? true : undefined));
  });
});

describe('cadences', () => {
  it('validates declarations', () => {
    expect(() => toCadence({ name: 'x', message: 'm' })).toThrow(/one of "every" or "daily"/);
    expect(() => toCadence({ name: 'x', message: 'm', every: '5 fortnights' })).toThrow(/unit/);
    expect(() => toCadence({ name: 'x', message: 'm', daily: '25:00' })).toThrow(/24-hour/);
    expect(() => toCadence({ name: 'x', message: 'm', daily: '07:00', timeZone: 'Mars/Olympus' })).toThrow(/time zone/);
    expect(() => toCadence({ name: 'x', message: 'm', daily: '07:00', days: ['someday' as never] })).toThrow(/day "someday"/);
    expect(() => toCadence({ name: 'Bad Name', message: 'm', every: '1h' })).toThrow(/Schedule name/);
    expect(toCadence({ name: 'x', message: 'm', every: '15m' })).toEqual({ name: 'x', every: 15 * 60_000 });
    expect(() => defineAgent({ name: 'a', model: 'p/m', schedules: [{ name: 'x', message: 'm', every: '1h' }, { name: 'x', message: 'n', every: '1h' }] })).toThrow(
      /two schedules named "x"/,
    );
  });

  it('keeps an interval’s cadence and skips missed deliveries', () => {
    const cadence = toCadence({ name: 'x', message: 'm', every: '1h' });
    const t0 = Date.UTC(2026, 0, 1);
    expect(firstRun(cadence, t0)).toBe(t0 + 3_600_000);
    expect(nextRun(cadence, t0, t0 + 5)).toBe(t0 + 3_600_000);
    expect(nextRun(cadence, t0, t0 + 3.5 * 3_600_000)).toBe(t0 + 4 * 3_600_000); // down for hours: next one, once
  });

  it('finds the next local time of day, across days and time-zone changes', () => {
    const berlin = toCadence({ name: 'x', message: 'm', daily: '07:30', timeZone: 'Europe/Berlin' });
    // 2026-03-28 is a Saturday; Berlin moves to summer time (UTC+2) on Sunday 2026-03-29.
    const saturdayNoon = Date.UTC(2026, 2, 28, 12);
    expect(new Date(firstRun(berlin, saturdayNoon)).toISOString()).toBe('2026-03-29T05:30:00.000Z');
    expect(new Date(firstRun(berlin, Date.UTC(2026, 2, 28, 5))).toISOString()).toBe('2026-03-28T06:30:00.000Z'); // winter: UTC+1

    const weekdays = toCadence({ name: 'x', message: 'm', daily: '09:00', timeZone: 'America/New_York', days: ['mon', 'tue', 'wed', 'thu', 'fri'] });
    expect(new Date(firstRun(weekdays, saturdayNoon)).toISOString()).toBe('2026-03-30T13:00:00.000Z'); // Monday, EDT
    const mondayNine = Date.UTC(2026, 2, 30, 13);
    expect(new Date(nextRun(weekdays, mondayNine, mondayNine)).toISOString()).toBe('2026-03-31T13:00:00.000Z');
  });
});
