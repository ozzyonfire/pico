// A Telegram channel: the Bot API over plain fetch, with long polling, so it needs no public URL.
//
//   import { telegram } from '@pico-agent/core/telegram';
//   defineAgent({ ..., channels: [telegram({ allow: [123456789] })] });
//
// Each chat talks in its own conversation, keyed "telegram:<chat id>". Approvals arrive with Approve/Deny buttons.
// The token comes from TELEGRAM_BOT_TOKEN (or `token`) and is never logged: errors name the method, not the URL.

import { type ChannelCheck, type ChannelContext, defineChannel, type OutboundMessage, type PicoChannel } from './channel.ts';
import { ConfigError } from './doctor.ts';

export interface TelegramOptions {
  /** Chat ids that may use the bot, or "anyone". Others are refused and told their chat id, to add here. */
  readonly allow: readonly (string | number)[] | 'anyone';
  /** The bot token from @BotFather. Default: the TELEGRAM_BOT_TOKEN environment variable, read at start. */
  readonly token?: string;
  /** Default "telegram". Name each channel differently to run two bots. */
  readonly name?: string;
  /** Default the global fetch. Tests pass `fakeTelegram().fetch`. */
  readonly fetch?: typeof fetch;
  /** Default https://api.telegram.org. */
  readonly apiUrl?: string;
  /** How long one getUpdates call waits for messages. Default 30. */
  readonly pollSeconds?: number;
}

export const TELEGRAM_TOKEN_ENV = 'TELEGRAM_BOT_TOKEN';
/** Telegram's limit on one message's text. */
const MAX_TEXT = 4096;
const CALLBACK = /^pico:(y|n):(\d+)$/;

/** An error from the Bot API, without the token. */
export class TelegramError extends Error {
  readonly method: string;
  readonly code: number | undefined;
  constructor(method: string, code: number | undefined, description: string) {
    super(`Telegram ${method} failed${code ? ` (${code})` : ''}: ${description}`);
    this.name = 'TelegramError';
    this.method = method;
    this.code = code;
  }
}

type Chat = { id: number | string };
type Message = { message_id: number; chat: Chat; text?: string };
type Update = {
  update_id: number;
  message?: Message;
  callback_query?: { id: string; data?: string; message?: Message };
};

