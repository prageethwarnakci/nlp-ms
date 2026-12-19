## 1. Design review

- [x] 1.1 Design-review this change (`type: design`, reviewer-terra: dispatch gating, the signed verdict and the resolve
  contract), using CLAUDE.md's Design Review Checklist. The review also rules on D3's contract note: does it supersede #236's
  decision or extend it? Fix every finding in these artifacts and re-review until none is open. Verified when the review
  reports zero open findings and states its ruling on D3.

## 2. Integration tests first (red), owned by tester

- [x] 2.1 Extend the hold phase of `tests/integration/tools/ai-stub-resolve-intent.test.ts` with body-only cases. Each starts
  from the agreeing answer `aiAnswerAgreeingWith(det)`, with every top-level field left as the deterministic one, and gets its
  own script id:
  - the body's `intentSpecification.id` set to `CONTRADICTING_SPEC_ID`;
  - the body's `expression.iri` set to a synthetic iri;
  - the body's `constraints.serviceType` set to `CONTRADICTING_SERVICE_TYPE`.

  Each case asserts what `expectHeldForContradiction` asserts for the top-level cases:
  - `verification.<field>` `contradicted`;
  - one `VERIFICATION_CONTRADICTED` naming the field, with the fixed closing sentence;
  - `dispatch.ready: false` and no token;
  - the signed verdict withholds dispatch and refuses override;
  - `dispatchIntent` refuses with `HOLDS` without override and with `HOLD_NOT_OVERRIDABLE` with `override: true`.

  Add the reverse case: top-level `specification.specId` contradicted over the deterministic (agreeing) body, held. Keep the
  agreeing answer ready. Do not calibrate on `NEGATIVE_INTENT`, which a concurrent test scripts.

  The batch cannot run in this worktree: the knowledge-base submodule is empty and there is no cluster. Verified by
  `npm run typecheck:tests` at or below the baseline, plus a stated reason why each new assertion fails on the unmodified
  source. The PR's CI job `integration-test (ai-stub)` (`npm run test:integration:batch:ai-stub`) runs it.

## 3. Unit tests first (red), owned by coder

- [x] 3.1 Update the shared harness `aiResolved()` (`tests/unit/tools/helpers/reasoning-summary-harness.ts:96-106`) to return a
  full request body that matches its knowledge base (D5). Verified by running the harness importers that pin exact bodies, and
  updating any that pinned the old two-key body.
- [x] 3.2 Add the unit tests in `tests/unit/tools/intent-resolution-verification.test.ts` and a new focused file
  `tests/unit/tools/intent-resolution-request-body-contradiction.test.ts`:
  - `snapshotDeterministic` sets `expressionIri` from a resolved result's body only (an unresolved result, an empty string and a
    non-string give none);
  - `compareReading` per field and copy:
    - body spec id differs → specification `contradicted`;
    - body iri differs → `contradicted`;
    - body service type differs → serviceType `contradicted`;
    - a missing, empty or non-string body copy → `contradicted`;
    - a malformed body (array, number, null at each level) → `contradicted`, no throw;
    - all copies agree → `verified`;
    - no deterministic value → `unverified`, whatever the copies;
    - no deterministic iri → the iri copy is not compared.
  - Through the handler:
    - **the issue's bypass** (top level agrees, body id differs): held with `VERIFICATION_CONTRADICTED`, no token, and in the
      signed verdict's `withheld` and `noOverride`;
    - **its reverse** (top level differs, body agrees): held;
    - body service type only: held;
    - the agreeing control: ready, every field `verified`;
    - `dispatchIntent` refuses the bypass result with and without `override: true`;
    - the display==hold invariant holds for the new rows;
    - malformed id copies (`intentSpecification` as an array or a number, a non-string id, iri or service type, `expression` as
      a primitive), with object `constraints`: held, no `INTERNAL_ERROR`;
    - (design Risks, CR-001) a body whose `constraints` is a truthy primitive, under a grounded deterministic location override,
      and a body whose `constraints.location` is a truthy primitive: the result is not dispatch-ready and carries no token.
      This pins today's fail-closed behaviour, whichever error or hold it ends in.

  Verified by running only these files with `npm run test:unit -- <pattern>` and seeing them fail on the unmodified source for
  the stated reason.

## 4. Implementation, owned by coder

- [x] 4.1 In `src/tools/intent-reasoning-summary.ts`:
  - add `expressionIri` to `DeterministicSnapshot` and set it in `snapshotDeterministic`;
  - make `compareReading` compare the body copies per D1, D2 and D5, with defensive reads;
  - update the doc comments: the `buildVerification` field table and `compareReading`.

  Verified by 3.1 and 3.2 passing, and the other unit files that mention `VERIFICATION_CONTRADICTED` or import the harness
  passing when run by name.
- [x] 4.2 Update the IR doc comments that describe what `verification` compares (IR:235-245, IR:4916-4927). Verified by
  reading the diff; no behaviour.
- [x] 4.3 Add the changelog fragment `changelog.d/compare-request-body-ids-in-verification.bugfix.md`. Verified by the file
  existing in the format `<desc>.<type>.md`.
- [x] 4.4 Verified by `npm run build`, and by `npm run typecheck:tests` at or below the baseline of 76.

## 5. Integration green, owned by tester

- [x] 5.1 Re-check the integration cases against the implementation. Verified by `npm run typecheck:tests`, a stated reason
  why each assertion now passes, and the PR's CI job `integration-test (ai-stub)` passing. (PR #392: `integration-test (ai-stub)` SUCCESS.)

## 6. Docs, owned by documenter

- [x] 6.1 `docs/nlp-natural-language-guide.md`: the verification table (:269-277, :300, :454) and "What a contradiction does"
  (:285-304) name the body copies. Verified by reading the diff against design D1.
- [x] 6.2 `docs/analysis/intent-resolution-pipeline.md`:
  - rewrite "Left open" (:1023-1026), which names this issue;
  - update the per-field verification (:888-905) and the reason list (:1335-1342);
  - add an update-log entry.

  Verified by reading the diff.

## 7. Review and release

- [x] 7.1 Code review (reviewer-terra) and security audit (auditor) of the diff; fix and re-verify until both report zero new
  findings. Verified by their final reports.
- [x] 7.2 Follow-up issues (deduplicated first):
  - D4's self-consistency hold on overridable paths with no deterministic value: #388 (widened after the audit's Low-2 to
    AI-only conditional writes);
  - the prompt example's `expressionIri` host: #389;
  - the merge's strict-mode throw on a body whose `context`, `constraints` or `constraints.location` is a primitive (CR-001,
    audit Low-3): #390;
  - any deferred finding: the audit's Low-1, `specKey` not compared (design D1): #391.

  Verified by the issue links in the PR.
- [x] 7.3 Open the PR ("Fixes #374") and the Cross-Agent Review request. The human design gate applies (design D3: the
  review ruled it supersedes #236's field mapping). So: take the PR to green CI and a terminal review, add a
  `## Human decision needed` section, and do not merge. Verified by the PR state. (PR #392 opened; the owner accepted the decision as recommended in a PR comment (D3, supersedes #236's field mapping); merged as 5e14b499 with all 20 checks passed.)
