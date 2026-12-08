import { defineAgent } from '@pico-agent/core';

// Tools come from tools/*.ts and instructions from instructions.md (see loadAgent).
export default defineAgent({
  name: 'smart-home',
  model: process.env.PICO_MODEL ?? 'anthropic/claude-sonnet-5-5',
  maxTurns: 10,
  // The agent acts on its own at these times, as if asked; it runs (or catches up) whenever the agent is running.
  schedules: [{ name: 'evening-check', daily: '22:00', message: 'Evening check: are any lights still on? Say which, briefly.' }],
});
