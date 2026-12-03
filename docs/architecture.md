# Architecture

Pico is a convention layer, not an execution engine. Pi Durable owns durable agent execution; Pico owns application discovery, configuration, lifecycle and integrations. Public interfaces must not expose Pi-specific persistence formats.

## Layers

- Core: typed declarations, configuration validation, discovery and lifecycle.
- Runtime adapter: translates declarations into Pi Durable operations; owns version compatibility and recovery.
- CLI: create, dev, start, inspect and doctor.
- Channels: authenticated input and output adapters; session routing and streaming.
- Storage: local SQLite by default, subject to validating upstream support; alternative backends later.

## File conventions

`agent.ts`, `instructions.md`, `tools/*.ts`, `skills/*/SKILL.md`, `documents/*.ts`, `hooks/*.ts`, `channels/*.ts`, `schedules/*.ts`, `subagents/*/agent.ts`. Discover deterministically, reject duplicate names, report path-specific errors. Start with explicit imports internally; support file discovery in Node only until deployment adapters are proven.

## State and execution

Use durable conversation IDs and versioned application documents. Keep secrets out of persisted messages. Publish committed state separately from transient token deltas. On reconnect send a snapshot and ordered updates, with a cursor and resync path. Serialize concurrent mutations where needed. External side effects require idempotency keys, reconciliation and explicit authorization; never assume exactly-once execution.

## Security

Bind dev server to loopback by default. Authenticate remote clients, scope actions by user and session, validate inputs, avoid arbitrary remote code execution, and treat loaded project code as trusted local code. Redact credentials from logs. Home automation defaults to read-only; write operations require explicit policy.

## Runtime seam

Keep the adapter internal until the Pi Durable API spike is complete. Public channel contracts should be independent of the transport and universal UI protocol. Avoid adding a competing persistence or agent loop implementation.
