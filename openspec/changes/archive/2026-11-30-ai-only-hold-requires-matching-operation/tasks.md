## 1. Tests first (RED)
- [x] 1.1 [coder] Write the failing unit tests before any production code, in the new file
  `tests/unit/tools/intent-resolution-ai-only-hold-operation-match.test.ts` (design D6): handler level (two real read
  texts on which the deterministic path fails, times five AI answers; the unchanged warning message and the content-free
  log line; the negative controls), dispatch level (the reported shape is refused and sends no request), merge level (held
  rows, exempt rows) and the narrowing property. Status: done. The new file has 54 cases: handler level (two real read texts times five AI answers, the message and log case, six negative controls), dispatch level (the reported shape refused, no request sent, `override:true` still accepted), merge level (25 held rows, 8 exempt rows, the omitted-operation case, the final-gate independence case) and the narrowing property over 19,600 pairs.
- [x] 1.2 [coder] Extend the AI-only tripwire `tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts`: move its
  two mixed exemption rows (`read`/`destructive`, `destructive`/`read`) from the exempt matrix to the "not exempt, gated"
  matrix and update the comments that describe the exemption; touch nothing else. Update the one precondition of
  `tests/unit/tools/intent-resolution-fail-closed-dispatch-gate.test.ts` that asserted the old exemption (design D6). Status: done. The tripwire's two mixed rows moved to its gated matrix (with an added `evaluateDispatchGate(merged).dispatchable === false` assertion on that matrix), and its header comment updated; the fail-closed precondition now expects `[DETERMINISTIC_PATH_FAILED, AI_ONLY_UNCORROBORATED]`. No other line of either file was edited.
- [x] 1.3 [coder] Verify RED: run only the new file and the two edited files by path
  (`npx vitest run --config=vitest.unit.config.ts <files>`), and confirm the held rows, the handler-level held cases, the
  dispatch-level case and the two edited rows fail for the missing behaviour (no `AI_ONLY_UNCORROBORATED`; `dispatch.ready`
  true with a signed token for the delete), and that the negative controls and the property pass. Status: done. RED observed before any source edit (commit `test(intent-resolution): ... (RED)`): 36 cases failed, all for the missing hold (31 in the new file, 2 moved tripwire rows, 3 fail-closed preconditions); the reproduction showed `deleteIntent` with an id the text does not contain as `dispatch.ready: true` with a signed `DELETE` token on all three texts. The negative controls and the property passed. One fixture of the log case was corrected after the RED run (an empty location, so that LOCATION_NOT_GROUNDED stays off); its RED reason is then the AI's label in the log line (mutation M3b).

## 2. Implementation (GREEN)
- [x] 2.1 [coder] In `src/tools/intent-resolution.ts` replace the label comparison in `applyAiOnlyProvenanceWarning` with
  the rule of design D1 to D3 (one module-private helper; classes from `getOperationMeta`; names equal; each label
  confirmed by the catalogue; every AI target id equal to the deterministic one) and log the catalogue classes (D4). Change
  nothing in `DISPATCH_GATING_WARNING_REASONS`, the message, `dispatchWithheldSentence`, the AI-only merge branch, the final
  gate, `validateAIResolvedResult`, `dispatch-intent.ts` or any prompt. Status: done. `aiOnlyResultIsCorroborated`, `catalogueClassName` and `OPERATION_TARGET_ID_FIELDS` in `src/tools/intent-resolution.ts`; `applyAiOnlyProvenanceWarning` calls the first where it compared two labels.
