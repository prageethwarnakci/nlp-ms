## 1. Observe (read-only, before any production edit)

- [x] 1.1 Read issue #284, `openspec/changes/encode-target-ids-in-dispatch-path/design.md` and Engram #920; map each item to
      file:line on `6739867b` (`design.md` Context)
- [x] 1.2 Confirm `resolveIntent` never makes an id-less or report read ready (`TARGET_ID_REQUIRED`,
      `intent-resolution.ts:4538-4551`; no classifier names a report operation)

## 2. Tests first (red)

Each file was run alone on the unmodified code:

- [x] 2.1 `tests/unit/clients/intent-management-client.test.ts`: the client accepts every fillPath segment under all three path
      prefixes and refuses the 16 non-segments (45 failed, 40 passed)
- [x] 2.2 `tests/unit/tools/dispatch-intent-target-id-gaps.test.ts` (new): the token round trip for the 7 `If-Match`
      operations × 8 ids, the override bootstrap, report reads, id-less reads, the bootstrap log entry (66 failed, 10 passed)
- [x] 2.3 `tests/unit/tools/operation-dispatcher-path-encoding.test.ts`: `UNSUPPORTED_OPERATION` and `MISSING_TARGET_ID` at the
      dispatcher. The report reads leave the sections that pinned their literal `{intentId}` (26 failed, 349 passed)
- [x] 2.4 `tests/unit/tools/dispatch-intent-override-audit.test.ts`: the 128-character bound, cut never rewritten (3 failed, 119 passed)
- [x] 2.5 `tests/unit/tools/operation-classifier.test.ts`: the trailing full stop (6 failed, 33 passed)
- [x] 2.6 `tests/unit/tools/intent-resolution-dispatch-gate-log.test.ts` (new): the gate's log entry (2 failed, 1 passed)
- [x] 2.7 Move the `posted` / `dispatch` / `sent` helpers of `dispatch-intent-target-id-path.test.ts` into
      `tests/unit/tools/helpers/dispatch-intent-harness.ts` and use them in the new file (96 passed before and after)
- [x] 2.8 `tests/integration/tools/dispatch-target-id-path.test.ts`: three REST cases (an id with `_` reaches the stub IC-MS after
      its token, a report read and an id-less read are refused). Validated by the PR's CI run (no local cluster)

## 3. Fix

- [x] 3.1 `isTargetIdPathSegment` in `operation-dispatcher.ts`, and use it in `executeConditionalRequest` (D1)
- [x] 3.2 `UNSUPPORTED_OPERATION` in `dispatchOperation` (D2), and `MISSING_TARGET_ID` in `dispatchRead` (D3)
- [x] 3.3 `postedTargetId` through `boundAiText(…, 128, { normalize: false })` (D4)
- [x] 3.4 `extractIdAfter`'s token pattern (D5)
- [x] 3.5 The two log entries (D6)
- [x] 3.6 Existing tests that pinned the old behaviour: `dispatch-intent.test.ts` "read operation is routed to GET" now posts an
      id; `operation-dispatcher-signed-body.test.ts` leaves out the two report reads, which are no longer dispatched

- [x] 3.7 Cross-agent review CR-001: `targetIdMissing` in `operation-dispatcher.ts`, checked by `dispatchIntent` before the
      confirmation body is built (D3b). Red first: 10 failed, 78 passed in `dispatch-intent-target-id-gaps.test.ts`. Two more
      mutants killed (the check removed; `targetIdMissing` true for a path with no id placeholder)

## 4. Verify

- [x] 4.1 Every file in 2.x green, each run alone, plus the existing test files for the code touched, each run alone
      (82 files that import a touched module, 4103 tests after CR-001, 0 failed)
- [x] 4.2 Mutation check: revert each fix on its own, see its tests fail, restore it (12 of 12 mutants killed: the client's
      old regex, the predicate without its re-encode equality or empty check, no `UNSUPPORTED_OPERATION`, no id-less read check,
      the id unbounded or normalised, the old extractor pattern or one that strips any trailing punctuation, the old gate text,
      the gate entry without `errorClass`, the old bootstrap text)
- [x] 4.3 `npm run build`, `npm run lint`, `npm run typecheck:tests` (78, the baseline)
- [x] 4.4 `openspec validate close-dispatch-target-id-gaps --strict`
- [x] 4.5 SonarCloud: the first run failed its gate on "Security Rating on New Code" (B). The shared harness is not a `*.test.ts`
      file, so it is analysed as main code, and its two new `http://` test hosts were flagged. They are `https://` now (`fetch` is
      stubbed). `RegExp.exec`, `String.raw` and no object-literal default clear the other findings on new lines. The gate then passed

## 5. Docs and release

- [x] 5.1 `docs/nlp-natural-language-guide.md`: the target-id paragraph and the audit paragraph;
      `docs/analysis/intent-resolution-pipeline.md`: the dispatch binding paragraph
- [x] 5.2 `changelog.d/close-dispatch-target-id-gaps.bugfix.md`
- [x] 5.3 PR #292 (`Closes #284`) and Cross-Agent Review request, opened together; CR-001 resolved by the reviewer, nothing else open
