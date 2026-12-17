## Why

When the AI path and the deterministic path disagree, `resolveIntent` withholds dispatch and explains
why only through separate warnings that the caller has to decode. For `crat lb in melb` (live on the
dev cluster, 2026-11-29) the result carried four warnings: `AI_SEMANTICALLY_REASONED` for "crat" only,
then `OPERATION_DIVERGENCE`, `LOCATION_DIVERGENCE` and `LOCATION_NOT_GROUNDED`, with `dispatch.ready:
false`. Nothing said the one thing the caller needs: the AI read the query as `create lb in melbourne`,
and that rewritten query does resolve deterministically.

The AI's own report is also incomplete. In that same result it flagged "crat" but not "melb", although
it resolved "melb" to `AU-VIC-MEL-REG-001`; only the divergence warnings, which the code produces,
revealed that. And the response never says which resolution paths ran, although the audit row records
it as `resolution_path`.

The owner's ask: tell the caller how the AI read the whole query, say whether that reading also
resolves deterministically, and let them either proceed or re-send.

## What Changes

- `resolveIntent` gains three optional, additive response fields. Nothing in today's response is
  removed or changed, so this is not **BREAKING**.
  - `interpretedQuery`: the AI's rewrite of the whole query (for example `create lb in melbourne`),
    present only when the AI had to reason about the input, its rewrite differs from it, and the
    rewrite is short, single-line, plain text (at most 200 characters, no quotation marks or markup
    characters). An unsafe rewrite is dropped, never cleaned up.
  - `interpretedQueryVerified`: set by code, `true` only when a deterministic pass over the rewrite
    resolves to the same operation, specification, location, targets, constraints and preferences as
    the returned result, with the location grounded.
  - `reasoning`: a status summary set by code from the merge result and the resolution path:
    `semanticAi` (`SUCCESS`, `FAILED` or `SKIPPED`), `deterministic` (`SUCCESS` or `FAILED`, for the
    text as typed), and per-part statuses for `operation`, `serviceType` and `location`.
- When dispatch is withheld by an override-able gate and the rewrite is verified, `guidance` states how
  the query was read and offers a choice: proceed (dispatch with `override:true`) or re-send. When the
  rewrite is not verified, `guidance` says so and asks for a re-send. `guidance` is written only when it
  is unset.
- The AI prompt output format gains an optional `interpretedQuery` field. The prompt text stays in
  `prompts/`.
- The dispatch gate does not change: `dispatch.ready`, the confirmation token and every existing
  warning stay exactly as they are, including the per-term `AI_SEMANTICALLY_REASONED` warnings.
  `requestBody.humanExpression` stays the verbatim original text.
- The audit trail does not store the new fields in this change (no database migration). Persisting them
  is a recorded follow-up.

## Capabilities

### New Capabilities
- `resolution-reasoning-summary`: the `interpretedQuery`, `interpretedQueryVerified` and `reasoning`
  response fields, how each is derived, the rule for when the rewrite counts as verified, the
  proceed-or-re-send guidance rule, and the AI prompt contract for emitting the rewrite.

### Modified Capabilities
<!-- None. No existing requirement changes: the per-term warning, the dispatch gates and the guidance
     precedence rule in operation-ambiguity-candidates are all kept as they are. -->

## Impact

- Code (at implementation time, not in this change): `src/tools/intent-resolution.ts` (result type,
  `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, AI response parsing and sanitising, status assembly, the
  verification pass, guidance), and the REST resolve-response schema if it mirrors the tool schema.
- Prompt: `prompts/intent-resolution.md` (optional `interpretedQuery` in the output format).
- Tests: new unit tests beside `tests/unit/tools/intent-resolution-merge.test.ts` and
  `intent-resolution-prompt-contract.test.ts`; a new integration test file for the two worked cases.
- Docs: `docs/nlp-natural-language-guide.md`, `docs/analysis/intent-resolution-pipeline.md`; a changelog
  fragment.
- Cost: one extra deterministic pass (KB retrieval, no LLM call) when the AI produced a differing
  rewrite; one extra short line of AI output. Measured in the implementation tasks.
- Not touched: `dispatchIntent`, the confirmation-token logic, the audit table and its migrations, the
  IC-MS/ID-MS boundary.
