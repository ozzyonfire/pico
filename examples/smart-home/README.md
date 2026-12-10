# Smart home reference agent

A home assistant built on `@pico-agent/core`, running against a simulated home. It reads device state freely. It asks a person before changing a device unless the household has enabled writes, and a write interrupted by a crash is never silently retried.

Sign in with a subscription once (credentials go to `~/.pico/credentials.json`), then chat with it from the repository root:

```sh
pnpm pico login openai-codex      # ChatGPT Plus/Pro; `pnpm pico help` lists the other providers
pnpm pico dev examples/smart-home --model openai-codex/gpt-6-sol
```

`pico dev` restarts the agent when you save a file, and gets the simulated home from `src/services.ts`. With an API key instead, `ANTHROPIC_API_KEY=... pnpm pico dev examples/smart-home` uses the agent's default model.

`src/main.ts` is the same agent embedded in code of its own, with a chat that has two more commands:

```sh
PICO_MODEL=openai-codex/gpt-6-sol pnpm --filter @pico-agent/example-smart-home start
```

In that chat, `/writes on|off` changes the write policy (off: each change asks you `[y/N]` first), `/devices` shows the last device states the agent saw, and `/as <key>` switches to the conversation for that key (`/as` alone goes back to the main one). Conversations and their state live in `.pico/smart-home.sqlite`, so quitting and starting again carries on where you left off.

## Layout

| File | Role |
| --- | --- |
| `src/agent.ts` | `defineAgent`: name, model, and a daily `evening-check` schedule. `loadAgent` adds `instructions.md` and `tools/` |
| `src/instructions.md` | The agent's instructions |
| `src/tools/*.ts` | One tool per file. Each declares `replay`; `set_light` asks for `approval` while writes are off; `do_later`, `list_scheduled` and `cancel_scheduled` schedule work for later with `api.schedule`. They reach the home through `api.services.home` |
| `src/skills/energy-saving/` | A skill: `SKILL.md` holds a routine for saving energy, loaded only when the household asks; its `energy_report` tool is offered only after that |
| `src/hooks.ts` | An `afterTool` hook that records every `set_light` attempt in an audit log, keyed by call id since hooks are at-least-once |
| `src/audit.ts` | The audit log: a JSON-lines file (`.pico/smart-home-audit.jsonl`), or memory in tests |
| `src/services.ts` | Types `api.services` for this project, and builds them for `pico dev` (a simulated home and the audit log) |
| `src/state.ts` | `defineState`: the write policy and the last-seen device snapshot, shared by every conversation (`scope: 'agent'`) |
| `src/home.ts` | `HomeClient` interface and the simulated home |
| `src/main.ts` | The agent embedded in code of its own, with a terminal chat |
| `test/agent.test.ts` | Tests with a scripted model: no network, credentials or hardware |

Crash and restart behaviour (`SIGKILL` mid-tool) is tested in [spikes/pi-durable](../../spikes/pi-durable/README.md).

## Open design questions

- **No Home Assistant client yet.** `HomeClient` is the seam for one.
