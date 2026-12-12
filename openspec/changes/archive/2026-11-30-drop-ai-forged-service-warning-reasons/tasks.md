## 1. Tests first (RED)

- [x] 1.1 [coder] Write the failing unit tests before any production code. New file
  `tests/unit/tools/intent-resolution-service-owned-warning-reasons.test.ts` (it reads better than another
  400 lines in the existing files): for each of the fifteen reasons in design D1, a positive case (an AI
  warning with that reason, on its own and among other entries, is dropped, in place, the array keeps its
  identity, the key is deleted when nothing is left) and a negative case (a lookalike reason, a message
  that names the reason, an entry in `errors[]`, a non-array `warnings`, a non-object entry are all left
  alone); the kept reasons (`AI_SEMANTICALLY_REASONED`, `SUBMIT_OVERRIDE`, `NL_DRAFT_OVERRIDDEN`, an unknown
  reason) pass through by identity and order; the ordering through the real handler (an AI warning and a
  genuine service warning with the same reason leave exactly one, the service's, for
  `LOCATION_NOT_GROUNDED`, `OPERATION_DIVERGENCE` and `DETERMINISTIC_PATH_FAILED`; a forged
  `DETERMINISTIC_PATH_FAILED` no longer stops the service adding `DETERMINISTIC_PATH_PARTIAL`); the gating
  negatives (a forged gating reason on a genuinely gated result leaves it gated with no token, including
  the AI-only write whose backstop a forged entry used to suppress, and a result the service does not gate
  is no longer held back by a forged entry); `applyReasoningFields` over a result that carries every
  service reason keeps all but a forged `DETERMINISTIC_PATH_PARTIAL`; the two scopes (the narrow set is a
  subset of the full set); the drop log (one line per reason, exactly `{ requestId, reason, dropped }`, no
  message, query or AI text anywhere in the logs, the result or the audit input); and the drift guard of
  design D7. Status: done. The new file has 173 cases (helper, AI boundary, final result, real handler, drift guard); RED observed (see 1.3).
- [x] 1.2 [coder] Update the expectations that pin the old behaviour, in
  `tests/unit/tools/intent-resolution-interpreted-query.test.ts` (the `stripAiServiceFields` block: the
  return value is now a count per reason, and `DETERMINISTIC_PATH_FAILED` and `LOCATION_NOT_GROUNDED`
  entries are no longer "kept") and `tests/unit/tools/intent-resolution-deterministic-partial.test.ts` (the
  "other reasons" negatives that name `DETERMINISTIC_PATH_FAILED` and `LOCATION_NOT_GROUNDED`; add the
  forged-`DETERMINISTIC_PATH_FAILED` case). Keep every other assertion. Note each changed expectation and
  why. Status: done. Updated: the `stripAiServiceFields` block of `intent-resolution-interpreted-query.test.ts` (count per reason; the "other reasons stay" entries now use `SUBMIT_OVERRIDE` / `NL_DRAFT_OVERRIDDEN` / `AI_SEMANTICALLY_REASONED`), the "other reasons" negatives of `intent-resolution-deterministic-partial.test.ts` (same substitution), and two cases of `intent-resolution-ai-warning-sanitization.test.ts` that used `LOCATION_NOT_GROUNDED` as an arbitrary well-formed AI warning (now `CUSTOM_AI_NOTE`; that file pins the shape filter, not reason ownership). The forged-`DETERMINISTIC_PATH_FAILED` case lives in the new file.
- [x] 1.3 [coder] Verify RED: run only
  `npx vitest run --config=vitest.unit.config.ts tests/unit/tools/intent-resolution-service-owned-warning-reasons.test.ts tests/unit/tools/intent-resolution-interpreted-query.test.ts tests/unit/tools/intent-resolution-deterministic-partial.test.ts`
  and confirm the new and updated cases fail for the missing behaviour (the forged entries still reach the
  result), not for a typo or an import.
 Status: done. RED observed before any production edit: 176 failing of 479 across the three files, the behavioural ones being the real-handler cases (a forged entry still reached the result, a forged gating entry still withheld a clean result, a forged `DETERMINISTIC_PATH_FAILED` still suppressed `DETERMINISTIC_PATH_PARTIAL`) and the rest missing-export or return-type failures of the new helper API.
## 2. Implementation (GREEN)

- [x] 2.1 [coder] In `src/tools/intent-reasoning-summary.ts`: add the one exported set of service-owned
  warning reasons (design D1) and the narrow set of reasons appended after the merge (`DETERMINISTIC_PATH_PARTIAL`);
  make `stripAiServiceFields` take the set to apply (default: the full set) and return a count per reason;
  make `logDroppedServiceWarnings` log one `{ requestId, reason, dropped }` line per reason, silent when
  empty. Keep the in-place edit, the key deletion and the never-touch-a-non-object rules. Status: done.
- [x] 2.2 [coder] Wire the scopes (design D4): `validateAIResolvedResult` uses the full set; both strips in
  `applyReasoningFields` pass the narrow set. Change nothing in `DISPATCH_GATING_WARNING_REASONS`, the
  merge, the handler or `prompts/`. Status: done.
- [x] 2.3 [coder] Update the comments the change makes false: the header, the strip's doc comment and the
  reason constant's comment in `src/tools/intent-reasoning-summary.ts`; the warning-reason list above
  `RESOLUTION_ERROR_SCHEMA` and the trust-boundary comment in `validateAIResolvedResult` in
  `src/tools/intent-resolution.ts`. Verify with `git diff` that this task changes comments only. Status: done; the comment-only edits are in the two source files' headers, the reason-list block and the `validateAIResolvedResult` comment.
