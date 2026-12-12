## 1. Tests first (RED)
- [x] 1.1 [coder] Write the failing unit tests before any production code, in the new file
  `tests/unit/tools/intent-resolution-fail-closed-dispatch-gate.test.ts` (design D5): the 48-case handler matrix
  (four operation shapes times four unresolved AI variants times three failing request texts), the AI-only
  resolved mislabelled shapes, the self-contradictory AI answer, the withheld-decision log, the dispatch-level
  refusal with `fetch` stubbed, the negative controls (regex-only delete with an id, regex-only get with an id,
  regex-only list, delete with an id when the AI path fails, both paths resolving a delete and a get, an honest
  resolved create) and the predicate-level cases for `evaluateDispatchGate`. Status: done. The new file has 118 cases.
- [x] 1.2 [coder] Verify RED: run only
  `npx vitest run --config=vitest.unit.config.ts tests/unit/tools/intent-resolution-fail-closed-dispatch-gate.test.ts`
  and confirm the new cases fail for the missing behaviour (`dispatch.ready` is true beside `resolved: false`; the
  log is absent; the function is missing), and that the negative controls pass. Status: done. RED observed before any source edit: 56 handler and dispatch-level cases failed on `dispatch.ready` being true beside `resolved: false` (the hole, reproduced; all 48 matrix cases, the 3 AI-only mislabelled shapes, the 2 self-contradictory answers, the 2 dispatch-level refusals and the guidance case), 2 log cases failed (no log line yet), 54 predicate cases failed because `evaluateDispatchGate` did not exist, and the 9 negative controls passed.
- [x] 1.3 [coder] Extend the dispatch tripwire `tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts`
  on return paths R3b and R5 only: an AI operation object on the AI side of each row and an assertion on readiness
  (merge level through `evaluateDispatchGate`, and through the handler for the same two shapes). No other edit. Status: done. The two rows now carry a complete AI `deleteIntent` operation and assert `evaluateDispatchGate(merged).dispatchable === false`; a new handler-level describe asserts `dispatch.ready` for the same two shapes. RED observed (4 failing: 2 missing function, 2 `ready` true); no other line of the file was edited.

## 2. Implementation (GREEN)
- [x] 2.1 [coder] In `src/tools/intent-resolution.ts` add the exported pure `evaluateDispatchGate` (design D4) and
  use it at the final dispatch gate of `handleResolveIntentTool`: the readiness decision, the read-versus-token
  branch on the catalogue class, and the one content-free log line (design D7). Change nothing in
  `DISPATCH_GATING_WARNING_REASONS`, the merge, `validateAIResolvedResult`, `dispatchIntent` or any prompt. Status: done. `evaluateDispatchGate` (`src/tools/intent-resolution.ts:3882-3900`) is used at the final gate (`:4092`).
- [x] 2.2 [coder] Update the comments the change makes false in `src/tools/intent-resolution.ts` (the "Deliberately
  does NOT check `gatedResult.resolved`" comment at the `TARGET_ID_REQUIRED` gate, the "create/conditional
  additionally require resolved" comment at the dispatch gate, and the `DISPATCH_GATING_WARNING_REASONS` pointer to
  `isDispatchable`). Status: done: the renegotiation-gate comment, the dispatch-gate comment (rewritten) and the two stale `isDispatchable` references in comments.
- [x] 2.3 [coder] Blast-radius sweep, by file and never as a batch: every unit file under `tests/unit/tools/` that
  touches the gate (`intent-resolution*`, `dispatch-intent*`, `operation-*`). The AI-only tripwire passes with only
  the 1.3 edit. Update an expectation only when it pinned `dispatch.ready: true` beside `resolved: false`,
  `refinementNeeded` or `ambiguous`, and list each. Status: done. Run by pattern over `tests/unit/tools/intent-resolution`, `dispatch-intent`, `operation-`, `service-type-registry` and the three `tests/unit/interfaces/mcp-*` files that exercise the tool schemas: 47 files, 1651 tests, 1645 passed, 6 skipped (the pre-existing submodule-KB guards of `intent-resolution-shorthand-phrasing`), 0 failed. No expectation had to change; the AI-only tripwire passed with only the 1.3 edit.
- [x] 2.3a [coder] Grep `tests/integration/` for assertions this change could flip (`dispatch.ready`, `warnings`,
  `submit`); report any conflict with file:line instead of editing it (design D6 records the result). Status: done. No assertion flips; see design D6 for the list (the read `ready: true` assertions are guarded by `resolved` and use both-path results; every other relevant assertion is `not ready`).
