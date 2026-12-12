Covers GitHub issue #256 (the body of an `authorSpecDraft` result): option 1 of the issue, taking the service's constant on
every path. `HEAD 84dcbde7`.

## 1. Probe and audit (read-only, before any production edit)

- [x] 1.1 List every writer and reader of the body of an `authorSpecDraft` result. Done when `design.md` Context names
  each site with file:line. Status: done (seven sites; the strip's premise holds for the deterministic site only).
- [x] 1.2 Run the handler-level probe the issue asked for on unmodified `main`, through `handleResolveIntentTool` with
  scripted AI answers (the unit harness `tests/unit/tools/helpers/reasoning-summary-harness.ts`, the same JSON the PR #248
  stub serves) and the real deterministic path. Done when `proposal.md` records the signed body per case. Status: done.
  Both paths resolved: an extra key, `lifecycleStatus: 'RETIRED'`, both, `{}` and no body were each shown and signed as
  written with `dispatch.ready: true`, no warning and a token that verifies over the shown body.
- [x] 1.3 Check what the repository says about ID-MS accepting such a body. Done when `design.md` and `proposal.md` say
  so. Status: done. Nothing: `catalogue/intent-operations.openapi.yaml:303-322` types the body as `object` and the
  `id_ms_specification.md` the builder cites is not in the repository, so "not examined" is recorded as it is.

## 2. Tests first (red), unit tests only

- [x] 2.1 New `tests/unit/tools/intent-resolution-spec-activation-body.test.ts`, handler-level on the shared harness: both
  paths resolved (honest control; a differential per lie: extra key, other status, both, `{}`, no body), AI path alone
  (honest control, the same lies against the whole result, and the `override: true` preview), an unresolved result that
  names the activation (no body stays none; an AI body becomes the constant), deterministic path alone (no AI provider,
  AI provider failing), scope pins (a `createIntent` body untouched, the log carries no AI text and says when a body was
  replaced, an honest body is not reported). Done when, on unmodified `main`, the lie tests fail and the controls and pins
  pass. Status: red confirmed against unmodified source (`84dcbde7`): 21 tests, 14 failed (5 both-resolved lies, 5
  AI-only lies, the `override: true` preview, the warning characterisation (its body assertion), the unresolved result with
  an AI body, the log line) and 7 passed (the honest both-resolved control, the honest AI-only control, the unresolved result
  without a body, the two deterministic-only pins, the `createIntent` pin, "an honest body is not reported"). The warning
  characterisation was added after the Cross-Agent Review found that the first placement dropped `NL_DRAFT_OVERRIDDEN`:
  its warning assertion passes on `main` and failed on that first version.

## 3. Fix

- [x] 3.1 `src/tools/intent-resolution.ts`: `applySpecActivationBody` next to `stripUnknownRequestFields`, and the
  skip keeps skipping it; one call after `applySubmitOverrideWarning` (D2, D3, D4). Done when the new unit file is green and
  no other line of `src/` changed. Status: done. 21 of 21 pass (14 of 21 failed before); `git diff` of `src/` is this one
  file (one new function, one call, the comment at the skip). Mutation check: with the call made a no-op the same 12 of the then 18
  tests failed as before the fix; replacing only an existing body fails the two "no body at all" tests; a key filter that keeps
  `lifecycleStatus` (option 2 without a value rule) fails 9 (the other status, `{}`, no body, the log line). Moving the call above
  `applySubmitOverrideWarning` (the first version) fails the warning characterisation test.

## 4. Docs and changelog

- [x] 4.1 `docs/analysis/intent-resolution-pipeline.md`: say that the activation body is the service's constant on every
  path. Done when the paragraph cites the lines it names. Status: done; a paragraph after "IntentSpecification
  authoring bypasses the AI tool-loop entirely" (it cites `:3690`, `:1747`, `:4339` and `spec-body-builder.ts:83-85`).
- [x] 4.2 Changelog fragment `changelog.d/own-spec-activation-body-in-resolve-intent.bugfix.md`. Status: done.

## 5. Verify and review

- [x] 5.1 Run only the feature's tests, each file alone: the new unit file, plus the existing files that read the
  authorSpecDraft body, the skip or the strip. Then `npm run build`, `npm run lint`, `npm run typecheck:tests` (compare with
  `typecheck-tests-baseline.json`) and `openspec validate own-spec-activation-body-in-resolve-intent --strict`. Status: done.
  Each file alone, all pass (the sibling change `own-ai-claimed-fields-in-resolve-intent` recorded baselines for three of
  them and the counts are equal: spec-activation 6, ai-only-dispatch-gate 84, fail-closed-dispatch-gate 118): new file 21/21,
  `intent-resolution-spec-activation` 6, `-ai-field-trust` 19, `-spec-field-stripping` 9, `-field-stripping` 16,
  `-fail-closed-dispatch-gate` 118, `-ai-only-dispatch-gate` 84, `-reasoning-status` 60, `-deterministic-partial` 111,
  `-submit-override-warning` 127, `-service-owned-warning-reasons` 192, `-interpreted-query` 195, `-output-schema` 24, `operation-dispatcher-signed-body` 43, `dispatch-intent-signed-body`
  134. `npm run build` and `npm run lint` clean; `typecheck:tests` 78 errors, none above the baseline, none in the new file;
  `openspec validate ... --strict` valid. The full unit and integration suites were not run, by the repository's rule.
  No integration (`ai-stub`) phase was added: the unit file drives the same AI JSON through the real handler and the real
  deterministic path. An end-to-end phase on the stub is a possible follow-up, not part of this change.

Delivery (the PR with `Closes #256`, the Cross-Agent Review request of `type: code`, no merge) is the process around this
change and is recorded in the PR, not here.
