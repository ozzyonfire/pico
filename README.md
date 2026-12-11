# Pico

Build durable agents, not infrastructure.

Pico is an experimental, filesystem-first TypeScript framework for building persistent AI agents on top of [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable). Inspired by Eve, Pico favors local-first development, convention over configuration, and portable deployment.

## Status

Early development; nothing is published. `@pico-agent/core` is a thin layer over Pi Durable 1.8.0. An agent is a directory:

```
my-agent/src/
  agent.ts            defineAgent({ name, model })
  instructions.md     the system prompt
  tools/*.ts          one defineTool({ ... }) per file; replay: 'safe' | 'unsafe' is required
  skills/<name>/      SKILL.md (description, then instructions) and optional tools/*.ts, loaded only when needed
  subagents/<name>/   AGENT.md (description, model?, tools?, then instructions) and optional tools/*.ts: agents it delegates to
  services.ts         optional: clients the tools get as api.services
  hooks.ts            optional: defineHooks({ start, afterRun, afterTool, ... })
  channels/*.ts       optional: where people reach the agent, such as telegram({ allow: [chatId] })
```

```ts
// src/tools/get-weather.ts
import { defineTool } from '@pico-agent/core';
import { obj, str } from '@pico-agent/core/schema';

export default defineTool({
  name: 'get_weather',
  description: 'Current weather for a city',
  parameters: obj({ city: str() }),
  replay: 'safe', // may this call rerun after a crash?
  execute: async ({ city }, api) => ({ output: [{ type: 'text', text: await api.services.weather.now(city) }] }),
});
```

From this checkout:

```sh
pnpm pico login openai-codex          # sign in with ChatGPT once (or set an API key such as ANTHROPIC_API_KEY)
pnpm pico new ../my-agent             # scaffold a project, then: cd ../my-agent && pnpm install && pnpm dev
pnpm pico doctor examples/smart-home  # check the configuration: Node, agent files, model, credentials, storage
pnpm pico dev examples/smart-home     # chat with an agent; it restarts when you save a file
pnpm pico serve examples/smart-home   # HTTP API with streaming (SSE) on 127.0.0.1:3000
```

`pico dev` streams answers, shows tool calls (in a terminal UI where Esc stops an answer; `--no-tui` or a pipe gives plain lines), keeps conversations in `.pico/<name>.sqlite`, and switches between keyed conversations with `/as <key>`. Tools can wait for a person (`approval`), and agents can act on their own later: a tool calls `api.schedule({ message, inMs })`, or the agent declares `schedules: [{ name, daily: '07:30', message }]`. Skills keep the base prompt small: the prompt lists each skill's one-line description, and the model calls `load_skill` to read its instructions, after which (and only in that conversation) its tools are offered too. `pico doctor` prints one line per check (ok, warn or fail), each problem with its fix, and exits non-zero on a failure; `--live` adds one tiny real model call, which costs a few tokens, so it never runs by default. `pico dev` and `pico serve` refuse to start on an unknown provider or a missing credential, with the same fix. Subagents take focused jobs in a conversation of their own, with their own prompt, tools and model: the model calls `delegate`, a tool calls `api.delegate(name, task)`, and the answer comes back as the result; a delegation survives a restart without starting again, its approvals come to the same place as the agent's, and stopping the agent stops it. Lifecycle hooks (`hooks.ts`, or `defineAgent({ on })`) run at points in the agent's life, such as after each tool call for an audit log, each with its guarantee documented. Channels let people reach the agent where they are: `telegram({ allow: [chatId] })` (token from `TELEGRAM_BOT_TOKEN`) gives each allowed chat its own conversation, sends it the answers, its scheduled messages and its approval requests (with Approve/Deny buttons), and after a restart still sends an answer that was in flight; `defineChannel` plugs in other platforms. To embed an agent in your own code, `loadAgent(dir)` and `startAgent(agent)` give `ask`, `stream`, `conversation(key)` and typed state; see [examples/smart-home](examples/smart-home/README.md).

## Goals

- Durable execution and persistent sessions via Pi Durable.
- Auto-discovered tools, instructions, skills, documents, hooks and channels.
- SQLite-first local development; portable hosting via adapters.
- Typed tools, deterministic actions and explicit approval boundaries.
- Streaming clients without coupling to any UI protocol.

## Development

Requires Node.js 22.19+ and pnpm 12. Run `pnpm install`, `pnpm typecheck` and `pnpm test` after cloning.

See [architecture](docs/architecture.md) and [roadmap](docs/roadmap.md). Package names are provisional; nothing is published yet.

## License

MIT. See [LICENSE](LICENSE).
