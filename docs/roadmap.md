# Roadmap

## M0 — upstream spike
Pin a tested Pi Durable revision. Demonstrate tool execution, persisted sessions, document watches and restart recovery. Document storage and licensing constraints.

Status: tool execution, persistence, document watches and SIGKILL recovery are demonstrated in [spikes/pi-durable](../spikes/pi-durable/README.md), now on 1.8.0. Stores written by earlier Pi versions are kept as fixtures (`packages/core/test/fixtures/storage/`) and must open with the installed one, so each Pi bump is tested against them; 1.7.0 → 1.8.0 upgraded its SQLite schema automatically. Schedules and signals work through Pico across restarts (`packages/core/src/durable.test.ts`): a tool parks until a person's approval arrives as a signal, and a reminder task sleeps, then admits an input so the agent speaks first. Both use Pi's primitives directly (`defineSignal`, `defineTask`, `harness.signal`) through the `tasks` escape hatch; both now have Pico-level helpers (M3). Licenses are reviewed in [licenses.md](licenses.md): every dependency is permissive, and Pico is MIT.

## M1 — developer experience
Typed declarations, deterministic filesystem discovery, CLI scaffold, configuration diagnostics, local persistence. A new project should start with one command after model credentials are configured.

Status: typed declarations, file discovery, services, local SQLite persistence and the CLI's first commands are built. `pico new` scaffolds a project, `pico dev` runs an agent directory in a child process with a streaming chat and restarts it when files change (an answer a crash interrupted is finished by the next process), and `pico login` signs in to model providers. `pico doctor` diagnoses an agent directory (Node version, agent and services files, model and provider, credentials, storage, schedules, tools; a real model call only with `--live`), and `startAgent` refuses an unknown provider or a missing credential up front, so `pico dev` and `pico serve` say how to fix it instead of failing at the first ask. Open: a published package so `pico new` stops linking to a checkout.

## M2 — connectivity
HTTP/WebSocket streaming, session routing, reconnect snapshots, authentication, terminal client.

Status: keyed conversations route sessions; `serveAgent`/`pico serve` stream over HTTP with SSE, reattach by request id, return history for reconnect snapshots, and require a bearer token beyond loopback; `pico dev` is the terminal client. Open: WebSockets (if a client needs them), multi-user authentication, and CORS for browser clients.

## M3 — application primitives
Skills, documents, lifecycle hooks and schedules. Validate recovery and idempotency. Candidates proven in M0: an approval helper (a tool that waits for a person, with an API endpoint to answer it) and scheduled reminders.

Status: approvals are built (`defineTool({ approval })`, `approve`/`deny`, `approval_requested` events, `/approvals` endpoints, prompts in `pico dev`). Schedules are built: one-off messages from tools or code (`api.schedule`), recurring ones declared on the agent (`every`, or `daily` in a time zone) and reconciled with the code on every start, `onDelivery` and `GET /events` to follow what the agent does on its own, and `/schedules` in `pico dev`. Skills are built: `skills/<name>/SKILL.md` (or `defineSkill`) with optional tools, listed in the prompt and loaded with `load_skill`; a skill's tools are Pi deferred tools, offered only in conversations that loaded it, and stay loaded across restarts. `pico doctor` checks them. Lifecycle hooks are built: `defineAgent({ on })` or `hooks.ts` with `start`, `conversationCreated`, `beforeRequest`, `afterRun`, `beforeTool` and `afterTool`, each documenting its Pi guarantee (most are at-least-once) and tested across a restart. Open: documents, and hooks to refuse a run or observe a failed one, which Pi has no hook point for.

## M4 — extensions
Channel SDK, subagents, deploy adapters and smart home example. Add independent universal UI integration after its protocol is defined.

Status: the Channel SDK is built: `defineChannel({ name, allow, start, check })`, declared as `defineAgent({ channels })` or `channels/*.ts` and started by `startAgent`. Pico routes each address to a keyed conversation (`<channel>:<address>`), records inbound messages by the platform's id before they are acknowledged (redelivery is dropped), and follows each to its answer by request id, so answers in flight at a crash are sent after the restart (at least once). Schedule deliveries and approval requests reach the chat that owns the conversation, and approvals are answered there. The allow-list is required and enforced both ways. Telegram is the first channel (`@pico-agent/core/telegram`: Bot API over fetch, long polling, Approve/Deny buttons), tested against a fake Bot API, and checked by `pico doctor`. The smart-home example uses it when `TELEGRAM_BOT_TOKEN` is set. Open: streaming answers into a chat, media, webhooks, more platforms.

Status: subagents are built: `subagents/<name>/AGENT.md` (or `defineSubagent`) with their own instructions, tools and model, a `delegate` tool for the model and `api.delegate` for tools. Each delegation is a child conversation owned by the call, which parks on Pi's `SubmissionSettled` signal, so after a restart the child continues and the call resolves without starting again (tested on SQLite). Subagents' approvals reach the usual endpoints, attributed to them; their tool calls stream as `subagent` events; stopping the parent stops them; they do not delegate further. `pico doctor` lists them and checks their models. The smart-home example has a read-only `energy-auditor`.

## Release gates
Automated tests, reproducible lockfile, documented supported versions, secret redaction, restart tests, working example and license review. No package publishing until these pass.
