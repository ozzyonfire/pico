# Pico

Build durable agents, not infrastructure.

Pico is an experimental, filesystem-first TypeScript framework for building persistent AI agents on top of [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable). Inspired by Eve, Pico favors local-first development, convention over configuration, and portable deployment.

## Status

Early development; nothing is published. `@pico-agent/core` is a thin layer over Pi Durable 1.7.0. File discovery and the CLI are not built yet, so agents are wired with explicit imports. See [examples/smart-home](examples/smart-home/README.md).

```ts
// agent.ts
import { defineAgent, defineTool, startAgent } from '@pico-agent/core';
import { obj, str } from '@pico-agent/core/schema';

const getWeather = defineTool({
  name: 'get_weather',
  description: 'Current weather for a city',
  parameters: obj({ city: str() }),
  replay: 'safe', // required: may this call rerun after a crash?
  execute: async ({ city }) => ({ output: [{ type: 'text', text: await lookup(city) }] }),
});

const agent = defineAgent({ name: 'weather', model: 'anthropic/claude-sonnet-5-5', instructions: 'Be brief.', tools: [getWeather] });
const running = await startAgent(agent); // SQLite in .pico/weather.sqlite; resumes unfinished work
console.log(await running.ask('Is it raining in Oslo?'));
```

## Goals

- Durable execution and persistent sessions via Pi Durable.
- Auto-discovered tools, instructions, skills, documents, hooks and channels.
- SQLite-first local development; portable hosting via adapters.
- Typed tools, deterministic actions and explicit approval boundaries.
- Streaming clients without coupling to any UI protocol.

## Development

Requires Node.js 22.19+ and pnpm 12. Run `pnpm install`, `pnpm typecheck` and `pnpm test` after cloning.

See [architecture](docs/architecture.md) and [roadmap](docs/roadmap.md). Package names are provisional; nothing is published yet.
