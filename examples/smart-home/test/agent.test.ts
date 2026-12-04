import { loadAgent, startAgent } from '@pico-agent/core';
import { answer, scriptedModels, toolCalls } from '@pico-agent/core/testing';
import { describe, expect, it } from 'vitest';
import { SimulatedHome } from '../src/home.ts';
import { HomePolicy, HomeSnapshot } from '../src/state.ts';

async function start(script: Parameters<typeof scriptedModels>[0]) {
  const home = new SimulatedHome();
  const scripted = scriptedModels(script);
  const running = await startAgent(await loadAgent(new URL('../src/', import.meta.url)), {
    model: scripted.model,
    services: { home },
    storage: 'memory',
    models: scripted.models,
  });
  return { home, running };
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

  it('refuses writes until the household enables them', async () => {
    const { home, running } = await start([
      toolCalls(['set_light', { id: 'light.kitchen', on: true }]),
      answer('Writes are disabled.'),
      toolCalls(['set_light', { id: 'light.kitchen', on: true }]),
      answer('The kitchen light is on.'),
    ]);

    await running.ask('Turn on the kitchen light');
    expect(home.calls.set).toBe(0);

    // The policy is household-wide: enabling it from another conversation enables it here too.
    await (await running.conversation('parent')).update(HomePolicy, (p) => {
      p.allowWrites = true;
    });
    expect(await running.ask('Turn on the kitchen light')).toEqual({ status: 'done', text: 'The kitchen light is on.' });
    expect(home.calls.set).toBe(1);
    expect((await home.get('light.kitchen'))?.state.on).toBe(true);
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
});
