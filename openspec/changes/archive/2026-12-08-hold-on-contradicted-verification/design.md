## Context

See proposal.md, "Why". Line numbers are at `main` `da4c636f`. IR is `src/tools/intent-resolution.ts` and SUM is
`src/tools/intent-reasoning-summary.ts`.

**Order inside `handleResolveIntentTool` (IR:5069).** MCP, REST and the evaluation runner all go through this one handler.
1. `doIntentResolution` (IR:5129). It merges the paths and records the reasoning context on the AI exits (IR:3137-3146).
2. `applyLocationGate` (IR:5133). When it replaces the result, the handler re-takes the deterministic snapshot (IR:5136-5138).
3. Body handling (IR:5146-5188).
4. `applyReasoningFields` (IR:5197-5204). This builds `reasoning` and `verification` (SUM:580-614). Its `catch` deletes both on
   any error (SUM:615-621, SUM:240-245).
5. The M4 chain (IR:5232-5388). Only its last branch, `evaluateDispatchGate` (IR:5342, IR:4899-4926), can set `ready: true`.
6. `attachDispatchVerdict` (IR:5391). It runs on every M4 branch. It signs every hold `dispatchHoldsOf` finds (IR:4944-4995).
   Each warning whose reason is in `DISPATCH_GATING_WARNING_REASONS` (IR:1558-1576) is a hold, with
   `override: gatingWarningOffersOverride(w)` (IR:1406-1410, IR:4991-4993).

Between steps 4 and 5 nothing writes the four compared fields (research report Q1).

**Today's holds when a field is contradicted.** `verification` is the only comparison of `serviceType` and `specId`. The merge
compares only the operation and the location (IR:2849-2938, IR:1122-1221, IR:1578-1584).
- **specification, serviceType.** Contradicted only when both paths resolved (the snapshot keeps the value only then,
  SUM:302-303). When the operations agree and nothing else diverges, the result is ready with a token and no warning.
- **operation.**
  - Both paths resolved: `OPERATION_DIVERGENCE`, unmarked and non-overridable (IR:2935, IR:1408).
  - AI-only, or a deterministic-side domain ambiguity: no `OPERATION_DIVERGENCE`. The result is still held, by
    `LOCATION_NOT_GROUNDED`, `AI_ONLY_UNCORROBORATED` or `DOMAIN_AMBIGUITY_DIVERGENCE` (IR:2965-2992, applyAiOnlyProvenanceWarning IR:3079-3083, IR:2640-2645).
    Two of those three offer an override.
- **location.** When both paths resolved and the location is grounded, the merge replaces the AI's location with the deterministic
  one and pushes `LOCATION_DIVERGENCE` (IR:1160-1197). So the field is `verified` there. `contradicted` cannot be reached through
  the handler today.

**Who may write these reasons.** `SERVICE_OWNED_WARNING_REASONS` (SUM:174-194) is stripped from every AI JSON at ingress
(IR:704, IR:3317). `POST_MERGE_WARNING_REASONS` (SUM:203) is exactly `[DETERMINISTIC_PATH_PARTIAL]`. A unit test pins that
(`tests/unit/tools/intent-resolution-service-owned-warning-reasons.test.ts:103-106`). A drift guard in the same file (694-708)
scans IR for `code: 'VALIDATION_WARNING', reason: '<X>'` literals and requires each `<X>` to be service-owned.

## Goals / Non-Goals

**Goals:**
- Withhold dispatch for a contradicted specification or service type, in `resolveIntent` and therefore in `dispatchIntent`.
- Name a contradicted operation or location in a warning, unless a warning already reports that disagreement.
- Make the hold fail closed. No error in the display-only step may drop it, and no AI-written value may lift or forge it.

**Non-Goals:**
- Reconciling the AI's specification or service type to the deterministic value, as the merge does for the location. The result
  keeps the AI's reading; it is only held.
