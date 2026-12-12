## 1. Observe (read-only, before any production edit)

- [x] 1.1 Read issue #303, #294's change and tests, #265/#269 and #259; map where the AI's top-level `candidates` goes on each
  merge branch, with file:line at `f79cf061`. Status: done (`design.md` Context).
- [x] 1.2 Reproduce through the real handler on the shared harness, each path (F1-F3, A1-A3) with each value. Status: done
  (`design.md` "Observed"); the probe file was not kept.

## 2. Tests first (red)

- [x] 2.1 Extend the shared harness with `nlpMsAnsweringText` (an AI answer as raw text, for `1e999`; `nlpMsAnswering` now
  calls it), and let `runCapturing` take any `KbScript`. Status: done.
- [x] 2.2 New file `tests/unit/tools/intent-resolution-domain-candidates-ingress.test.ts`: negative cases on F1-F3 and A1-A3
  (incomplete, `null`, string, `1e999`, `-0.2`, `1.5`; `NaN` at `validateAIResolvedResult`), text bounds and extra keys, the
  log lines; positive controls (an honest list unchanged with no log, the D3 repair on the agree path and the merges, the
  merges' fallback and their log line, dispatch state unchanged). Status: done, 91 tests.
- [x] 2.3 Run it alone on the unmodified code; record red/green. Status: done: 70 failed, 21 passed. The 21 are the controls
  that #294 already covers (the merges with an incomplete, `null` or string list: 9), the honest-list controls (6), the D3
  case on the divergence (the merges' patch already replaced any number there), a valid number left alone, the same-array
  identity check, and three merge log cases (#294's string case, no line when an entry is left, no line when the AI's list
  is the other side).

## 3. Fix

- [x] 3.1 `src/tools/intent-resolution.ts`: tighten `isCompleteDomainCandidate` (D2); `deterministicCandidateConfidence`
  shared by the merges' patch and the ingress repair (D3); `checkAiDomainCandidates` (D4, D5); the step in
  `validateAIResolvedResult` and its fourth parameter, passed at `doIntentResolution` (D1); the ingress log and
  `AI_DOMAIN_CANDIDATES_REMOVED` read by `domainCandidatesForAmbiguity` (D6). Status: done.
- [x] 3.2 The new file passes, 91 of 91, and #294's contract file 16 of 16. Mutation checks, each restored after (file
  checksum compared), failing tests in the new file / #294's file: no ingress step 58 / 0; no ingress repair, D3 (a) 5 / 1
  (#294's "the deterministic number still completes a candidate"); the repair replacing valid numbers too, D3 (c) 4 / 0; no
  range on the confidence 37 / 0; identifiers trimmed 2 / 0; no held record for the merges, D6 2 / 2 (#294's log lines); an
  empty list kept, D5 1 / 0; extra keys kept 1 / 0; the alias not bounded 3 / 0; the check after the `resolved` return 23 /
  0. `Number.isFinite` was removed from the predicate: the [0, 1] range already excludes NaN and both infinities, so no
  test could tell it apart. Status: done.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 No new phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` (design D7). Status: decided.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: one paragraph after #294's. Status: done.
- [x] 5.2 Changelog fragment `changelog.d/check-ai-domain-candidates-at-ingress.bugfix.md`. Status: done.

## 6. Verify

- [x] 6.1 Run the new file and every existing unit file that imports `src/tools/intent-resolution.ts`, each alone. Status:
  done: 58 files, 2,727 tests pass, none changed; `intent-resolution-shorthand-phrasing` skips (it needs the private
  knowledge-base submodule). #294's `intent-resolution-domain-candidates-contract.test.ts` passes unedited (16 of 16).
- [x] 6.2 `npm run build`, `npm run lint`, `npm run typecheck:tests` (baseline 78), `openspec validate
  check-ai-domain-candidates-at-ingress --strict`. Status: done: build and lint clean, `typecheck:tests` 78, valid.
