## Why

With `AI_PROVIDER=copilot` and `AI_MODEL=gpt-6-luna`, every AI tool-loop
call fails and `resolveIntent` silently degrades to its regex-only path,
surfacing only an `AI_PATH_FAILED` entry in `warnings[]` while still
returning `resolved: true, confidence: 1`. Verified live against
`api.githubcopilot.com` on 2026-10-26: the Copilot `/models` catalog lists
`gpt-6-luna` with `supported_endpoints: ["/responses", "ws:/responses"]`;
`POST /chat/completions` returns `400 unsupported_api_for_model` ("model
"gpt-6-luna" is not accessible via the /chat/completions endpoint"), while
`POST /responses` returns `200` with and without `tools`. The copilot branch
of `VercelProvider` (`src/core/providers/vercel-provider.ts:386`) only sends
models whose id starts with `gpt-5` to the Responses API; every other
OpenAI-family id falls through to `provider.chat(...)`, i.e.
`/chat/completions`, so `gpt-6-*` models never reach a working endpoint.

Routing alone is not enough (found 2026-10-26/27 on the CI run for this PR,
run 40290337116). Once `gpt-6*` reaches `/responses`, a multi-step tool loop
fails intermittently with `AI_RetryError ... Last error: Service Unavailable`
(`statusCode` and `responseBody` are undefined, so CI logs show nothing
more). A local repro with the real `VercelProvider.toolLoop` showed Copilot
answers HTTP 503 ("the upstream model provider is currently experiencing high
demand") to every `/responses` request whose input contains an
`{"type":"item_reference"}` item: 15 of 15 such requests failed and 60 of 60
without one returned 200. `@ai-sdk/openai` emits that item for a prior step's
reasoning output whenever `store` is truthy, and `store` defaults to true, so
a loop fails whenever a step does reasoning and then a function call. With
`providerOptions.openai.store = false` the SDK inlines the reasoning item
instead: 7 of 7 loops succeeded (6 of 6 with `include:
['reasoning.encrypted_content']` as well), against 0 of 4 at baseline.

## What Changes

- Route Copilot model ids starting with `gpt-6` to the Responses API
  (`provider(this.model)`) for `modelInstance`, in addition to the existing
  `gpt-5*` routing.
- Leave the `toolCallingModelInstance = provider.chat(...)` fallback
  (`src/core/providers/vercel-provider.ts:400-402`) gated on `gpt-5*` only.
  That fallback exists because `gpt-5-mini`'s `/responses` rejected requests
  carrying `tools`; `gpt-6-luna`'s `/responses` accepts them, and its
  `/chat/completions` rejects every request, so enabling the fallback for
  `gpt-6*` would route tool-calling back to the broken endpoint.
- In `toolLoop`, for the `copilot` provider with a `gpt-6*` model only, set
  `providerOptions.openai.store = false` and
  `include = ['reasoning.encrypted_content']` (alongside the existing
  `systemMessageMode: 'system'`), so no request carries an `item_reference`
  item and earlier reasoning is sent inline. The wrap-up call and
  `sendMessage` cannot emit `item_reference` and are not changed.
- Add unit coverage in
  `tests/unit/core/providers/vercel-provider.copilot.createOpenAI.test.ts`
  (routing) and the tool-loop provider-options cases (see `tasks.md`).
- Add changelog fragment `changelog.d/copilot-gpt6-responses-routing.bugfix.md`.

Non-goals (deferred, not decided here): removing the `gpt-5*`
tool-calling fallback; routing by the catalog's `supported_endpoints`
instead of by model-id prefix; changing the CI `AI_MODEL` variable; any change
to `gpt-5*` behavior (its tool loop runs on `/chat/completions`, where
`store: false` would be copied into the body and is untested on Copilot);
bumping `@ai-sdk/*`; adding a retry for 503; surfacing `statusCode` /
`responseBody` of `AI_RetryError` in the tool-loop failure log (worth a
follow-up: it would have shown this cause in the first CI log).

## Capabilities

### New Capabilities
- `copilot-model-endpoint-routing`: which Copilot API surface
  (`/responses`, `/chat/completions`, or the Anthropic `/v1/messages` path)
  the `copilot` provider uses for a given model id, and which models get a
  tool-calling `/chat/completions` fallback instance.

### Modified Capabilities
(none — no existing spec under `openspec/specs/` documents Copilot provider
routing)

## Impact

- `src/core/providers/vercel-provider.ts`: the `needsResponsesApi`
  predicate in the `copilot` case widens from `gpt-5*` to `gpt-5*` or
  `gpt-6*`; the `toolCallingModelInstance` condition is split from it so it
  stays `gpt-5*`-only. `toolLoop`'s `providerOptions.openai` gains `store` and
  `include` for copilot `gpt-6*` only (`:815-817`, `generateText` at `:835`).
- Behavior for `claude-*` and all other non-`gpt-5*`/`gpt-6*` model ids
  (e.g. `gpt-4o`, `deepseek-*`) is unchanged.
- Operators running Copilot with a `gpt-6*` model get working AI resolution
  instead of a silent regex-only fallback. No API, MCP tool schema, or
  REST path changes.
- Tests: new unit cases in
  `tests/unit/core/providers/vercel-provider.copilot.createOpenAI.test.ts`
  plus tool-loop provider-options cases. No integration test: the integration
  harness cannot exercise Copilot's per-model endpoint enforcement; the CI
  `intent-resolution` and `intent-edge-cases` jobs that exposed the 503 are
  the end-to-end check once this lands.
