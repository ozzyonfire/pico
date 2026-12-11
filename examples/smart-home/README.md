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

## Telegram

To talk to the house from Telegram, create a bot with @BotFather and start the agent with its token and the chat ids that may use it:

```sh
TELEGRAM_BOT_TOKEN=... SMART_HOME_TELEGRAM_CHATS=123456789 pnpm pico dev examples/smart-home
```

Don't know your chat id? Start without `SMART_HOME_TELEGRAM_CHATS` and message the bot: it refuses, and tells you the id to add. Only listed chats reach the agent; nothing is sent anywhere else. Each chat has its own conversation (`telegram:<chat id>`). When writes are off, a light change from a chat asks there, with Approve/Deny buttons (or reply "yes"/"no"), and the call waits until someone answers, across restarts. The evening check speaks in the first listed chat, so it, and any change it proposes, arrives in Telegram. `/stop` stops an answer. `pnpm pico doctor examples/smart-home --live` checks the token with `getMe`. Without `TELEGRAM_BOT_TOKEN` the agent has no channels and runs as before.

## Layout

| File | Role |
| --- | --- |
| `src/agent.ts` | `defineAgent`: name, model, a daily `evening-check` schedule, and the Telegram channel when `TELEGRAM_BOT_TOKEN` is set. `loadAgent` adds `instructions.md` and `tools/` |
| `src/instructions.md` | The agent's instructions |
| `src/tools/*.ts` | One tool per file. Each declares `replay`; `set_light` asks for `approval` while writes are off; `do_later`, `list_scheduled` and `cancel_scheduled` schedule work for later with `api.schedule`. They reach the home through `api.services.home` |
| `src/skills/energy-saving/` | A skill: `SKILL.md` holds a routine for saving energy, loaded only when the household asks; its `energy_report` tool is offered only after that |
| `src/subagents/energy-auditor/` | A subagent: `AGENT.md` gives it its own instructions and only the read-only `list_devices` and `get_device_state`. The agent hands it audits with `delegate`; it works in a conversation of its own and cannot change a device |
| `src/hooks.ts` | An `afterTool` hook that records every `set_light` attempt in an audit log, keyed by call id since hooks are at-least-once |
| `src/audit.ts` | The audit log: a JSON-lines file (`.pico/smart-home-audit.jsonl`), or memory in tests |
| `src/services.ts` | Types `api.services` for this project, and builds them for `pico dev` (a simulated home and the audit log) |
| `src/state.ts` | `defineState`: the write policy and the last-seen device snapshot, shared by every conversation (`scope: 'agent'`) |
| `src/home.ts` | `HomeClient` interface and the simulated home |
| `src/main.ts` | The agent embedded in code of its own, with a terminal chat |
| `test/agent.test.ts` | Tests with a scripted model: no network, credentials or hardware |
| `test/telegram.test.ts` | An approval asked and answered in Telegram, against a fake Bot API |

Crash and restart behaviour (`SIGKILL` mid-tool) is tested in [spikes/pi-durable](../../spikes/pi-durable/README.md).

## Open design questions

- **No Home Assistant client yet.** `HomeClient` is the seam for one.
