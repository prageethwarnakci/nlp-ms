## 1. Tests first (RED)

- [x] 1.1 [coder] Write the failing unit tests before any production code, in the new file
  `tests/unit/tools/intent-resolution-location-gate-rescue.test.ts`, with the shared harness
  `tests/unit/tools/helpers/reasoning-summary-harness.ts` (stubbed AI loop, mock knowledge base,
  `installKb({ emptyPasses: 1 })` for the transient first failure, the real `handleResolveIntentTool`):
  the probe (an ungrounded rescued location with caller `submit:false`: the two warnings present, not
  dispatch-ready, no token) and its control (the same AI error with a self-reported location confidence
  of 1 and a healthy knowledge base: the same warnings, `dispatch.ready`, `submit`, `reasoning`,
  `constraints` and `entityConfidence`); the caller's `submit` for `true`, `false`, omitted without and
  with draft wording, each against an AI `requestBody.submit` of the opposite value, and a non-object AI
  `requestBody`; the ambiguous AI side; the grounded rescue (resolves, grounded, dispatch-ready with a token,
  `AI_PATH_FAILED` present, caller `submit:false` kept); the negatives (a re-run that fails too returns the
  re-run's failure with no `AI_PATH_FAILED`; the gate does not fire on a location confidence above 0, no
  entity confidence, a different error, no location in the query, or a resolved AI answer); no AI-written
  text anywhere in the rescued result (a marker in an AI reason and an AI message); and, at merge level,
  the `AI_PATH_FAILED` message for each of the seven known reasons, for an unbounded reason, markup and a line
  break, a known reason with another letter case, padding or a suffix, a non-string reason, no error entry,
  and the AI's message text.
  Status: done. The new file has 34 cases; RED observed before any production edit (below).
- [x] 1.2 [coder] Verify RED: run only
  `npx vitest run --config=vitest.unit.config.ts tests/unit/tools/intent-resolution-location-gate-rescue.test.ts`
  and confirm the new cases fail for the missing behaviour (the rescued result lacks the warnings and takes
  the AI's `submit`; the message carries the AI's reason), not for a typo or an import.  Status: done. RED observed before any production edit: 17 of 34 cases failed, all for the missing behaviour. The probe reproduced: the rescued result carried `[DETERMINISTIC_PATH_PARTIAL]` only and `submit:true` for caller `submit:false`, the control carried `[AI_PATH_FAILED, LOCATION_NOT_GROUNDED, DETERMINISTIC_PATH_PARTIAL]` and `submit:false`; the message cases showed the AI's reason in the text. The negative and trigger cases already passed (they pin unchanged behaviour).


## 2. Implementation (GREEN)

- [x] 2.1 [coder] In `src/tools/intent-resolution.ts`: add the fixed set of reasons the
  `AI_PATH_FAILED` message may name and a small helper beside `dispatchWithheldSentence`; use it for the
  message at the merge's "AI failed, deterministic resolved" branch (design D3). Leave the two provider-text
  messages in `doIntentResolution` alone.  Status: done.

- [x] 2.2 [coder] Change `applyLocationGate` to take the caller's `submit` (design D1), re-run the
  deterministic path with it, return a re-run that does not resolve as it does today (design D2), and return
  `mergeAIandRegexResults(result, rerun, logger, requestId, undefined, undefined, intent)` for one that does;
  update its call in `handleResolveIntentTool` and the comments that describe the gate (the doc comment, and
  the one in `handleResolveIntentTool` above the call). Change nothing in the gate's trigger,
  `DISPATCH_GATING_WARNING_REASONS`, the merge itself, the schema or `prompts/`.  Status: done.

- [x] 2.3 [coder] Blast-radius sweep, by file and never as a batch: every unit file under `tests/unit/tools/`
  whose name starts `intent-resolution`, plus `dispatch-intent-output-schema`, `dispatch-intent-override`,
  `integration-ai-path-guard`, `domain-priority-kb-drift` and `operation-handler-wiring`. The reasoning-status
  pin (`intent-resolution-reasoning-status.test.ts`, "a rescued location") and the AI-only dispatch tripwire
  (`intent-resolution-ai-only-dispatch-gate.test.ts`) must pass with no edit. Update an expectation only if it
  pinned the old rescue or the old message wording, and list each.  Status: done. Run by pattern over `tests/unit/tools/intent-resolution`, `dispatch-intent`, `operation-`, `integration-ai-path-guard` and `domain-priority-kb-drift`: 44 files passed, 1 skipped (pre-existing), 1526 tests passed. No expectation had to change; the reasoning-status pin and the AI-only dispatch tripwire passed with no edit.

- [x] 2.4 [coder] Add the changelog fragment `changelog.d/location-gate-rescue-keeps-merge-warnings.bugfix.md`
  (towncrier type `bugfix`: a gating gap and a trust-boundary hardening of an existing response, no new
  field).  Status: done.

- [x] 2.5 [coder] Run `npm run build`, `npm run lint:src`, `npm run lint` and `npm run typecheck:tests`;
  verify build and lint pass and the type-check error count equals the recorded baseline (80) and does not
  grow.  Status: done: build, `lint:src` and `lint` pass; `typecheck:tests` reports 80 errors, equal to the baseline.

