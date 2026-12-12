## 1. Observe (read-only, before any production edit)

- [x] 1.1 Find where the AI's `operation.candidates` enters the result, every reader of it, and which readers decide on it.
  Status: done (`HEAD 3dcbfb70`): ingress `validateAIResolvedResult` (`intent-resolution.ts:640-660`); readers the M4 block
  (`:4397-4410`), `dispatchIntent`'s override refusal (`dispatch-intent.ts:344`), `overrideCanLiftDispatch`
  (`intent-reasoning-summary.ts:434-439`) and the response's own `operation`. `design.md` Context.
- [x] 1.2 Probe each impact item of issue #265 through the real handler on the unmodified code (throwaway file), on the three
  paths where the AI's operation is kept, reading every sink and the output schema. Status: done; (a), (b) and (c) reproduced,
  plus an extra-key exposure and a `null`-entry internal error; table in `design.md`.
- [x] 1.3 Probe what an emptied list does to the result. Status: done: an AI list of only non-catalogue operations is ambiguous
  and held today, an empty list is not ambiguous (dispatch still withheld by each path's own gate), so emptying would lift
  `dispatchIntent`'s override refusal (D3).

## 2. Tests first (red)

- [x] 2.1 Move the handler-call plumbing of `tests/unit/tools/intent-resolution-candidate-reason-bound.test.ts` to
  `tests/unit/tools/helpers/operation-candidates-harness.ts` and import it there; that file's cases unchanged and passing.
  Status: done; 18 of 18 pass after the move, as before it.
- [x] 2.2 `tests/unit/tools/intent-resolution-candidate-shape.test.ts` (handler-level). Negative: (a) long and credential-shaped
  operation names on the three paths; (b) every wrong confidence and operation shape, and the `refinementNeeded` path; (c)
  non-array values and `null`/primitive entries; (d) an extra key; a list whose every entry is removed (stand-in, hold and
  override refusal kept); invalid entries before eight valid ones. Positive: the prompt's shape unchanged on the three paths
  with no check log line; `candidates: null` untouched. Each case reads every sink, checks the output schema and proves the
  AI answer was used. Status: done, 36 tests.
- [x] 2.3 `tests/unit/tools/operation-candidate-shape.test.ts` (helper-level): identity, each removal kind and count, trimming,
  stand-in, non-array, check before cap, the non-empty invariant over hostile values, the service's own candidates. Status:
  done, 46 tests (`null` is the caller's case and is tested at handler level).
- [x] 2.4 Run each new file alone on the unmodified code and record red and green counts. Status: done. Handler file: 32 of 36
  failed, each on an assertion of the expected value (for example `expected [ 'UNEXPECTED_ERROR' ] to not include
  'UNEXPECTED_ERROR'`, or a schema-issue list that should be empty), and 4 passed (the prompt's shape on the three paths and
  `candidates: null`, the positive controls). Helper file: 46 of 46 failed (`sanitizeAiOperationCandidates is not a function`).

## 3. Fix

- [x] 3.1 `src/tools/operation-classifier.ts`: `sanitizeAiOperationCandidates` and the stand-in. Status: done.
- [x] 3.2 `src/tools/intent-resolution.ts`: the #259 block in `validateAIResolvedResult` calls it; the import. Nothing else.
  Status: done; two hunks, the import at `:28` and the block at `:648-665`.
- [x] 3.3 Both new unit files pass. Status: done: 36 of 36 and 46 of 46.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 One added phase in the positive case of `tests/integration/tools/ai-stub-resolve-intent.test.ts`: an AI answer whose
  operation differs from the deterministic one and whose candidates mix invalid shapes with one valid entry. Asserts the AI path
  ran, only the valid entry is returned, and the canary is nowhere in the response. Type-checks here; first real run is CI.
  Status: written; phases three and four share two small helpers in the file (the diverging operation, and "resolve under one
  script and prove the AI path ran"), so phase three's answer and assertions are unchanged but no longer repeated. Lint clean,
  `typecheck:tests` at its baseline, `tests/unit/ci/ai-stub-runner-wiring.test.ts` 63 of 63. Not run: no `kind`, no
  `OPENAI_API_KEY`, and the knowledge-base submodule is not initialised here.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: extend the "Candidate reasons" paragraph with the shape check.
- [x] 5.2 Changelog fragment `changelog.d/validate-ai-operation-candidates-in-resolve-intent.bugfix.md`.

## 6. Verify

- [x] 6.1 Each file alone: the two new files, the #259 files, and the files that touch the same code (fail-closed and AI-only
  gates, output schema, field stripping, operation-candidates strip, ambiguity-guidance precedence, ai-text bounds, interpreted
  guidance, operation classifier, dispatch override). `npm run build`, `npm run lint`, `npm run typecheck:tests` (baseline 78),
  `openspec validate validate-ai-operation-candidates-in-resolve-intent --strict`. Status: done, each file alone, all pass: the two
  new files (36, 46); `intent-resolution-candidate-reason-bound` 18, `operation-candidate-reason-bound` 22,
  `intent-resolution-fail-closed-dispatch-gate` 118, `intent-resolution-ai-only-dispatch-gate` 84,
  `intent-resolution-ai-only-hold-operation-match` 55, `intent-resolution-output-schema` 24, `intent-resolution-field-stripping` 16,
  `intent-resolution-spec-field-stripping` 9, `intent-resolution-operation-candidates-strip` 18,
  `intent-resolution-ambiguity-guidance-precedence` 3, `intent-resolution-ai-text-bounds` 132, `intent-resolution-interpreted-guidance` 42,
  `intent-resolution-reasoning-status` 60, `operation-classifier` 28, `operation-reconcile` 10, `operation-classifier-ai-fallback` 12,
  `dispatch-intent-override` 42, `dispatch-intent-output-schema` 11, `ai-stub-runner-wiring` 63. `npm run build` clean, `npm run lint`
  clean, `npm run typecheck:tests` 78 (the baseline), openspec valid. The full unit and integration suites were not run.
- [x] 6.2 Mutation checks: remove the call; remove the shape check; remove the stand-in; keep extra keys; treat a non-array as
  kept. Each must fail tests; restore byte for byte. Status: done, on both new files together (82 tests), each restored with
  `git checkout`: call removed 32 failed; shape check removed 49; catalogue check removed 19; finite check removed 2; stand-in
  removed 14; extra keys kept 4; non-array kept 12; cap applied before the check 3.