- [x] 2.4 [coder] Blast-radius sweep, by file and never as a batch:
  `intent-resolution-ai-warning-sanitization`, `intent-resolution-divergence-gate`,
  `intent-resolution-prompt-contract`, `intent-resolution-ai-only-dispatch-gate` (a dispatch tripwire: it
  must pass with no edit), `intent-resolution-reasoning-status`, `intent-resolution-interpreted-guidance`,
  `intent-resolution-merge`, `intent-resolution-corroboration`, `intent-resolution-concurrent`,
  `intent-resolution-fallback`, `intent-resolution-output-schema` and `dispatch-intent-override` under
  `tests/unit/tools/`. Update an expectation only when it pinned an AI-written service-owned reason passing
  through, list each, and report any integration file that reads warning reasons (do not edit integration
  files). Status: done. Run by pattern over `tests/unit/tools/intent-resolution` plus `dispatch-intent-output-schema`, `dispatch-intent-override`, `domain-priority-kb-drift` and `operation-handler-wiring`: 31 files passed, 1 skipped (pre-existing), 1196 tests passed. The AI-only dispatch tripwire file passed with no edit. No expectation had to change beyond the ones in 1.2.
- [x] 2.5 [coder] Add the changelog fragment `changelog.d/drop-ai-forged-service-warning-reasons.bugfix.md`
  (towncrier type `bugfix`: a trust-boundary hardening of an existing response, no new field). Status: done.
- [x] 2.6 [coder] Run `npm run build`, `npm run lint:src`, `npm run lint` and `npm run typecheck:tests`;
  verify build and lint pass and the typecheck error count equals the recorded baseline (80) and does not
  grow. Status: done: build, `lint:src` and `lint` pass; `typecheck:tests` reports 80 errors, equal to the baseline.
- [x] 2.7 [coder] Mutation checks, each restored afterwards and each required to fail at least one unit
  test: remove one reason from the full set (repeat for a gating one and a non-gating one); apply the full
  set at the `applyReasoningFields` strips; move the AI-boundary strip after the merge (or skip it); widen
  the match from an exact reason to a prefix or a case-insensitive one; make a kept reason service-owned;
  make the drop log carry the message.
 Status: done. Every mutation failed at least one test and was restored: a gating reason removed from the set (18 and 13 failing), a non-gating one removed (10 and 13), the full set at the final-result strip (53) and at its catch (1), the boundary strip skipped (74), the strip only after the merge (88), a case-insensitive or prefix match (17 each), a kept reason made service-owned (52 and 11), one log line for all reasons (2), the drop log carrying text (20), the narrow set widened with a gating reason (27), the `warnings` key kept empty (51), the array replaced instead of edited (54), and entries without a `message` skipped (16).
## 3. Integration confirmation

- [x] 3.1 No integration test is added or edited in this change: the integration directory belongs to the
  tester role, and a live AI cannot be made to forge a reason end to end, so the unit tests carry it.
  The local Kind cluster could not be started either (another project's cluster holds host port 8443; it is
  not to be touched). The existing integration jobs in CI are the regression evidence; if one reads an exact
  warnings list that this change alters, report it instead of editing it.
 Status: done as written: nothing added or edited under `tests/integration/`.
## 4. Documentation

- [x] 4.1 [coder] Update `docs/nlp-natural-language-guide.md` where it says the protection covers one reason
  only and that other reasons pass through as written (the `DETERMINISTIC_PATH_PARTIAL` bullet), so it names
  the service-owned reasons, says an AI-written warning under one of them is dropped, and keeps
  `AI_SEMANTICALLY_REASONED`, `SUBMIT_OVERRIDE` and `NL_DRAFT_OVERRIDDEN` as AI-written. Do not hand-write
  sample JSON: examples must be real captured output, and no cluster is available. Status: done; no sample JSON was written.
- [x] 4.2 [coder] Update `docs/analysis/intent-resolution-pipeline.md` ("Two-layer trust boundary" and "What
  the trust boundary covers, and what it leaves open"): the strip's two scopes, the shared set, the
  per-reason return and log, the closed gap, and what stays open (`errors[]`, the kept reasons). Re-check
  every `file:line` the edit shifts against the final code.
 Status: done; every `file:line` in the section was remapped from the diff and checked against the final code.
## 5. Review and release

- [x] 5.1 Self-review the diff once for security (nothing from the query or the AI reaches a log or a
  message) and scope (no gating, schema, prompt or `tests/integration/` change). Status: done.
- [x] 5.2 Open the PR into `main` ("Related to #222", not "Closes", no `[skip ci]`) and the matching
  Cross-Agent Review request (`type: code`, this change's `design.md` also in scope); wait for CI and the
  review to reach terminal states. Do not merge. Status: done. PR #227 (`agent/harden-service-warning-reasons`
  into `main`, "Related to #222", no `[skip ci]` in its title) was opened on 2026-11-29 with its Cross-Agent Review request
  (`type: code`, the change's `design.md` also in scope). The review reached a terminal state on its first
  response with no actionable findings. CI reached a terminal state: every repository job passed (`build`,
  the integration shards, `Security Analysis`, `Audit Integration Test Coverage`, `labeler`) as did
  SonarCloud; only the external `Kody Code Review` check failed, because its own API key is out of credits
  and it reviewed no code. The PR was merged by the owner on 2026-11-30 (squash commit `bb8d1ea3`).
- [x] 5.3 Follow-up, not part of this PR: after merge, archive this change and sync its delta into
  `openspec/specs/resolution-reasoning-summary/spec.md` in a separate PR, as #225 did. Status: done by this
  archive change (`openspec archive`, 2026-11-30, in the separate PR that follows #227), which synced the
  delta's one added and one modified requirement into the main spec.
