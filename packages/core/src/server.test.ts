import { afterEach, describe, expect, it } from 'vitest';
import { defineAgent, defineTool, type RunningAgent, serveAgent, startAgent } from './index.ts';
import { obj, str } from './schema.ts';
import { answer, scriptedModels, toolCalls } from './testing.ts';

const echo = defineTool({
  name: 'echo',
  description: 'Echo text back',
  parameters: obj({ text: str() }),
  replay: 'safe',
  execute: async ({ text }) => ({ output: [{ type: 'text', text }] }),
});

const slow = defineTool({
  name: 'slow',
  description: 'Takes a while',
  parameters: obj({}),
  replay: 'safe',
  execute: async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { output: [{ type: 'text', text: 'done' }] };
  },
});

const guardedEcho = defineTool({ ...echo, name: 'guarded_echo', approval: true });

/** Parse an SSE body into [event, data] pairs. */
function parseSse(body: string): [string, unknown][] {
  return body
    .split('\n\n')
    .filter((block) => block.startsWith('event:'))
    .map((block) => {
      const [eventLine, dataLine] = block.split('\n');
      return [eventLine!.slice('event: '.length), JSON.parse(dataLine!.slice('data: '.length))];
    });
}

describe('serveAgent', () => {
  let running: RunningAgent | undefined;
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    await running?.close();
    running = undefined;
    close = undefined;
  });

  async function serve(responses: Parameters<typeof scriptedModels>[0], token?: string) {
    const scripted = scriptedModels(responses);
    running = await startAgent(defineAgent({ name: 'api', model: scripted.model, tools: [echo, slow, guardedEcho] }), {
      storage: 'memory',
      models: scripted.models,
    });
    const server = await serveAgent(running, { port: 0, ...(token ? { token } : {}) });
    close = server.close;
    return server.url;
  }

  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  it('stops a conversation that is waiting, and refuses keys that do not exist', async () => {
    const url = await serve([toolCalls(['guarded_echo', { text: 'x' }]), answer('never')]);
    const asked = post(`${url}/conversations/bob/messages`, { message: 'go' });
    for (let i = 0; i < 250; i++) {
      if (((await (await fetch(`${url}/approvals`)).json()) as { approvals: unknown[] }).approvals.length) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const stopped = await post(`${url}/conversations/bob/stop`, {});
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toEqual({ ok: true });
    expect(await (await asked).json()).toMatchObject({ result: { status: 'unanswered', reason: 'aborted' } });
    expect(await (await fetch(`${url}/approvals`)).json()).toEqual({ approvals: [] });

    expect((await post(`${url}/conversations/nobody/stop`, {})).status).toBe(404);
    expect(await (await fetch(`${url}/conversations`)).json()).toEqual({ keys: ['bob'] });
    expect(await (await post(`${url}/stop`, {})).json()).toEqual({ ok: true }); // idle: nothing to stop
  });

  it('answers with JSON, keeps keyed conversations apart, and returns history', async () => {
    const url = await serve([answer('main answer'), answer('alice answer')]);
    expect(await (await fetch(`${url}/health`)).json()).toEqual({ agent: 'api', model: running!.model });
    expect(running!.model).toMatch(/^faux/);

    expect(await (await post(`${url}/messages`, { message: 'hi' })).json()).toEqual({ result: { status: 'done', text: 'main answer' } });
    const alice = await post(`${url}/conversations/alice/messages`, { message: 'hello' });
    expect(await alice.json()).toEqual({ result: { status: 'done', text: 'alice answer' } });

    expect(await (await fetch(`${url}/conversations`)).json()).toEqual({ keys: ['alice'] });
    expect(await (await fetch(`${url}/conversations/alice/messages`)).json()).toEqual({
      messages: [
        { role: 'user', text: 'hello' },
        { role: 'assistant', text: 'alice answer' },
      ],
    });
    expect(await (await fetch(`${url}/messages?limit=1`)).json()).toEqual({ messages: [{ role: 'assistant', text: 'main answer' }] });
  });

  it('streams events as SSE, ending with the result', async () => {
    const url = await serve([toolCalls(['echo', { text: 'pong' }]), answer('pong')]);
    const res = await post(`${url}/messages`, { message: 'ping' }, { accept: 'text/event-stream' });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = parseSse(await res.text());
    const names = events.map(([name]) => name);
    expect(names).toContain('tool_start');
    expect(events.filter(([n]) => n === 'text').map(([, d]) => (d as { text: string }).text).join('')).toBe('pong');
    expect(events.at(-1)).toEqual(['done', { result: { status: 'done', text: 'pong' } }]);
  });

  it('keeps a run going when the client disconnects, and reattaches by requestId', async () => {
    const url = await serve([toolCalls(['slow', {}]), answer('finished')]);
    const res = await post(`${url}/messages`, { message: 'go', requestId: 'r-1' }, { accept: 'text/event-stream' });
    // Read until the tool starts, then hang up.
    const reader = res.body!.getReader();
    let seen = '';
    while (!seen.includes('tool_start')) seen += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();

    const again = await post(`${url}/messages`, { message: 'go', requestId: 'r-1' });
    expect(await again.json()).toEqual({ result: { status: 'done', text: 'finished' } });
    expect(await (await fetch(`${url}/messages`)).json()).toEqual({
      messages: [
        { role: 'user', text: 'go' }, // asked once, though posted twice
        { role: 'assistant', text: 'finished' },
      ],
    });
  });

  it('lists and answers approvals, and streams the request', async () => {
    const url = await serve([toolCalls(['guarded_echo', { text: 'hi' }]), answer('approved and echoed')]);
    const streamed = post(`${url}/messages`, { message: 'go' }, { accept: 'text/event-stream' }).then((r) => r.text());
    let approvals: { id: string; tool: string }[] = [];
    for (let i = 0; i < 250 && approvals.length === 0; i++) {
      approvals = ((await (await fetch(`${url}/approvals`)).json()) as { approvals: typeof approvals }).approvals;
      if (!approvals.length) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(approvals).toMatchObject([{ tool: 'guarded_echo' }]);
    expect((await post(`${url}/approvals/${approvals[0]!.id}`, { approved: 'yes' })).status).toBe(400);
    expect(await (await post(`${url}/approvals/${approvals[0]!.id}`, { approved: true })).json()).toEqual({ ok: true });
    expect((await post(`${url}/approvals/${approvals[0]!.id}`, { approved: true })).status).toBe(404);

    const events = parseSse(await streamed);
    expect(events.find(([name]) => name === 'approval_requested')?.[1]).toMatchObject({ approval: { tool: 'guarded_echo' } });
    expect(events.at(-1)).toEqual(['done', { result: { status: 'done', text: 'approved and echoed' } }]);
  });

  it('requires the token when one is set', async () => {
    const url = await serve([answer('ok')], 'secret');
    expect((await fetch(`${url}/health`)).status).toBe(401);
    expect((await fetch(`${url}/health`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(`${url}/health`, { headers: { authorization: 'Bearer secret' } })).status).toBe(200);
  });

  it('rejects bad requests with a reason', async () => {
    const url = await serve([]);
    expect((await post(`${url}/messages`, { message: '' })).status).toBe(400);
    expect((await fetch(`${url}/messages`, { method: 'POST', body: 'x', headers: { 'content-type': 'application/json' } })).status).toBe(400);
    expect((await fetch(`${url}/messages`, { method: 'POST', body: '{}' })).status).toBe(415);
    expect((await fetch(`${url}/nope`)).status).toBe(404);
    expect((await fetch(`${url}/conversations`, { method: 'DELETE' })).status).toBe(405);
    expect(await (await post(`${url}/conversations/${'x'.repeat(300)}/messages`, { message: 'hi' })).json()).toEqual({
      error: expect.stringContaining('key'),
    });
  });

  it('refuses to listen beyond loopback without a token', async () => {
    const scripted = scriptedModels([]);
    running = await startAgent(defineAgent({ name: 'open', model: scripted.model }), { storage: 'memory', models: scripted.models });
    await expect(serveAgent(running, { host: '0.0.0.0', port: 0 })).rejects.toThrow(/without a token/);
  });
  it('schedules, lists and cancels messages, and streams deliveries as events', async () => {
    const url = await serve([answer('Hello, later.')]);
    const events = await fetch(`${url}/events`);
    const reader = events.body!.getReader();
    const kept = await post(`${url}/schedules`, { message: 'Say hello.', inMs: 150, conversation: 'alice' });
    const { schedule } = (await kept.json()) as { schedule: { id: string; conversation: string } };
    expect(schedule.conversation).toBe('alice');
    const dropped = (await (await post(`${url}/schedules`, { message: 'Never mind.', inMs: 60_000 })).json()) as { schedule: { id: string } };
    expect(((await (await fetch(`${url}/schedules`)).json()) as { schedules: unknown[] }).schedules).toHaveLength(2);
    expect((await fetch(`${url}/schedules/${dropped.schedule.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await fetch(`${url}/schedules/${dropped.schedule.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await post(`${url}/schedules`, { message: 'x' })).status).toBe(400);

    let body = '';
    while (!body.includes('event: delivery')) body += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    const [[, delivery]] = parseSse(body) as [[string, { id: string; message: string; requestId: string; conversation: string }]];
    expect(delivery).toMatchObject({ id: schedule.id, message: 'Say hello.', conversation: 'alice' });
    const followed = await post(`${url}/conversations/alice/messages`, { message: delivery.message, requestId: delivery.requestId });
    expect(await followed.json()).toEqual({ result: { status: 'done', text: 'Hello, later.' } });
  });
});
