## 1. Observe (read-only, before any production edit)

- [x] 1.1 Read issue #327, #271/#275's operation object check, #265/#257's candidate check and cap, #303's and #313's
  ingress checks, the prompt and the output schema; map the readers of the AI operation's numbers and the writers of every
  service-owned key, with file:line at `c6ca6fd0`. Status: done (`design.md` Context).
- [x] 1.2 Reproduce through the real handler: `operation.confidence` `1.5`, `-0.2`, `1e999` (with `dispatchIntent`'s
  override), an out-of-range candidate confidence, an extra key on `entityConfidence`, unknown and service-owned top-level
  keys, on every answer path. Status: done (`design.md` "Observed"); the probe file was not kept.

## 2. Tests first (red)

- [x] 2.1 New file `tests/unit/tools/intent-resolution-answer-keys-ingress.test.ts`, through the real handler on the shared
  answer paths: unknown and service-owned top-level keys on every path, an extra `entityConfidence` key (alone and beside a
  number #313 repairs), `locationStatus` left to #304, service-written keys surviving (dispatch and token, reasoning,
  `requestId`, the caller's `sessionId`, the renegotiation reason, `operationCandidates`, the grounding status), honest
  answers with no line, the allow-list pinned against the schema and the prompt, and direct checks (same object, input never
  written, symbol slots kept, `__proto__`, bounded names, the cap of 10). Status: done, 99 tests.
- [x] 2.2 Range cases in #271's and #265's files: `operation-object-check.test.ts` (out-of-range numbers become 0; the old
  "no range check" pin becomes "0 to 1 kept, same object"), `operation-candidate-shape.test.ts` (out-of-range entries
  removed; the invariant's "well shaped" now means 0 to 1), `intent-resolution-operation-object-shape.test.ts` (1.5 and -0.2
  become 0 on the three operation paths, and `dispatchIntent` refuses `override: true`), `intent-resolution-candidate-shape.test.ts`
  (out-of-range entries removed; a list of them gets the stand-in). Status: done.
- [x] 2.3 Run each file alone on the unmodified code; record red/green. Status: done:
  - `intent-resolution-answer-keys-ingress`: 43 failed, 56 passed. The 56 are controls: the divergence where the AI flagged
    the ambiguity (the deterministic result is returned), an AI `requestId` or `dispatch` (the service overwrites both), the
    service-written keys, honest answers, the allow-list pins, the keys `stripAiServiceFields` already drops,
    `locationStatus` (#304), and the same-object direct check;
  - `operation-object-check`: 5 failed, 162 passed (the five out-of-range rows);
  - `operation-candidate-shape`: 3 failed, 45 passed (two rows and one invariant list holding an out-of-range number);
  - `intent-resolution-operation-object-shape`: 12 failed, 96 passed (two rows and two override cases on three paths);
  - `intent-resolution-candidate-shape`: 5 failed, 33 passed (two rows and the stand-in case on three paths).

## 3. Fix

- [x] 3.1 `src/tools/operation-classifier.ts`: `isConfidenceInRange` moved here, unchanged and exported (D1); `shapeCandidate`
  and `checkAiOperationObject` use it (D2, D3); their doc comments. Status: done.
- [x] 3.2 `src/tools/intent-resolution.ts`: import `isConfidenceInRange` and drop the local definition; `AI_ANSWER_KEYS`,
  `AI_ENTITY_CONFIDENCE_KEYS`, `MAX_LOGGED_REMOVED_KEYS`, `withAllowedKeys` and `trimAiAnswerKeys` beside #313's helpers; the
  step in `validateAIResolvedResult` after #313's, before the `resolved` return, with its log line (D4-D6). Status: done.
- [x] 3.3 The five files pass. Status: done: 99/99, 167/167, 48/48, 108/108, 38/38.
- [x] 3.4 Mutation checks, each file restored and its checksum compared after. Status: done; every mutation fails tests
  (failing tests in the named files):
  - no trim step: 43 (new file);
  - the trim after the `resolved` return: 23;
  - the schema's service keys allowed: 21;
  - no `entityConfidence` trim: 8;
  - `locationStatus` removed by the trim instead of #304: 2;
  - a key name not bounded in the log: 1;
  - no cap on the logged names: 1;
  - trimmed in place (the input written): 12;
  - a copy that drops the symbol slots: 15;
  - a copy by `Object.assign` (a `__proto__` key sets the prototype): 1;
  - a copy even when nothing is removed: 10;
  - `operation.confidence` finite-only (the old rule): 5 (`operation-object-check`) and 12 (handler file);
  - `operation.confidence` clamped: 3 and 6;
  - a candidate confidence finite-only (the old rule): 3 (`operation-candidate-shape`) and 5 (handler file);
  - the shared predicate widened to any finite number: 5, 3, 47 (#313's file) and 24 (#303's file).

- [x] 3.5 Review finding CR-001 (Low): a nested key's logged name was the prefix plus 64 characters (81). The whole name is now
  bounded. Status: done: the direct bound test extended to `entityConfidence` keys was RED (81 > 64) and is GREEN; 99/99.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 No change to `tests/integration/tools/ai-stub-resolve-intent.test.ts` (design D8; #236 owns it this round).
  Status: decided.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: one paragraph after #313's, citing code by symbol name. Status: done.
- [x] 5.2 Changelog fragment `changelog.d/327-trim-ai-answer-to-contract.bugfix.md`. Status: done.

## 6. Verify

- [x] 6.1 Run every existing unit file that reaches the changed code, each alone. Status: done: 86 files (those importing
  `intent-resolution`, `operation-classifier`, `dispatch-intent`, the reasoning summary, the dispatcher, the MCP or REST
  interface, or the shared harnesses), 4,797 tests passed, none failed; `intent-resolution-shorthand-phrasing` skips (it needs
  the private knowledge-base submodule). No existing assertion changed except the four pins of the old finite-only rule
  (task 2.2).
- [x] 6.2 `npm run build`, `npm run lint`, `npm run typecheck:tests` (baseline 78), `openspec validate
  trim-ai-answer-to-contract --strict`, the two doc guards. Status: done: build and lint clean, `typecheck:tests` 78, valid,
  `doc-code-paths` 55/55, `cited-change-paths` 11/11.
