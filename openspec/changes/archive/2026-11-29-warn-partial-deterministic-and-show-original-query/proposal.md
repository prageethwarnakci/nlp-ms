## Why

Issue #222 (`PRD: Show deterministic-path failure and both reasoning strings in resolveIntent`). When the
deterministic path only partly resolves a query, `resolveIntent` withholds dispatch but never says, in
`warnings[]`, that the deterministic path is the one that fell short. For `create lb in sydni` the
operation and the service type match, but the location has no knowledge-base alias: the deterministic
path still returns a resolved result with an unverified location, so the existing
`DETERMINISTIC_PATH_FAILED` warning (which fires only when the deterministic path resolved nothing) does
not appear. The caller gets `LOCATION_DIVERGENCE` and `LOCATION_NOT_GROUNDED` and has to infer which path
failed. The `reasoning` block already reports `deterministic: FAILED`, but it is a status summary, not a
warning a caller reads.

When the AI had to reason about the query, `interpretedQuery` shows the AI's reading but not the text it
read. The original is only in `requestBody.humanExpression`, buried inside the request body, so the caller
cannot put "what I typed" and "what the AI read" side by side from the top level of the result.

Earlier work (PRs #216 to #221) already shipped `interpretedQuery`, `interpretedQueryVerified` and
`reasoning`. This change adds the two missing pieces and keeps those three working.

## What Changes

Two additive changes to the `resolveIntent` result. Nothing in today's response is removed, renamed or
reworded, so this is not **BREAKING**.

- A new warning reason, `DETERMINISTIC_PATH_PARTIAL`. It is added when the result is resolved, the
  deterministic path produced a resolved result of its own, and `reasoning.deterministic` is `FAILED` (the
  operation diverged, the service type is unmatched, or the location is not grounded), unless
  `DETERMINISTIC_PATH_FAILED` is already present. Its message names the per-part statuses and says the
  deterministic path did not confirm the result on its own. It does not withhold dispatch and does not
  change any other field. The reason is owned by the service: a warning the AI writes with this reason is
  dropped before it can reach the result.
- A new optional string field, `originalQuery`: the query as received, present exactly when
  `interpretedQuery` is present. It sits beside the AI's reading as a plain data field. It is set by the
  service, never taken from the AI, and never copied into `guidance`, a warning message or a log line.

`interpretedQuery` stays a string. `interpretedQueryVerified`, `reasoning`, the fixed-text `guidance`, the
dispatch gate, the confirmation token and every existing warning stay as they are.

Out of scope, recorded as later phases of #222: tri-state verification of the rewrite, structured-output
verification of the AI's rewrite, any change to what gates dispatch, a dedicated audit column or migration
for the new field (the new warning is stored with the other warnings already; `originalQuery` is not
stored), and any change under `prompts/`.

## Capabilities

### New Capabilities

<!-- None. -->

### Modified Capabilities

- `resolution-reasoning-summary`: two requirements are added (the original query is returned beside the
  rewrite, and a partly resolved deterministic path is named in a warning). No existing requirement
  changes.

## Impact

- Code: `src/tools/intent-reasoning-summary.ts` (set `originalQuery`, build the new warning, strip an
  AI-written `originalQuery`); `src/tools/intent-resolution.ts` (result type, `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`
  gains one optional property, comments that list the warning reasons).
- Contract: one added optional property on the tool output schema; one added `warnings[].reason` value
  (the field is a plain string, not an enum). `dispatchIntent` accepts the result unchanged because its
  `resolveResult` input is built from the same schema with `.partial().passthrough()`. REST paths and
  shapes are unchanged.
- Tests: new unit file for the warning and the field; extensions to the interpreted-query, output-schema
  and dispatch-override unit files; a scoped extension of the existing integration file
  `intent-resolution-reasoning-summary.test.ts`; handler-level tests that assert exact warning lists may
  need a new expected entry (see design.md, Risks).
- Docs: `docs/nlp-natural-language-guide.md`, `docs/analysis/intent-resolution-pipeline.md`; a changelog
  fragment.
- Cost: none beyond a few field writes. No extra deterministic pass, no AI call, no prompt change.
- Not touched: `dispatchIntent`, the confirmation-token logic, the dispatch gate, the audit table and its
  migrations, the IC-MS/ID-MS boundary.
