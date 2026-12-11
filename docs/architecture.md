# Architecture

Pico is a convention layer, not an execution engine. Pi Durable owns durable agent execution; Pico owns application discovery, configuration, lifecycle and integrations. Public interfaces must not expose Pi-specific persistence formats.

## Layers

- Core: typed declarations, configuration validation, discovery and lifecycle.
- Runtime adapter: translates declarations into Pi Durable operations; owns version compatibility and recovery.
- CLI: create, dev, start, inspect and doctor.
- Channels: authenticated input and output adapters; session routing and streaming.
- Storage: local SQLite by default (`openNodeSqliteStorage`, validated in the M0 spike); Pi's JSONL, IndexedDB and Cloudflare Durable Object backends later.

## File conventions

`agent.ts`, `instructions.md`, `tools/*.ts`, `skills/*/SKILL.md`, `documents/*.ts`, `hooks.ts`, `channels/*.ts`, `schedules/*.ts`, `subagents/*/agent.ts`. Discover deterministically, reject duplicate names, report path-specific errors. Start with explicit imports internally; support file discovery in Node only until deployment adapters are proven.

Implemented in `loadAgent` (Node only): `agent.ts` (default export `defineAgent`), `instructions.md`, `tools/*.ts` (default export `defineTool`, one per file, sorted by file name) and `skills/<name>/SKILL.md` with an optional `skills/<name>/tools/*.ts`. Files in `tools/` starting with `_` are helpers, as are directories in `skills/`. An optional `hooks.ts` default-exports `defineHooks({ ... })`, and `channels/*.ts` default-export one channel each (`defineChannel`, or a built-in such as `telegram({ allow })`), as `tools/*.ts` do. All problems are reported at once, each with its file.

Tools get their dependencies as `api.services`, supplied by `startAgent({ services })` so tests can pass fakes. A project types them once by augmenting `Services` from `@pico-agent/core`. Because the augmentation is global to a TypeScript program, two agents with different services in one program share one `Services` type.

## State and execution

Use durable conversation IDs and versioned application documents. Keep secrets out of persisted messages. Publish committed state separately from transient token deltas. On reconnect send a snapshot and ordered updates, with a cursor and resync path. Serialize concurrent mutations where needed. External side effects require idempotency keys, reconciliation and explicit authorization; never assume exactly-once execution.

A running agent has a main conversation plus keyed ones: `running.conversation(key)` returns the conversation for an app-chosen key, such as a user, chat or thread id, creating it on first use. A session-scoped document (`pico.conversation-keys`) maps keys to Pi conversation ids, and the new conversation and its key are written in one commit. Each conversation has its own transcript. State from `defineState` is per conversation by default; `scope: 'agent'` makes one copy that every conversation shares, such as a household-wide setting. Tools and guards read state with `api.read(state, context)` and tools change it with `api.update(...)`, or `api.draft(tx, state)` inside their own commit, so they need not know a state's scope. Pico does not decide what a session is: channels choose the key.

Live progress comes from Pi's `pi.live` document, which Pi commits about every 100ms while a run is active. `ask(message, { onEvent })` and `stream(message)` turn its successive values into events: `text` deltas, `message_start` after a tool round, `tool_start` (with the call's `args`) and `tool_end` (with a `result` preview of up to 200 characters and `isError`), `retry` and `text_reset`. The live document holds neither arguments nor results, so they are read from the conversation's latest entries; events wait for those reads in order, and an ask returns only after its last event is sent. Watches fold changes made while a listener is busy, so short-lived states can be skipped; when the ask settles, the rest of the answer is sent, so text events always add up to the final answer. Events cover the conversation, so two asks running in one conversation at once see each other's progress.

