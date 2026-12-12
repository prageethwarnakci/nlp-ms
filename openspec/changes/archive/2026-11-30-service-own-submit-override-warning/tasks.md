## 1. Tests first (RED)

- [x] 1.1 [coder] Write the failing unit tests before any production code. Extend
  `tests/unit/tools/intent-resolution-service-owned-warning-reasons.test.ts` (the set now has sixteen
  reasons and the AI-writable list loses `NL_DRAFT_OVERRIDDEN`; the drift guard loses its "shared with the
  AI" exemption; a forged `NL_DRAFT_OVERRIDDEN` is dropped by the helper, `validateAIResolvedResult` and
  through the real handler; the service's own survives and is not duplicated; the `code` decision of design
  D5: dropped whatever the code, an entry with `code: 'SUBMIT_OVERRIDE'` or reason `SUBMIT_OVERRIDE` and
  another reason passes through; `applyReasoningFields` keeps the service's own override entry). Add a new
  file `tests/unit/tools/intent-resolution-submit-override-warning.test.ts` for the truth table: explicit
  `submit` true / false / absent x draft keyword in the text yes / no x path outcome (both resolved; only
  the AI path resolved; AI failed; AI unresolved; no AI provider; neither resolved), once with a silent AI
  and once with the AI also writing a forged `NL_DRAFT_OVERRIDDEN`, each asserting exactly one service-written
  warning (code, reason, message, `httpStatus`) when design D2 holds and none otherwise, and that
  `dispatch.ready`, the token and `guidance` are the same as without the warning; the pure builder and the
  step (`nlRequestsDraft`, `buildSubmitOverrideWarning`, `applySubmitOverrideWarning`: positive, negative,
  idempotent, no change to unresolved results, to results with no boolean `requestBody.submit`, or to an
  existing entry); a read operation and a specification activation with `submit: true` and a draft word
  carry none; and the AI user message. Extend `tests/unit/tools/intent-resolution-prompt-contract.test.ts`:
  the rendered prompt no longer tells the AI to add a warning for the override and names neither reason,
  and still describes `draftDetectedInNLP`, the precedence rule in both directions and the inference when
  `submit` is absent (a detector-guard test shows the check flags the retired sentence). Status: done. New file `intent-resolution-submit-override-warning.test.ts` (127 cases: the three pure functions, the truth table of 3 explicit-submit values x 2 texts x 7 path outcomes, each also with a forged AI report, the audit input, the no-Intent-body operations and the AI user message); the service-owned file gained the override block (the set of sixteen, the code decision, handler-level forged and kept cases, the final-result strip) and lost its drift-guard exemption; the prompt-contract file gained a describe (4 of its cases fail on the retired sentence).
- [x] 1.2 [coder] Update the expectations that pinned `NL_DRAFT_OVERRIDDEN` as AI-writable:
  `tests/unit/tools/intent-resolution-interpreted-query.test.ts` (the `stripAiServiceFields` "other reasons
  stay" case) and `tests/unit/tools/intent-resolution-deterministic-partial.test.ts` (the "other reasons"
  negatives that name it). Keep every other assertion; note each change and why. Status: done. In `intent-resolution-interpreted-query.test.ts` the "other reasons stay" entry `NL_DRAFT_OVERRIDDEN` became `CUSTOM_AI_NOTE` (the default strip now drops it); in `intent-resolution-deterministic-partial.test.ts` the same substitution in the AI-written pass-through list (`SUBMIT_OVERRIDE` stays, as an unknown reason). In the service-owned file `AI_WRITTEN` is now `AI_SEMANTICALLY_REASONED`, `SUBMIT_OVERRIDE`, `CUSTOM_AI_NOTE`. No other assertion changed.
- [x] 1.3 [coder] Verify RED: run only the files from 1.1 and 1.2
  (`npx vitest run --config=vitest.unit.config.ts <files>`) and confirm the new and updated cases fail for
  the missing behaviour (the AI's entry still reaches the result; the AI-only result has no service
  warning; the prompt still names the reason), not for a typo or an import. Status: done. RED observed before any production edit: 92 failing of 670 across the five files. 70 in the new file (the pure functions fail on the missing exports; the behavioural ones are the AI-only rows with `submit: true` and a draft keyword, every row with a forged AI report, the audit and withheld-result cases and the user message), 18 in the service-owned file (the set, the new reason's helper and boundary cases, the handler-level forged cases, the drift guard) and 4 in the prompt-contract file (the retired sentence is still there). The interpreted-query and deterministic-partial files only had expectations changed and stayed green.

## 2. Implementation (GREEN)

- [x] 2.1 [coder] In `src/tools/intent-resolution.ts`: add `nlRequestsDraft` and `buildSubmitOverrideWarning`
  (design D1) and make the deterministic builder call them with no change to its output; add
  `applySubmitOverrideWarning` (design D1, D2, D6, D7) and call it in `handleResolveIntentTool` after the
  location gate and before `applyReasoningFields`; remove " and note the override" from the AI user message
  (design D3). Status: done. `nlRequestsDraft`, `buildSubmitOverrideWarning` and `applySubmitOverrideWarning` sit beside `reconcileDraftFromRegex`; the builder's output is byte-for-byte what it was; the step is called after the request-body strippers.
- [x] 2.2 [coder] In `src/tools/intent-reasoning-summary.ts`: add `NL_DRAFT_OVERRIDDEN` to
  `SERVICE_OWNED_WARNING_REASONS` (design D4); leave `POST_MERGE_WARNING_REASONS` as it is. Status: done.
- [x] 2.3 [coder] In `prompts/intent-resolution.md`: change only the last sentence of the "Submit
  precedence" paragraph (design D3). Keep the edit minimal. Status: done. One sentence: before "...still set `draftDetectedInNLP: true` and add a `SUBMIT_OVERRIDE` warning.", after "...still set `draftDetectedInNLP: true`; do not add a warning for the override, the service reports it." The AI user message lost " and note the override".
- [x] 2.4 [coder] Update the comments the change makes false: the warning-reason list above
  `RESOLUTION_ERROR_SCHEMA` and the trust-boundary comment in `validateAIResolvedResult` and the one above
  `reconcileDraftFromRegex` in `src/tools/intent-resolution.ts`; the header, the set's comment and the strip
  docs in `src/tools/intent-reasoning-summary.ts`. Verify with `git diff` that this task changes comments
  only. Status: done; the comment edits are the only change in those blocks (the set and the code edits are separate hunks).
- [x] 2.5 [coder] Blast-radius sweep, by file and never as a batch: every unit file that touches the override
  warning, the prompt contract, `stripAiServiceFields`, `validateAIResolvedResult`, the merge or the handler
  (`tests/unit/tools/intent-resolution` by pattern, plus `dispatch-intent-output-schema`,
  `dispatch-intent-override`, `domain-priority-kb-drift`, `operation-handler-wiring`). Update an expectation
  only when it pinned `NL_DRAFT_OVERRIDDEN` as AI-writable, list each, and report any integration file that
  reads the warning (do not edit integration files). Status: done. Run by pattern over `tests/unit/tools/intent-resolution`, `dispatch-intent`, `domain-priority-kb-drift`, `operation-handler-wiring`, `integration-ai-path-guard`, `operation-classifier`, `tests/unit/interfaces/mcp-structured-output`, `tests/unit/core/shared-prompt-loader` and `tests/unit/ci/ai-integration-shards`: 43 files passed, 1 skipped (pre-existing), 1660 tests passed, 6 skipped. The AI-only dispatch tripwire file passed with no edit. No expectation changed beyond 1.2, and no integration file reads `NL_DRAFT_OVERRIDDEN` or `SUBMIT_OVERRIDE`.
- [x] 2.6 [coder] Add the changelog fragment `changelog.d/service-own-submit-override-warning.bugfix.md`
  (towncrier type `bugfix`: it closes a gap in how an existing warning is produced; no new field). Status: done.
- [x] 2.7 [coder] Run `npm run build`, `npm run lint:src`, `npm run lint` and `npm run typecheck:tests`;
  verify build and lint pass and the typecheck error count equals the recorded baseline (80) and does not
  grow. Status: done: build, `lint:src` and `lint` pass; `typecheck:tests` reports 80 errors, equal to the baseline.
- [x] 2.8 [coder] Mutation checks, each restored afterwards and each required to fail at least one unit test:
  remove `NL_DRAFT_OVERRIDDEN` from the full set; stop computing the warning on the AI-only path (skip the
  step); apply the step where the result is unresolved or has no `requestBody.submit`; drop the "already
  present" check in the step; apply the full set at the final-result strips of `applyReasoningFields`;
  widen the draft pattern or the explicit-submit test (`submit !== false`); restore the prompt sentence;
  restore " and note the override" in the user message. Status: done. Every mutation failed at least one test and was restored: `NL_DRAFT_OVERRIDDEN` removed from the set (36 failing), the handler step skipped (5), the step on an unresolved result (1), on a body with no boolean `submit` (3), the already-present check dropped (19), `submit !== false` (17), the draft pattern without word boundaries (3), the prompt sentence restored (4), " and note the override" restored (1), the full set at both final-result strips (53), the AI boundary strip skipped (99), the explicit-submit test widened to "not undefined" (21), the message reworded (25), dropping by `code` instead of the reason (27), and the narrow post-merge set widened with `NL_DRAFT_OVERRIDDEN` (27).

## 3. Integration confirmation

- [x] 3.1 No integration test is added or edited in this change: the integration directory belongs to the
  tester role, and the local Kind cluster cannot be started on this machine (another project's cluster holds
  host port 8443; it is not to be touched). No existing integration test reads `NL_DRAFT_OVERRIDDEN` or
  `SUBMIT_OVERRIDE`. The existing integration jobs in CI are the regression evidence, and the only place the
  changed prompt meets a real model. Status: done as written: nothing added or edited under `tests/integration/`.

## 4. Documentation

- [x] 4.1 [coder] Update `docs/nlp-natural-language-guide.md` where it names the reasons the AI writes and
  the service-owned ones (the `DETERMINISTIC_PATH_PARTIAL` bullet and its neighbours) so the override
  warning is the service's, written on every path. Do not hand-write sample JSON: examples must be real
  captured output, and no cluster is available. Status: done. The guide's "Draft vs. submit" section gained a prose paragraph on the override (no sample JSON), and the `DETERMINISTIC_PATH_PARTIAL` bullet now lists `NL_DRAFT_OVERRIDDEN` among the service-owned reasons and leaves only `AI_SEMANTICALLY_REASONED` and unknown reasons as AI-written.
- [x] 4.2 [coder] Update `docs/analysis/intent-resolution-pipeline.md` ("What the trust boundary covers, and
  what it leaves open" and anything that quotes the prompt sentence or the `file:line` of the code this
  change moves): the sixteen reasons, the override warning's single writer and its conditions, what stays
  open. Re-check every `file:line` the edit shifts against the final code. Status: done. Every `intent-resolution.ts` and `intent-reasoning-summary.ts` citation in `docs/analysis/intent-resolution-pipeline.md` and `docs/knowledge-ingestion-architecture.md` was remapped from the diff (each remapped line was checked to hold the same text before and after); the one citation to a line this change rewrites (`:3653`) was replaced. The bare `(`:218`)`-style citations in that document were already stale before this change and are left as they were.

## 5. Review and release

- [x] 5.1 Self-review the diff once for security (nothing from the query or the AI reaches a log or a
  message) and scope (no gating, schema or `tests/integration/` change; the prompt edit is one sentence). Status: done. The one log line the change adds carries the request id only; the message is a static string; the drop log is unchanged (reason and count).
- [x] 5.2 Open the PR into `main` ("Related to #222", not "Closes", no `[skip ci]`) and the matching
  Cross-Agent Review request (`type: code`, this change's `design.md` and the prompt change in scope); wait
  for CI and the review to reach terminal states. Do not merge.
  Status: done. PR #229 (`agent/service-own-submit-override-warning` into `main`, "Related to #222", no
  `[skip ci]` in its title) was opened on 2026-11-30 with its Cross-Agent Review request (`type: code`, the
  change's `design.md` and the prompt change in scope). The review reached a terminal state on its first
  response with no actionable findings (recommendation APPROVE, readiness READY, overall risk LOW). After the
  review, `origin/main` (`792456b0`, PR #230, with PR #231 merged just before it) was merged into the branch
  (merge commit `e40abc7e`, no rebase); the only conflict was the docs file
  `docs/analysis/intent-resolution-pipeline.md`. CI reached a terminal state: every repository job passed
  (`build`, the integration shards, `Security Analysis`, `Audit Integration Test Coverage`, `labeler`) as did
  SonarCloud; only the external `Kody Code Review` check failed, because its own API key is out of credits and
  it reviewed no code. The PR was merged on 2026-11-30 (squash commit `8b4a8814`).
- [x] 5.3 Follow-up, not part of this PR: after merge, archive this change and sync its delta into
  `openspec/specs/resolution-reasoning-summary/spec.md` in a separate PR, as #225 and #228 did.
  Status: done by the archive change that follows #229 (`openspec archive`, 2026-11-30, in its own docs-only
  PR): the delta's one modified requirement replaces its original in place (still 10th) and its two added
  requirements are appended (11th and 12th).