- [x] 2.4 [coder] Run `npm run build`, `npm run lint:src`, `npm run lint` and `npm run typecheck:tests`; the
  typecheck error count must equal the recorded baseline (80) and not grow. Status: done: `npm run build`, `npm run lint:src` and `npm run lint` pass; `typecheck:tests` reports 80 errors, equal to the baseline.
- [x] 2.5 [coder] Mutation checks, each reverted afterwards and each required to fail at least one unit test: drop
  the `resolved` term; drop the `ambiguous` term; drop the `refinementNeeded` term; drop the label-equals-class
  term; use the AI's label instead of the catalogue lookup for the gate; switch the read branch to the label (an
  equivalent mutant by design D2; record it as such). Status: done, each restored. Drop `resolved`: 10 failing; drop `ambiguous`: 5; drop `refinementNeeded`: 7; drop the label-equals-class term: 13; gate on the AI label instead of the catalogue lookup: 17; drop the not-catalogued term: 3; drop the gating-warning term: 19; restore the old read/destructive exemption from `resolved`: 5. The read branch on the AI label fails 0 tests, as designed: it is an equivalent mutant, because the gate accepts a result only when its label equals the catalogue class, so the two expressions are equal wherever the branch is reached.
- [x] 2.6 [coder] Add the changelog fragment `changelog.d/fail-closed-dispatch-gate-on-unresolved-result.bugfix.md`
  (towncrier type `bugfix`: a hardening of existing behaviour, no new field). Status: done: `changelog.d/fail-closed-dispatch-gate-on-unresolved-result.bugfix.md`.

## 3. Integration confirmation
- [x] 3.1 No integration test is added or edited in this change: the integration directory belongs to the tester
  role, and the local Kind cluster could not be started on this machine (another project's cluster holds host
  port 8443 and is not to be touched). The existing integration jobs in CI are the regression evidence; if one
  reads an assertion this change flips, report it instead of editing it. Status: done as written: nothing added or edited under `tests/integration/`.

## 4. Documentation
- [x] 4.1 [coder] Update `docs/nlp-natural-language-guide.md` where it describes when a result is dispatch-ready
  (the dispatch-ready rule for read and destructive operations, and the unresolved-result behaviour). Do not
  hand-write sample JSON: examples must be real captured output, and no cluster is available. Status: done; the paragraph "When a result is ready to dispatch" in "What happens after you ask". No sample JSON was written.
- [x] 4.2 [coder] Update `docs/analysis/intent-resolution-pipeline.md` ("Dispatching gating" gate list, gate 4's
  parenthetical and gate 6's `read`/`destructive` clause) and remap every `file:line` the edit shifts against the
  final code. Status: done: the gate list (#4, #5, #6), a new "What the fail-closed gate leaves open" section, and every shifted `file:line` remapped from the diff and checked against the final code.

## 5. Review and release
- [x] 5.1 Self-review the diff once for security (nothing from the query or the AI reaches a log or a message) and
  scope (no schema, prompt, `dispatchIntent` or `tests/integration/` change). Status: done.
- [x] 5.2 Open the PR into `main` ("Related to #222", not "Closes", no `[skip ci]`) and the matching Cross-Agent
  Review request (`type: code`, this change's `design.md` also in scope); wait for CI and the review to reach
  terminal states. Do not merge. Status: done. PR #231 (`agent/fail-closed-dispatch-gate` into `main`, "Related
  to #222", no `[skip ci]` in its title) was opened on 2026-11-30 with its Cross-Agent Review request (`type:
  code`, the change's `design.md` also in scope). The review reached a terminal state on its first response with
  no actionable findings. CI reached a terminal state: every repository job passed (`build`, the integration
  shards, `Security Analysis`, `Audit Integration Test Coverage`, `labeler`) as did SonarCloud; only the
  external `Kody Code Review` check failed, because its own API key is out of credits and it reviewed no code.
  The PR was merged on 2026-11-30 (squash commit `0fd035f4`).
- [ ] 5.3 Follow-up, not part of this PR: after merge, archive this change and sync its delta into
  `openspec/specs/ai-fuzzy-match-confidence-gate/spec.md` in a separate PR. Then the design's follow-ups (b)-(d)
  and Open Questions 1-4. Status: left unticked, because the item has two parts and only the first is done. The
  archive and the spec sync are done by the archive change that follows #231 (`openspec archive`, 2026-11-30, in
  its own docs-only PR): the delta's one modified and one added requirement are now in the main spec. The
  design's follow-ups (b)-(d) and Open Questions 1-4 are not done and stay open in `design.md`, which is where
  they are tracked.
