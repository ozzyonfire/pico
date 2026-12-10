// An HTTP API for a running agent, on node:http with Server-Sent Events for streaming.
//
//   GET  /health                           { agent, model }
//   GET  /conversations                    { keys }
//   POST /messages                         ask the main conversation: { message, requestId? }
//   GET  /messages?limit=50                the main conversation's latest messages: { messages }
//   POST /conversations/:key/messages      the same, for the conversation of a key (created on first use)
//   GET  /conversations/:key/messages
//   POST /stop                             stop what the main conversation is doing → { ok } once it is idle; its
//   POST /conversations/:key/stop          asks settle unanswered with reason "aborted" (404 for an unknown key)
//   GET  /approvals                        tool calls waiting for a person: { approvals }
//   POST /approvals/:id                    answer one: { approved, note? } → { ok } (404 if nothing waits under id)
//   GET  /schedules                        pending schedules: { schedules }
//   POST /schedules                        { message, at? | inMs?, key?, conversation? } → { schedule }
//   DELETE /schedules/:id                  cancel one → { ok } (404 if none is pending under id)
//   GET  /events                           SSE of what the agent does on its own: `event: delivery` (a schedule
//                                          delivered; follow its answer by POSTing its message and requestId)
//
// A POST answers with JSON ({ result }) once the answer is done, or, with `Accept: text/event-stream`, streams the
// agent's events as SSE (`event: text`, `event: tool_start`, ...) and ends with `event: done` ({ result }).
//
// Runs are durable: a client that disconnects does not stop its run. To reattach, POST again with the same requestId:
// the ask waits on the original run, and the stream starts with the answer's text so far.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AgentConversation, RunningAgent } from './runtime.ts';

export interface ServerOptions {
  /**
   * Required bearer token (`Authorization: Bearer <token>`). Without one, the API is open to anyone who can reach it,
   * so `serveAgent` refuses to listen beyond the loopback interface without a token.
   */
  readonly token?: string;
}

export interface ServeOptions extends ServerOptions {
  /** Default 3000; 0 picks a free port. */
  readonly port?: number;
  /** Default 127.0.0.1. */
  readonly host?: string;
}

const MAX_BODY_BYTES = 1 << 20;
const MAX_MESSAGE_CHARS = 100_000;
const KEEPALIVE_MS = 15_000;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const digest = (text: string) => createHash('sha256').update(text).digest();

/** A request listener serving `running`'s API, to mount in a server of your own. */
export function agentRequestListener(running: RunningAgent, options: ServerOptions = {}): RequestListener {
  const expected = options.token === undefined ? undefined : digest(`Bearer ${options.token}`);

  return (req, res) => {
    void (async () => {
      try {
        if (expected && !timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
          res.setHeader('WWW-Authenticate', 'Bearer');
          throw new HttpError(401, 'Missing or wrong bearer token');
        }
        await route(running, req, res);
      } catch (error) {
        if (res.headersSent) {
          res.end();
          return;
        }
        const status = error instanceof HttpError ? error.status : 500;
        const message = error instanceof HttpError ? error.message : 'Internal error';
        if (!(error instanceof HttpError)) console.error(error);
        sendJson(res, status, { error: message });
      }
    })();
  };
}