`serveAgent(running)` (and `pico serve`) exposes an agent over HTTP on `node:http`, with no dependencies: `POST /messages` or `POST /conversations/:key/messages` asks, answering JSON when done or Server-Sent Events while it runs (`Accept: text/event-stream`), and `GET` on the same paths returns recent history. A client that disconnects leaves its run going; posting again with the same `requestId` reattaches, and the stream starts with the answer's text so far. With `token`, every request needs `Authorization: Bearer <token>`; without one it listens only on loopback. `agentRequestListener` mounts the same API in a server of your own. WebSockets are not built: SSE covers server-to-client streaming, and asks are plain POSTs.

## Stopping

`conversation.stop()` is Pi's `Conversation.abort()`: it withdraws queued inputs, aborts the conversation's live tasks (the model request and tool calls, parked or running) and resolves once the conversation is idle. Asks it cut short settle `unanswered` with reason `aborted`. A running tool learns of it through `context.abortSignal`; one that ignores the signal holds the stop until it returns. A call parked on an approval is aborted without running, and its cancel hook withdraws the pending approval. The HTTP API has `POST /stop` and `POST /conversations/:key/stop`; `pico dev` stops on Esc or `/stop`.

## Approvals

A tool with `approval` (`true`, or `{ when, message, timeoutMs }`) waits for a person before it runs. On a fresh call that needs approval, Pico records a pending approval in an agent-wide document (`pico.approvals`) and parks the call on a Pi signal until `timeoutMs` (default 24 hours): the call holds no process and survives restarts. `running.approvals()` lists what waits, and `approve(id)`/`deny(id, note)` deliver the decision as the signal; the woken call runs the tool, or tells the model it was denied (with the note) or that nobody answered. Streams emit `approval_requested`, the HTTP API has `GET /approvals` and `POST /approvals/:id`, and `pico dev` asks at the prompt. A `guard` refuses at once; an approval asks. The approval id is the tool call's task id.

## Schedules

A schedule sends a conversation a message later, so the agent speaks first: a reminder, a delayed action, a daily check. Each is a background Pi task (`pico.schedule`) owned by its conversation. It sleeps, holding no process, until its time, then admits its message as an input with a request id of its own, and the agent answers as if asked. A process that was down at that time delivers on its next start; a recurring schedule then skips the deliveries it missed rather than sending them all.

One-off schedules come from tools (`api.schedule({ message, at | inMs, key? })`, with `api.schedules()` and `api.cancelSchedule(id)` limited to the tool's conversation) or from code (`conversation.schedule(...)`). The schedule and the tool's other writes commit together; `key` makes it idempotent while pending. Recurring schedules are declared on the agent (`schedules: [{ name, every | daily, days?, timeZone?, message, conversation? }]`) and reconciled by name on every start: new ones are created, changed ones replaced, removed ones cancelled. `daily` times are wall-clock times in the schedule's time zone (the system's by default), so they follow daylight saving changes.

An agent-wide document (`pico.schedules`) holds pending schedules and the latest deliveries. `running.schedules()` lists and `cancelSchedule(id)` cancels: the record is removed at once, and a cancel signal wakes the task to end. Each wait listens on a cancel key of its own, because a timed wake expires the keys it listened on. `running.onDelivery(listener)` reports deliveries as they happen; a client follows the answer by asking with the delivery's message and request id, which attaches to the run the schedule started. The HTTP API has `GET`/`POST /schedules`, `DELETE /schedules/:id` and `GET /events` (SSE `delivery` events), and `pico dev` prints scheduled work as it happens, with `/schedules` and `/cancel <id>`.

## Skills

A skill is a named pack of instructions, optionally with tools, that the model loads only when a task needs it, so the base prompt stays small. On disk it is `skills/<name>/SKILL.md`: frontmatter with `description` (and optionally `name`, which must match the directory), then the instructions; tools in `skills/<name>/tools/*.ts` come with it. In code it is `defineSkill({ name, description, instructions, tools })`, passed as `defineAgent({ skills })`. Skill and tool names are unique across the agent, and `load_skill` is reserved.

