## 1. Design review

- [x] 1.1 Design-review this change (`type: design`, reviewer-terra: dispatch gating, the signed verdict and the resolve contract),
  using CLAUDE.md's Design Review Checklist. The review also rules on the two derived choices: D1's eligibility beyond
  `verification` (read, destructive and spec-authoring operations), and D3's inclusion of the `specKey` and IRI pairs. Fix every
  finding in these artifacts and re-review until none is open. Verified when the review reports zero open findings.

## 2. Integration tests first (red), owned by tester

- [x] 2.1 Extend `tests/integration/tools/ai-stub-resolve-intent.test.ts` (run with `AI_STUB=true npm run test:integration --
  ai-stub-resolve-intent`, CI job `integration-test (ai-stub)`):
  - **#391.** In the eleventh phase, add `specKey` to `ScriptedRequestBody` and `deterministicBodyCopies`. Add one body-only case
    that changes `intentSpecification.specKey`, and one top-level-only case that changes `specification.specKey`. Each is held
    as `expectHeldForContradiction` asserts for the specification. The agreeing answers stay ready.
  - **#378.** Add an AI-only case whose scripted operation differs from a concrete deterministic operation. Calibrate the
    deterministic path first (`status: 400`) and assert `resolved: false` and the classified operation. It is held with an
    `OPERATION_DIVERGENCE` that refuses override, and has no `VERIFICATION_CONTRADICTED_ADVISORY`. The signed verdict refuses
    override, and `dispatchIntent` refuses `override: true` with `HOLD_NOT_OVERRIDABLE` naming `OPERATION_DIVERGENCE`.
  - **#388.** Add an AI-only case, for example the locationless create `create surgical slice` (`LOCATION_NOT_PROVIDED` on the
    deterministic side), whose scripted top level and body differ in the spec id. It is held with `REQUEST_BODY_INCONSISTENT`
    naming the specification, and `dispatchIntent` refuses it with `HOLDS` and with `HOLD_NOT_OVERRIDABLE`.
  - **Agreeing control.** An AI-only control whose copies agree keeps `LOCATION_NOT_GROUNDED` as its only gating hold, and
    `override: true` returns `needs_confirmation`.

  Each case gets its own script id and intent text. Verified by a scoped red run reporting the failure signature (or, when the
  cluster cannot run here, `npm run typecheck:tests` at or below the baseline and a stated reason why each new assertion fails on
  the unmodified source).

## 3. Unit tests first (red), owned by coder

- [x] 3.1 Give the shared harness (`tests/unit/tools/helpers/reasoning-summary-harness.ts`) the catalogue `specKey` in
  `aiRequestBody()` and `BODY_COPY_PATHS`, and make its top-level and body copies agree, `expressionIri` included. Verified by
  the harness importers' targeted run.
- [x] 3.2 #391: in `tests/unit/tools/intent-resolution-verification.test.ts`, cover the following:
  - `snapshotDeterministic` sets `specKey` from a resolved body only;
  - `compareReading` with the body `specKey` different, the top-level `specKey` different, and either one missing or a
    non-string (each `contradicted`);
  - a deterministic body with no `specKey` (not compared);
  - a handler case that is held, not overridable and in the signed verdict, and that `dispatchIntent` refuses with and without
    `override`.

  Verified red before the implementation.
- [x] 3.3 #378: cover the following, verified red:
  - in `intent-resolution-ai-only-hold-operation-match.test.ts`, `intent-resolution-fail-closed-dispatch-gate.test.ts`,
    `intent-resolution-ai-field-trust.test.ts` and `intent-resolution-verification.test.ts`, an AI-only contradicted operation
    (with `LOCATION_NOT_GROUNDED`, and with `AI_ONLY_UNCORROBORATED`) carries an unmarked `OPERATION_DIVERGENCE` and no advisory,
    with the holds and override permissions updated;
  - a domain-ambiguity result with a contradicted operation, including a `deleteIntent` with an id and no `reasoning`, is not
    overridable;
  - the merge's own `OPERATION_DIVERGENCE` is not duplicated;
  - an agreeing AI-only operation and a deterministic `unknown` add nothing;
  - the invariant test: `verification.operation === 'contradicted'` exactly when the rule fires, wherever `verification` exists;
  - a `dispatchIntent` `HOLD_NOT_OVERRIDABLE` row naming `OPERATION_DIVERGENCE`, with the operation re-send instruction, in
    `dispatch-intent-override.test.ts` or `dispatch-intent-verdict-tokens.test.ts`.
