## 1. Observe (read-only, before any production edit)

- [x] 1.1 Read issue #313, #303's change and tests, #257/#265's cap, #271/#275's object check; map every reader of the AI's
  `confidence` and `entityConfidence`, with file:line at `b2f5d3c0`. Status: done (`design.md` Context).
- [x] 1.2 Reproduce through the real handler on the shared harness, each path (F1-F3, A1-A3) with each value, plus the
  read, the unverified location, the location-gate rescue and the non-object values. Status: done (`design.md` "Observed");
  the probe files were not kept.

## 2. Tests first (red)

- [x] 2.1 Move #303's answer-path tables and `resolveWith` to a shared helper, `tests/unit/tools/helpers/ai-answer-paths.ts`,
  generalised to any answer fields; #303's file imports them (no assertion changes). Status: done; #303's file 91 of 91 on
  the unmodified code after the move.
- [x] 2.2 New file `tests/unit/tools/intent-resolution-confidence-numbers-ingress.test.ts`: negative cases on F1-F3 and A1-A3
  (top-level `1e999`, `-0.2`, `1.5`, a string, `null`; an entity field missing, a string, `1e999`, `-0.2`, `1.5`; a non-object
  `entityConfidence`), the read, a different entity value, a deterministic result that did not resolve, the log line; the cap
  (50 entries, invalid entries ahead of the cap); positive controls (honest numbers at the bounds unchanged with no log,
  `validateAIResolvedResult` returning the same object, dispatch state never looser). Status: done, 243 tests.
- [x] 2.3 Run it alone on the unmodified code; record red/green. Status: done: 162 failed, 81 passed. The 81 are the controls
  the design's "Observed" table predicts: the paths where the merge already recomputes the top-level number or does not
  return the AI's numbers (F1, F2 and A2 with entity numbers; A3), `null` where the response already omitted it, F1's
  `location` missing, `null` or `-0.2` (the reconcile already wrote the deterministic 1), the honest-number and no-log pins,
  the forged grounding status on the AI-only path, exactly 8 candidates kept as the same array, and the direct
  input-not-written check. #303's file with its two log assertions gaining `entriesDropped: 0`: 2 failed, 89 passed.

## 3. Fix

- [x] 3.1 `src/tools/intent-resolution.ts`: rename `isCandidateConfidence` to `isConfidenceInRange` (D2);
  `checkAiConfidenceNumbers`, `checkAiEntityConfidence` and `deterministicEntityConfidence` beside #303's helpers (D3, D4);
  the step in `validateAIResolvedResult` before the `resolved` return, after #303's (D1) and its log line (D7);
  `MAX_AI_DOMAIN_CANDIDATES` and the cap in `checkAiDomainCandidates` with `entriesDropped` (D5); the comments of
  `deterministicCandidateConfidence` and `completeDomainCandidates` (D6). Status: done.
- [x] 3.2 The new file passes; #303's ingress file passes with its two exact log assertions gaining `entriesDropped: 0`.
  Mutation checks, each restored after. Status: done: 243 of 243 and 91 of 91. Mutation checks (failing tests in the new
  file; #303's file stayed 91 of 91 for each), the file restored and its checksum compared after each:
  - no number step: 154;
  - the step after the `resolved` return: 72;
  - a broken `confidence` kept: 36;
  - clamped instead of removed: 25;
  - valid entity numbers rewritten with the deterministic ones: 23;
  - an unrepairable object kept with its broken field dropped: 81;
  - a non-object `entityConfidence` rebuilt from the deterministic numbers: 6;
  - no same-entity match (D4 (b)): 2;
  - a deterministic result that did not resolve used (D4 (c)): 1;
  - the deterministic number not range-checked: 1;
  - no cap: 8;
  - the cap before the entry check: 1.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 No new phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` (design D8). Status: decided.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: one paragraph after #303's, citing code by symbol name. Status: done.
- [x] 5.2 Changelog fragment `changelog.d/check-ai-confidence-numbers-at-ingress.bugfix.md`. Status: done.

## 6. Verify

- [x] 6.1 Run the new file and every existing unit file that imports `src/tools/intent-resolution.ts`, each alone. Status:
  done: 60 files (3,234 tests) pass, plus the 13 files that reach it through `dispatch-intent`, the reasoning summary, the MCP
  and REST interfaces or the shared harnesses; `intent-resolution-shorthand-phrasing` skips (it needs the private
  knowledge-base submodule). Three existing tests changed with the behaviour:
  - two fixtures (`intent-resolution-ai-text-bounds`, `intent-resolution-prompt-contract`) wrote `entityConfidence: {}`, which
    fails the output schema and is now removed, so their object-identity checks of warnings and errors failed; they now carry
    three valid numbers;
  - the 1000-candidate divergence message now counts the 3 entries kept past the five it names, not 995.
- [x] 6.2 `npm run build`, `npm run lint`, `npm run typecheck:tests` (baseline 78), `openspec validate
  check-ai-confidence-numbers-at-ingress --strict`. Status: done: build and lint clean, `typecheck:tests` 78, valid.