The prompt gets a fixed `skills` section listing each skill's name and description, and the model gets a `load_skill` tool. A load returns the instructions as the tool's result, so they enter the transcript where they are needed, and records the skill in a conversation document (`pico.skills`, rewindable like `pi.agent`, so a fork sees what was loaded where it forked). Loading a skill again changes nothing, but returns the instructions again, since a compaction may have summarized the first copy away.

A skill's tools are Pi deferred tools (`deferred: true`): registered for every conversation, but not offered to the model until `control.addTools` names them, which `load_skill` returns. Pi records that in the conversation's `pi.agent` (`modelTools.add`), so loaded tools stay offered after a restart and a compaction, and only in that conversation. Pi itself refuses a model call to a deferred tool that is not loaded ("not available"), so Pico needs no guard of its own. Other tools can still call skill tools through `executeTool()`; gating is about what the model is offered. Skills are not unloaded: a conversation keeps what it loaded.

## Hooks

`defineAgent({ on })`, or `hooks.ts`, gives typed lifecycle hooks; raw Pi hooks stay available as `defineAgent({ hooks })`. Each is built on a Pi hook point or on Pico's start-up, and promises only what that point guarantees. Hooks inside a conversation get Pi's hook API (committed reads, no commits) with `services` and `read(state)`, and the conversation's key.

| Hook | Built on | Runs | Guarantee |
| --- | --- | --- | --- |
| `start({ services, agent })` | end of `startAgent` | after the schedules are reconciled and earlier work resumed | once per start; a throw fails `startAgent` |
| `conversationCreated({ conversation }, { services, draft })` | Pi's conversation `init` | inside the commit that creates the main or a keyed conversation | exactly once per conversation, atomic with it; not for conversations that predate the hook |
| `beforeRequest({ conversation, input })` | Pi `beforeRequest` | before every model request (each tool round and retry) | its text goes before the newest user message for that request only, never stored; a throw is reported and the request goes without it |
| `afterRun({ conversation, answer, reason })` | Pi `afterRun` | after the answer is committed and the ask has returned | at least once; not after a failed or aborted run |
| `beforeTool({ conversation, call })` | Pi `beforeTool`, after guards | before the call is recorded; for `approval` tools, before the wait | at least once (a crash before Pi records the call runs it again); a throw blocks the call |
| `afterTool({ conversation, call, result })` | Pi `afterTool` | before the result is committed, for every result (blocked, interrupted and aborted too) | at least once; dedupe by `call.id`; a throw is reported and the result stands |

Pi reports a throwing hook through `onReport`. Left out: refusing a run (Pi has no hook that stops a run before its first request; a guard refuses tool calls, and refusing in `ask()` would miss scheduled messages), and a hook for failed runs (Pi records only the newest failure per conversation in `pi.live`, with no hook; `ask()` already returns `unanswered` with the reason).

## Channels

A channel lets people reach the agent where they already are, such as a Telegram chat. It is declared like a tool, as `defineAgent({ channels })` or a file in `channels/`, and `startAgent` starts it (`StartOptions.channels: false` skips it) and `close()` stops it, so `pico dev`, `pico serve` and embedding code all run it. A channel is only the transport: `defineChannel({ name, allow, start(ctx), check? })`, where `start` connects to the platform, hands each message to `ctx.receive({ address, id, text })` and returns `{ send(address, message), close? }`. Pico owns routing, durability, approvals and the allow-list, so a new transport is short and gets them all.