- [x] 3.4 #388: add a new `tests/unit/tools/intent-resolution-request-body-inconsistent.test.ts`. It covers the pure function per
  pair, with each pair disagreeing, missing or non-string, a malformed body, and a field with a deterministic value skipped. It
  also covers handler cases:
  - an AI-only create, an AI-only `submitExistingDraft` on a `draftId` target and a domain ambiguity, each held, not overridable,
    in the signed verdict and refused by `dispatchIntent` with and without `override`;
  - the same results with agreeing copies, which keep today's holds and overrides;
  - an AI-only corroborated read, which gains nothing.

  Update `intent-resolution-request-body-contradiction.test.ts:362-368`. Verified red.
- [x] 3.5 Ownership: in `intent-resolution-service-owned-warning-reasons.test.ts`, add `REQUEST_BODY_INCONSISTENT` to
  `GATING_REASONS`, make the reason count nineteen, give the forged-advisory premise a location-only form, and keep the drift
  guard passing. Mirror it in `intent-resolution-ai-only-dispatch-gate.test.ts`'s `GATING_REASONS`. Verified red.

## 4. Implementation, owned by coder

- [x] 4.1 SUM:
  - `DeterministicSnapshot.specKey` and `snapshotDeterministic` (D2);
  - the `specKey` pairs in `compareReading` (D2);
  - one shared operation field test, used by `compareReading` and a new pure operation-contradiction function with the eligibility
    of D1;
  - a new pure body-consistency function (D3);
  - `REQUEST_BODY_INCONSISTENT` in `SERVICE_OWNED_WARNING_REASONS` (D5).

  Doc comments are updated. Verified by tasks 3.2 to 3.5 turning green.
- [x] 4.2 IR:
  - `verificationContradictionWarnings` and `applyVerificationContradictions` add the unmarked `OPERATION_DIVERGENCE` and
    `REQUEST_BODY_INCONSISTENT` with fixed text (D1, D3, D4), and the operation leaves `ADVISORY_READING_FIELDS`;
  - `DISPATCH_GATING_WARNING_REASONS` gains the new reason;
  - `gatingWarningOffersOverride` returns false for it;
  - `resendInstructionOf` gives it the specification and service type instruction;
  - the log line names the reasons and fields, and no values;
  - the comments that list reasons are updated (the output-schema comment, IR:287-322).

  Verified by tasks 3.2 to 3.5 and the drift guard.
- [x] 4.3 `prompts/intent-resolution.md:305` names `specKey` in the verbatim rule (D6). Verified by
  `prompt-example-kb-identity-drift.test.ts` and any prompt-text pin.
- [x] 4.4 Add a changelog fragment, `changelog.d/close-contradicted-reading-gaps.bugfix.md`, that states the three behaviour changes
  and the new reason. Verified by the file being present.

## 5. Green

- [x] 5.1 Run only the unit files from group 3 (`npm run test:unit -- <pattern>`); all pass. Run `npm run typecheck` and lint on
  the changed files.
- [x] 5.2 The tester re-runs the scoped integration pattern from 2.1, and it is green (or the PR's `integration-test (ai-stub)` job
  is).

## 6. Docs

- [x] 6.1 Update `docs/nlp-natural-language-guide.md` and `docs/analysis/intent-resolution-pipeline.md`:
  - the copies compared include `specKey`;
  - a contradicted operation refuses override;
  - the advisory names only the location;
  - the new reason, with its override rule and re-send instruction;
  - the service-owned list;
  - the "Left open" section, where #378, #388 and #391 are now closed.

  Verified by review.

## 7. Review, audit and release

- [x] 7.1 Code review (reviewer-terra) and security audit (auditor) of the branch diff. Fix every blocking finding and re-verify
  until zero open findings.
- [x] 7.2 Open a PR that says "Fixes #378", "Fixes #388" and "Fixes #391", with a Cross-Agent Review request (`type: code`, terra).
  CI is green. From the live-AI jobs, confirm that `tests/integration/tools/dispatch-verdict-tokens.test.ts` and
  `intent-resolution-reasoning-summary.test.ts` pass with no `VERIFICATION_CONTRADICTED` naming the specification, and say so in
  the PR and on #389.
  (PR #410 merged as f97fd734 with all 20 checks passed; its body records the #389 check for both test files.)
- [x] 7.3 Open follow-up issues for every deferred finding, including `replaceDraft`'s body being treated as an Intent body
  (design Non-Goals). Check for duplicates first.
  (Follow-ups named in PR #410: #403 for `replaceDraft`, #407, #408 and #409.)
