## Context

See `proposal.md` for the failure and the live evidence (2026-10-26).

Current routing in the `copilot` case of `VercelProvider`
(`src/core/providers/vercel-provider.ts:283-405`):

- `claude-*` ids go through `createAnthropic` against
  `https://api.githubcopilot.com/v1` (`:367-373`).
- Everything else goes through `createOpenAI` against
  `https://api.githubcopilot.com` (`:375-379`).
  A single local, `needsResponsesApi = this.model.startsWith('gpt-5')`
  (`:386`), picks `provider(this.model)` (`/responses`) over
  `provider.chat(this.model)` (`/chat/completions`) for `modelInstance`
  (`:387-389`).
- The same `needsResponsesApi` flag also gates
  `toolCallingModelInstance = provider.chat(this.model)` (`:400-402`), which
  `toolLoop` prefers over `modelInstance` when set (field doc at `:156-162`).

Two things are therefore driven by one boolean: "use `/responses` for
`modelInstance`" and "add a `/chat/completions` instance for tool-calling".
That coupling is correct for `gpt-5*` (the fallback was added because
`gpt-5-mini`'s `/responses` rejected `tools`, see the comment at
`tests/unit/core/providers/vercel-provider.copilot.createOpenAI.test.ts:577-590`)
and wrong for `gpt-6*`, where `/chat/completions` rejects everything.

## Goals / Non-Goals

**Goals:**
- `gpt-6*` models reach `/responses` for both plain generation and
  tool-calling.
- A multi-step `gpt-6*` tool loop on `/responses` does not fail when a step
  does reasoning and then calls a tool (no `item_reference` in any request).
- `gpt-5*` routing, including its tool-calling fallback, is byte-for-byte
  unchanged in behavior.

**Non-Goals:**
- Removing the `gpt-5*` fallback. `gpt-5-mini` now returns
  `model_not_available_for_integrator` for this key and the remaining
  `gpt-5*` catalog ids (`gpt-5.3-codex`, `gpt-5.4-nano`) list only
  `/responses`, so the fallback is probably dead weight, but that has not
  been probed per model and is a separate decision.
- Driving routing from the catalog's `supported_endpoints`.
- Touching the CI `AI_MODEL` variable (set to `gpt-6-luna` on 2026-10-26,
  which is what exposed the second problem below).
- Changing `gpt-5*` options, bumping `@ai-sdk/*`, retrying 503s, or logging
  the `AI_RetryError` status/body (follow-up).

## Decisions

**1. Split the single flag into two predicates.**
`usesResponsesApi = model.startsWith('gpt-5') || model.startsWith('gpt-6')`
selects `modelInstance`; `needsChatToolFallback = model.startsWith('gpt-5')`
selects `toolCallingModelInstance`. Rationale: the two conditions have
different justifications, so they must be able to diverge — widening the one
shared flag would set `toolCallingModelInstance` for `gpt-6*`, and `toolLoop`
would then send tool-calling to the endpoint that always 400s.

*Alternatives considered:*
- *Widen `needsResponsesApi` only.* Smallest diff, but it silently re-breaks
  tool-calling (the only call site that matters for `resolveIntent`) by
  enabling the chat fallback for `gpt-6*`. Rejected.
- *Catalog-driven routing via `supported_endpoints`.* Would fix the whole
  class (any future model) but needs a `/models` fetch, caching, a failure
  mode when the catalog is unreachable, and a per-model decision about the
  tool-calling fallback. A larger design than this bug warrants; deferred.
- *Switch `AI_MODEL` to a `gpt-5*` model.* Not available: see Non-Goals.

**2. Prefix match, not an allowlist of exact ids.** Matches the existing
`gpt-5*` convention at `:386`, so `gpt-6-luna` and any sibling `gpt-6-*` ids
work without a code change per model.

