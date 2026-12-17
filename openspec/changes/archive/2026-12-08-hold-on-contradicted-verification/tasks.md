## 1. Design review

- [x] 1.1 Design-review this change (`type: design`, reviewer-terra: dispatch and contract), using CLAUDE.md's Design Review
  Checklist. Fix every finding in these artifacts and re-review until none is open. Verified when the review reports zero
  open findings.

## 2. Integration tests first (red), owned by tester

- [x] 2.1 Add a phase to `tests/integration/tools/ai-stub-resolve-intent.test.ts`. It uses the scripted AI and the recipes in the
  research report (`POSITIVE_INTENT`, `aiAnswerAgreeingWith(det)`) and covers:
  - specification contradicted (`specId: 'ispec-lb-001'`) and service type contradicted (`serviceType: 'load-balancing'`):
    `VERIFICATION_CONTRADICTED` naming the field, `dispatch.ready: false`, no token, the signed verdict's holds include it;
  - operation contradicted (`divergingOperation`): `OPERATION_DIVERGENCE` and no `VERIFICATION_CONTRADICTED_ADVISORY`;
  - the agreeing answer: every field `verified`, neither new reason;
  - `dispatchIntent` refusing the held result: `DISPATCH_NOT_READY` / `HOLDS` without override, and `OVERRIDE_NOT_ALLOWED` /
    `HOLD_NOT_OVERRIDABLE` with `override: true`, both naming `VERIFICATION_CONTRADICTED`.

  Verified by `npm run typecheck:tests` passing, plus a stated reason why each new assertion fails on the unmodified source.
  There is no local cluster; the PR's CI (`integration-test (ai-stub)`) runs the tests.
- [x] 2.2 Add `VERIFICATION_CONTRADICTED` to the gating-set copy in
  `tests/integration/tools/intent-resolution-gating-warning-messages.test.ts:93-104`. Verified by `npm run typecheck:tests`.

## 3. Unit tests first (red), owned by coder

- [x] 3.1 Rule tests, on the shared harnesses (`tests/unit/tools/helpers/reasoning-summary-harness.ts`), not copied. The pure rule
  covers each of the four fields `contradicted`, `verified` and `unverified`, both hold fields together, the advisory
  suppression (D7), and the fixed message text with no AI value (D4). Through the handler: a contradicted specification and a
  contradicted service type are held with no token; the verified control stays ready; the hold survives a throw in the display
  step (D5); a truthy non-boolean `resolved` is still held, while `verification` stays absent as today (D5); an AI-written copy
  of either reason is removed, and an AI-written advisory never replaces the service's own (D6). Pin the existing
  `buildVerification` tests unchanged, so the split into eligibility plus `compareReading` (D5) changes no displayed state.
  Verified by running the file alone on the unmodified source and recording the red count.
- [x] 3.2 Extend the reason tables:
  - `intent-resolution-divergence-gate.test.ts`: `SCENARIOS`, `EXPECTED_OFFERS` (offers false) and the `dispatchIntent` refusal
    rows;
  - `intent-resolution-merge.test.ts:2078-2090`: the member count and an emitting row (the hold is emitted through the handler,
    not the merge);
  - `intent-resolution-service-owned-warning-reasons.test.ts`: the owned list and the count;
  - `dispatch-intent-verdict-tokens.test.ts`: a refusing `dispatchHoldsOf` row.

  Verified by running each file alone and recording red.
- [x] 3.3 Flip the tests that pin "contradicted stays ready":
  - `intent-resolution-verification.test.ts` rows 254-269, the D7 table at 407-417 and the no-gating block at 467-493;
  - `intent-resolution-ai-field-trust.test.ts:1087-1092`.

  Verified by running each file alone.

## 4. Implement (green), owned by coder

- [x] 4.1 `src/tools/intent-resolution.ts`:
  - the rule, called once in `handleResolveIntentTool` after `applyReasoningFields` and before the M4 chain (D5);
  - `VERIFICATION_CONTRADICTED` in `DISPATCH_GATING_WARNING_REASONS`;
  - `gatingWarningOffersOverride` returns false for it, with the hold's own closing sentence (D2, D4);
  - literal warnings built through `pushWarning` (D5);
  - doc comments at IR:235-240, IR:279-310, IR:379-381, IR:1363-1394, IR:1542-1576 and IR:5190-5196 no longer say that
    `verification` never gates.

  Verified by the unit files of group 3 passing.
- [x] 4.2 `src/tools/intent-reasoning-summary.ts`:
  - both reasons in `SERVICE_OWNED_WARNING_REASONS` (D6);
  - `buildVerification` split into its strict eligibility check and the pure `compareReading(snapshot, result)`, which the rule
    reuses (D5);
  - the doc comments at SUM:16-20, SUM:417-434 and SUM:555-563 describe the new rule.

  Verified by the service-owned test and the existing `buildVerification` tests passing unchanged.
- [x] 4.3 Add a changelog fragment `changelog.d/hold-on-contradicted-verification.feature.md` that states the behaviour change.
  Verified by the file existing in the repository's fragment format.
- [x] 4.4 Run every touched unit file alone, plus `npm run lint`, `npm run build` and `npm run typecheck:tests`. Verified by all
  of them passing.

## 5. Confirm green (tester)

- [x] 5.1 Re-check the integration tests of group 2 against the implementation. Verified by `npm run typecheck:tests` passing
  and the assertions matching the implemented text and holds. The PR's CI runs them.

## 6. Docs

- [x] 6.1 Update `docs/nlp-natural-language-guide.md`:
  - the verification section (:247, :255, :267-283, :353, :432);
  - the service-owned list (:434);
  - the override-refusal list (:645);
  - the holding-warning list (:647).

  Also update `docs/analysis/intent-resolution-pipeline.md`:
  - the update log (:28-30);
  - the closing-sentence table (:495-511);
  - the verification section (:875-937);
  - the reason counts (:1205-1215).

  Verified by a grep for "never gates", "does not gate" and "informs, it does not gate" returning nothing that describes
  current behaviour.

## 7. Review and release

- [x] 7.1 Code review (reviewer-terra) and security audit (auditor) on the diff. Loop until both report zero new findings.
- [x] 7.2 Open the PR with `Fixes #347` and the decision at the top. Name the contract change, and add the Cross-Agent Review
  request (`type: code`, terra). Verified by CI green and the review at a terminal state. The PR is not merged. (PR #376 opened, all 20 checks passed, and it is merged as 670cdc0b, so the "not merged" hold is over.)
- [ ] 7.3 (NOT DONE: `mem_search` for "hold-on-contradicted-verification" found no memory at archive time; left open for the owner as #513, it is not part of the merged code.) Record the decision as an Engram architecture memory (`architecture/hold-on-contradicted-verification`). Mark the
  non-gating clause of the #236 memory (#992) as superseded.
