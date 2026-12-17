## Why

Issue #240 collects three places where `resolveIntent` trusts a field or label the AI wrote over the value the
service can compute from the catalogue or from the deterministic path. This change covers **items 1 and 3**.
Item 2 (whether the service imposes the caller's explicit `submit` on an AI-only body) changes a body, is an owner
decision, and stays open; nothing here implements it.

Item 1 said the residual exposure on the both-resolved path was *not determined* and told the work to start with a
handler-level test. That test ran first (design Context, "Probe"), and the exposure is **real, narrow and low**:

- **`entityConfidence.locationStatus` (AI-written).** On a both-resolved `createIntent` the deterministic status
  always overwrites the AI's claim, so nothing is exposed. On a both-resolved result whose deterministic half carries
  no status (`authorSpecDraft`, which reaches the AI path and resolves with only an operation and a fixed body), the
  AI's `'grounded'` survives. The same AI JSON with and without `locationStatus: 'grounded'` goes from
  `warnings: [LOCATION_NOT_GROUNDED]`, `dispatch.ready: false` to `warnings: []`, `dispatch.ready: true` with a signed
  confirmation token. An AI-written value waives a gate the service computes.
- **`operation.operationClass` (AI-written).** The class cannot make a result dispatch-ready by itself:
  `evaluateDispatchGate` already compares the label with the catalogue and withholds a disagreement, and a matching
  operation replaces the AI's operation with the deterministic one. But the label still decides two things before
  that: whether the AI answer is exempt from the "must carry a service type and a specification" completeness check
  (`validateAIResolvedResult`), and whether the merge treats a read-versus-read or destructive-versus-destructive pair
  as agreeing. An AI that labels a `createIntent` `destructive` skips the completeness check, supplies only a matching
  `locationId` and its own request body, and gets `warnings: []`, `dispatch.ready: true` and a token over its own body
  (the honest equivalent is rejected as `INCOMPLETE_AI_RESPONSE` and the deterministic body is signed). An AI that
  labels a `deleteIntent` as `read` against a deterministic `listIntents` hides the `OPERATION_DIVERGENCE` it would
  otherwise have raised.

Item 3: the missing-target renegotiation (`TARGET_ID_REQUIRED`) decides from the result's `operationClass` and
`inScope` labels, so a label the catalogue does not confirm silently turns the renegotiation off.

## What Changes

- **Item 1, status.** In a both-resolved merge the deterministic path's grounding status is authoritative:
  `reconcileLocationFromRegex` copies it onto the merged result, and removes the AI's value when the deterministic
  path has none, whether or not the deterministic path named a location. (`src/tools/intent-resolution.ts`, the
  existing status sync, moved above the early return.)
- **Item 1, class.** Two decisions that read the AI's `operationClass` read the catalogue's class of the operation
  the result names instead: the completeness exemption (`validateAIResolvedResult`) and the read/destructive
  agreement shortcut (`mergeAIandRegexResultsInner`). An operation the catalogue does not contain is never exempt and
  never agrees. The label itself is not rewritten (`evaluateDispatchGate` keeps withholding a disagreeing label), and
  the label-keyed skip in `applyLocationGroundingWarning` is deliberately left alone (design D3).
- **Item 3.** The `TARGET_ID_REQUIRED` branch of `handleResolveIntentTool` decides from the catalogue entry of the
  operation (class `read` or `destructive`, `x-in-scope`, `x-requires-target`) and no longer from the result's
  `operationClass` and `inScope`.
- **Tests first, handler level.** A new `tests/unit/tools/intent-resolution-ai-field-trust.test.ts` drives
  `handleResolveIntentTool` with a stubbed AI answer (positive and negative cases, a differential pair per field).
  A matching end-to-end case on the scripted AI provider stub (issue #241) is deferred; see design D6.
- **No contract change.** The `RESOLVE_INTENT_TOOL_*_SCHEMA` schemas, the REST paths and the shape of every field
  are unchanged. `dispatch.ready` can only go from true to false (item 1) or stay as it is (item 3); the one new
  response is a `TARGET_ID_REQUIRED` renegotiation in place of a plain withheld result.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `ai-fuzzy-match-confidence-gate`: three ADDED requirements (the grounding status of a both-resolved result belongs
  to the deterministic path; the completeness exemption and the class agreement follow the catalogue's class; the
  missing-target renegotiation follows the catalogue's class and scope).

## Impact

- `src/tools/intent-resolution.ts`: `validateAIResolvedResult`, `reconcileLocationFromRegex`,
  `mergeAIandRegexResultsInner` and the M4 branch of `handleResolveIntentTool`. Each edit is a few lines inside an
  existing function; no function is added or moved.
- Tests: one new unit file; the existing merge, gate and tripwire files are run to find any assertion that pinned the
  old trust (design D7).
- Docs: a `changelog.d` fragment. No `docs/` page names these fields' trust.
- Merge-conflict surface: issue #239's AI `operationCandidates` strip works in the same file; this change does not
  touch `stripAiServiceFields`, `sanitizeResolutionErrors` or the output schema.
- Out of scope, still open: item 2 (owner decision); the `authorSpecDraft` request body on the both-resolved path
  (design Open Questions 1); an AI-written `locationStatus` still echoing to the caller on an AI-only or unresolved
  result (design D2).
