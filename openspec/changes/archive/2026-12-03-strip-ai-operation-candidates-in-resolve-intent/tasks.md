## 1. Observe (read-only, before any production edit)

- [x] 1.1 Find every writer and reader of `operationCandidates` and every path that carries the AI's object into the
  response. Done when `design.md` Context names them with file:line. Status: done (`HEAD 6a49a58c`): one writer
  (`intent-resolution.ts:4329`), no reader in `src/`, the seven exits that return or spread the AI's object (`:1917`,
  `:1990`, `:2120`, `:2145`, `:2224`, `:2270`, `:2296`), and both strip layers with their order against M4.
- [x] 1.2 Write a handler-level test with the PR #248 stub that scripts an AI answer carrying its own
  `operationCandidates`, and observe the response. Done when `design.md` records the observation per merge path. Status:
  done. The AI's value survives on every carrying branch tested, including the hard block `intent-resolution-6` reaches.
- [x] 1.3 Decide what the finding says about the `intent-resolution-6` failure without claiming more than was verified.
  Status: done. A mechanism that fits, not an explanation; `design.md` "What this does and does not say".

## 2. Tests first (red), unit tests

- [x] 2.1 `tests/unit/tools/intent-resolution-operation-candidates-strip.test.ts`: handler-level through the real stub,
  real provider and real SDK. Negative: the AI's list is absent on the agreeing, hard-block and divergence paths; four
  malformed shapes are absent and the response satisfies the output schema; the strip removes the key in place under both
  reason sets. Positive/control: the service's own list is exactly the operation's candidates, with and without an
  AI-written list; `null` is absent; a result without the key is untouched; a non-object value does not throw. Every
  handler-level case also proves the AI path ran. Status: done. Before the fix: 18 tests, 9 failed (agreeing,
  hard block, divergence, four malformed shapes, two strip-level) and 9 passed (the two service-list cases, `null`, the
  untouched result, five non-object values).

## 3. Fix

- [x] 3.1 `src/tools/intent-reasoning-summary.ts`: `delete target.operationCandidates` in `stripAiServiceFields`, and the
  JSDoc says the key is service-owned and must be written after `applyReasoningFields`. Done when the new unit file is
  green and nothing else in `src/` changed. Status: done. 18 of 18 pass (9 of 18 failed before); `git diff` of `src/` is
  this one file.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 One added phase in the positive case of `tests/integration/tools/ai-stub-resolve-intent.test.ts`: the agreeing
  scripted answer plus an AI-written `operationCandidates` (canary), same intent, own script id, run after the first phase's
  script is cleared. Asserts the AI path ran, the response has none and the canary is nowhere in it. Header comment
  updated. Status: it cannot run in this environment (no cluster, no `OPENAI_API_KEY`, no knowledge-base submodule, so it
  does not even collect without a kubeconfig). Its first real run was CI job `integration-test (ai-stub)` on PR #253 at
  `090f20dc`: passed, and the job log shows the extended test ("... an AI-written operationCandidates is not carried into the
  response") executing and passing. That run saw only the fixed code (the branch was pushed with the fix), so it does not by
  itself show the phase detects the bug; the unit file's red run does. The phase was never observed failing.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: the strip removes five keys; the open-channels sentence no longer
  lists `operationCandidates`. Done when the lines it cites are re-read. Status: done; a new paragraph "A fifth key" under
  the two-layer trust boundary, the strip's own citation updated to `:208-217`. The doc's other line citations into
  `intent-reasoning-summary.ts` were already stale before this change and are not chased.
- [x] 5.2 Changelog fragment `changelog.d/strip-ai-operation-candidates-in-resolve-intent.bugfix.md`. Status: done.

## 6. Verify and review

- [x] 6.1 Run only the feature's tests, each file alone: the new unit file, plus the existing files that read
  `operationCandidates` or the strip (`intent-resolution-interpreted-query`, `intent-resolution-ambiguity-guidance-precedence`,
  `intent-resolution-output-schema`, `intent-resolution-service-owned-warning-reasons`, `intent-resolution-ai-text-bounds`,
  `stub-ai-provider-sdk-compat`, `ai-stub-runner-wiring`). Then `npm run build`, `npm run lint`, `npm run typecheck:tests`
  (baseline 78 errors, none in these files) and `openspec validate strip-ai-operation-candidates-in-resolve-intent --strict`.
  Mutation check: remove the delete and the new negatives fail again; strip after M4 (a throwaway edit) and the service-list
  pin fails.
  Status: done. Each file alone, all pass: new file 18/18 (9 failed before the fix), `intent-resolution-interpreted-query`
  195, `intent-resolution-ambiguity-guidance-precedence` 3, `intent-resolution-output-schema` 24,
  `intent-resolution-service-owned-warning-reasons` 192, `intent-resolution-ai-text-bounds` 132,
  `intent-resolution-ai-warning-sanitization` 22, `intent-resolution-merge` 151, `stub-ai-provider-sdk-compat` 16,
  `ai-stub-runner-wiring` 63. `npm run build`, `npm run lint` on the changed files clean; `npm run typecheck:tests` 78 errors,
  the baseline, none in these files; `openspec validate ... --strict` valid. Mutation checks: the red run is the delete removed
  (9 fail); a throwaway `stripAiServiceFields(gatedResult, new Set())` right after the M4 assignment fails exactly the two
  service-list tests (restored, `src/tools/intent-resolution.ts` is untouched).
- [x] 6.2 Open the PR with `Refs #239` (not `Closes`: channel 2 stays open) and request the Cross-Agent Review per
  `docs/cross-agent-reviews.md`. Do not merge. Status (archive, #306): done; PR #253 (`Refs #239`, channel 2 named open) records the Codex review with no actionable findings and every CI check passing on `090f20dc` and on the head `85afec59` (one `Install Devbox` setup failure, re-run). Merged as `1480a44f`.
