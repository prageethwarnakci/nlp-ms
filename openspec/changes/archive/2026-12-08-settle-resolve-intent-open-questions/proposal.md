## Why

Line numbers in this change are `src/tools/intent-resolution.ts` at `main` `c6ca6fd0`, before this change's edit, unless another
file is named.

Five open questions from merged designs were left for the owner, who delegated them to the dispatcher on 2026-12-04. GitHub issue
#326 states four decisions and the last comment on #240 ("Item 2 decided") states the fifth. Each was reproduced through
`handleResolveIntentTool` before any edit (`design.md`, "Reproduction"):

1. **A read or delete blocked for ambiguity is asked to clarify the service, and only then for the id** (#294,
   `keep-ambiguity-candidates-and-explanation`, Open Question 1). The M4 `TARGET_ID_REQUIRED` branch (`:4908-4924`) keeps the
   service's ambiguity sentence on a blocked result (`keepsServiceGuidance`, `:4700-4702`) and drops its own id sentence
   (`:4920-4922`). For a read or delete the id alone settles the deterministic ambiguity, so the caller needs two rounds.
   **Decision:** keep the ambiguity sentence and append the id request, as one `guidance`.
2. **An AI answer with no `entityConfidence` makes a grounded location "not grounded"** (#296 open question 1, PR #301). The
   location reconcile copies the deterministic status only onto an object the AI wrote (`reconcileLocationFromRegex`,
   `:1018-1022`). With none (the AI omitted it, or #313's ingress check removed it, `checkAiEntityConfidence` `:2259-2262`),
   `applyLocationGroundingWarning` finds no `grounded` status (`:2778-2779`) and writes `LOCATION_NOT_GROUNDED`, so dispatch is
   held for a location the deterministic path grounded. **Decision:** when the deterministic path resolved and grounded the same
   `locationId`, the result carries the deterministic `grounded` status; every other case stays held.
3. **A withhold by the catalogue's scope is silent** (#304, `catalogue-decides-remaining-label-checks`, Open Question 1;
   `evaluateDispatchGate` `:4674`). **Decision:** log it, one info line with the request id and the operation. No new withheld
   reason and no response change.
4. **A ready result can carry a low AI `confidence`** (#296 open question 2). **Decision:** no behaviour change: readiness comes
   from deterministic corroboration and the gates, not from the AI's self-reported number. Document what `confidence` means.
5. **An explicit `submit` is not applied to an AI-only body** (#240 item 2; `check-ai-claimed-class-and-status` Open Question 1;
   `service-own-submit-override-warning` Open Question 1). The deterministic path writes the caller's value (`:4462`) and
   `reconcileDraftFromRegex` imposes it on a both-resolved merge (`:946-966`, called `:2605`), but the AI-only branch
   (`:2563-2586`) returns the AI's body as written. **Decision:** impose the caller's explicit `submit` on the AI-only body, as
   `RESOLVE_INTENT_TOOL_INPUT_SCHEMA.submit` (`:75-78`) already promises ("overrides the NLP inference in both directions"). The
   submit-override warning describes the body that results; an omitted `submit` is unchanged.

## What Changes

- `TARGET_ID_REQUIRED` on a blocked result with a service sentence: `guidance` is that sentence, a space, and the id sentence.
  `TARGET_DRAFT_REQUIRED` keeps the sentence alone, as before.
- `reconcileLocationFromRegex`: a both-resolved AI answer with no `entityConfidence` gets the deterministic numbers with
  `locationStatus: "grounded"` when the deterministic path grounded the same `locationId` and names the same service type and
  specification. Otherwise nothing is added and the result is held as before.
- `evaluateDispatchGate` takes an optional `{ logger, requestId }` and writes one info line when the catalogue holds the
  operation out of scope. The handler passes it.
- New `applyExplicitSubmit`, called just before `applySubmitOverrideWarning`: the caller's explicit `submit` replaces a
  resolved body's boolean `submit` when the two differ.
- User guide: the combined sentence, the explicit `submit` on every path, and what `confidence` means on a ready result.

Not changed: every MCP tool schema (input and output) and REST path; `renegotiationReason`, `dispatch` and every other M4
branch; the dispatch gate's decisions, its token and its `withheld` reasons; `validateAIResolvedResult`; target extraction; the
top-level `confidence` on every path; `draftDetectedInNLP`; the submit-override warning's code, reason, text and when it fires.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `operation-ambiguity-candidates`: "Domain-ambiguity guidance is not overwritten": a read or delete appends the id request.
- `ai-fuzzy-match-confidence-gate`: "A result is dispatch-ready only when it is resolved and unambiguous, by the catalogue's
  class" (the scope withhold is logged; `confidence` does not decide readiness); "The grounding status of a result resolved by
  both paths belongs to the deterministic path" (an AI answer with no entity numbers).
- `resolution-reasoning-summary`: "The service reports an explicit submit override on every path that returns a request body"
  (the explicit `submit` is imposed first).

## Impact

- Code: `src/tools/intent-resolution.ts` only: `buildSubmitOverrideWarning` (comment), new `applyExplicitSubmit`, new
  `deterministicGroundingFor`, `reconcileLocationFromRegex` (now a wrapper over the unchanged `reconcileLocationValueFromRegex`),
  `checkAiEntityConfidence` (comment), `evaluateDispatchGate`, `keepsServiceGuidance` (comment) and `TARGET_ID_GUIDANCE`, and in
  `handleResolveIntentTool` the `applyExplicitSubmit` call, the `TARGET_ID_REQUIRED` guidance and the gate's call.
- The gate's call line is in #237's region (the dispatch gate branch); only its arguments change.
- Tests: `intent-resolution-ai-field-trust.test.ts`, `intent-resolution-ai-guidance-bound.test.ts`,
  `intent-resolution-submit-override-warning.test.ts` (extended); `intent-resolution-spec-activation-body.test.ts` and
  `intent-resolution-confidence-numbers-ingress.test.ts` (one pin each, changed by decision); `helpers/reasoning-summary-harness.ts`
  (comment).
- Docs: `docs/nlp-natural-language-guide.md`.
- No migration, no stored data, no configuration.
