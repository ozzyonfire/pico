// Schedules: messages the agent receives later, once or on a cadence, so it can speak first.
//
// Each schedule is a background Pi task owned by its conversation. It sleeps, holding no process, until its time; then
// it admits its message as an input, and the agent answers as if someone had asked. A process that was down at that
// time delivers it on its next start. Recurring schedules are declared on the agent and kept in step with the code at
// every start; one-off schedules are created by tools (`api.schedule`) or by code (`conversation.schedule`).
//
// Pending schedules and recent deliveries live in one agent-wide document, so any client can list, cancel and follow
// them. A delivery's request id lets a client follow the answer as if it had asked: `ask(message, { requestId })`.

import type { Context } from '@earendil-works/chord/context';
import { type ConversationId, defineDoc, defineSignal, defineTask, type DocumentReader, type TaskId, type Tx } from '@earendil-works/pi-durable';
import { bool } from '@earendil-works/pi-schema';
import { keyLookup } from './keys.ts';

/** A one-off message for the agent, from a tool or from code. */
export interface ScheduleOptions {
  /** What the agent receives, as an input it answers. Write it as an instruction: "Remind the user to stretch." */
  readonly message: string;
  /** When, as a time or epoch milliseconds. Give this or `inMs`. */
  readonly at?: Date | number;
  /** In how many milliseconds. */
  readonly inMs?: number;
  /**
   * Makes scheduling idempotent within the conversation: while a schedule with this key is pending, scheduling the key
   * again returns it instead of adding another (as when a replay-safe tool reruns after a crash).
   */
  readonly key?: string;
}

export type Weekday = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat';
const WEEKDAYS: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** A message the agent receives on a cadence, declared with `defineAgent({ schedules })`. Give `every` or `daily`. */
export interface RecurringSchedule {
  /** Stable name, such as "morning-check": the running schedule is matched to the code by it on every start. */
  readonly name: string;
  readonly message: string;
  /** An interval: milliseconds, or "90s", "15m", "2h", "1d". The first delivery is one interval after it is created. */
  readonly every?: number | string;
  /** A local time of day, "HH:MM" (24-hour), such as "07:30". */
  readonly daily?: string;
  /** With `daily`: only on these days. Default every day. */
  readonly days?: readonly Weekday[];
  /** With `daily`: an IANA time zone, such as "Europe/Berlin". Default the system's. */
  readonly timeZone?: string;
  /** The conversation key it speaks in. Default the main conversation. */
  readonly conversation?: string;
}

/** A schedule that has not delivered yet (or, if recurring, its next delivery). */
export interface ScheduledMessage {
  /** Pass to `cancelSchedule()`. */
  readonly id: string;
  readonly message: string;
  /** When it delivers next, epoch milliseconds. */
  readonly at: number;
  /** The conversation's key; undefined for the main conversation. */
  readonly conversation: string | undefined;
  /** The recurring schedule's name; undefined for a one-off. */
  readonly recurring: string | undefined;
  readonly key: string | undefined;
}

/** A schedule that delivered its message. Follow the answer with `ask(message, { requestId })` on its conversation. */
export interface Delivery {
  readonly id: string;
  readonly message: string;
  readonly conversation: string | undefined;
  readonly recurring: string | undefined;
  readonly requestId: string;
  readonly deliveredAt: number;
}

/** A recurring schedule as stored in its task: validated, with its time zone resolved. */
type Cadence = {
  readonly name: string;
  readonly every?: number;
  readonly daily?: { readonly hour: number; readonly minute: number };
  readonly days?: readonly number[];
  readonly timeZone?: string;
};

type StoredSchedule = {
  readonly message: string;
  at: number;
  /** Which delivery is next, so a cancel reaches the key it listens on. */
  n: number;
  readonly conversationId: number;
  readonly recurring?: string;
  readonly key?: string;
};
type StoredDelivery = Omit<Delivery, 'conversation' | 'recurring'> & { readonly seq: number; readonly conversationId: number; readonly recurring?: string };

export const SchedulesDoc = defineDoc<{
  pending: Record<string, StoredSchedule>;
  /** Running recurring schedules by name, with the spec they were created from. */
  recurring: Record<string, { id: string; spec: string }>;
  /** The latest deliveries, oldest first; `seq` counts every delivery ever. */
  recent: StoredDelivery[];
  seq: number;
}>({
  kind: 'pico.schedules',
  version: 1,
  scope: 'session',
  initial: () => ({ pending: {}, recurring: {}, recent: [], seq: 0 }),
  checkpointWhen: () => false,
});

