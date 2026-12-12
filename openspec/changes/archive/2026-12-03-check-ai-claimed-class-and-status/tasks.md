Covers GitHub issue #240. Items 1 and 3 are settled on evidence (no source change); item 2's wording is fixed; item 2's
body question stays open.

## 1. Probe and tests first (red or recorded), unit tests only

- [x] 1.1 Baseline, each file on its own, at `HEAD 6739867b`: `intent-resolution-ai-field-trust` 19,
  `intent-resolution-submit-override-warning` 127. Status: done.
- [x] 1.2 Items 1 and 3: extend `tests/unit/tools/intent-resolution-ai-field-trust.test.ts` through
  `handleResolveIntentTool` with the issue's cases, the broken shapes of #280 and a six-case both-resolved table.
  Done when the outcome per case is recorded in `design.md`. Status: done; 96 new tests, **all pass on unchanged
  source** (115 total), so nothing is still exposed. One first-draft assertion (identical warnings across labels in a
  divergence) was too strong and was corrected to the gate outcome (a non-`read` label adds `LOCATION_NOT_GROUNDED`, the
  stricter direction).
- [x] 1.3 Item 2: tests in `intent-resolution-submit-override-warning.test.ts` for the builder (new third argument),
  `applySubmitOverrideWarning`, and the handler on the AI-only, both-resolved and deterministic paths; the old test that
  pinned "forcing Acknowledged" on a body with `submit:false` is changed to the accurate text. Done when, before the fix,
  the three affected tests fail and the rest pass. Status: red confirmed, 3 failed and 132 passed (135).

## 2. Implementation

- [x] 2.1 `buildSubmitOverrideWarning(intent, submit, bodySubmit = true)` and `applySubmitOverrideWarning` pass the body's
  `submit` (D2). Done when 1.3 is green. Status: done, 135 of 135.
- [x] 2.2 One sentence in `docs/nlp-natural-language-guide.md` (D4), and the guide's "same wording" claim qualified
  (Cross-Agent Review CR-001), with the AI-only activation named as the one case its message does not describe the
  returned body (CR-002).
- [x] 2.3 Characterisation of the AI-only activation (design Open Question 6) in
  `intent-resolution-spec-activation-body.test.ts`: the not-applied wording, and the returned body still the constant.

## 3. Verification

- [x] 3.1 Mutation checks. Item 2: revert the fix, 3 tests fail; restore, 135 pass. Items 1 and 3 (pins): break each
  earlier fix and require failures in `intent-resolution-ai-field-trust.test.ts` (the status sync removed: 15; the
  completeness exemption by label: 26; the class agreement by the AI's label: 2; the M4 gate by label: 8; the merge
  keeping the AI operation on a match: 45, of 115). Each restored. Status: done.
- [x] 3.2 Test-impact audit: run each existing file that sees the changed functions on its own
  (`intent-resolution-service-owned-warning-reasons`, `-merge`, `-deterministic-partial`, `-output-schema`,
  `-ai-only-dispatch-gate`, `-prompt-contract`, `intent-resolution`, `operation-handler-wiring`). Done when each passes.
  Status: done, all pass: service-owned-warning-reasons 192, merge 151, deterministic-partial 111, output-schema 24,
  ai-only-dispatch-gate 84, prompt-contract 45, intent-resolution 32, operation-handler-wiring 14.
- [x] 3.3 `npm run build`, `npm run lint`, `npm run typecheck:tests` (baseline 78). Done when no new error. Status: build and lint exit 0;
  typecheck:tests 78, none above the baseline.
- [x] 3.4 `openspec validate check-ai-claimed-class-and-status --strict`.
- [x] 3.5 Changelog fragment `changelog.d/check-ai-claimed-class-and-status.bugfix.md`.

## 4. Delivery

- [x] 4.1 Open the PR (`Refs #240`: the owner's decision on imposing `submit` on an AI-only body stays open) and the
  Cross-Agent Review request (`type: code`), per `docs/cross-agent-reviews.md`. Do not merge. Record the CI result. Status (archive, #306): done; PR #289 (`Refs #240`) records the Codex review terminal (two Low findings, both resolved) and CI run 47174178772 passing 18/18 jobs after one `--failed` re-run of a setup flake in `intent-resolution-c`. Merged as `0861cc01`.