- **Routing.** An address (a chat id) talks in the conversation keyed `<channel>:<address>`, such as `telegram:42`. Output in a conversation under that prefix goes back to that address: answers to its messages, answers to schedules delivered there (`schedules: [{ ..., conversation: 'telegram:42' }]`, or `conversation.schedule()`), and approval requests from its tool calls. Answers to asks made elsewhere (`pico dev`, HTTP) in such a conversation are not sent.
- **Inbound, at least once into the agent, never twice.** `receive()` records the message in an agent-wide document (`pico.channels`) under the request id `<channel>:<address>:<message id>` and resolves; the channel acknowledges the platform only then (Telegram: the next `getUpdates` offset). A redelivered message finds its record, or its id among the latest 500 handled, and is dropped. The record and the Pi submission use the same request id, so a crash between them submits once.
- **Outbound, at least once.** A record stays until its answer is sent. Pico follows it with `ask(message, { requestId })`, which attaches to the original Pi run (or returns its stored answer), so after a restart an answer that was in flight, or computed but not sent, is still sent, without a second model call. A crash after a send and before its record is removed sends it again: `OutboundMessage.requestId` is stable across resends, for platforms that can dedupe. A failing send is retried (1 s, 5 s, 30 s, 2 min) and then dropped and reported; closing keeps the record for the next start. Deliveries are taken from the schedules document's sequence numbers, so ones made while no process watched are sent on the next start (up to the 50 the document keeps). Approval requests are sent once each, and recorded as sent.
- **Approvals.** A waiting tool call in a channel's conversation is sent as an `approval` message; Telegram shows Approve/Deny buttons and edits the message to the outcome. `ctx.decide(address, id, approved)` answers it only from the chat that owns the conversation. A text reply of "yes" or "no" (and similar words) answers it when exactly one approval waits in that conversation; with several, the chat is asked to use the buttons. A decision acts at most once: it is recorded before it is applied. Approvals outlive restarts as before, and a button pressed after one still works. `/stop` stops the conversation's answer.
- **Allow-list.** `allow` is required: a list of addresses, or `"anyone"` as an explicit choice. Pico enforces it in both directions: a message from an unlisted chat never reaches the agent (the chat is told its id once per process, so the first message to a new bot shows what to add), and nothing is sent to an unlisted address, even from a schedule. The list is by chat, so in a group chat every member may use the agent.
- **Secrets.** The Telegram token comes from `TELEGRAM_BOT_TOKEN` (or `telegram({ token })`), is read at start, and is never logged: errors name the API method, and any error text is scrubbed of the token. Channel problems go to `StartOptions.onChannelError` (default stderr).

`telegram({ allow })` (`@pico-agent/core/telegram`) uses the Bot API over plain `fetch` with long polling, so it needs no public URL; only one process may poll a bot. Tests pass `fakeTelegram().fetch` from `@pico-agent/core/testing`, a fake Bot API with `say`, `press`, `redeliver` and `fail`. `pico doctor` runs each channel's `check`: for Telegram, that the token is set and the allow-list is not empty or open, and with `--live` a free `getMe`.

Left out: streaming answers into the chat as they are written (Telegram can edit a message; the answer is sent when done), media and voice messages (text only), webhooks (long polling covers one process), per-user allow-lists inside group chats, and channels for other platforms.

## Diagnostics

`pico doctor` (`doctor.ts`) runs each check on its own and reports them all: a later check that depends on a failed one is skipped rather than reported twice. Credential hints come from pi-ai's providers themselves (their sign-in, and the environment variables their auth reads), so new providers need no table here. The store check only reads, and looks for a `-wal` file first: Pi keeps stores in WAL mode, and the last connection to close removes it, so one that exists means another process has the store open (or crashed). `startAgent` runs the cheap part, provider and credentials, before it opens the store; it checks credentials only with the default models, since code that passes its own may authenticate in ways a check cannot see.

## Security

Bind dev server to loopback by default. Authenticate remote clients, scope actions by user and session, validate inputs, avoid arbitrary remote code execution, and treat loaded project code as trusted local code. Redact credentials from logs. Home automation defaults to read-only; write operations require explicit policy.

## Runtime seam

Keep the adapter internal. The M0 spike ([spikes/pi-durable](../spikes/pi-durable/README.md)) found that Pi already provides tool, extension, hook, document and watch declarations, so Pico wraps those rather than defining parallel types. Public channel contracts should be independent of the transport and universal UI protocol. Avoid adding a competing persistence or agent loop implementation.