- Comparing the ids inside `requestBody` (`intentSpecification.id`, the body's `serviceType`) with the top-level fields that
  `verification` compares. See Risks.
- Holding on `unverified`, or changing how `verification` is computed, its shape or its values.
- Changing the override rule of any existing reason, or the text of `dispatchIntent`'s refusals.
- Making a contradicted operation refuse override on a result held only by overridable warnings. See Risks.

## Decisions

### D1. What each contradicted field does

| Field | Action | Why |
|---|---|---|
| specification | hold, no override | Dispatch would send a body for a spec the deterministic reading does not support, and nothing else reports it. |
| serviceType | hold, no override | The same, for the service. |
| operation | advisory warning unless `OPERATION_DIVERGENCE` is present | Every path that can contradict it already holds the result (Context). The warning names it where no existing warning does. |
| location | advisory warning unless `LOCATION_DIVERGENCE` is present | Not reachable today: the merge overrides with the deterministic location. The rule keeps the field covered if that changes. |

Alternatives:
- (b) Warn only for every field. This leaves today's exposure: a ready, token-bearing result for another spec or service.
- (a) Hold for every field. A location hold is unreachable. An operation hold duplicates `OPERATION_DIVERGENCE` on the
  both-resolved path, and on the AI-only path it would change which overrides are accepted. That is beyond the task's decision.
- (c) Nothing (today). This is the exposure issue #347 reports.

### D2. `VERIFICATION_CONTRADICTED` refuses override
`gatingWarningOffersOverride` returns `false` for it. This is the same reason `OPERATION_DIVERGENCE` refuses an override against
a concrete deterministic operation (change `audit-accepted-dispatch-overrides`, design D5): the deterministic path resolved a
concrete, different value. An override would sign and dispatch the AI's value as authoritative, which is the exposure the hold
exists for.

`LOCATION_DIVERGENCE` and `LOCATION_NOT_GROUNDED` look comparable but are not:
- `LOCATION_DIVERGENCE`'s override dispatches the deterministic location, which the merge already put in the result.
- `LOCATION_NOT_GROUNDED` has no deterministic value to contradict, and a human can confirm the location.

Here the result keeps the AI's specification and service type. So a human confirming would be confirming the value the service
has evidence against.

Alternative: allow an override, as the divergence warnings do. Rejected for the reason above. Allowing it would also need the
reconciliation the Non-Goals exclude.

### D3. Two reasons, one warning each
- `VERIFICATION_CONTRADICTED` gates. It is added to `DISPATCH_GATING_WARNING_REASONS` and covers the specification and the service
  type.
- `VERIFICATION_CONTRADICTED_ADVISORY` does not gate. It covers the operation and the location.

Each message lists its contradicted fields in a fixed order. A gating warning and a non-gating warning cannot share a reason:
the gating set and the verdict holds are keyed by reason.

Alternatives:
- Four per-field reasons. They add contract values without adding any gating distinction; the message already names the field.
- One reason with a field flag. The gating set cannot express that.

### D4. Fixed message text and its own closing sentence
Each message is fixed text plus field labels from a fixed map (`specification`, `service type`, `operation`, `location`). It
contains no value, so no AI-written text can reach it (capability `bounded-ai-text`). The values are visible in the result's
`verification`, `reasoning`, `specification` and `constraints`.

`dispatchWithheldResendSentence` (IR:1392-1394) speaks of an operation and an id. It does not fit this hold, so the hold gets
its own fixed closing sentence: ` Dispatch is withheld. Re-send the request naming the specification and service type you
want.` `withheldClosingSentence` (IR:1413-1415) still asks `gatingWarningOffersOverride` first; only the not-overridable text is
chosen by reason. So the one rule still decides whether override is offered.

### D5. One place, outside the display step, failing closed
The rule runs in `handleResolveIntentTool` immediately after `applyReasoningFields` returns and before the M4 chain:
- Every result that gets a dispatch decision passes there, including the renegotiation branches. The gate sees the hold, so
  `ready` stays false. `dispatchHoldsOf` sees it on every M4 branch, so the signed verdict carries it.
- It does not read `result.verification`. That key is deleted when the display step throws. Instead it recomputes the
  verification from the reasoning context (`aiOutcome`, the deterministic snapshot) and the result, with the same pure builders
  (`buildReasoningSummary`, `buildVerification`; neither does I/O or logging, research report Q2). The hold therefore holds
  whenever `verification` would say contradicted, whether or not the field was attached.
- A throw inside the rule reaches the handler's top-level `catch` (IR:5414-5420): `INTERNAL_ERROR`, no `dispatch`. That fails
  closed.
- **The rule uses the gate's own test of `resolved`.** `buildVerification` requires `resolved === true` (SUM:442), while
  `evaluateDispatchGate` tests `!result.resolved` (IR:4915). Calling `buildVerification` unchanged would skip a result whose
  `resolved` is truthy but not `true`, and the gate would still pass it (review CR-001).

  So `buildVerification` is split in two, in SUM:
  - its eligibility check: `reasoning` present, `semanticAi` `SUCCESS`, and the result resolved;
  - the four field comparisons and the overall state, which become `compareReading(snapshot, result)`, a pure function.

  `buildVerification` keeps its strict `resolved === true` and calls `compareReading`, so the displayed `verification` is
  unchanged in shape, values and presence.

  The rule checks the same eligibility, except that it tests `resolved` as the gate does (truthy), and then calls the same
  `compareReading`. Neither function receives a modified copy of the result, and the result is never mutated.

  So a truthy non-boolean `resolved` with a contradicted specification is held, though it carries no `verification` (as
  today). A handler unit test pins that case.
- The warnings are pushed with IR's own `pushWarning` (IR:926-929). The literals sit in IR, where the drift guard reads them.

Alternatives:
- Inside `applyReasoningFields` or `buildVerification`. Its `catch` drops what it built (fail open), and SUM cannot push warnings
  (import cycle, SUM:379-380).
- Inside `evaluateDispatchGate`. Only one M4 branch runs it, and it has no reasoning context. The verdict would still need the
  warning on the other branches.
- In the merge. That covers only the both-resolved path. It runs before `applyLocationGate` may replace the result, so the
  reading it checks would not be the one returned.

### D6. Ownership
Both reasons join `SERVICE_OWNED_WARNING_REASONS`. An AI-written copy is removed at ingress on every AI path, so the AI can
neither forge the advisory nor pre-empt the hold. Neither joins `POST_MERGE_WARNING_REASONS`: they are pushed after
`applyReasoningFields`' strips, and the pinned set stays as it is.

### D7. What suppresses the advisory
- For the operation, only `OPERATION_DIVERGENCE` reports the same disagreement.
- For the location, only `LOCATION_DIVERGENCE` does.

`LOCATION_NOT_GROUNDED` reports an ungrounded location, which is `unverified`, not `contradicted` (`verify-ai-reading-per-field`
D3). `AI_ONLY_UNCORROBORATED` and `DOMAIN_AMBIGUITY_DIVERGENCE` report provenance and domain, not the operation, so they do not
suppress it. A human asked to override those holds then sees that the classifier read another operation.

### D8. Contract
- `RESOLUTION_ERROR_SCHEMA.reason` is `z.string()` (IR:311-316), and verdict holds are `string[]`
  (`src/tools/dispatch-verdict.ts:32-33`). No MCP or REST schema text changes. The OpenAPI document is generated from the zod
  shapes (`src/interfaces/openapi-generator.ts:2-7`).
- The visible change is behavioural and explicit in the PR: two new `warnings[].reason` values, a new hold in the verdict and in
  `dispatchIntent`'s refusals, and `dispatch.ready: false` where it used to be `true`.

## Risks / Trade-offs

- [A caller that dispatched results with a contradicted specification or service type is now refused] → This is the intended
  change. It is stated at the top of the PR and in the changelog fragment, so the user can accept or change the decision.
- [More results are held when the AI reads the spec or service differently from the deterministic path] → Each one is a result
  the service has evidence against. The warning tells the caller to re-send naming the spec and service.
- [A contradicted operation on a result held only by overridable warnings (AI-only with `LOCATION_NOT_GROUNDED`, or
  `DOMAIN_AMBIGUITY_DIVERGENCE`) can still be overridden, which dispatches the AI's operation] → Unchanged by this change, per
  the task's "warn only" decision. The advisory now names the operation where the override is offered. The PR flags it as a
  decision for the user.
- [A location contradiction cannot be produced through the handler today, so its path is covered only by unit tests] → The rule
  is a pure function of the verification and the warnings, and it is tested directly for every field and state. The handler and
  integration tests cover the specification, the service type and the operation.
- [`verification` compares the top-level `specification.specId` and `constraints.serviceType`, while the dispatched `requestBody`
  carries its own AI-written ids (research report Q3, side fact), so a `verified` field does not prove the body agrees] → Out of
  scope (Non-Goals). The PR names it as a follow-up for a separate issue.
- [`dispatchIntent`'s `HOLD_NOT_OVERRIDABLE` message ends with the operation/id re-send sentence
  (`src/tools/dispatch-intent.ts:387-394`)] → The message names the refusing hold, and the resolve result's own warning carries
  the right instruction. Rewording it is left out to keep this change's text surface to the new reasons. Fixed after this
  change merged, by issue #377: the refusal now closes with the re-send instruction of each refusing hold, from the same
  source as the warning's closing sentence (`resendInstructionOf`), so a `VERIFICATION_CONTRADICTED` refusal asks for the
  specification and service type.
- [The display step and the rule could disagree] → Both call the same `compareReading`, and differ only in the `resolved` test.
  A unit test asserts that, whenever `verification` is present, the warnings' fields match its contradicted fields.
- [Failure mode: the rule throws, for example on a catalogue failure inside `buildReasoningSummary`] → The top-level `catch`
  returns `INTERNAL_ERROR` with no `dispatch`, which fails closed. That is the same exposure the gate's own catalogue lookup has.

## Migration Plan

- No data migration and no configuration. The change deploys with the server image.
- Rollback is a revert: results with a contradicted specification or service type are dispatch-ready again and carry neither
  warning. Verdicts signed before the rollback stay valid until their tokens expire, under the existing rules.
- OpenSpec archive order: archive `verify-ai-reading-per-field` and `sign-dispatch-verdict-and-single-use-tokens` before this
  change. Its RENAMED and MODIFIED deltas target requirements those two changes add.
