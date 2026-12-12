## 1. Observe (read-only, before any production edit)

- [x] 1.1 Read issue #295, `openspec/changes/close-dispatch-target-id-gaps/` and `encode-target-ids-in-dispatch-path/`, and Engram
      #915, #920 and #937; map each item to file:line on `ea4953af` (`design.md` Context)
- [x] 1.2 Item 3: establish whether `target.id` reaches a resolveIntent result (the prompt, #273's shape check, the merge
      branches) and whether any such result can be dispatch-ready (the AI-only hold, the divergence, `evaluateDispatchGate`)
- [x] 1.3 Item 3: establish what an MCP caller can post back (`dispatchIntent`'s input schema, the MCP SDK's input parse)

## 2. Tests first (red)

Each file was run alone on the unmodified code:

- [x] 2.1 `tests/unit/tools/dispatch-intent-request-path-bound.test.ts` (new): the row and the log entry are cut at 1280, a prefix;
      the sent and returned request are whole; every catalogue path with a 128-character `€` id is whole; `target_id`'s bound is
      unchanged; a non-string path is null (5 failed, 14 passed)
- [x] 2.2 `tests/unit/tools/operation-object-check.test.ts`: four ids ending in `.` are removed; `ispec.v1`, `int-1.2.3`, `int-123-`
      and `int_` are kept; the check and the extractor agree on "cancel intent int-123." (6 failed, 157 passed)
- [x] 2.3 `tests/unit/tools/intent-resolution-target-id-gate.test.ts` (new): reachability of `target.id`; an AI-only or diverging
      read or delete with `target.id` is not `TARGET_ID_REQUIRED`, is held, has no token, and gets the decision `intentId` gets; no
      id still gives `TARGET_ID_REQUIRED`; a both-resolved read drops `id`; the MCP schema strips `id` and an MCP override is
      `MISSING_TARGET_ID` with no token or request (8 failed, 5 passed)
- [x] 2.4 `tests/integration/workflows/audit-trail-e2e.test.ts`: one case, an override with a 2000-character id stores the first 1280
      characters of the path and 128 of the id. Validated by the PR's CI run (no local cluster)

## 3. Fix

- [x] 3.1 `MAX_RECORDED_REQUEST_PATH_LENGTH` and `recordedRequestPath` in `dispatch-intent.ts`, used by `builtRequestPath` and the
      `Executing dispatch request` entry (D1)
- [x] 3.2 `TARGET_ID_SHAPE` in `operation-classifier.ts` (D2)
- [x] 3.3 The `TARGET_ID_REQUIRED` condition reads `!targetIdOf(target)` (D3); only the condition and the import change in
      `intent-resolution.ts`
- [x] 3.4 Existing test that pinned the old behaviour: `operation-dispatcher-path-encoding.test.ts` listed `int-123.` as an id "the
      extractor or the AI shape check keeps". It moves to its own list (`WRITTEN_BEFORE`), still checked for a byte-identical path,
      body and token, and `int-1.2.3` takes its place among the honest ids (1 failed before, 386 passed after)

## 4. Verify

- [x] 4.1 Every file in 2.x green, each run alone (19, 163, 13 passed), plus the existing unit test files that import a touched
      module, each run alone (70 files, 3656 tests, 0 failed after 3.4)
- [x] 4.2 Mutation check, each fix reverted or weakened on its own and its tests seen failing (8 of 8 killed): the log entry
      unbounded (1 failed); the row unbounded (5); the bound at 1024 (16); the old shape (6); a shape that also refuses a trailing
      `-` or `_` (2); the old three-key condition (8); the condition always true (5); the condition always false (2)
- [x] 4.3 `npm run build`, `npm run lint`, `npm run typecheck:tests` (78, the baseline)
- [x] 4.4 `openspec validate bound-dispatch-path-and-ai-id-trailing-dot --strict`

## 5. Docs and release

- [x] 5.1 `docs/nlp-natural-language-guide.md` (the audit paragraph and the target-id paragraph),
      `docs/analysis/intent-resolution-pipeline.md` (the `request_path` row and the M4 gate), `docs/nlp-dev-cluster-commands.md`
      (the `request_path` bullet)
- [x] 5.2 `changelog.d/295-bound-dispatch-path-and-ai-id-trailing-dot.bugfix.md`
- [x] 5.3 PR #299 (`Closes #295`) and Cross-Agent Review request, opened together. Codex (gpt-5.6-terra, medium): no actionable
      findings, approve