const RECENT = 50;

export const ScheduleCancel = defineSignal({ name: 'pico.schedule-cancel', version: 1, schema: bool() });
// A timed wake expires the keys a sleep listened on, so each delivery listens on a key of its own.
const cancelKey = (n: number) => `cancel-${n}`;

type Input = { readonly message: string; readonly first: number; readonly cadence?: Cadence };
type Checkpoint = { phase: 'wait'; at: number; n: number } | { phase: 'fire'; at: number; n: number };

export const ScheduleTask = defineTask<Input, Checkpoint, null>({
  name: 'pico.schedule',
  version: 1,
  initial: (input) => ({ phase: 'wait', at: input.first, n: 0 }),
  phases: {
    wait: (task, runtime, context) =>
      runtime.commit(() => sleep(task.state.checkpoint.at, task.state.checkpoint.n), context),
    fire: async (task, runtime, context) => {
      const id = String(task.id);
      const { at, n } = task.state.checkpoint;
      const cancelled = (await runtime.readSignal(ScheduleCancel, cancelKey(n), context))?.kind === 'value';
      const now = runtime.now();
      if (!cancelled && now < at) return runtime.commit(() => sleep(at, n), context); // woken early
      if (cancelled) {
        return runtime.commit(async (tx) => {
          delete (await tx.doc(SchedulesDoc)).pending[id];
          return done();
        }, context);
      }
      const { message, cadence } = task.input;
      const next = cadence && nextRun(cadence, at, now);
      const conversation = await runtime.conversation(runtime.conversationId, context);
      await runtime.commit(async (tx) => {
        const requestId = `pico-schedule-${id}-${n}`;
        const doc = await tx.doc(SchedulesDoc);
        // No record: it was cancelled. A conversation that is gone cannot hear it. Either way the schedule ends.
        if (!doc.pending[id] || !conversation) {
          delete doc.pending[id];
          return done();
        }
        await conversation.admit(tx, { type: 'input', content: message, requestId });
        doc.seq += 1;
        doc.recent.push({
          seq: doc.seq,
          id,
          message,
          conversationId: runtime.conversationId as unknown as number,
          ...(cadence ? { recurring: cadence.name } : {}),
          requestId,
          deliveredAt: now,
        });
        doc.recent.splice(0, Math.max(0, doc.recent.length - RECENT));
        const pending = doc.pending[id]!;
        if (next === undefined) {
          delete doc.pending[id];
          return done();
        }
        pending.at = next;
        pending.n = n + 1;
        return sleep(next, n + 1);
      }, context);
    },
  },
  abort: (task, runtime, context) =>
    runtime.commit(async (tx) => {
      delete (await tx.doc(SchedulesDoc)).pending[String(task.id)];
      return { status: 'terminal', outcome: { status: 'aborted' } };
    }, context),
});

function sleep(at: number, n: number) {
  return { status: 'sleeping' as const, until: at, signals: [ScheduleCancel.key(cancelKey(n))], checkpoint: { phase: 'fire' as const, at, n } };
}
function done() {
  return { status: 'terminal' as const, outcome: { status: 'completed' as const, result: null } };
}

// --- Creating, listing and cancelling ---

/** Validate one-off options against the clock; returns the delivery time. */
export function deliveryTime(options: ScheduleOptions, now: number): number {
  if (typeof options?.message !== 'string' || options.message.trim() === '') throw new Error('A schedule needs a message');
  if ((options.at === undefined) === (options.inMs === undefined)) throw new Error('A schedule needs one of "at" or "inMs"');
  const at = options.inMs !== undefined ? now + options.inMs : options.at instanceof Date ? options.at.getTime() : options.at!;
  if (!Number.isFinite(at)) throw new Error('A schedule needs a valid time');
  if (options.key !== undefined && (typeof options.key !== 'string' || options.key === '' || options.key.length > 256)) {
    throw new Error('A schedule key must be a string of 1-256 characters');
  }
  return Math.max(at, now);
}

