Execution order (one session, one worktree; targeted test runs only, each file on its own, never the full unit or integration suites; tests are written and seen RED before any implementation file is edited):

- Group 2 (tests, RED) before group 3 (implementation) before group 4 (docs) and group 5 (verification), then group 6 (review and pull request).

## 1. Setup

- [x] 1.1 Work in `/home/prageeth/workspaces/nlp-ms-dispatch-issue-297-reconciler-totals` on branch `agent/dispatch-issue-297-reconciler-totals`, based on `main` at `ea4953af`, clean `git status`, dependencies installed (`npm ci`), `.agent-reviews` linked (`scripts/link-agent-reviews.sh`)
- [x] 1.2 Every reader of the summary and of the closing log line found (design Context): the reconciler, the worker, their two unit-test files, two docs; no script, workflow, chart template, alert or integration test reads them, and no test compares the whole summary
- [x] 1.3 Qdrant v1.17.1 measured in a throwaway container and the container and image removed (design, table N1 to N8)
- [x] 1.4 `openspec validate reconciler-dry-run-totals --strict` passes before any implementation starts

## 2. Tests first (RED)

- [x] 2.1 `tests/unit/core/knowledge-cutover-reconciler.test.ts`: a dry run over two stuck uris totals their `chunksToRetire` in `chunksWouldRetire`; a normal run has `chunksWouldRetire: 0` while its result carries `chunksToRetire`; a dry run's `skipped` and `unchanged` uris add nothing (a dry run whose uri read fails is pinned in 2.2, through the worker)
- [x] 2.2 `tests/unit/jobs/knowledge-reconcile-worker.test.ts`: the dry-run JSON line has `chunksWouldRetire` and `unchanged`, the closing log line carries `unchanged` and `chunksWouldRetire` beside every key it had, the exit status is 0; the normal-run closing line has `unchanged: 0` and `chunksWouldRetire: 0`; a failed uri in a dry run exits 1 with `chunksWouldRetire: 0`
- [x] 2.3 Run each changed test file alone and record RED for the right reason (an assertion, not a missing import): `knowledge-cutover-reconciler` 4 failed / 46 passed, `knowledge-reconcile-worker` 3 failed / 18 passed

## 3. Implementation

- [x] 3.1 `src/core/knowledge-cutover-reconciler.ts`: `ReconcileSummary.chunksWouldRetire` and its sum over the `would-converge` results
- [x] 3.2 `src/jobs/knowledge-reconcile-worker.ts`: the closing log line carries `unchanged` and `chunksWouldRetire`; verify 2.1 and 2.2 GREEN: `knowledge-cutover-reconciler` 50 passed, `knowledge-reconcile-worker` 21 passed
- [x] 3.3 Mutation checks: drop the `would-converge` filter (sum every result); sum `chunksRetired` instead of `chunksToRetire`; zero the total; filter on `converged` instead of `would-converge`; drop `unchanged` from the closing line; drop `chunksWouldRetire` from the closing line; log `unchanged` from another count; each must turn a test RED; restore (7 mutants, 7 killed)

## 4. Documentation and changelog

- [x] 4.1 `docs/troubleshooting.md`: the check run re-run against the changed code (real output), the note under it, and a `chunksWouldRetire` row in the summary table; `docs/knowledge-ingestion-architecture.md`: the summary table
- [x] 4.2 `openspec/changes/audit-accepted-dispatch-overrides/specs/dispatch-override-audit/spec.md`: the bracketed example says `dry_run` (design D4); nothing else in that folder
- [x] 4.3 `openspec/changes/guard-concurrent-kb-ingest-versions/design.md`: the Open Question corrected with the measurement, and a dated note after D5's sentence (design D4)
- [x] 4.4 `changelog.d/297-reconciler-dry-run-chunk-total.feature.md`

## 5. Verification

- [x] 5.1 Each changed or related test file alone: `knowledge-cutover-reconciler` 50, `knowledge-reconcile-worker` 21, `knowledge-lifecycle-interleavings` 28, `knowledge-lifecycle-delete-interleavings` 19, all passing
- [x] 5.2 `npm run build`, `npm run lint` clean; `npm run typecheck:tests` 78, not above its baseline of 78
- [x] 5.3 `openspec validate reconciler-dry-run-totals --strict` passes, and so do the two changes edited in 4.2 and 4.3

## 6. Review and pull request

- [x] 6.1 Pull request `feat(knowledge): ...` with "Closes #297", the changelog fragment and the Cross-Agent Review request opened together; `codex exec ... < /dev/null`, or the `reviewer` subagent if it fails (said in the PR): PR #298; Codex (`gpt-5.6-terra`, medium) answered APPROVE with no findings
- [x] 6.2 Every review finding answered; CI result recorded in the PR body; the state of PR #290 recorded; not merged Status (archive, #306): done; PR #298 (`Closes #297`) records the Codex review APPROVE with no findings, CI runs 47220115319 and 47229038368 passing 18/18 jobs with no re-runs, and the state of PR #290 (merged as `f5ab31b3`). Merged as `bb837a13`.
