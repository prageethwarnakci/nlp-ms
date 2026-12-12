## 1. Observe (read-only, before any production edit)

- [x] 1.1 Map the readers of the three values on `main` `f79cf061`: the label-keyed skip and its callers, the gate's scope check
  and the one path where the AI's `inScope` decides, and every merge branch that returns the AI's `entityConfidence`. Status: done;
  the tables are in `design.md` Context.
- [x] 1.2 Reproduce each item through `handleResolveIntentTool` with a throwaway probe on the shared harness. For item 2, use a
  catalogue copy with `getIntent` out of scope (the loader's `INTENT_OPERATION_CATALOGUE` override). Status: done; the outcomes are
  in `design.md` "Reproduction". Item 2 came back `dispatch.ready: true` for a claim of `inScope: true`. The probe file was deleted.

## 2. Tests first (red)

- [x] 2.1 Extend `tests/unit/tools/intent-resolution-ai-field-trust.test.ts` (not copied): item 1, item 2 (with a fixture catalogue
  generated in `./tmp` and removed after), item 3 and the log line. The #254 "scope pin" of the AI-only grounded claim now expects
  the honest hold. Status: done. Run alone on the unmodified source: 56 failed, 153 passed (209). The failures were the lying
  rows of items 1 and 3, item 2's handler case and its gate-alone case, the rewritten scope pin, and the log test. The passing new
  tests were the honest controls, the uncatalogued fallback, the `null` status rows (the response serialiser already drops a
  `null`), and the real-catalogue gate rows.

## 3. Implement (green)

- [x] 3.1 `applyLocationGroundingWarning`: the catalogue class, with the label as fallback for an uncatalogued operation (D1).
- [x] 3.2 `evaluateDispatchGate`: withhold when the catalogue holds the operation out of scope; the label check is unchanged (D2).
- [x] 3.3 `removeAiLocationStatus` and its call after `validateAIResolvedResult` in `doIntentResolution` (D3). Update the
  provenance backstop's comment.
- [x] 3.4 Run the test file alone. Status: 209 passed (209).

## 4. Mutation checks

- [x] 4.1 Revert or weaken each fix and run the test file alone, then restore it. Status: done, all five killed.
  - M1 item 1 back to the label: 32 failed.
  - M1b item 1 with no label fallback (the catalogue only): 2 failed (the uncatalogued `read`/`destructive` rows).
  - M2 item 2 without the catalogue scope: 2 failed (the handler case and the gate-alone case).
  - M2b item 2 with the catalogue only, the label ignored: 1 failed (a settled result labelled out of scope must stay withheld).
  - M3 item 3 without the removal: 22 failed.

## 5. Existing tests (each file alone, never the full suite)

- [x] 5.1 Every unit test file that reaches the changed code (`evaluateDispatchGate`, `applyLocationGroundingWarning`,
  `locationStatus`, `mergeAIandRegexResults` or `handleResolveIntentTool`; 39 files), plus `dispatch-intent-class-trust` (which also
  uses the catalogue override), each run alone before and after. Status: the only differences were 19 failures in 5 files, each a
  pin of the old behaviour for a dishonest answer that is held before and after. They were updated as `design.md` D4 says.
  Afterwards every file passes. `intent-resolution-ai-only-dispatch-gate`: 84 → 81 (one four-test row replaced by one test).
  `intent-resolution-ai-only-hold-operation-match`: 55 → 59.
- [x] 5.2 `npm run build`, `npm run lint` clean; `npm run typecheck:tests` 78, not above its baseline.

## 6. Docs, changelog, spec

- [x] 6.1 `docs/analysis/intent-resolution-pipeline.md`: the gate's scope sentence and one paragraph on the grounding warning.
- [x] 6.2 `changelog.d/catalogue-decides-remaining-label-checks.bugfix.md`.
- [x] 6.3 Delta spec for `ai-fuzzy-match-confidence-gate`; `openspec validate catalogue-decides-remaining-label-checks --strict`.

## 7. Review and PR

- [x] 7.1 Cross-Agent Review (code), every finding resolved. Status: codex (`gpt-5.6-terra`, medium) answered APPROVE with no
  actionable findings.
- [x] 7.2 PR "Closes #304", CI result recorded. Not merged. Status: PR #311. `main` `e131ed46` (with #299 and #301) merged in
  cleanly; every related unit file passes alone on the result, and CI is green. The CI result is in the PR body.
