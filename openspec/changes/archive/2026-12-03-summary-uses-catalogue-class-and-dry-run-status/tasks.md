## 1. Observe (read-only, before any production edit)

- [x] 1.1 Item 1: map where the reasoning summary decides "read or destructive" and which results reach it with a label that is
  not the catalogue class. Status: done (`HEAD 6739867b`); the table is in `design.md` Context. The existing handler-level test
  `intent-resolution-operation-core-fields.test.ts:232-238` already showed the extra `DETERMINISTIC_PATH_PARTIAL` on the unmodified
  code.
- [x] 1.2 Item 2: confirm from the code that a dry-run read reports `dispatched`, and list every caller and reader of the dry-run
  result (the one caller in `dispatch-intent.ts`, the MCP output schema, the REST route, the audit write, docs, specs and tests).
  Status: done; table in `design.md` Context. No external contract reads `dispatched` for a dry run, so the word is corrected (D2).

## 2. Tests first (red)

- [x] 2.1 `tests/unit/tools/intent-resolution-reasoning-status.test.ts`: the catalogue table with a drift guard; every catalogued
  operation with its honest label (unchanged); each catalogue read or destructive operation with a label `unknown`, a wrong valid
  class and one outside the vocabulary (no reasoning); each catalogue write labelled `read` or `destructive` (reasoning); an
  uncatalogued operation falls back to the label. Status: done. Run alone on the unmodified code: 38 failed, 83 passed (121); the
  failures are `expected { semanticAi: 'SUCCESS', ... } to be undefined` (30) and `expected undefined to match object
  { semanticAi: 'SUCCESS' }` (8). The 23 new tests that passed are the honest rows, the fallback rows and the guard.
- [x] 2.2 `tests/unit/tools/intent-resolution-operation-core-fields.test.ts`: the read-divergence row (AI `deleteIntent` with a broken
  class beside a deterministic `getIntent`) now expects the honest answer's whole decision, warnings included, and no `reasoning`.
  Status: done. Unmodified code: 3 failed (the three broken-class shapes, extra `DETERMINISTIC_PATH_PARTIAL`), 93 passed (96).
- [x] 2.3 `tests/unit/tools/operation-dispatcher.test.ts`: a dry-run read is `dry_run`, `READ_DRY_RUN`, the GET with its headers,
  no response; for each of the five dispatchable catalogue reads the dry-run request equals the real read's and the real read is
  unchanged; the two report reads, which #284 (PR #292) refuses as `UNSUPPORTED_OPERATION`, are refused the same way on a dry run
  (adjusted when this change was merged with main after #292); a dry-run read still refuses `..`. Status: done. Unmodified code: 8 failed (`expected { status: 'dispatched', ... } to match object
  { status: 'dry_run', ... }`), 29 passed (37).
- [x] 2.4 `tests/unit/tools/dispatch-intent-dry-run-read.test.ts` (new, on `helpers/dispatch-intent-harness.ts`): through
  `handleDispatchIntentTool`, five reads (list, by id, by spec id, by draft id), as a dry run, as a dry run under an override on a
  result that is not ready, and for real; the tool result, `fetch`, and the audit row; a dry run of a write as a control. Status:
  done. Unmodified code: 10 failed (the dry runs, `expected { status: 'dispatched', ... }`), 6 passed (the real reads and the write).
- [x] 2.5 Existing pins of the old word updated: `dispatch-intent-override-audit.test.ts` (a dry run with an override on a read is
  recorded as `dry_run`), `intent-resolution-ai-only-dispatch-gate.test.ts` (`overrideStatus: 'dry_run'` and its comment). Status:
  done. Unmodified code: 2 failed / 114 passed and 1 failed / 83 passed, each `expected 'dispatched' to be 'dry_run'`.
- [x] 2.6 `tests/integration/tools/dispatch-intent-no-bearer-in-response.test.ts`: the dry-run read case now asserts
  `status: 'dry_run'` (it left the status unasserted because of this quirk). Status: written; runs in CI only (no local cluster
  this round).

## 3. Implement (green)

- [x] 3.1 `src/tools/intent-reasoning-summary.ts`: `isReadOrDestructive` reads `getOperationMeta(operation)?.safetyClass` and falls
  back to the label; `buildReasoningSummary` uses it (D1). Status: done.
- [x] 3.2 `src/tools/operation-dispatcher.ts`: `dispatchRead` returns `status: 'dry_run'`, reason `READ_DRY_RUN`, with the same
  request, when `dryRun` is set (D2). Status: done.
- [x] 3.3 Run each file of section 2 alone. Status: done, all green: 121, 96, 37, 16, 116, 84.

## 4. Mutation checks

- [x] 4.1 Revert or weaken each fix and see a test fail, then restore it. Status: done, all six killed.
  - M1a label only (the old rule): reasoning-status 38 failed, core-fields 3 failed.
  - M1b no label fallback (`?? 'unknown'`): reasoning-status 4 failed (the uncatalogued `read`/`destructive` rows).
  - M1c label OR catalogue (alternative D1 b): reasoning-status 8 failed (the writes labelled `read`/`destructive`).
  - M2a the dry-run branch never taken (the old code): dispatcher 8, handler 10, override-audit 2, ai-only gate 1 failed.
  - M2b `dry_run` with the old reason: dispatcher 8, handler 5 failed.
  - M2c a real read also reported `dry_run`: dispatcher 11, handler 5 failed.

## 5. Regression and checks

- [x] 5.1 Every existing unit test file that reaches the changed code (imports `intent-reasoning-summary`, `operation-dispatcher`,
  `handleResolveIntentTool`, `handleDispatchIntentTool`, `dispatchOperation`, one of the shared harnesses, or the reason-literal
  scan in `bound-ai-text`), each run alone. Status: done, 52 files, 3218 tests passed, none failed.
- [x] 5.2 `npm run build`, `npm run lint`: clean. `npm run typecheck:tests`: 78 errors, the baseline.
- [x] 5.3 `openspec validate summary-uses-catalogue-class-and-dry-run-status --strict`.

## 6. Docs, changelog, review

- [x] 6.1 `docs/analysis/intent-resolution-pipeline.md`: the dispatch paragraph (a dry run is `dry_run` for every class) and the
  reasoning rules (the catalogue class decides).
- [x] 6.2 `changelog.d/285-summary-catalogue-class-and-dry-run-read-status.bugfix.md`.
- [x] 6.3 Cross-Agent Review (`type: code`), every finding resolved; PR opened with "Closes #285" and the CI result. Status (archive, #306): done; PR #290 (Closes #285) records the Codex review with no actionable findings and CI run 47172863728 passing 18/18 jobs with no re-runs. Merged as `f5ab31b3`.
