# Pico

Build durable agents, not infrastructure.

Pico is an experimental, filesystem-first TypeScript framework for building persistent AI agents on top of [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable). Inspired by Eve, Pico favors local-first development, convention over configuration, and portable deployment.

## Status

Early development. The API below is a design target, not a released or working agent runtime.

```sh
# Planned developer experience
npx create-pico-agent smart-home
cd smart-home
pnpm dev
```

```ts
// agent.ts (proposed)
import { defineAgent } from '@pico-agent/core';
export default defineAgent({ name: 'smart-home', model: 'provider/model' });
```

## Goals

- Durable execution and persistent sessions via Pi Durable.
- Auto-discovered tools, instructions, skills, documents, hooks and channels.
- SQLite-first local development; portable hosting via adapters.
- Typed tools, deterministic actions and explicit approval boundaries.
- Streaming clients without coupling to any UI protocol.

## Development

Requires Node.js 22+ and pnpm. Run `pnpm install`, `pnpm typecheck` and `pnpm test` after cloning.

See [architecture](docs/architecture.md) and [roadmap](docs/roadmap.md). Package names are provisional; nothing is published yet.
