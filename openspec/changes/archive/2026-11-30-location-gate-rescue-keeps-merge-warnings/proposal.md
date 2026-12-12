## Why

Follow-up to issue #222 (the service-trust-boundary work on `resolveIntent`), after the changes
`remove-text-echo-from-interpreted-guidance`, `warn-partial-deterministic-and-show-original-query` and
`drop-ai-forged-service-warning-reasons`.

`applyLocationGate` (`src/tools/intent-resolution.ts`) is a post-resolution rescue. When the result is
unresolved, its `errors` contain `CONFIDENCE_TOO_LOW`, `entityConfidence.location` is `0` (both written by the
AI) and the query names a location, it throws that result away and returns a fresh deterministic run. The
rescue is intentional: when the first deterministic run failed transiently (for example the knowledge base
was briefly unavailable) and the re-run resolves, the caller gets the good result. A unit test pins it.

The replacement result never goes through the post-processing the merge applies to every other result:

- it skips the location-grounding check, so a location the knowledge base did not ground carries no
  `LOCATION_NOT_GROUNDED` warning, and the result is `dispatch.ready: true` with a confirmation token;
- it carries no `AI_PATH_FAILED` warning although the AI path did fail;
- its `submit` comes from the AI's own `requestBody.submit` (default `true`), not from the caller, so a
  caller that sent `submit:false` gets `submit:true`, and one that omitted it never gets the draft inference
  from the query's wording.

Probed by execution with a stubbed AI and a mocked knowledge base: for `create surgical slice in Atlantis`
with `submit:false`, an AI answer that was unresolved with `CONFIDENCE_TOO_LOW` and `location: 0`, a first
deterministic run that failed and a re-run that resolved with an ungrounded location, the result was
`resolved: true`, `dispatch.ready: true` with a confirmation token, warnings `[DETERMINISTIC_PATH_PARTIAL]`
only and `requestBody.submit: true`. The same AI error with a self-reported location confidence of `1` (the
gate does not fire and the knowledge base is healthy) gave `dispatch.ready: false`, warnings
`[AI_PATH_FAILED, LOCATION_NOT_GROUNDED, DETERMINISTIC_PATH_PARTIAL]` and `submit: false`. Reaching the first
outcome needs the first deterministic run to fail and the re-run to succeed, so how often it happens in
production is not known.

A second, small item in the same area: the `AI_PATH_FAILED` message built when the AI returns an unresolved
result interpolates `aiResult.errors[0].reason`, which is AI-written free text with no length bound, into a
service-written message. `remove-text-echo-from-interpreted-guidance` (PR #220) established that service
messages carry no AI-written text.

## What Changes

Behaviour tightening only. No response field is added or removed, no warning reason is renamed or reworded,
and `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, the REST shapes and the prompts are unchanged.

- The rescue's replacement result is the result a normal merge of the same two results would give: when the
  re-run resolves, the pair (the AI's unresolved result, the re-run's result) goes through
  `mergeAIandRegexResults`, so the grounding warning, the `AI_PATH_FAILED` warning and the merge's other
  post-processing apply exactly as for a first-run fallback.
- The gate is given the caller's `submit` and passes it to the re-run, so `requestBody.submit` is the
  caller's value, or the query's draft inference when the caller sent none, as for any deterministic result.
  The AI's `requestBody` is no longer read.
- A re-run that does not resolve is returned as before. The gate's trigger is unchanged.
- The `AI_PATH_FAILED` message built from an unresolved AI result names the failure reason only when it is
  one of a fixed set of reasons the service knows (`PARSE_FAILURE`, `INCOMPLETE_AI_RESPONSE`,
  `RESOLUTION_FAILED`, `CONFIDENCE_TOO_LOW`, `LOCATION_NOT_PROVIDED`, `SPEC_NOT_FOUND`, `KB_UNAVAILABLE`),
  and reads `unknown reason` otherwise. For every reason in the set the message is word for word what it is
  today.

Out of scope: validating the AI's `CONFIDENCE_TOO_LOW` / `location: 0` trigger against deterministic facts
(recorded as a follow-up), the two other `AI_PATH_FAILED` messages (they carry the provider's error text, not
AI-written text, and a CI step relies on it), the `DOMAIN_AMBIGUITY_DIVERGENCE` message's use of the AI's candidate
service types (existing behaviour of the normal merge, which the rescue now reaches in the ambiguous-AI case;
see the design's Risks), any change under `prompts/`, and any change to `DISPATCH_GATING_WARNING_REASONS`.

## Capabilities

### New Capabilities

<!-- None. -->

### Modified Capabilities

- `ai-fuzzy-match-confidence-gate`: one requirement is added (the post-resolution location check returns the
  result a normal merge would).
- `intent-divergence-corroboration`: the requirement "Reconciliation warning messages call the non-AI path
  deterministic" is modified so its `AI_PATH_FAILED` scenario names the failure reason only from the fixed
  set.

## Impact

- Code: `src/tools/intent-resolution.ts` only: `applyLocationGate` (one parameter, the re-run's merge), its
  call in `handleResolveIntentTool`, one small helper and one constant for the message, and the comments that
  describe the gate.
- Contract: none. The rescued result is a resolved result of the existing shape; what changes is which
  warnings it carries, whether it is dispatch-ready, and the `submit` value. A rescued result for an
  ungrounded location that used to be dispatch-ready now needs `override:true`, like every other ungrounded
  write.
- Tests: a new unit file `tests/unit/tools/intent-resolution-location-gate-rescue.test.ts`. No integration
  test is added or edited (the directory belongs to the tester role, and the failure the rescue needs, a
  transient knowledge-base outage between two runs, cannot be forced end to end); the existing integration
  jobs in CI are the regression evidence.
- Docs: `docs/nlp-natural-language-guide.md`, `docs/analysis/intent-resolution-pipeline.md`; a changelog
  fragment.
- Cost: none. The re-run already happened; the merge is a pure function.
- Not touched: `prompts/`, `dispatchIntent`, the confirmation-token logic, the dispatch gate, the audit table
  and its migrations.
