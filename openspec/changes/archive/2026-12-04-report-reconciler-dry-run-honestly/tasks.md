Execution order (one session, one worktree; targeted test runs only, each file on its own, never the full unit or integration suites; tests are written and seen RED before any implementation file is edited):

- Group 2 (tests, RED) before group 3 (implementation) before group 4 (docs) and group 5 (verification), then group 6 (review and pull request).

## 1. Setup

- [x] 1.1 Work in `/home/prageeth/workspaces/nlp-ms-dispatch-issue-279-dryrun-status` on branch `agent/dispatch-issue-279-dryrun-status`, based on `main` at `6739867b`, clean `git status`, dependencies installed (`npm ci`), `.agent-reviews` linked (`scripts/link-agent-reviews.sh`)
- [x] 1.2 Every reader of the status and of the summary found (design Context): the reconciler, the worker, three unit-test files, two docs, the chart comment; no script, workflow, alert or integration test reads them
- [x] 1.3 `openspec validate report-reconciler-dry-run-honestly --strict` passes before any implementation starts

## 2. Tests first (RED)

- [x] 2.1 `tests/unit/core/knowledge-cutover-reconciler.test.ts`: a dry run of a stuck uri has the status `would-converge` and not `converged` (`reconcileKnowledgeUri`); the dry-run sweep counts `wouldConverge: 1`, `converged: 0`, `chunksRetired: 0`; a dry-run sweep over a stuck uri, a uri whose winner is partly retired and a uri with a young incomplete version counts `would-converge`, `skipped` (`winner-partly-retired`) and `unchanged` one each; the real-run summary asserts `wouldConverge: 0`
- [x] 2.2 `tests/unit/jobs/knowledge-reconcile-worker.test.ts`: the dry-run line has `wouldConverge: 1`, `converged: 0`, its `results` entry says `would-converge`, the closing log line carries `wouldConverge: 1`, the exit status is 0; the real-run line has `wouldConverge: 0`; a failed uri in a dry run still exits 1 and prints `failed: 1`
- [x] 2.3 Run each changed test file alone and record RED for the right reason (an assertion, not a missing import): `knowledge-cutover-reconciler` 4 failed / 45 passed, `knowledge-reconcile-worker` 3 failed / 17 passed

## 3. Implementation

- [x] 3.1 `src/core/knowledge-cutover-reconciler.ts`: `'would-converge'` in `UriReconcileStatus`, the dry-run branch returns it, `ReconcileSummary.wouldConverge` and its count in the summary
- [x] 3.2 `src/jobs/knowledge-reconcile-worker.ts`: the closing log line carries `wouldConverge`; verify 2.1 and 2.2 GREEN: `knowledge-cutover-reconciler` 49 passed, `knowledge-reconcile-worker` 20 passed
- [x] 3.3 Mutation checks: revert the dry-run return to `converged`; zero the `wouldConverge` count; count `would-converge` into `converged`; make a real run's success report `would-converge`; drop `wouldConverge` from the worker's closing log; report a dry-run `uri` with nothing to retire as `would-converge`; each must turn a test RED; restore (6 mutants, 6 killed)

## 4. Documentation and changelog

- [x] 4.1 `docs/troubleshooting.md`: the check run re-run against the changed code (real output), the note under it, and a `wouldConverge` row in the summary table; `docs/knowledge-ingestion-architecture.md`: the `converged` / `wouldConverge` rows of the summary table; `charts/values.yaml`: the comment above `knowledgeReconcile`
- [x] 4.2 `openspec/changes/guard-concurrent-kb-ingest-versions/design.md:11`: the sentence corrected, with a dated note pointing to `make-kb-lifecycle-flips-conditional/design.md` (M1 to M2), stating that #255's decision stands (design D4)
- [x] 4.3 `changelog.d/279-reconciler-dry-run-status.bugfix.md`

## 5. Verification

- [x] 5.1 Each changed or related test file alone: `knowledge-cutover-reconciler` 49, `knowledge-reconcile-worker` 20, `knowledge-lifecycle-interleavings` 28, `knowledge-lifecycle-delete-interleavings` 19, all passing. `kb-reconcile-cronjob` (helm) cannot run on this host (`helm` is not installed, `spawnSync helm ENOENT`); the chart edit is a comment, and the parsed `values.yaml` is identical to `main`'s; CI runs it
- [x] 5.2 `npm run build`, `npm run lint` clean; `npm run typecheck:tests` not above its baseline of 78
- [x] 5.3 `openspec validate report-reconciler-dry-run-honestly --strict` passes

## 6. Review and pull request

- [x] 6.1 Pull request `fix(knowledge): ...` with "Closes #279", the changelog fragment and the Cross-Agent Review request opened together; `codex exec ... < /dev/null`, or the `reviewer` subagent if it fails (said in the PR): PR #287; Codex (`gpt-5.6-terra`, medium, per the CLI header) answered APPROVE with no findings
- [x] 6.2 Every review finding answered; CI result recorded in the PR body; not merged Status (archive, #306): done; PR #287 (`Closes #279`) records the Codex review APPROVE with no actionable findings and CI run 47172769227 on `b7f069a7` passing 18/18 jobs with no re-runs. Merged as `9371f983`.