async function route(running: RunningAgent, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const method = req.method ?? 'GET';

  if (parts.length === 1 && parts[0] === 'health') {
    allow(method, 'GET');
    return sendJson(res, 200, { agent: running.definition.name, model: running.model });
  }
  if (parts.length === 1 && parts[0] === 'conversations') {
    allow(method, 'GET');
    return sendJson(res, 200, { keys: await running.conversations() });
  }

  if (parts.length === 1 && parts[0] === 'approvals') {
    allow(method, 'GET');
    return sendJson(res, 200, { approvals: await running.approvals() });
  }
  if (parts.length === 2 && parts[0] === 'approvals') {
    allow(method, 'POST');
    const body = await readJson(req);
    const { approved, note } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    if (typeof approved !== 'boolean') throw new HttpError(400, 'approved must be true or false');
    if (note !== undefined && (typeof note !== 'string' || note.length > 2000)) throw new HttpError(400, 'note must be a string of up to 2000 characters');
    const ok = approved ? await running.approve(parts[1]!, note) : await running.deny(parts[1]!, note);
    if (!ok) throw new HttpError(404, 'Nothing is waiting for approval under that id');
    return sendJson(res, 200, { ok });
  }

  if (parts.length === 1 && parts[0] === 'schedules') {
    if (method === 'GET') return sendJson(res, 200, { schedules: await running.schedules() });
    allow(method, 'POST');
    const body = await readJson(req);
    if (typeof body !== 'object' || body === null) throw new HttpError(400, 'Body must be a JSON object');
    const { message, at, inMs, key, conversation } = body as Record<string, unknown>;
    if (typeof message !== 'string' || message.length > MAX_MESSAGE_CHARS) throw new HttpError(400, `message must be a string of up to ${MAX_MESSAGE_CHARS} characters`);
    if (at !== undefined && typeof at !== 'number' && typeof at !== 'string') throw new HttpError(400, 'at must be epoch milliseconds or an ISO time');
    if (inMs !== undefined && typeof inMs !== 'number') throw new HttpError(400, 'inMs must be a number');
    if (conversation !== undefined && typeof conversation !== 'string') throw new HttpError(400, 'conversation must be a key');
    const when = typeof at === 'string' ? new Date(at) : at;
    if (when instanceof Date && Number.isNaN(when.getTime())) throw new HttpError(400, 'at is not a valid time');
    const target = await open(running, conversation);
    try {
      const schedule = await target.schedule({ message, ...(when === undefined ? {} : { at: when }), ...(inMs === undefined ? {} : { inMs }), ...(key === undefined ? {} : { key: key as string }) });
      return sendJson(res, 200, { schedule });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
  }
  if (parts.length === 2 && parts[0] === 'schedules') {
    allow(method, 'DELETE');
    if (!(await running.cancelSchedule(parts[1]!))) throw new HttpError(404, 'No schedule is pending under that id');
    return sendJson(res, 200, { ok: true });
  }
  if (parts.length === 1 && parts[0] === 'events') {
    allow(method, 'GET');
    return streamEvents(running, req, res);
  }

  if ((parts.length === 1 && parts[0] === 'stop') || (parts.length === 3 && parts[0] === 'conversations' && parts[2] === 'stop')) {
    allow(method, 'POST');
    const key = parts.length === 3 ? parts[1]! : undefined;
    // Stopping must not create a conversation: an unknown key has nothing to stop.
    if (key !== undefined && !(await running.conversations()).includes(key)) throw new HttpError(404, 'No conversation has that key');
    await (await open(running, key)).stop();
    return sendJson(res, 200, { ok: true });
  }

  let key: string | undefined;
  if (parts.length === 1 && parts[0] === 'messages') key = undefined;
  else if (parts.length === 3 && parts[0] === 'conversations' && parts[2] === 'messages') key = parts[1];
  else throw new HttpError(404, 'Not found');

  if (method === 'GET') {
    const conversation = await open(running, key);
    const limit = Number(url.searchParams.get('limit') ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new HttpError(400, 'limit must be 1-1000');
    return sendJson(res, 200, { messages: await conversation.history({ limit }) });
  }
  allow(method, 'POST');
  const { message, requestId } = parseAsk(await readJson(req));
  const conversation = await open(running, key);
  if ((req.headers.accept ?? '').includes('text/event-stream')) return streamAsk(conversation, message, requestId, res);
  const result = await conversation.ask(message, requestId === undefined ? {} : { requestId });
  sendJson(res, 200, { result });
}

async function open(running: RunningAgent, key: string | undefined): Promise<AgentConversation> {
  try {
    return await running.conversation(key);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }
}

async function streamAsk(conversation: AgentConversation, message: string, requestId: string | undefined, res: ServerResponse) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  // A client that goes away leaves the run going; only the writes stop.
  const send = (event: string, data: unknown) => {
    if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const keepalive = setInterval(() => {
    if (!res.destroyed) res.write(': keepalive\n\n');
  }, KEEPALIVE_MS);
  try {
    for await (const event of conversation.stream(message, requestId === undefined ? {} : { requestId })) {
      const { type, ...data } = event;
      send(type, data);
    }
  } catch (error) {
    send('error', { error: error instanceof Error ? error.message : String(error) });
  } finally {
    clearInterval(keepalive);
    res.end();
  }
}

async function streamEvents(running: RunningAgent, req: IncomingMessage, res: ServerResponse) {
  const stop = await running.onDelivery((delivery) => {
    if (!res.destroyed) res.write(`event: delivery\ndata: ${JSON.stringify(delivery)}\n\n`);
  });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const keepalive = setInterval(() => {
    if (!res.destroyed) res.write(': keepalive\n\n');
  }, KEEPALIVE_MS);
  await new Promise<void>((resolve) => {
    req.socket.once('close', resolve);
    res.once('close', resolve);
  });
  clearInterval(keepalive);
  await stop();
}

function allow(method: string, expected: string): void {
  if (method !== expected) throw new HttpError(405, `Use ${expected}`);
}

function parseAsk(body: unknown): { message: string; requestId?: string } {
  if (typeof body !== 'object' || body === null) throw new HttpError(400, 'Body must be a JSON object');
  const { message, requestId } = body as Record<string, unknown>;
  if (typeof message !== 'string' || !message.trim()) throw new HttpError(400, 'message must be a non-empty string');
  if (message.length > MAX_MESSAGE_CHARS) throw new HttpError(413, `message is longer than ${MAX_MESSAGE_CHARS} characters`);
  if (requestId !== undefined && (typeof requestId !== 'string' || !requestId || requestId.length > 200)) {
    throw new HttpError(400, 'requestId must be a string of 1-200 characters');
  }
  return requestId === undefined ? { message } : { message, requestId };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!(req.headers['content-type'] ?? '').includes('application/json')) throw new HttpError(415, 'Send application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Body is not valid JSON');
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** Serve `running`'s API. Close the returned server before `running.close()`. */
export async function serveAgent(
  running: RunningAgent,
  options: ServeOptions = {},
): Promise<{ readonly server: Server; readonly url: string; close(): Promise<void> }> {
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK.has(host) && !options.token) {
    throw new Error(`Refusing to serve on ${host} without a token: anyone who can reach it could use the agent`);
  }
  const server = createServer(agentRequestListener(running, options));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 3000, host, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    server,
    url: `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
