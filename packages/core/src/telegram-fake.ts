// A fake Telegram Bot API for tests: pass `fake.fetch` to `telegram({ fetch })`. No network.

type Json = Record<string, any>;

export interface FakeTelegramMessage {
  readonly message_id: number;
  readonly chat_id: number | string;
  readonly text: string;
  readonly reply_markup?: Json;
  readonly reply_parameters?: Json;
}

export interface FakeTelegram {
  /** The fetch to pass to `telegram({ fetch })`. */
  readonly fetch: typeof fetch;
  /** A person writes `text` in `chat`. Returns the message id. */
  say(chat: number, text: string): number;
  /** A person presses a button with `data` under the bot's message `messageId` in `chat`. Returns the query id. */
  press(chat: number, messageId: number, data: string): string;
  /** Deliver an update again, as Telegram does when the bot did not confirm it. */
  redeliver(updateId: number): void;
  /** Messages the bot sent (and edited), in order. */
  readonly sent: FakeTelegramMessage[];
  /** Every API call, in order, without the token. */
  readonly calls: { readonly method: string; readonly body: Json }[];
  /** Answers to button presses. */
  readonly callbackAnswers: Json[];
  /** Tokens the fake was called with, to check that it got the right one. */
  readonly tokens: Set<string>;
  /** Make the next `count` calls of `method` fail with a 500. */
  fail(method: string, count?: number): void;
  /** Wait until `find` returns something for the messages sent so far. */
  waitFor<T>(find: (sent: FakeTelegramMessage[]) => T | undefined, timeoutMs?: number): Promise<T>;
  /** The id of the last update. */
  readonly lastUpdateId: number;
}

export function fakeTelegram(options: { username?: string } = {}): FakeTelegram {
  const updates: Json[] = [];
  let updateId = 0;
  let messageId = 1000;
  let queryId = 0;
  const sent: FakeTelegramMessage[] = [];
  const calls: { method: string; body: Json }[] = [];
  const callbackAnswers: Json[] = [];
  const tokens = new Set<string>();
  const failures = new Map<string, number>();
  let wake: (() => void) | undefined;
  const pushed = () => {
    wake?.();
    wake = undefined;
  };
  // The confirmed offset: getUpdates returns only updates at or after it.
  let confirmed = 0;

  const push = (update: Json) => {
    updates.push({ update_id: ++updateId, ...update });
    pushed();
    return updateId;
  };

  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
  const error = (code: number, description: string) =>
    new Response(JSON.stringify({ ok: false, error_code: code, description }), { status: code, headers: { 'content-type': 'application/json' } });

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const match = /\/bot([^/]+)\/(\w+)$/.exec(url);
    if (!match) return error(404, 'Not Found');
    const [, token, method] = match as unknown as [string, string, string];
    tokens.add(decodeURIComponent(token));
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Json;
    calls.push({ method, body });
    const failing = failures.get(method) ?? 0;
    if (failing > 0) {
      failures.set(method, failing - 1);
      return error(500, 'Internal Server Error');
    }
    switch (method) {
      case 'getMe':
        return ok({ id: 1, is_bot: true, username: options.username ?? 'pico_test_bot' });
      case 'getUpdates': {
        if (typeof body.offset === 'number') confirmed = Math.max(confirmed, body.offset);
        const signal = init?.signal ?? undefined;
        const deadline = Date.now() + (typeof body.timeout === 'number' ? body.timeout : 0) * 1000;
        for (;;) {
          const ready = updates.filter((u) => u.update_id >= confirmed);
          if (ready.length > 0) return ok(ready);
          if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
          const left = deadline - Date.now();
          if (left <= 0) return ok([]);
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, left);
            wake = () => (clearTimeout(timer), resolve());
            signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
          });
        }
      }
      case 'sendMessage': {
        const message = { message_id: ++messageId, chat_id: body.chat_id, text: String(body.text), reply_markup: body.reply_markup, reply_parameters: body.reply_parameters };
        sent.push(message);
        return ok({ message_id: message.message_id, chat: { id: body.chat_id }, text: body.text });
      }
      case 'editMessageText': {
        const at = sent.findIndex((m) => m.message_id === body.message_id);
        if (at < 0) return error(400, 'Bad Request: message to edit not found');
        sent.push({ message_id: body.message_id, chat_id: body.chat_id, text: String(body.text) });
        return ok(true);
      }
      case 'answerCallbackQuery':
        callbackAnswers.push(body);
        return ok(true);
      default:
        return error(404, 'Not Found: method not found');
    }
  };

  return {
    fetch: fakeFetch as typeof fetch,
    say: (chat, text) => {
      const id = ++messageId;
      push({ message: { message_id: id, chat: { id: chat, type: 'private' }, text } });
      return id;
    },
    press: (chat, id, data) => {
      const query = String(++queryId);
      const original = sent.find((m) => m.message_id === id);
      push({ callback_query: { id: query, data, message: { message_id: id, chat: { id: chat }, text: original?.text } } });
      return query;
    },
    redeliver: (id) => {
      const update = updates.find((u) => u.update_id === id);
      if (!update) throw new Error(`no update ${id}`);
      confirmed = Math.min(confirmed, id);
      pushed();
    },
    sent,
    calls,
    callbackAnswers,
    tokens,
    fail: (method, count = 1) => failures.set(method, count),
    async waitFor(find, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = find(sent);
        if (found !== undefined) return found;
        if (Date.now() > deadline) throw new Error(`timed out; sent: ${JSON.stringify(sent.map((m) => m.text))}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    get lastUpdateId() {
      return updateId;
    },
  };
}
