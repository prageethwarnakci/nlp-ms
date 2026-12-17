Owners are the orchestration roles: tester owns `tests/integration/`, coder owns `tests/unit/`, production code and the changelog fragment,
documenter owns `docs/`. Run only the tests named here, never `npm run test:unit` or `npm run test:integration` without a pattern.
The worktree is `/home/prageeth/workspaces/nlp-ms-dispatch-fix-430-ai-create-service-type-domain` (branch
`agent/dispatch-fix-430-ai-create-service-type-domain`); every worker runs from it and never from the main checkout.
Design: `design.md` (D1 to D6). Specs: `specs/resolution-reasoning-summary/spec.md`, `specs/dispatch-confirmation-gate/spec.md`.

## 0. Worktree setup (whoever runs a test first: coder for unit, tester for integration)

- [ ] 0.1 The worktree is fresh: there is no `node_modules`, no agentic-tools build and the KB fixture submodule is not initialised.
  Run `npm ci` at the root, `(cd packages/agentic-tools && npm ci && npm run build && npm prune --omit=dev)` and
  `git submodule update --init examples/knowledgebase/im`. Verify with `npm run test:unit -- intent-resolution-spec-not-in-catalogue`
  starting and reporting its baseline (166 tests green at `main` `6ede24d9`). Setup is not a repository change: `git status` must
  stay clean of tracked changes.

## 1. Integration test first (tester): RED