/** Inside `tx`: schedule a one-off message in conversation `conversationId`. */
export async function addSchedule(tx: Tx, conversationId: ConversationId, options: ScheduleOptions, now: number): Promise<ScheduledMessage> {
  const at = deliveryTime(options, now);
  const doc = await tx.doc(SchedulesDoc);
  const cid = conversationId as unknown as number;
  if (options.key !== undefined) {
    for (const [id, stored] of Object.entries(doc.pending)) {
      if (stored.conversationId === cid && stored.key === options.key) return toScheduled(id, stored, () => undefined);
    }
  }
  const taskId = await tx.createTask(ScheduleTask, { message: options.message, first: at }, { ownership: { kind: 'conversation' }, conversationId, background: true });
  const id = String(taskId);
  const stored: StoredSchedule = { message: options.message, at, n: 0, conversationId: cid, ...(options.key === undefined ? {} : { key: options.key }) };
  doc.pending[id] = stored;
  return toScheduled(id, stored, () => undefined);
}

/** Inside `tx`: cancel schedule `id`. False when nothing is pending under it. */
export async function cancelIn(tx: Tx, id: string, conversationId?: ConversationId): Promise<boolean> {
  const doc = await tx.doc(SchedulesDoc);
  const stored = /^\d+$/.test(id) ? doc.pending[id] : undefined;
  if (!stored || (conversationId !== undefined && stored.conversationId !== (conversationId as unknown as number))) return false;
  // Without its record it delivers nothing; the signal wakes its task to end now rather than when it comes due.
  delete doc.pending[id];
  await tx.signal(Number(id) as unknown as TaskId, ScheduleCancel, cancelKey(stored.n), true);
  for (const [name, entry] of Object.entries(doc.recurring)) if (entry.id === id) delete doc.recurring[name];
  return true;
}

export async function listSchedules(reader: DocumentReader, context: Context, conversationId?: ConversationId): Promise<ScheduledMessage[]> {
  const pending = (await reader.snapshot(SchedulesDoc, context))?.pending ?? {};
  const keyOf = await keyLookup(reader, context);
  return Object.entries(pending)
    .filter(([, stored]) => conversationId === undefined || stored.conversationId === (conversationId as unknown as number))
    .map(([id, stored]) => toScheduled(id, stored, keyOf))
    .sort((a, b) => a.at - b.at);
}

export function toScheduled(id: string, stored: StoredSchedule, keyOf: (id: ConversationId) => string | undefined): ScheduledMessage {
  return {
    id,
    message: stored.message,
    at: stored.at,
    conversation: keyOf(stored.conversationId as unknown as ConversationId),
    recurring: stored.recurring,
    key: stored.key,
  };
}

export function toDelivery(stored: StoredDelivery, keyOf: (id: ConversationId) => string | undefined): Delivery {
  const { seq: _seq, conversationId, recurring, ...rest } = stored;
  return { ...rest, recurring, conversation: keyOf(conversationId as unknown as ConversationId) };
}

// --- Recurring schedules ---

const SCHEDULE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Validate a declared schedule and resolve its defaults; throws with what is wrong. */
export function toCadence(schedule: RecurringSchedule): Cadence {
  const name = schedule?.name;
  if (typeof name !== 'string' || !SCHEDULE_NAME.test(name)) {
    throw new Error(`Schedule name "${name}" must be 1-64 lowercase letters, digits, ".", "_" or "-"`);
  }
  const where = `Schedule "${name}"`;
  if (typeof schedule.message !== 'string' || schedule.message.trim() === '') throw new Error(`${where} needs a message`);
  if ((schedule.every === undefined) === (schedule.daily === undefined)) throw new Error(`${where} needs one of "every" or "daily"`);
  if (schedule.conversation !== undefined && (typeof schedule.conversation !== 'string' || schedule.conversation === '')) {
    throw new Error(`${where} conversation must be a non-empty key`);
  }
  if (schedule.every !== undefined) {
    if (schedule.days !== undefined || schedule.timeZone !== undefined) throw new Error(`${where}: "days" and "timeZone" go with "daily"`);
    let every = schedule.every;
    if (typeof every === 'string') {
      const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(every.trim());
      if (!match) throw new Error(`${where} every "${every}" must be a number and a unit: ms, s, m, h or d, such as "15m"`);
      every = Number(match[1]) * UNITS[match[2]!]!;
    }
    if (!Number.isFinite(every) || every < 100) throw new Error(`${where} every must be at least 100 milliseconds`);
    return { name, every };
  }
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(schedule.daily!.trim());
  if (!match) throw new Error(`${where} daily "${schedule.daily}" must be a 24-hour time, such as "07:30"`);
  const timeZone = schedule.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new Error(`${where} timeZone "${timeZone}" is not a known time zone`);
  }
  let days: number[] | undefined;
  if (schedule.days !== undefined) {
    days = schedule.days.map((day) => {
      const index = WEEKDAYS.indexOf(day);
      if (index < 0) throw new Error(`${where} day "${day}" must be one of ${WEEKDAYS.join(', ')}`);
      return index;
    });
    if (days.length === 0) throw new Error(`${where} days must not be empty`);
    days = [...new Set(days)].sort();
  }
  return { name, daily: { hour: Number(match[1]), minute: Number(match[2]) }, ...(days ? { days } : {}), timeZone };
}

