import type { LiveState } from '@earendil-works/pi-durable';
import { describe, expect, it } from 'vitest';
import { defineAgent, defineTool, startAgent, type StreamEvent } from './index.ts';
import { type AgentEvent, LiveEvents, RESULT_PREVIEW_LENGTH, resultPreview, withToolDetails } from './events.ts';
import { obj, str } from './schema.ts';
import { answer, scriptedModels, toolCalls } from './testing.ts';

const live = (turn: number, attempt: number, text: string | undefined, extra: Partial<LiveState> = {}): LiveState =>
  ({
    run: { taskId: 7, inputs: [], turns: turn },
    generation: { attempt, ...(text === undefined ? {} : { message: { role: 'assistant', content: [{ type: 'text', text }] } }) },
    ...extra,
  }) as never;

function collect(states: LiveState[], answerText?: string): AgentEvent[] {
  const events: AgentEvent[] = [];
  const live = new LiveEvents((e) => events.push(e));
  for (const s of states) live.update(s);
  live.finish(answerText);
  return events;
}

describe('LiveEvents', () => {
  it('sends text as deltas and completes it from the answer', () => {
    expect(collect([live(0, 1, 'Hel'), live(0, 1, 'Hello, w')], 'Hello, world.')).toEqual([
      { type: 'text', text: 'Hel' },
      { type: 'text', text: 'lo, w' },
      { type: 'text', text: 'orld.' },
    ]);
  });

  it('starts a new message after a tool round, and reports tools even if first seen done', () => {
    const tools = (status: 'running' | 'done') => ({ tools: [{ callId: 'c1', name: 'echo', status }] }) as Partial<LiveState>;
    expect(collect([live(0, 1, 'Let me check.', tools('done')), live(1, 1, 'Done')], 'Done.')).toEqual([
      { type: 'text', text: 'Let me check.' },
      { type: 'tool_start', callId: 'c1', name: 'echo' },
      { type: 'tool_end', callId: 'c1', name: 'echo' },
      { type: 'message_start' },
      { type: 'text', text: 'Done' },
      { type: 'text', text: '.' },
    ]);
  });

  it('treats an answer it never saw as a message of its own', () => {
    expect(collect([live(0, 1, 'Let me check.')], 'All good.')).toEqual([
      { type: 'text', text: 'Let me check.' },
      { type: 'message_start' },
      { type: 'text', text: 'All good.' },
    ]);
  });

  it('resets text on a retry and on a rewritten message', () => {
    const backoff = { generation: { attempt: 1, retry: { at: 0, error: 'overloaded' } } } as Partial<LiveState>;
    expect(collect([live(0, 1, 'Hal'), { ...live(0, 1, undefined), ...backoff }, live(0, 2, 'Hi'), live(0, 2, 'Yo')], 'Yo')).toEqual([
      { type: 'text', text: 'Hal' },
      { type: 'retry', attempt: 2, error: 'overloaded' },
      { type: 'text_reset' },
      { type: 'text', text: 'Hi' },
      { type: 'text_reset' },
      { type: 'text', text: 'Yo' },
    ]);
  });
});

