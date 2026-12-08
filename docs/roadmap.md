# Roadmap

## M0 — upstream spike
Pin a tested Pi Durable revision. Demonstrate tool execution, persisted sessions, document watches and restart recovery. Document storage and licensing constraints.

Status: tool execution, persistence, document watches and SIGKILL recovery are demonstrated in [spikes/pi-durable](../spikes/pi-durable/README.md), now on 1.8.0. Stores written by earlier Pi versions are kept as fixtures (`packages/core/test/fixtures/storage/`) and must open with the installed one, so each Pi bump is tested against them; 1.7.0 → 1.8.0 upgraded its SQLite schema automatically. Open items: schedules and signals, and license review.

## M1 — developer experience
Typed declarations, deterministic filesystem discovery, CLI scaffold, configuration diagnostics, local persistence. A new project should start with one command after model credentials are configured.

Status: typed declarations, file discovery, services, local SQLite persistence and the CLI's first commands are built. `pico new` scaffolds a project, `pico dev` runs an agent directory in a child process with a streaming chat and restarts it when files change (an answer a crash interrupted is finished by the next process), and `pico login` signs in to model providers. Open: configuration diagnostics, and a published package so `pico new` stops linking to a checkout.

## M2 — connectivity
HTTP/WebSocket streaming, session routing, reconnect snapshots, authentication, terminal client.

Status: keyed conversations route sessions; `serveAgent`/`pico serve` stream over HTTP with SSE, reattach by request id, return history for reconnect snapshots, and require a bearer token beyond loopback; `pico dev` is the terminal client. Open: WebSockets (if a client needs them), multi-user authentication, and CORS for browser clients.

## M3 — application primitives
Skills, documents, lifecycle hooks and schedules. Validate recovery and idempotency.

## M4 — extensions
Channel SDK, subagents, deploy adapters and smart home example. Add independent universal UI integration after its protocol is defined.

## Release gates
Automated tests, reproducible lockfile, documented supported versions, secret redaction, restart tests, working example and license review. No package publishing until these pass.