**3. Set `store: false` + `include: ['reasoning.encrypted_content']` in
`toolLoop` for copilot `gpt-6*` only.** (Added 2026-10-27.) Measured with the
real `VercelProvider.toolLoop` against `api.githubcopilot.com` (repro scripts
under `tmp/repro503`, untracked): Copilot `/responses` returns 503 ("high
demand") to every request containing an `item_reference` input item (15 of 15)
and 200 to every request without one (60 of 60). `@ai-sdk/openai` pushes an
`item_reference` for a prior step's reasoning item when `store` is truthy
(`node_modules/@ai-sdk/openai/dist/index.js` ~3045; default `true` at ~4904),
which happens whenever a step does reasoning then a `function_call`; the SDK
then retries the identical body 3 times, so the loop fails with
`AI_RetryError` and no status/body. With `store: false` the SDK sends the
reasoning item inline (with `encrypted_content`) and Copilot accepts it and
the top-level `store: false` key: 7 of 7 loops ok (21 of 21 requests 200),
and 6 of 6 with `include` too, against 0 of 4 at baseline.
`include: ['reasoning.encrypted_content']` is set defensively: Copilot returns
the encrypted content unasked today, but if it stopped, the SDK would drop the
inline reasoning with a warning (read from the SDK source, not tested).
Only `toolLoop`'s `generateText` (`vercel-provider.ts:815-835`) is multi-step
and can build `item_reference` from earlier output; the wrap-up call (`:1006-1051`)
rebuilds history as plain text and `sendMessage` (`:501`) is single-turn, so
they are left alone. The gate is "provider is `copilot` and the model id starts
with `gpt-6`" (the same family the new routing covers), because
`providerOptions.openai` is also read by the openai/custom/kimi providers, and
because `gpt-5*` tool loops run on `/chat/completions`, where the SDK copies
`store` into the request body and Copilot's handling of it is untested.

*Alternatives considered:*
- *Separate follow-up PR.* Rejected by the user (2026-10-27, option A): this PR
  is what makes `gpt-6-luna` usable, and CI cannot rely on it without the fix.
- *`store: false` for every Copilot/OpenAI-family model.* Rejected: untested on
  the `gpt-5*` `/chat/completions` path and it changes behavior for other
  providers that share `providerOptions.openai`.
- *Strip `item_reference` items in a `fetch` wrapper.* Rejected: the reasoning
  item would be dropped, so the model loses the reasoning that preceded its
  tool call, and rewriting request bodies after the SDK built them is fragile.
- *Retry 503s.* Rejected: the retried body is identical, so every attempt
  fails (3 of 3 in the repro); it cannot help.
- *Switch the CI model back.* Rejected as a fix: it hides a defect in the
  `gpt-6*` path that operators on `gpt-6*` would still hit.

## Risks / Trade-offs

- [Copilot stops accepting inline reasoning or `store: false`] → The tool loop
  would fail loudly with a 4xx instead of a silent 503; the unit test pins the
  options so the change is a one-line revert.
- [Copilot stops returning `encrypted_content` unasked] → `include` requests
  it explicitly; untested, noted above.
- [Intermittency hides regressions in CI] → The failure only appears when the
  model reasons before a tool call, so a green run proves little; the local
  repro (`tmp/repro503`, trigger intents listed in `tasks.md` 4.6) is the
  deterministic check.
- [A future `gpt-6-*` variant is served only on `/chat/completions`] →
  Unlikely given the family's catalog entries, and the failure is loud in
  logs (`unsupported_api_for_model`); revisit with catalog-driven routing
  (deferred non-goal).
- [Next model family (`gpt-7*`, etc.) repeats this exact failure] → Accepted
  for now; the proposal records catalog-driven routing as the follow-up.
- [`gpt-6*` tool-calling on `/responses` regresses upstream the way
  `gpt-5-mini`'s did] → Verified 200 with `tools` on 2026-10-26; if it
  regresses, `toolCallingModelInstance` can be enabled for `gpt-6*` as a
  separate change once a working alternative endpoint exists.
- [Silent degradation hides this class of failure] → Out of scope; callers
  still see it in `warnings[]` (`AI_PATH_FAILED`).

## Migration Plan

No migration. Deployments already set to `AI_MODEL=gpt-6-luna` pick the fix up
on the next image deploy; the pod's env is fixed at deploy time, so a
redeploy/rollout is required for the new code to run. Rollback is reverting
the single commit; behavior returns to `gpt-6*` hitting `/chat/completions`
(regex-only fallback with `AI_PATH_FAILED`).