describe('streaming asks', () => {
  const echo = defineTool({
    name: 'echo',
    description: 'Echo text back',
    parameters: obj({ text: str() }),
    replay: 'safe',
    execute: async ({ text }) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { output: [{ type: 'text', text }] };
    },
  });
  const long = 'The kitchen light is on, the living room light is on, and the hallway is at twenty and a half degrees.';

  it('streams text and tool calls, ending with the result', async () => {
    const scripted = scriptedModels([toolCalls(['echo', { text: 'pong' }]), answer(long)], { tokensPerSecond: 150 });
    const running = await startAgent(defineAgent({ name: 'st', model: scripted.model, tools: [echo] }), {
      storage: 'memory',
      models: scripted.models,
    });
    const events: StreamEvent[] = [];
    for await (const event of running.stream('ping')) events.push(event);
    await running.close();

    const kinds = events.map((e) => e.type);
    expect(kinds.indexOf('tool_start')).toBeLessThan(kinds.indexOf('tool_end'));
    expect(kinds.indexOf('tool_end')).toBeLessThan(kinds.indexOf('text'));
    expect(events.find((e) => e.type === 'tool_start')).toMatchObject({ name: 'echo', args: { text: 'pong' } });
    expect(events.find((e) => e.type === 'tool_end')).toMatchObject({ name: 'echo', result: 'pong', isError: false });
    expect(events.at(-1)).toEqual({ type: 'done', result: { status: 'done', text: long } });
    const text = events.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join('');
    expect(text).toBe(long);
    expect(kinds.filter((k) => k === 'text').length).toBeGreaterThan(1); // it arrived in pieces
  });

  it('gives the same result through onEvent', async () => {
    const scripted = scriptedModels([answer('Hi there.')]);
    const running = await startAgent(defineAgent({ name: 'cb', model: scripted.model }), { storage: 'memory', models: scripted.models });
    const events: AgentEvent[] = [];
    const result = await running.ask('hello', { onEvent: (e) => events.push(e) });
    await running.close();
    expect(result).toEqual({ status: 'done', text: 'Hi there.' });
    expect(events.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join('')).toBe('Hi there.');
  });
});

describe('tool details', () => {
  it('adds arguments and results without reordering events, and sends plain events when a lookup fails', async () => {
    const sent: AgentEvent[] = [];
    const slow = <T>(value: T, ms: number) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    const detailed = withToolDetails((e) => sent.push(e), {
      args: (callId) => (callId === 'c1' ? slow({ id: 'x' }, 30) : Promise.reject(new Error('gone'))),
      result: (callId) => slow(callId === 'c1' ? { content: [{ type: 'text', text: 'ok' }], isError: false } : undefined, 5),
    });
    detailed.emit({ type: 'tool_start', callId: 'c1', name: 'a' });
    detailed.emit({ type: 'tool_start', callId: 'c2', name: 'b' });
    detailed.emit({ type: 'text', text: 'hi' });
    detailed.emit({ type: 'tool_end', callId: 'c1', name: 'a' });
    detailed.emit({ type: 'tool_end', callId: 'c2', name: 'b' });
    await detailed.drained();
    expect(sent).toEqual([
      { type: 'tool_start', callId: 'c1', name: 'a', args: { id: 'x' } },
      { type: 'tool_start', callId: 'c2', name: 'b' },
      { type: 'text', text: 'hi' },
      { type: 'tool_end', callId: 'c1', name: 'a', result: 'ok', isError: false },
      { type: 'tool_end', callId: 'c2', name: 'b' },
    ]);
  });

  it('previews results on one line, shortened', () => {
    expect(resultPreview([{ type: 'text', text: 'a\n  b' }, { type: 'image' }])).toBe('a b [image]');
    expect(resultPreview('plain')).toBe('plain');
    expect(resultPreview([{ type: 'text', text: '<harness> [error] Tool x was aborted </harness>' }])).toBe('Tool x was aborted');
    const long = resultPreview([{ type: 'text', text: 'x'.repeat(500) }]);
    expect(long).toHaveLength(RESULT_PREVIEW_LENGTH);
    expect(long.endsWith('…')).toBe(true);
  });

  it('marks a tool that failed', async () => {
    const broken = defineTool({
      name: 'broken',
      description: 'Always fails',
      parameters: obj({}),
      replay: 'safe',
      execute: async () => {
        throw new Error('the device is offline');
      },
    });
    const scripted = scriptedModels([toolCalls(['broken', {}]), answer('It failed.')]);
    const running = await startAgent(defineAgent({ name: 'br', model: scripted.model, tools: [broken] }), {
      storage: 'memory',
      models: scripted.models,
    });
    const events: AgentEvent[] = [];
    await running.ask('try', { onEvent: (e) => events.push(e) });
    await running.close();
    const end = events.find((e) => e.type === 'tool_end');
    expect(end).toMatchObject({ name: 'broken', isError: true });
    expect(end && 'result' in end ? end.result : '').toContain('the device is offline');
  });
});