- [ ] 1.1 In `tests/integration/tools/ai-stub-resolve-intent.test.ts`, change the case at about :1414-1434 (the AI-only create whose
  answer carries a surgical service type and the load balancer's row, which today expects no hold and `noOverride: []` at :1434):
  it now expects exactly one `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` beside the location hold, no `SPEC_NOT_IN_CATALOGUE`,
  `dispatch.ready: false`, the verdict's `noOverride` naming it, and `override: true` refused over REST with
  `HOLD_NOT_OVERRIDABLE` and no token (use the file's existing `expectHeldWithoutOverride` helper). Add a `NonOverridableHold`
  constant for the new reason (closing sentence and re-send instruction are the specification and service type ones,
  `helpers/gating-warning-text.ts`; message: "The service type this result returns does not belong to the domain of the
  specification it names."). Add a second held case, a service type no domain declares with the surgical slice's own row, and
  keep a control: the surgical service type with the surgical slice's own row stays held only by the overridable location hold and an
  override is accepted. Add the new reason to the lists of reasons the other phases assert absent (near :1128, :1272 and
  :1431) and update the file's header comment (:125-130).
- [ ] 1.2 Cluster safety, before any run: four other `nlp-ms-dispatch-*` worktrees exist and the Kind cluster `nlp-ms-test` is shared
  by all of them; a run without `--skip-cluster` deletes it, and so does a bare-pattern run on success. Check `kind get clusters`,
  the mtime of `kubeconfig-test.yaml` in the other worktrees and running vitest or helm processes. When another session uses the
  cluster, get a kubeconfig with `kind export kubeconfig --name nlp-ms-test --kubeconfig ./kubeconfig-test.yaml` and run with
  `--skip-cluster`; when no cluster exists, start a fresh run with `--batch ai-stub` or `--file tests/integration/tools/ai-stub-resolve-intent.test.ts`
  (not a bare pattern), so the cluster is kept. Confirm RED: the held cases fail because no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`
  warning is present and the control passes. Report the command used and the failure signature.

## 2. Unit tests first (coder): RED

- [ ] 2.1 In `tests/unit/tools/intent-resolution-spec-not-in-catalogue.test.ts` (the harness is
  `tests/unit/tools/helpers/reasoning-summary-harness.ts`: `installKb({ loadBalancerSpec: true })` / `TWO_ROWS`, `answerNaming(LB)`,
  `AI_SERVICE_TYPE` = `surgical-connectivity`, `resolveCase`, `signedHolds`, `expectOverrideNeedsConfirmation`): move the two
  accepted rows at :603 ("an AI-only create naming the load balancer's row, a domain the deterministic path did not select") and
  :618 ("a domain ambiguity whose answer names the load balancer's row") to the held lists, with the reason
  `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` (their runs under :726 and :835 follow). Add the cases of the spec, as the pure function and its
  eligibility first, then the warning, then the real handler, then `dispatchIntent`:
  - the issue's scenario (surgical service type with the load balancer's row, both copies) held with `noOverride`, and override
    rejected `HOLD_NOT_OVERRIDABLE` with no token; a service type no domain declares with the surgical slice's row held;
  - the controls: the row's own domain's service type accepted (`needs_confirmation` with a location hold, as before); the load
    balancer's row with the load balancer's service type accepted (a domain the deterministic path did not select); a domain
    ambiguity with one candidate's row and service type accepted, mixed domains held;
  - a service type declared by two domains and a row held by two domains: held only when no single domain holds both; a domain's
    `defaults.serviceType` counts when its `serviceTypes` block was not retrieved;
  - exact strings: case, leading or trailing whitespace and an alias of the canonical value are differences;
  - a missing, empty, non-string service type and a `constraints` that is not an object: a difference, no throw, at the pure
    function (through the handler only a truthy non-string one gets there; ingress drops a falsy one);
  - missing per-domain data with a matched row: held (D3 fail closed); no row matched: `SPEC_NOT_IN_CATALOGUE` only, never both;
    `emptyPasses` / no catalogue: `SPEC_NOT_IN_CATALOGUE` only;
  - eligibility: a read, a delete, an authoring result, an AI path that failed or did not run, an unresolved result, a
    deterministic path that resolved a specification (`VERIFICATION_CONTRADICTED` for a differing service type): no hold;
  - one result carrying both `REQUEST_BODY_INCONSISTENT` and the new reason; an AI-written copy of the reason is dropped;
    `gatingWarningOffersOverride` is `false`; `resendInstructionOf` returns the specification and service type instruction; the
    message has no value of the result; `verification` is unchanged.
  Verify RED with `npm run test:unit -- intent-resolution-spec-not-in-catalogue` and record the failure signature.
- [ ] 2.2 The three reason-set scanners, written to expect the new reason (RED until it exists): `tests/unit/tools/intent-resolution-service-owned-warning-reasons.test.ts`
  (the exact service-owned set near :40-60 and its "twenty" title near :108), `tests/unit/tools/intent-resolution-divergence-gate.test.ts`
  (`SCENARIOS` with `alsoGating` near :478-525, `EXPECTED_OFFERS` near :604-620, `EXPECTED_RESEND` near :623-629 and the comment
  near :587) and `tests/unit/tools/intent-resolution-merge.test.ts` (`HOLD_ROWS` near :2072-2093 and `toHaveLength(11)` to 12 near
  :2132). Verify with `npm run test:unit -- <file>` for each of the three files.

## 3. Implementation (coder)

- [ ] 3.1 In `src/tools/intent-resolution.ts`, export per-domain `{ serviceTypes, rows }` next to the flat rows right after
  `buildDomainContexts` (the catalogue out-parameter, :3602-3618, :4644-4651, :4786), one extra field and no more at :4786 (design
  risk "Merge conflicts"). A bucket's `serviceTypes` is `resolver.serviceTypeRegistry.getCanonicalTypes()` plus its non-empty
  `defaults.serviceType`. Verify with the handler tests of task 2.1 (the data reaches the check on a locationless create, on the
  ambiguity return and is absent on `KB_UNAVAILABLE`).
- [ ] 3.2 In `src/tools/intent-reasoning-summary.ts`, add the optional per-domain field to `ReasoningContext` (the flat
  `specCatalogue` stays), the pure check beside `specNotInCatalogue` and its dispatch wrapper beside `specNotInCatalogueForDispatch`
  (same eligibility, runs only when a row matched, fail closed on absent per-domain data), and add the reason to
  `SERVICE_OWNED_WARNING_REASONS` with a comment in the style of the #407 entry. Verify with the pure-function tests of task 2.1.
- [ ] 3.3 In `src/tools/intent-resolution.ts`, add the reason to `DISPATCH_GATING_WARNING_REASONS`, make `gatingWarningOffersOverride`
  return `false` for it, make `resendInstructionOf` return the specification and service type instruction, add the required
  `ReadingChecks` field, push the warning in `verificationContradictionWarnings` (after `SPEC_NOT_IN_CATALOGUE`, before the
  operation hold) with the fixed message of design D1, compute the check in `applyVerificationContradictions`, and update the doc
  comments that list the reasons (IR near :295-312, :1474-1530, :1700-1726, :5240-5325, :5714-5722; SUM near :32-35 and :840-846).
  Write the reason literal as `code: 'VALIDATION_WARNING', reason: 'SPEC_SERVICE_TYPE_DOMAIN_MISMATCH'`. Verify with
  `npm run test:unit -- intent-resolution-spec-not-in-catalogue` green, and that `git diff --stat` touches no
  `RESOLVE_INTENT_TOOL_*_SCHEMA`, nothing under `src/api/`, and neither `dispatch-intent.ts` nor `dispatch-verdict.ts`.
- [ ] 3.4 Add `changelog.d/hold-service-type-outside-spec-domain.bugfix.md` in the style of
  `changelog.d/hold-spec-identity-outside-catalogue.bugfix.md`: the behaviour change (some AI-only and domain-ambiguity creates now
  refuse `override: true`), the new reason, its message and that no schema changes. Verify the file exists and names issue #430.

## 4. Unit fixture fallout (coder)

- [ ] 4.1 Update the seven `ReadingChecks` literals the required field breaks (`intent-resolution-request-body-inconsistent.test.ts`
  near :308, `intent-resolution-verification.test.ts` near :481 and :483, `intent-resolution-merge.test.ts` near :2071 and :2086,
  `intent-resolution-spec-not-in-catalogue.test.ts` near :360 and `intent-resolution-service-owned-warning-reasons.test.ts` near
  :511). Verify with `npm run typecheck:tests`.
- [ ] 4.2 The prototype found no other red unit test (4 in the new file, which task 2.1 moves). Run one file at a time the files that
  touch the hold path and are most likely to move: `intent-resolution-fail-closed-dispatch-gate`, `dispatch-intent-verdict-tokens`,
  `intent-resolution-submit-override-warning`, `intent-resolution-request-body-inconsistent`, `intent-resolution-verification`,
  `intent-resolution-service-owned-warning-reasons`, `intent-resolution-divergence-gate`, `intent-resolution-merge`
  (`npm run test:unit -- <file>`, never the full suite). A test whose subject is not the catalogue gets the new reason in its
  expected list only if it is red; report any fixture that needed per-domain data by hand (design D3).
- [ ] 4.3 Run `npx tsc --noEmit` and `npm run lint:src`. Verify both report no new error.

## 5. Integration GREEN (tester)

- [ ] 5.1 Re-run the task 1.2 command (same cluster rules) and verify every phase of `ai-stub-resolve-intent` passes, including the
  flipped case and the control. Report the command and the result. The full integration suite runs once, as the PR's mirror CI.

## 6. Docs (documenter)

- [ ] 6.1 In `docs/nlp-natural-language-guide.md`, add `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` beside `SPEC_NOT_IN_CATALOGUE` where the
  guide lists the holds, the service-owned reasons and the override refusals (lines near 247, 286, 313-314, 333, 337, 413, 492,
  494, 690, 705 and 707), change :337 ("a correct entry of another domain is accepted") to say it holds only when the service type
  belongs to that entry's domain, and add a paragraph after the `SPEC_NOT_IN_CATALOGUE` one that states the rule, the fixed
  message, the refusals, that `verification` stays `unverified`, that a result can carry both this reason and
  `REQUEST_BODY_INCONSISTENT` but never `SPEC_NOT_IN_CATALOGUE`, and the known limitation (a `serviceTypes` chunk the knowledge
  base search did not return holds a correct pair unless the domain has a default service type). Say no response carrying it has
  been captured from a cluster, unless one is captured. Verify by grep that every list of the existing reason names also names the
  new one.
- [ ] 6.2 In `docs/analysis/intent-resolution-pipeline.md`, add the reason where it names `SPEC_NOT_IN_CATALOGUE` (lines near 52, 602, 617,
  1148, 1168, 1181, 1347, 1414, 1424, 1433, 1438, 1486, 1724, 1780, 1823 and 1837) and describe where the per-domain data comes
  from. Verify by grep as in 6.1.

## 7. Review, release and archive order

- [ ] 7.1 The auditor and reviewer-terra (hold and verdict code is on the terra list in AGENTS.md "Reviewer model") review the diff and
  loop with the coder and tester until both report no new finding. Record the reviewer model from the header `codex exec` prints,
  never from the reviewer's own statement; if Codex is unavailable, reviewer-opus takes it and the PR body says so.
- [ ] 7.2 The releaser runs Phase 1 only: opens the PR ("Fixes #430", this change named, a `## Human decision needed` section at the
  top per design D5), opens the Cross-Agent Review request (`type: code`), waits for the `mirror-ci` status (the full integration
  suite runs once, there) and the review to settle, and reports. It does NOT merge: the human design gate applies by this unit's
  instruction. Merge `main` into the branch if it moves; never rebase.
- [ ] 7.3 Archive order and reconciliation, for whoever archives: archive `name-replacedraft-in-reasoning-summary-spec` before this
  change if it is still open, then reconcile the wording of the two #407 scenarios this change narrows ("A correct entry of a
  domain the deterministic path did not select is accepted" and "A correct catalogue entry keeps today's holds") in
  `openspec/specs/resolution-reasoning-summary/spec.md` so that "accepted" and "an override is accepted as before" read "when the
  service type belongs to that entry's domain". Verify with `openspec validate hold-service-type-outside-spec-domain --strict`.
