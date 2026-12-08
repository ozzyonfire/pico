# Smart home reference agent

A home assistant built on `@pico-agent/core`, running against a simulated home. It reads device state freely. It can change devices only after the household enables writes, and a write interrupted by a crash is never silently retried.

Sign in with a subscription once (credentials go to `~/.pico/credentials.json`), then pick a model from that provider:

```sh
pnpm pico login openai-codex      # ChatGPT Plus/Pro; `pnpm pico` lists the other providers
PICO_MODEL=openai-codex/gpt-6-sol pnpm --filter @pico-agent/example-smart-home start
```

Or use an API key:

```sh
ANTHROPIC_API_KEY=... pnpm --filter @pico-agent/example-smart-home start
```

In the chat, `/writes on|off` changes the write policy, `/devices` shows the last device states the agent saw, and `/as <key>` switches to the conversation for that key (`/as` alone goes back to the main one). Conversations and their state live in `.pico/smart-home.sqlite`, so quitting and starting again carries on where you left off.

## Layout

| File | Role |
| --- | --- |
| `src/agent.ts` | `defineAgent`: name and model. `loadAgent` adds `instructions.md` and `tools/` |
| `src/instructions.md` | The agent's instructions |
| `src/tools/*.ts` | One tool per file. Each declares `replay`; `set_light` has a `guard`. They reach the home through `api.services.home` |
| `src/services.ts` | Types `api.services` for this project |
| `src/state.ts` | `defineState`: the write policy and the last-seen device snapshot, shared by every conversation (`scope: 'agent'`) |
| `src/home.ts` | `HomeClient` interface and the simulated home |
| `src/main.ts` | Terminal chat |
| `test/agent.test.ts` | Tests with a scripted model: no network, credentials or hardware |

Crash and restart behaviour (`SIGKILL` mid-tool) is tested in [spikes/pi-durable](../../spikes/pi-durable/README.md).

## Open design questions

- **No Home Assistant client yet.** `HomeClient` is the seam for one.
