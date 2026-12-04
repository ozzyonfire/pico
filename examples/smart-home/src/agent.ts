import { defineAgent } from '@pico-agent/core';

// Tools come from tools/*.ts and instructions from instructions.md (see loadAgent).
export default defineAgent({
  name: 'smart-home',
  model: process.env.PICO_MODEL ?? 'anthropic/claude-sonnet-5-5',
  maxTurns: 10,
});
