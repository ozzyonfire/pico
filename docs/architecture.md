# Architecture

Pico is a convention layer, not an execution engine. Pi Durable owns durable agent execution; Pico owns application discovery, configuration, lifecycle and integrations. Public interfaces must not expose Pi-specific persistence formats.

## Layers

- Core: typed declarations, configuration validation, discovery and lifecycle.
- Runtime adapter: translates declarations into Pi Durable operations; owns version compatibility and recovery.
- CLI: create, dev, start, inspect and doctor.
- Channels: authenticated input and output adapters; session routing and streaming.
- Storage: local SQLite by default (`openNodeSqliteStorage`, validated in the M0 spike); Pi's JSONL, IndexedDB and Cloudflare Durable Object backends later.

## File conventions

`agent.ts`, `instructions.md`, `tools/*.ts`, `skills/*/SKILL.md`, `documents/*.ts`, `hooks/*.ts`, `channels/*.ts`, `schedules/*.ts`, `subagents/*/agent.ts`. Discover deterministically, reject duplicate names, report path-specific errors. Start with explicit imports internally; support file discovery in Node only until deployment adapters are proven.

Implemented in `loadAgent` (Node only): `agent.ts` (default export `defineAgent`), `instructions.md` and `tools/*.ts` (default export `defineTool`, one per file, sorted by file name). Files in `tools/` starting with `_` are helpers. All problems are reported at once, each with its file.

Tools get their dependencies as `api.services`, supplied by `startAgent({ services })` so tests can pass fakes. A project types them once by augmenting `Services` from `@pico-agent/core`. Because the augmentation is global to a TypeScript program, two agents with different services in one program share one `Services` type.

## State and execution

Use durable conversation IDs and versioned application documents. Keep secrets out of persisted messages. Publish committed state separately from transient token deltas. On reconnect send a snapshot and ordered updates, with a cursor and resync path. Serialize concurrent mutations where needed. External side effects require idempotency keys, reconciliation and explicit authorization; never assume exactly-once execution.

A running agent has a main conversation plus keyed ones: `running.conversation(key)` returns the conversation for an app-chosen key, such as a user, chat or thread id, creating it on first use. A session-scoped document (`pico.conversation-keys`) maps keys to Pi conversation ids, and the new conversation and its key are written in one commit. Each conversation has its own transcript. State from `defineState` is per conversation by default; `scope: 'agent'` makes one copy that every conversation shares, such as a household-wide setting. Tools and guards read state with `api.read(state, context)` and tools change it with `api.update(...)`, or `api.draft(tx, state)` inside their own commit, so they need not know a state's scope. Pico does not decide what a session is: channels choose the key.

Live progress comes from Pi's `pi.live` document, which Pi commits about every 100ms while a run is active. `ask(message, { onEvent })` and `stream(message)` turn its successive values into events: `text` deltas, `message_start` after a tool round, `tool_start`/`tool_end`, `retry` and `text_reset`. Watches fold changes made while a listener is busy, so short-lived states can be skipped; when the ask settles, the rest of the answer is sent, so text events always add up to the final answer. Events cover the conversation, so two asks running in one conversation at once see each other's progress.

`serveAgent(running)` (and `pico serve`) exposes an agent over HTTP on `node:http`, with no dependencies: `POST /messages` or `POST /conversations/:key/messages` asks, answering JSON when done or Server-Sent Events while it runs (`Accept: text/event-stream`), and `GET` on the same paths returns recent history. A client that disconnects leaves its run going; posting again with the same `requestId` reattaches, and the stream starts with the answer's text so far. With `token`, every request needs `Authorization: Bearer <token>`; without one it listens only on loopback. `agentRequestListener` mounts the same API in a server of your own. WebSockets are not built: SSE covers server-to-client streaming, and asks are plain POSTs.

## Approvals

A tool with `approval` (`true`, or `{ when, message, timeoutMs }`) waits for a person before it runs. On a fresh call that needs approval, Pico records a pending approval in an agent-wide document (`pico.approvals`) and parks the call on a Pi signal until `timeoutMs` (default 24 hours): the call holds no process and survives restarts. `running.approvals()` lists what waits, and `approve(id)`/`deny(id, note)` deliver the decision as the signal; the woken call runs the tool, or tells the model it was denied (with the note) or that nobody answered. Streams emit `approval_requested`, the HTTP API has `GET /approvals` and `POST /approvals/:id`, and `pico dev` asks at the prompt. A `guard` refuses at once; an approval asks. The approval id is the tool call's task id.

## Security

Bind dev server to loopback by default. Authenticate remote clients, scope actions by user and session, validate inputs, avoid arbitrary remote code execution, and treat loaded project code as trusted local code. Redact credentials from logs. Home automation defaults to read-only; write operations require explicit policy.

## Runtime seam

Keep the adapter internal. The M0 spike ([spikes/pi-durable](../spikes/pi-durable/README.md)) found that Pi already provides tool, extension, hook, document and watch declarations, so Pico wraps those rather than defining parallel types. Public channel contracts should be independent of the transport and universal UI protocol. Avoid adding a competing persistence or agent loop implementation.
