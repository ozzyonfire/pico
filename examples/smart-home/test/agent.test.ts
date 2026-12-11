import { loadAgent, startAgent } from '@pico-agent/core';
import { answer, scriptedModels, toolCalls } from '@pico-agent/core/testing';
import { describe, expect, it } from 'vitest';
import { MemoryAuditLog } from '../src/audit.ts';
import { SimulatedHome } from '../src/home.ts';
import { HomePolicy, HomeSnapshot } from '../src/state.ts';

async function start(script: Parameters<typeof scriptedModels>[0]) {
  const home = new SimulatedHome();
  const audit = new MemoryAuditLog();
  const scripted = scriptedModels(script);
  const running = await startAgent(await loadAgent(new URL('../src/', import.meta.url)), {
    model: scripted.model,
    services: { home, audit },
    storage: 'memory',
    models: scripted.models,
  });
  return { home, audit, running };
}

async function waitForApproval(running: Awaited<ReturnType<typeof start>>['running']) {
  for (let i = 0; i < 250; i++) {
    const pending = await running.approvals();
    if (pending.length) return pending;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('no approval requested');
}

describe('smart-home agent', () => {
  it('ships its instructions in the system prompt', async () => {
    let system = '';
    const { running } = await start([
      (ctx) => {
        system = JSON.stringify(ctx.messages.filter((m) => m.role === 'system'));
        return answer('Hello.');
      },
    ]);
    await running.ask('Hi');
    expect(system).toContain('never guess it');
    await running.close();
  });

  it('reads a device and records what it saw', async () => {
    const { home, running } = await start([toolCalls(['get_device_state', { id: 'climate.hallway' }]), answer('20.5 °C.')]);

    expect(await running.ask('How warm is the hallway?')).toEqual({ status: 'done', text: '20.5 °C.' });
    expect(home.calls.get).toBe(1);
    expect((await running.read(HomeSnapshot)).devices['climate.hallway']?.state).toMatchObject({ current: 20.5 });
    await running.close();
  });

  it('asks a person before changing a device, unless writes are enabled', async () => {
    const { home, audit, running } = await start([
      toolCalls(['set_light', { id: 'light.kitchen', on: true }]),
      answer('Not changed.'),
      toolCalls(['set_light', { id: 'light.kitchen', on: true }]),
      answer('The kitchen light is on.'),
      toolCalls(['set_light', { id: 'light.kitchen', on: false }]),
      answer('The kitchen light is off.'),
    ]);

    // Writes off: the call waits for a person, who says no.
    let asked = running.ask('Turn on the kitchen light');
    const [first] = await waitForApproval(running);
    expect(first?.message).toBe('Turn on light.kitchen?');
    await running.deny(first!.id, 'not now');
    await asked;
    expect(home.calls.set).toBe(0);

    // Asked again, a person says yes.
    asked = running.ask('Turn on the kitchen light');
    const [second] = await waitForApproval(running);
    await running.approve(second!.id);
    expect(await asked).toEqual({ status: 'done', text: 'The kitchen light is on.' });
    expect(home.calls.set).toBe(1);

    // The policy is household-wide: enabling writes from another conversation means no more questions here.
    await (await running.conversation('parent')).update(HomePolicy, (p) => {
      p.allowWrites = true;
    });
    expect(await running.ask('Turn it off')).toEqual({ status: 'done', text: 'The kitchen light is off.' });
    expect(home.calls.set).toBe(2);
    expect((await home.get('light.kitchen'))?.state.on).toBe(false);

    // hooks.ts recorded every attempt, the denied one too.
    expect(audit.entries.map(({ device, on, result }) => [device, on, result.slice(0, 20)])).toEqual([
      ['light.kitchen', true, 'A person denied set_'],
      ['light.kitchen', true, '{"id":"light.kitchen'],
      ['light.kitchen', false, '{"id":"light.kitchen'],
    ]);
    expect(new Set(audit.entries.map((e) => e.callId)).size).toBe(3);
    await running.close();
  });

  it('tells the model about an unknown device instead of failing the run', async () => {
    let toolResult = '';
    const { running } = await start([
      toolCalls(['get_device_state', { id: 'light.garage' }]),
      (ctx) => {
        toolResult = JSON.stringify(ctx.messages.at(-1));
        return answer('There is no garage light.');
      },
    ]);
    expect(await running.ask('Is the garage light on?')).toMatchObject({ status: 'done' });
    expect(toolResult).toContain('No device named light.garage');
    await running.close();
  });
  it('does things later, on its own, and lists what is scheduled', async () => {
    let prompt = '';
    const { home, running } = await start([
      toolCalls(['do_later', { what: 'Turn on light.kitchen.', inMinutes: 0.005 }]),
      answer('I will turn it on shortly.'),
      (ctx) => {
        prompt = JSON.stringify(ctx.messages.filter((m) => m.role === 'user').at(-1)?.content);
        return toolCalls(['set_light', { id: 'light.kitchen', on: true }]);
      },
      answer('Turned on the kitchen light, as scheduled.'),
    ]);
    await running.update(HomePolicy, (p) => {
      p.allowWrites = true;
    });
    const delivered = new Promise((resolve) => void running.onDelivery(resolve));
    expect(await running.ask('Turn on the kitchen light in a moment')).toMatchObject({ status: 'done' });
    await delivered;
    for (let i = 0; i < 250 && home.calls.set === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompt).toContain('Scheduled earlier: Turn on light.kitchen.');
    expect(home.calls.set).toBe(1);
    // The evening check is declared in agent.ts, so it is always scheduled.
    expect((await running.schedules()).map((s) => s.recurring)).toEqual(['evening-check']);
    await running.close();
  });

  it('loads the energy-saving skill only when asked, then reports what uses energy', async () => {
    const results: string[] = [];
    const lastResult = (ctx: { messages: { role: string }[] }) => JSON.stringify(ctx.messages.filter((m) => m.role === 'toolResult').at(-1));
    const { running } = await start([
      // energy_report is not offered before the skill is loaded.
      toolCalls(['energy_report', {}]),
      (ctx) => (results.push(lastResult(ctx)), toolCalls(['load_skill', { name: 'energy-saving' }])),
      (ctx) => (results.push(lastResult(ctx)), toolCalls(['energy_report', {}])),
      (ctx) => (results.push(lastResult(ctx)), answer('The living room light is on.')),
    ]);
    expect(await running.ask('Help me save energy')).toEqual({ status: 'done', text: 'The living room light is on.' });
    expect(results[0]).toMatch(/energy_report is not available/);
    expect(results[1]).toMatch(/Call `energy_report`/);
    expect(results[2]).toContain('light.living_room');
    expect(results[2]).not.toContain('light.kitchen');
    await running.close();
  });
  it('delegates an energy audit to its read-only subagent, which cannot change anything', async () => {
    const seen: { tools: string[]; users: string[] }[] = [];
    const observe = (ctx: { messages: { role: string; content?: unknown; toolsAdded?: { name: string }[] }[] }) => {
      seen.push({
        tools: ctx.messages.flatMap((m) => (m.role === 'system' ? (m.toolsAdded ?? []).map((t) => t.name) : [])),
        users: ctx.messages.filter((m) => m.role === 'user').map((m) => JSON.stringify(m.content)),
      });
    };
    const { home, running } = await start([
      toolCalls(['delegate', { subagent: 'energy-auditor', task: 'What is wasting energy right now?' }]),
      (ctx) => (observe(ctx), toolCalls(['list_devices', {}])),
      // set_light is not the auditor's: the call is refused, and nothing changes.
      toolCalls(['set_light', { id: 'light.living_room', on: false }]),
      answer('The living room light is on; turning it off saves the most.'),
      (ctx) => (observe(ctx), answer('The living room light is on. Shall I turn it off?')),
    ]);
    expect(await running.ask('What is wasting energy?')).toEqual({ status: 'done', text: 'The living room light is on. Shall I turn it off?' });
    expect(seen[0]!.tools).toEqual(['list_devices', 'get_device_state']);
    expect(seen[0]!.users).toEqual([JSON.stringify('What is wasting energy right now?')]);
    expect(home.calls.list).toBe(1);
    expect(home.calls.set).toBe(0);
    expect(await running.approvals()).toEqual([]);
    await running.close();
  });
});
