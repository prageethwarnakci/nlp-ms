Covers GitHub issue #240 items **1** (AI-written `locationStatus` and `operationClass`) and **3**
(`TARGET_ID_REQUIRED` keyed on the label). Item 2 (the caller's `submit` on an AI-only body) is an owner decision and is
**not** in this change.

## 1. Audits and probe (read-only, before any test is written)

- [x] 1.1 List every place the AI's `locationStatus` and `operationClass` are read. Done when `design.md` Context
  names each site with file:line (`HEAD 6a49a58c`). Status: done (six sites, one already catalogue-based).
- [x] 1.2 Run the handler-level probe the issue asked for, on `main`, before any edit. Done when `design.md` records
  the outcome per case. Status: done. Both-resolved `createIntent` is protected; `authorSpecDraft` with an AI
  `grounded` goes from gated to `dispatch.ready: true` with a token (exposed); a `destructive` label on a `createIntent`
  skips the completeness check and signs the AI's own body (exposed).
- [x] 1.3 Check the conflict surface with issue #239 and the AI-only tripwire. Done when `design.md` D2 and the risks
  record that this change does not touch `validateAIResolvedResult`'s sanitising calls, the output schema or the
  AI-only warning set. Status: done.

## 2. Tests first (red), unit tests only

- [x] 2.1 Record the baseline before any edit: each of `npm run test:unit -- intent-resolution-ai-only-dispatch-gate`,
  `-- intent-resolution-ai-only-hold-operation-match`, `-- intent-resolution-fail-closed-dispatch-gate`,
  `-- intent-resolution-corroboration`, `-- intent-resolution-merge`, `-- intent-resolution-divergence-gate`,
  `-- intent-resolution-location-gate-rescue`, `-- intent-resolution-read-delete-skip-ai`,
  `-- intent-resolution-spec-activation`, `-- operation-handler-wiring` run on its own. Done when the pass counts are in
  the PR description. Never `npm run test:unit` without a pattern. Status: baseline at `HEAD 6a49a58c`, each file on its own: ai-only-dispatch-gate 84, ai-only-hold-operation-match 55, fail-closed-dispatch-gate 118, corroboration 8, merge 151, divergence-gate 25, location-gate-rescue 34, read-delete-skip-ai 7, spec-activation 6, operation-handler-wiring 14. Counts go into the PR description.
- [x] 2.2 New `tests/unit/tools/intent-resolution-ai-field-trust.test.ts`, status (item 1), through
  `handleResolveIntentTool`: the three delta-spec scenarios of the first requirement (positive and negative), plus the
  differential pair for `authorSpecDraft`. Done when, on `main`, the `authorSpecDraft` pair fails and the other two
  scenarios pass (they pin the protected paths). Status: red confirmed against `main`'s source (`6a49a58c`): 7 lie tests fail and 12 pins and controls pass. (The first draft had an eighth lie test, for the `applyLocationGroundingWarning` skip that D3 leaves unchanged; it was dropped with that change.).
- [x] 2.3 Same file, class (item 1): the delta-spec scenarios of the second requirement, including the honest controls
  (honest read pair agrees; honest `destructive` still exempt) and the uncatalogued operation. Done when, on `main`,
  the three lie scenarios fail and the controls pass.
- [x] 2.4 Same file, target id (item 3): the delta-spec scenarios of the third requirement, including the honest
  control and the `listIntents` negative. Done when, on `main`, the two lie scenarios fail and the controls pass.

## 3. Implementation

- [x] 3.1 `reconcileLocationFromRegex`: move the status sync above the `!regexLocationId` return and remove the AI's
  value when the deterministic path has none (D2). Done when the 2.2 tests pass. Status: done.
- [x] 3.2 Class sites (D3): the completeness exemption in `validateAIResolvedResult` and `readOrDestructiveClassAgrees` in
  `mergeAIandRegexResultsInner`, both through `catalogueClassName`. The skip in `applyLocationGroundingWarning` is
  deliberately not changed (D3). Done when the 2.3 tests pass.
- [x] 3.3 M4 branch (D4): catalogue class, `inScope` and `requiresTarget`. Done when the 2.4 tests pass. If this turns
  out larger or riskier than one condition, stop, keep 3.1 and 3.2, and say so in the PR.
- [x] 3.4 Test-impact audit (D7): run the files of 2.1 again. Done when each pass count is the baseline's or the
  difference is explained, assertion by assertion, in the PR. Status: done. Every count equals the baseline. The first draft also keyed `applyLocationGroundingWarning` on the catalogue and moved six assertions (two files) from `AI_ONLY_UNCORROBORATED` to `LOCATION_NOT_GROUNDED`; that site was reverted (D3), so no existing assertion changed.

## 4. Verification and delivery

- [x] 4.1 `npm run typecheck` (and `typecheck:tests` if the repo gates on it) and `npm run lint` on the changed files.
  Done when no new error is reported against the baseline. Status: `tsc --noEmit` clean, `eslint` clean on both changed files, `typecheck:tests` 78 errors, none above the baseline.
- [x] 4.2 Changelog fragment `changelog.d/own-ai-claimed-fields-in-resolve-intent.bugfix.md`.
- [x] 4.3 Open the PR (`Refs #240`, listing items 1 and 3 and naming item 2 as still open) and the Cross-Agent Review
  request (`type: code`), per `docs/cross-agent-reviews.md`. Do not merge. Status (archive, #306): done; PR #254 (`Refs #240`) lists items 1 and 3, names item 2 as still open, and records the Cross-Agent Review request (`type: code`). Its body does not record the review result or CI. Merged as `52d87dce`.