- [x] 2.6 [coder] Mutation checks, each restored afterwards and each required to fail at least one unit
  test: drop the merge re-entry (return the re-run as before); read `submit` from the AI's `requestBody`
  again; interpolate the AI's reason into the message again; widen the set to every string; merge a re-run
  that does not resolve too; drop the caller's `submit` from the re-run call; change the gate's trigger (the
  location confidence, the error reason).
  Status: done. Every mutation failed at least one test and was restored: merge re-entry dropped (5 failing), `submit` read from the AI again (7), the AI's reason back in the message (7), the set widened to every string (4), a re-run that does not resolve merged too (1), the caller's `submit` not passed (4), the `CONFIDENCE_TOO_LOW` condition dropped (1), the location-confidence condition dropped (2), the location-phrase condition dropped (1; it survived until the no-location case also asserted the AI's own error comes back), one known reason removed from the set (3 and 2), a case-insensitive match (1), and the AI side passed to the merge as null (5).

## 3. Integration confirmation

- [x] 3.1 No integration test is added or edited in this change: the integration directory belongs to the
  tester role, and the transient knowledge-base failure the rescue needs between two runs cannot be forced
  end to end. The local Kind cluster could not be started either (another project's cluster holds host port
  8443; it is not to be touched). The existing integration jobs in CI are the regression evidence. Grep
  `tests/integration/` for assertions this change could flip (`dispatch.ready`, `warnings`, `submit`, the
  location gate) and report any that would conflict instead of editing it.
  Status: done as written: nothing added or edited under `tests/integration/`. The grep found nothing that conflicts. `intent-resolution-6.test.ts:94-145` (an ungrounded location is gated and needs `override:true`) asserts the outcome the rescue now shares; `intent-resolution-1.test.ts:142-153` and `intent-resolution-2.test.ts:209-226` are conditional and read only the 0.85 location confidence and the location id, which the rescue keeps. The tests that call `expectAiPathRan` (`tests/integration/tools/helpers/ai-path-guard.ts`) would now report a rescued result as an AI-path failure, which is correct (the AI path did fail), and no pinned flow expects a rescued, ungrounded, dispatch-ready result.

## 4. Documentation

- [x] 4.1 [coder] Update `docs/nlp-natural-language-guide.md` where it describes the AI path failing and
  ungrounded locations (a result rescued after the AI declined carries `AI_PATH_FAILED`, and, for a location
  that is not a known alias, `LOCATION_NOT_GROUNDED`, so it needs `override:true`). Do not hand-write sample
  JSON: examples must be real captured output, and no cluster is available.
  Status: done; the guide gets one bullet next to the `LOCATION_NOT_GROUNDED` ones and no sample JSON, since the capture needs a first lookup that fails and a second that succeeds.
- [x] 4.2 [coder] Update `docs/analysis/intent-resolution-pipeline.md`: the location grounding section (the
  rescue and what it now applies), the reasoning-summary passage that cites the gate, and the "Confidence
  semantics" passage. Remap every `file:line` the edit shifts against the final code.
  Status: done; a new section sits after "Location grounding gate", the reasoning-summary section's `file:line` citations were remapped from the diff (every one at or above the first inserted line moved) and spot-checked against the final code, and the two gate citations were rewritten.

## 5. Review and release

- [x] 5.1 Self-review the diff once for security (nothing from the query or the AI reaches a log or a
  service-written message that did not before) and scope (no gating, schema, prompt or `tests/integration/`
  change).
  Status: done. The diff adds one constant, one helper and the gate's merge; no new log line, no new interpolation of AI text. One pre-existing interpolation is newly reachable from the rescue (the `DOMAIN_AMBIGUITY_DIVERGENCE` message's candidate service types in the ambiguous-AI case); it is recorded in the design's Risks and Open Questions.
- [x] 5.2 Merge `origin/main` into the branch if it moved (a merge, never a rebase) and re-run the scoped
  tests. Open the PR into `main` ("Related to #222", not "Closes", no `[skip ci]`) and the matching
  Cross-Agent Review request (`type: code`, this change's `design.md` also in scope); wait for CI and the
  review to reach terminal states. Do not merge.
  Status: done. PR #230 (`agent/location-gate-rescue-parity` into `main`, "Related to #222", no `[skip ci]` in
  its title) was opened on 2026-11-30 with its Cross-Agent Review request (`type: code`, the change's
  `design.md` also in scope). The review reached a terminal state on its first response with no actionable
  findings. After the review, `origin/main` (PR #231, `0fd035f4`) was merged into the branch as a merge commit
  (`dd46bb75`, no rebase); the only conflict was the docs file `docs/analysis/intent-resolution-pipeline.md`,
  and the requester recorded that the merged source passed the scoped unit tests of both PRs, `npm run build`
  and `npm run lint:src` before the push. CI reached a terminal state: every repository job passed (`build`, the
  integration shards, `Security Analysis`, `Audit Integration Test Coverage`, `labeler`) as did SonarCloud;
  only the external `Kody Code Review` check failed, because its own API key is out of credits and it reviewed
  no code. The PR was merged on 2026-11-30 (squash commit `792456b0`).
- [x] 5.3 Follow-up, not part of this PR: after merge, archive this change and sync its delta into
  `openspec/specs/ai-fuzzy-match-confidence-gate/spec.md` and
  `openspec/specs/intent-divergence-corroboration/spec.md` in a separate PR.
  Status: done by the archive change that follows #230 (`openspec archive`, 2026-11-30, in its own docs-only
  PR): the one added requirement is appended to the first spec and the one modified requirement replaces its
  original in place in the second.