export function telegram(options: TelegramOptions): PicoChannel {
  const name = options.name ?? 'telegram';
  const apiUrl = (options.apiUrl ?? 'https://api.telegram.org').replace(/\/$/, '');
  const token = () => options.token ?? process.env[TELEGRAM_TOKEN_ENV] ?? '';
  const pollSeconds = options.pollSeconds ?? 30;

  /** Call a Bot API method. Errors never contain the token. */
  async function call<T>(secret: string, method: string, body: object, signal?: AbortSignal): Promise<T> {
    const doFetch = options.fetch ?? fetch;
    let response: Response;
    try {
      response = await doFetch(`${apiUrl}/bot${secret}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new TelegramError(method, undefined, redact(error instanceof Error ? error.message : String(error), secret));
    }
    let json: { ok?: boolean; result?: T; error_code?: number; description?: string };
    try {
      json = (await response.json()) as typeof json;
    } catch {
      throw new TelegramError(method, response.status, 'the response was not JSON');
    }
    if (!json.ok) throw new TelegramError(method, json.error_code ?? response.status, redact(json.description ?? 'unknown error', secret));
    return json.result as T;
  }

  return defineChannel({
    name,
    allow: options.allow,

    async check({ live }): Promise<ChannelCheck> {
      const secret = token();
      if (!secret) {
        return {
          status: 'fail',
          message: `no bot token (${options.token === undefined ? TELEGRAM_TOKEN_ENV : 'token'} is empty)`,
          fix: `Create a bot with @BotFather in Telegram and set ${TELEGRAM_TOKEN_ENV}`,
        };
      }
      const who = options.allow === 'anyone' ? 'anyone' : `${options.allow.length} allowed chat${options.allow.length === 1 ? '' : 's'}`;
      let bot = 'token set';
      if (live) {
        try {
          const me = await call<{ username?: string }>(secret, 'getMe', {});
          bot = `@${me.username ?? 'bot'}`;
        } catch (error) {
          return { status: 'fail', message: error instanceof Error ? error.message : String(error), fix: `Check ${TELEGRAM_TOKEN_ENV}; @BotFather can show or revoke it` };
        }
      }
      if (options.allow === 'anyone') {
        return { status: 'warn', message: `${bot}, open to anyone`, fix: 'Anyone who finds the bot can use the agent: list chat ids in allow' };
      }
      if (options.allow.length === 0) {
        return { status: 'warn', message: `${bot}, no allowed chats`, fix: 'Message the bot: it replies with the chat id to add to allow' };
      }
      return { status: 'ok', message: `${bot}, ${who}` };
    },

    async start(ctx: ChannelContext) {
      const secret = token();
      if (!secret) throw new ConfigError(`Channel "${name}" has no bot token. Create a bot with @BotFather in Telegram and set ${TELEGRAM_TOKEN_ENV}.`);
      const api = <T>(method: string, body: object, signal?: AbortSignal) => call<T>(secret, method, body, signal);

      async function handle(update: Update): Promise<void> {
        const message = update.message;
        if (message && typeof message.text === 'string') {
          await ctx.receive({ address: String(message.chat.id), id: String(message.message_id), text: message.text });
          return;
        }
        const query = update.callback_query;
        if (!query) return;
        const match = CALLBACK.exec(query.data ?? '');
        const chat = query.message?.chat.id;
        const allowed = chat !== undefined && ctx.allowed(String(chat));
        let decided: boolean | undefined;
        if (match && allowed) decided = await ctx.decide(String(chat), match[2]!, match[1] === 'y');
        const approved = match?.[1] === 'y';
        const note = !allowed ? 'Not allowed here' : decided === undefined ? 'Not for this bot' : decided ? (approved ? 'Approved' : 'Denied') : 'No longer waiting';
        try {
          await api('answerCallbackQuery', { callback_query_id: query.id, text: note });
          // Replace the buttons with the outcome, so the chat shows what was decided.
          if (query.message && decided !== undefined) {
            await api('editMessageText', {
              chat_id: query.message.chat.id,
              message_id: query.message.message_id,
              text: `${query.message.text ?? ''}\n\n${decided ? (approved ? '✅ Approved' : '❌ Denied') : 'No longer waiting.'}`.slice(0, MAX_TEXT),
            });
          }
        } catch (error) {
          ctx.report(error);
        }
      }

      // Telegram confirms updates when getUpdates is next called with a higher offset, so each is handled (recorded
      // by Pico) before it is confirmed. A crash in between redelivers it, and Pico drops the duplicate.
      const polling = (async () => {
        let offset: number | undefined;
        let backoff = 1000;
        while (!ctx.signal.aborted) {
          try {
            const updates = await api<Update[]>(
              'getUpdates',
              { timeout: pollSeconds, allowed_updates: ['message', 'callback_query'], ...(offset === undefined ? {} : { offset }) },
              ctx.signal,
            );
            backoff = 1000;
            for (const update of updates) {
              await handle(update);
              offset = update.update_id + 1;
            }
          } catch (error) {
            if (ctx.signal.aborted) return;
            ctx.report(error instanceof TelegramError && error.code === 409 ? new TelegramError('getUpdates', 409, 'another process is polling this bot, or it has a webhook; only one may run') : error);
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, backoff);
              ctx.signal.addEventListener('abort', () => (clearTimeout(timer), resolve(undefined)), { once: true });
            });
            backoff = Math.min(backoff * 2, 30_000);
          }
        }
      })();

      return {
        async send(address: string, message: OutboundMessage) {
          const chat_id = /^-?\d+$/.test(address) ? Number(address) : address;
          if (message.type === 'approval') {
            const { id } = message.approval;
            await api('sendMessage', {
              chat_id,
              text: `Approval needed: ${message.approval.message}`.slice(0, MAX_TEXT),
              reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: `pico:y:${id}` }, { text: 'Deny', callback_data: `pico:n:${id}` }]] },
            });
            return;
          }
          const replyTo = message.type === 'answer' && message.replyTo !== undefined ? Number(message.replyTo) : undefined;
          const chunks = split(message.text);
          for (let i = 0; i < chunks.length; i++) {
            await api('sendMessage', {
              chat_id,
              text: chunks[i],
              ...(i === 0 && replyTo !== undefined && Number.isFinite(replyTo) ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
            });
          }
        },
        async close() {
          await polling;
        },
      };
    },
  });
}

/** Split text into Telegram-sized messages, at a line break where one is near. */
export function split(text: string, max = MAX_TEXT): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.length > 0 || chunks.length === 0) chunks.push(rest);
  return chunks;
}

function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join('<token>') : text;
}
