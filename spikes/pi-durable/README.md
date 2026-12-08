# M0 spike: Pi Durable

A read-only smart-home agent written **directly against `@earendil-works/pi-durable`**, with no Pico layer, plus tests for the M0 checklist. It uses a simulated home and pi-ai's faux model provider, so it needs no network, credentials or hardware.

Pinned revision: `@earendil-works/pi-durable`, `pi-ai`, `pi-schema`, `chord` all at **1.8.0** (MIT). The spike was written against 1.7.0; 1.8.0 needed no changes here or in `@pico-agent/core`.

```sh
pnpm test    # from the repo root
```

## What the tests show

| M0 item | Test | Result |
| --- | --- | --- |
| Tool execution | `get_device_state` called by the model, answer built from its result | ✅ |
| Approval boundary | `set_light` blocked by a `beforeTool` hook until the conversation's `HomePolicy` doc allows writes | ✅ |
| Persisted sessions | Transcript and app documents survive close/reopen on SQLite | ✅ |
| Idempotent submit | A retried `requestId` returns the same submission, one user entry | ✅ |
| Document watches | `watchDoc` on an app doc sees a change a tool committed | ✅ |
| Restart recovery, safe read | Child process `SIGKILL`ed mid-tool; new process reruns the `replay: "safe"` tool and finishes the run | ✅ |
| Restart recovery, unsafe write | Child `SIGKILL`ed mid-write; the write is **not** rerun, the model gets `Tool set_light was interrupted and may have partially run`, and the run finishes | ✅ |

## Findings for Pico's design

1. **Pi already provides most of what `packages/core` was going to declare.** `defineTool` (schema-typed args via pi-schema, `replay`, `callers`, parks), `defineExtension`, `hook`, `section`, `defineDoc`. Pico's `ToolDefinition` should become a thin layer over Pi's `ToolRegistration`, not a parallel type. The one Pico-specific thing worth adding is making `replay` **required** for tools, so authors decide it explicitly.
2. **`replay` is the approval/idempotency boundary from architecture.md.** Unsafe tools are never silently retried after a crash. Pi still doesn't promise exactly-once execution, though: a replay-safe tool with side effects needs its own idempotency key (`api.memo` before the external call). Pico's tool template should do this by default.
3. **`instructions` is a reserved section key.** Pi renders the conversation's `instructions` (set by `configure()`) last. So `instructions.md` should map to `configure({ instructions })`, and extra prompt files should map to sections.
4. **App documents fit "versioned application documents".** `defineDoc` takes `kind` and `version`; changes commit atomically with transcript entries; `watchDoc` streams Chord ops. Caveat: `watchDoc` does not create the document, so it must exist first (a `conversationCreated` hook can do that).
5. **Watches already provide the reconnect model architecture.md asks for.** `conversation.watch()` gives a snapshot plus folded ops, and `ConversationTranscript` handles windowing, gaps and `resume`. M2 should expose this rather than design a new protocol.
6. **One writer per storage, with no cross-process locking.** A `pico dev` that restarts on file change must close the Harness before the new process opens it. Readers can open with `readOnly: true`.
7. **Reload is built in.** `registry.install()` with the same name replaces an extension in place; running calls finish on the old code. Stored conversations keep extension *names*, so renaming a tool file orphans in-flight calls to the old name. Discovery needs stable names, plus a warning when a name disappears.
8. **The system prompt is a transcript entry** (`pi.system`), written when sections or tools change. UIs that render transcripts should filter it.
9. **Node SQLite is still experimental in Node 22** (`node:sqlite` prints an `ExperimentalWarning`). It works, but supported Node versions need documenting.
10. **Deployment story:** Pi ships Cloudflare Durable Object storage with an `onWake`/alarm pattern, IndexedDB, and JSONL. That makes "portable deployment via adapters" much more realistic than building from scratch.

## Not covered yet

- Real model providers (only faux).
- Schedules (`defineTask` + `sleepUntil`) and signals: the API exists, but no tests here yet.
- Upgrading stored data across Pi versions (1.7 → 1.8 has storage migrations upstream).
- Licensing review beyond the MIT `package.json` fields.
