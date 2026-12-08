# License review

Reviewed 2026-12-08 against `@pico-agent/core`'s production dependencies with Pi 1.8.0. Regenerate the counts with
`pnpm --filter @pico-agent/core licenses list --prod`.

## Pico itself

**Pico has no license yet.** Until a `LICENSE` file is added, others have no right to use, copy or contribute to it.
Choose one before publishing or accepting outside contributions. MIT would match Pi and almost every dependency.

## Dependencies

89 packages, all under permissive licenses. Nothing is copyleft (no GPL, LGPL, AGPL, MPL or SSPL).

| License | Packages | Which |
| --- | --- | --- |
| MIT | 41 | Pi (`pi-durable`, `pi-ai`, `pi-schema`, `chord`, `pi-codemode`, `pi-images`, `pi-telemetry`), the Anthropic SDK, `ws`, `node-fetch` and other small packages |
| Apache-2.0 | 34 | The AWS SDK (Bedrock), `@google/genai` and Google auth, `openai`, `@silvia-odwyer/photon`, `long` |
| BSD-3-Clause | 12 | `protobufjs` and its parts, `diff`, `buffer-equal-constant-time` |
| Unlicense | 1 | `fast-sha256` |
| 0BSD | 1 | `tslib` |

Pi's packages are MIT. `pi-schema` vendors TypeBox (MIT) and ships its notice in `THIRD_PARTY_NOTICES/`.

## Obligations

- **Installed from npm** (how Pico is used today): nothing to do. Each package carries its own license and notices.
- **Bundled or redistributed** (a single-file CLI, a Docker image, a vendored copy): keep every package's license text,
  and Apache-2.0 `NOTICE` files where packages have them. Keep `pi-schema`'s `THIRD_PARTY_NOTICES/`.

## Not licenses, but terms

- **Model providers.** Using a provider's API is governed by its terms, not by these licenses.
- **Subscription sign-in (`pico login`).** pi-ai signs in with consumer subscriptions (ChatGPT, Claude Pro/Max,
  Copilot, ...). Whether a third-party tool may use a given subscription is up to that provider's terms. As understood
  when this was written, OpenAI allows its Codex sign-in in third-party tools, and Anthropic's consumer terms limit
  Claude subscription sign-ins to Anthropic's own apps. Check current terms before relying on either.

## Size

`pi-ai` depends on every provider's SDK (AWS, Google, OpenAI, Anthropic), which is most of the 89 packages. That is
an install-size cost, not a licensing one.