/** The first delivery of a cadence created at `now`. */
export function firstRun(cadence: Cadence, now: number): number {
  return cadence.every !== undefined ? now + cadence.every : nextDaily(cadence, now);
}

/**
 * The delivery after the one due at `at`, delivered at `now`. Missed deliveries (the process was down) are skipped:
 * the next is always in the future.
 */
export function nextRun(cadence: Cadence, at: number, now: number): number {
  if (cadence.every === undefined) return nextDaily(cadence, Math.max(at, now));
  const every = cadence.every;
  const next = at + every;
  return next > now ? next : at + (Math.floor((now - at) / every) + 1) * every;
}

/** The first time after `after` that is the cadence's time of day, on one of its days, in its time zone. */
function nextDaily(cadence: Cadence, after: number): number {
  const { hour, minute } = cadence.daily!;
  const timeZone = cadence.timeZone!;
  const today = zoned(after, timeZone);
  for (let i = 0; i <= 8; i++) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + i));
    if (cadence.days && !cadence.days.includes(day.getUTCDay())) continue;
    const time = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, timeZone);
    if (time > after) return time;
  }
  throw new Error(`Schedule "${cadence.name}" has no next time`);
}

const formats = new Map<string, Intl.DateTimeFormat>();
function zoned(time: number, timeZone: string) {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(new Date(time)).map((p) => [p.type, Number(p.value)]));
  return { year: parts.year!, month: parts.month!, day: parts.day!, hour: parts.hour!, minute: parts.minute!, second: parts.second! };
}

/** The UTC instant of a wall-clock time in `timeZone`. In a DST gap, the time an hour later. */
function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const offsetAt = (time: number) => {
    const z = zoned(time, timeZone);
    return Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second) - Math.floor(time / 1000) * 1000;
  };
  let time = wall - offsetAt(wall);
  time = wall - offsetAt(time);
  return time;
}

/** The spec a recurring schedule's task was created from; a changed spec replaces the task. */
export function specOf(cadence: Cadence, message: string, conversation: string | undefined): string {
  return JSON.stringify({ cadence, message, conversation: conversation ?? null });
}

/**
 * Inside `tx`: make the running recurring schedules match `declared` (each with its conversation id): create new or
 * changed ones, and cancel ones whose task ended, changed, or is no longer declared.
 */
export async function reconcileIn(
  tx: Tx,
  declared: readonly { cadence: Cadence; message: string; key: string | undefined; conversationId: ConversationId }[],
  live: (id: string) => Promise<boolean>,
  now: number,
): Promise<void> {
  const doc = await tx.doc(SchedulesDoc);
  const wanted = new Map(declared.map((d) => [d.cadence.name, d]));
  for (const [name, entry] of Object.entries(doc.recurring)) {
    const d = wanted.get(name);
    if (d && specOf(d.cadence, d.message, d.key) === entry.spec && doc.pending[entry.id] && (await live(entry.id))) {
      wanted.delete(name);
      continue;
    }
    await cancelIn(tx, entry.id);
    delete doc.recurring[name];
  }
  for (const d of wanted.values()) {
    const first = firstRun(d.cadence, now);
    const taskId = await tx.createTask(
      ScheduleTask,
      { message: d.message, first, cadence: d.cadence },
      { ownership: { kind: 'conversation' }, conversationId: d.conversationId, background: true },
    );
    const id = String(taskId);
    doc.pending[id] = { message: d.message, at: first, n: 0, conversationId: d.conversationId as unknown as number, recurring: d.cadence.name };
    doc.recurring[d.cadence.name] = { id, spec: specOf(d.cadence, d.message, d.key) };
  }
}
