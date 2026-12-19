## 1. Observe (read-only, before any production edit)

- [x] 1.1 Read issue #277 and the #270/#272 design (`service-guidance-wins-over-ai-guidance`); map the hard-block branch, what
  `guidance` holds on each side there, and which deterministic sentences reach it. Done when `design.md` Context holds the map
  with file:line at `6739867b`. Status: done.
- [x] 1.2 Reproduce on `6739867b` with a handler-level probe (shared harness, second domain, a scripted ambiguous AI answer with
  and without a guidance, plus the controls). Done when `design.md` "Before and after, observed" records it. Status: done: no
  `guidance` key with no AI sentence; the AI's sentence with one; the controls as the table says.

## 2. Tests first (red)

- [x] 2.1 `tests/unit/tools/intent-resolution-ai-guidance-bound.test.ts`: one row "place 5 (issue #277)" in #270's
  `SERVICE_WINS` table (its control-vs-`HOSTILE` test covers the AI with no guidance and with one), one shared answer builder
  `aiAmbiguousAnswer`, and a new top-level block for issue #277 reusing the file's helpers and the shared harness (nothing
  copied, the harness unchanged): the AI's result is kept and only the sentence is added; the log line; merge-level S4 with and
  without an AI sentence; the controls that must not change (the deterministic result kept, errors-only deterministic failure
  keeping the AI's sentence, no sentence on either side, a sentence already set is not overwritten, nothing else differs).
  Status: done, 10 new tests (76 in the file).
- [x] 2.2 Run the file alone on the unmodified code. Done when the new tests that must change are red for the reason in the
  design and the controls and every pre-existing test are green. Status: done. 6 failed, 70 passed: each failure is `guidance`
  absent where S3 or S4 is expected, the AI's text where S4 is expected, or the `AI guidance not returned` line missing. The four
  controls and #267's and #270's 66 tests passed.

## 3. Fix

- [x] 3.1 `src/tools/intent-resolution.ts`: the one guarded copy of the deterministic `guidance` in the hard-block ambiguity
  branch, after the `operation` copy (`:2131-2133` at `6739867b`). Status: done.
- [x] 3.2 The file passes: 76 of 76. Mutation checks, each restored after: the fix reverted (6 fail); an unconditional overwrite
  (1 fails: the sentence already set); the copy only when the AI wrote none, design D2 (b) (3 fail); the copy only when the
  deterministic result is ambiguous, design D3 (2 fail). Status: done.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 A ninth phase in the positive case of `tests/integration/tools/ai-stub-resolve-intent.test.ts` (this unit owns the file
  this round): an intent the real knowledge base reads as domain-ambiguous; calibrate the deterministic sentence with a failed AI
  path; script an ambiguous AI answer with no guidance (the response carries the calibrated sentence) and one with a canary
  guidance (the same sentence, no canary). Header comment updated. It cannot run here (no local cluster by the owner's choice);
  its first run is CI job `integration-test (ai-stub)`. Status: written; lint clean, `typecheck:tests` at its baseline. The shared
  `resolvePositiveWithAnswer` takes an optional intent (default `POSITIVE_INTENT`), so the eight phases are unchanged. Status (archive, #306): done; PR #288's body records the ninth phase passing in `integration-test (ai-stub)`, run 47172821744.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: replace the "Still open" sentence with what this change does.
- [x] 5.2 Changelog fragment `changelog.d/copy-deterministic-guidance-on-ai-ambiguity.bugfix.md`.

## 6. Verify

- [x] 6.1 Run only the feature's files and the existing files for the code touched, each alone:
  `intent-resolution-ai-guidance-bound`, `intent-resolution-merge`, `intent-resolution-ambiguity-guidance-precedence`,
  `intent-resolution-interpreted-guidance`, `intent-resolution-fallback`, `intent-resolution-ai-text-bounds`,
  `intent-resolution-divergence-gate`. Status: done, all pass, plus every other unit file that imports the module and
  mentions ambiguity, each alone: `merge` 151, `ambiguity-guidance-precedence` 3, `interpreted-guidance` 42, `fallback` 57,
  `ai-text-bounds` 132, `divergence-gate` 25, `operation-core-fields` 96, `operation-candidates-strip` 18,
  `location-gate-rescue` 34, `ai-only-dispatch-gate` 84, `fail-closed-dispatch-gate` 118, `dispatch-intent-override` 42,
  `candidate-reason-bound` 18, `location-type` 11, `output-schema` 24, `prompt-contract` 45, `intent-resolution` 32. Status (archive, #306): ticked on the status above.
- [x] 6.2 `npm run build`, `npm run lint`, `npm run typecheck:tests` (baseline 78), `openspec validate
  copy-deterministic-guidance-on-ai-ambiguity --strict`. Status: done: build and lint clean, `typecheck:tests` 78 (the
  baseline), the change valid. Status (archive, #306): ticked on the status above; PR #288's body records the same.
- [x] 6.3 Cross-Agent Review (codex, else the `reviewer` subagent), PR, CI. Status: todo. Status (archive, #306): done; PR #288 (Closes #277) records the Codex review with no actionable findings and CI run 47172821744 passing 18/18 jobs with no re-runs. Merged as `0f852fd6`.
