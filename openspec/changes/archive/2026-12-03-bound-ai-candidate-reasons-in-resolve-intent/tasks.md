## 1. Observe (read-only, before any production edit)

- [x] 1.1 Find every writer and reader of a candidate `reason` and the paths that carry the AI's `operation` into the response.
  Done when `design.md` Context names them with file:line. Status: done (`HEAD 84dcbde7`): two writers (the deterministic
  classifier, `operation-classifier.ts:265-268` and `:326-329`; the AI), readers `intent-resolution.ts:4346-4354` plus count-only
  readers, and the response's own `operation` field.
- [x] 1.2 Write a handler-level probe with the shared harness: an AI answer whose `operation.candidates[]` carries a 5,000-character
  reason and a credential-shaped reason, and observe every sink on the unmodified code. Done when `design.md` records the
  observation per path. Status: done. The text reaches `operation.candidates`, `operationCandidates`, `guidance` and the info log on
  every path where the AI's operation is kept, and `operation.candidates` alone when `refinementNeeded` skips the M4 block.
  The probe was a throwaway file (deleted); the committed tests below hold the same cases.
- [x] 1.3 Answer the issue's open question: does the deterministic classifier write service-owned reasons into the same field?
  Status: yes (observed with no AI: "create verb detected", "delete verb also detected" in the response, the list and the
  guidance); the bound must leave them unchanged, and a test pins it (2.1 and 2.2).

## 2. Tests first (red)

- [x] 2.1 `tests/unit/tools/intent-resolution-candidate-reason-bound.test.ts` (handler-level, shared harness). Negative: long reason,
  credential-shaped reason, multi-line reason, more than 8 candidates, non-string and blank reasons, the `refinementNeeded` path,
  an unresolved AI answer. Positive: an honest short AI reason, the service's own reasons (both ambiguity branches), and the
  candidates' operation, order and confidence unchanged, all byte for byte. Every case proves the AI answer was used.
  Status: done. Before the fix: 18 tests, 11 failed (long reason on three paths and on `refinementNeeded`, credential-shaped on
  three paths and on `refinementNeeded`, multi-line, non-text, more than 8) and 7 passed (the three honest-reason paths, a
  candidate without a reason, exactly 500 characters, and the two service-written cases), each failure an assertion on the
  expected bounded value.
- [x] 2.2 `tests/unit/tools/operation-candidate-reason-bound.test.ts` (helper level): identity, the 500/501 boundary, masking, one
  line, idempotence, non-string and blank reasons, the entry cap, hostile shapes, `normalizeAIOperation`, and the pin that every
  `reason` literal in `operation-classifier.ts` and every candidate `classifyOperation` builds passes the bound unchanged.
  Status: done. Before the fix: 22 tests, all failed (`boundOperationCandidates is not a function`, and the two
  `normalizeAIOperation` cases on their expected bounded values).
- [x] 2.3 Run each new file alone and record which cases fail on the unmodified code (red) and which pass (controls). Status: done,
  see 2.1 and 2.2.

## 3. Fix

- [x] 3.1 `src/tools/operation-classifier.ts`: `MAX_OPERATION_CANDIDATES`, `boundOperationCandidates`, and its use in
  `normalizeAIOperation`. Status: done.
- [x] 3.2 `src/tools/intent-resolution.ts`: one block in `validateAIResolvedResult` after the incomplete-operation check that
  applies the helper and logs the counts, and the import. Nothing else in the file changes (the M4 block, `:3660` and
  `:4280-4291` are untouched). Status: done; the file's diff is 16 lines added and the import line changed, in two hunks (`:28` and `:648`).
- [x] 3.3 Both new unit files pass. Status: done: 18 of 18 and 22 of 22.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 One added phase in the positive case of `tests/integration/tools/ai-stub-resolve-intent.test.ts`: an AI answer whose
  operation differs from the deterministic one and carries candidates with a long and a credential-shaped reason. Asserts the AI
  path ran and the reasons are bounded and masked. Header comment updated. Status: written and type-checks (`typecheck:tests` at
  its baseline, lint clean). It cannot run in this environment (no cluster, no `OPENAI_API_KEY`, no knowledge-base submodule), so
  its first real run is CI job `integration-test (ai-stub)`; the unit files hold the same behaviour.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: a paragraph "Candidate reasons" after the "In the logs" paragraph: the four
  places, why the bound is where the AI's JSON is cleaned, the rule, what is not promised and what is still open. Status: done.
- [x] 5.2 Changelog fragment `changelog.d/bound-ai-candidate-reasons-in-resolve-intent.bugfix.md`. Status: done.

## 6. Verify

- [x] 6.1 Run only the feature's tests, each file alone: the two new files, plus the existing files that read candidates or the
  AI-text bounds. Then `npm run build`, `npm run lint`, `npm run typecheck:tests` and `openspec validate
  bound-ai-candidate-reasons-in-resolve-intent --strict`. Mutation check: remove the call and the new negatives fail again; weaken
  the bound to `slice` only and the credential cases fail; remove the cap and the cap cases fail.
  Status: done. Each file alone, all pass: the two new files (18 and 22), `intent-resolution-ai-text-bounds` 132,
  `intent-resolution-operation-candidates-strip` 18, `intent-resolution-ambiguity-guidance-precedence` 3,
  `intent-resolution-output-schema` 24, `intent-resolution-interpreted-guidance` 42, `operation-classifier` 28,
  `operation-reconcile` 10, `operation-classifier-ai-fallback` 12, `dispatch-intent-override` 42, `ai-stub-runner-wiring` 63.
  `npm run build` clean, `npm run lint` clean, `npm run typecheck:tests` 78 errors (the baseline, none above it), openspec valid.
  Mutations, run on both new files together (40 tests) and then restored byte for byte: call removed, 11 failed; bound
  weakened to `reason.slice(0, 500)`, 15 failed; cap raised to 100,000, 3 failed. The full unit and integration suites were not
  run, as the repository instructions say.