- [x] 2.2 [coder] Update the comments the change makes false in `src/tools/intent-resolution.ts` (the doc comments of
  `applyAiOnlyProvenanceWarning`, of `DISPATCH_GATING_WARNING_REASONS` and of `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` that
  describe the exemption) and in the tripwire file header. Status: done: the doc comments of `applyAiOnlyProvenanceWarning` and of `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, and the tripwire header. The `DISPATCH_GATING_WARNING_REASONS` comment was already true and is unchanged.
- [x] 2.3 [coder] Blast-radius sweep, by file and never as a batch: every unit file under `tests/unit/tools/` that touches
  the hold (`intent-resolution*`, `dispatch-intent*`, `operation-*`). Update an expectation only when it pinned the old
  exemption, and list each. Status: done. By pattern over `tests/unit/tools/intent-resolution`, `dispatch-intent`, `operation-`, `service-type-registry`: 45 files, 1685 tests, 1679 passed, 6 skipped (the pre-existing submodule-KB guards of `intent-resolution-shorthand-phrasing`), 0 failed; plus `domain-priority-kb-drift`, `integration-ai-path-guard` and three `tests/unit/interfaces/mcp-*` schema files: 5 files, 37 passed. Only the two edits of 1.2 were needed.
- [x] 2.4 [coder] Run `npm run build`, `npm run lint:src`, `npm run lint` and `npm run typecheck:tests`; the typecheck error
  count must equal the recorded baseline (80) and not grow. Status: done: `npm run build`, `npm run lint:src` and `npm run lint` pass; `typecheck:tests` reports 80 errors, equal to the baseline.
- [x] 2.5 [coder] Mutation checks, each reverted afterwards and each required to fail at least one unit test: drop the
  name-equality term; drop the id-provenance term; use the AI's label instead of the catalogue class for the result; drop
  the label-confirmed term; drop the not-catalogued term. Report any mutant no test can kill, with the reason. Status: done, each restored (src identical to the committed file afterwards). Drop name-equality: 7 failing; drop id-provenance: 12; result class from the AI label instead of the catalogue: 1; the log carries the AI label: 1; drop the label-confirmed term: 4; drop the read/destructive class term: 20; require id equality even when the AI carries none: 2; compare only `intentId`: 5; ignore the `id` key: 2; treat only `undefined` (not `null`) as no id: 1; trust an absent deterministic operation: 3. Drop the not-catalogued term (a missing entry as `meta?.safetyClass`): 0 failing, an EQUIVALENT mutant, because a missing catalogue entry yields no class and the next term (class is read or destructive) already refuses it; the non-equivalent form, an uncatalogued operation falling back to its label, fails 3 tests (the two uncatalogued rows and the `unknown` row).
- [x] 2.6 [coder] Add the changelog fragment `changelog.d/ai-only-hold-requires-matching-operation.bugfix.md` (towncrier type
  `bugfix`: a hardening of existing behaviour, no new field). Status: done: `changelog.d/ai-only-hold-requires-matching-operation.bugfix.md`.

## 3. Integration confirmation
- [x] 3.1 No integration test is added or edited in this change: the integration directory belongs to the tester role, and
  the local Kind cluster could not be started on this machine (another project's cluster holds host port 8443 and is not to
  be touched). The existing integration jobs in CI are the regression evidence; if one reads an assertion this change flips,
  report it instead of editing it. Grep `tests/integration/` for `dispatch.ready`, `warnings`, `getIntent`, `listIntents`,
  `deleteIntent` (design D7 records the result). Status: done as written: nothing added or edited under `tests/integration/`; no assertion flips (design D7).

## 4. Documentation
- [x] 4.1 [coder] Update `docs/nlp-natural-language-guide.md` where it describes when a result is dispatch-ready and what
  `AI_ONLY_UNCORROBORATED` means. Do not hand-write sample JSON: examples must be real captured output, and no cluster is
  available. Status: done: a paragraph "A read or delete that only the AI resolved" after "When a result is ready to dispatch" in "What happens after you ask". No sample JSON was written.
- [x] 4.2 [coder] Update `docs/analysis/intent-resolution-pipeline.md` (the "What the fail-closed gate leaves open" bullet
  about a resolved AI-only read or destructive result, the hold's description and every `file:line` the edit shifts),
  remapped from the diff against the final code. Status: done: the "leaves open" bullet replaced by a pointer, a new section "What the AI-only hold exempts", and every `intent-resolution.ts` citation in the doc's gating, reasoning-summary and warning-trust sections remapped from the diff and checked against the final code by comparing the cited line's text before and after (the older citations at the top and bottom of the file were already stale before this change and are left as they were).

## 5. Review and release
- [x] 5.1 Self-review the diff once for security (nothing from the query or the AI reaches a log or a message) and scope (no
  schema, prompt, `dispatch-intent.ts` or `tests/integration/` change). Status: done.
- [x] 5.2 Open the PR into `main` ("Related to #222", not "Closes", no `[skip ci]`) and the matching Cross-Agent Review
  request (`type: code`, this change's `design.md` also in scope); wait for CI and the review to reach terminal states. Do
  not merge. Status: done. PR #232 (`agent/ai-only-hold-catalogue-class` into `main`, "Related to #222", no `[skip ci]` in
  its title) was opened on 2026-11-30 with its Cross-Agent Review request (`type: code`, the change's `design.md` also in
  scope). The review had one finding, CR-001 (Low: the design misstated which target keys the dispatcher reads); it was
  accepted, fixed in `14310614` (the id provenance now compares all four keys, `id`, `draftId`, `intentId` and `specId`) and
  set RESOLVED by its reporter, with no other findings. CI reached a terminal state: SonarCloud first failed the
  new-code duplication gate on a copied test setup block, `8311061a` fixed it, and then every repository job passed (`build`,
  the integration shards, `Security Analysis`, `Audit Integration Test Coverage`, `labeler`) as did SonarCloud; only the
  external `Kody Code Review` check failed, because its own API key is out of credits and it reviewed no code. The PR was
  merged on 2026-11-30 (squash commit `e590f3f9`).
- [ ] 5.3 Follow-up, not part of this PR: after merge, archive this change and sync its delta into
  `openspec/specs/ai-fuzzy-match-confidence-gate/spec.md` in a separate PR (`fail-closed-dispatch-gate-on-unresolved-result` was
  already archived and synced by #234, so the delta applies to the synced text). Then the design's Open Questions 1 to 4.
  Status: left unticked, because the item has two parts and only the first is done. The archive and the spec sync are done by
  the archive change that follows #232 (`openspec archive`, 2026-11-30, in its own docs-only PR): the delta's one modified
  requirement replaced the main spec's "A write resolved by the AI path alone stays dispatch-gated" in place (11 -> 18
  scenarios). The design's Open Questions 1 to 4 are not done and stay open in `design.md`, which is where they are tracked.
