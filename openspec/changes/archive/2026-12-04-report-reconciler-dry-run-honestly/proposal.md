## Why

In a dry run the cutover reconciler writes nothing, but it reports each `uri` it would fix with the status `converged` and counts it in the summary's `converged` (GitHub issue #279). The same word means "written" in a normal run, so a reader of the summary line has to notice `dryRun: true` elsewhere in the line to know that nothing changed. A local Kind run of `main` on 2026-12-03 logged `"converged":1` beside `"chunksRetired":0` in a dry run.

The issue also records a wrong sentence in the design of #255 (`openspec/changes/guard-concurrent-kb-ingest-versions/design.md:11`): it says conditional updates arrived in Qdrant 1.16 and are not available on the pinned `v1.15.5`. #263 measured `v1.15.5` and found `update_filter` honoured there; only the insert-only `update_mode` is 1.17 and is silently ignored on 1.15.5.

## What Changes

- **Reconciler:** a `uri` that a dry run would retire down to its winner gets a new status, `would-converge`, instead of `converged`. `converged` keeps one meaning: the run wrote the retires. Every other status a dry run reports (`unchanged`, `skipped`, `failed`) is unchanged.
- **Summary:** the summary gains a `wouldConverge` count, present in every run (zero in a normal run). Every existing key stays. In a dry run `converged` is now zero; it used to count the `uri`s that would be retired.
- **Worker:** the closing log line (`Knowledge cutover reconcile complete`) carries `wouldConverge`. The JSON summary line carries it through the summary. The exit status is unchanged: a dry run that would retire something exits 0.
- **Docs:** `docs/troubleshooting.md` (the check run, re-run, and the note under it) and `docs/knowledge-ingestion-architecture.md` (the summary table) describe the new status and count. The chart's `knowledgeReconcile` comment says where a dry run's plan is counted.
- **#255's design:** the wrong sentence is corrected with a pointer to #263's measurements, and states that #255's decision stands.
- Unchanged: what a normal run retires, the reconciler's scan and paging (#266), its per-`uri` reads and its guard (#263, #278), every REST path and body, every MCP tool schema, every plugin tool, the chart's values and rendering.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `knowledge-cutover-reconciliation` (from the unarchived change `reconcile-stuck-kb-cutover`, merged in #262): the requirement "A dry run reports the plan and writes nothing" gains the `would-converge` status and the `wouldConverge` count. The requirement "The sweep finds the uris that need reconciling and reports what it did", which `page-the-cutover-reconciler-scan` also modifies, is left as it is (design D3). Archive order: `reconcile-stuck-kb-cutover`, then `page-the-cutover-reconciler-scan`, then this change.

## Impact

- Code: `src/core/knowledge-cutover-reconciler.ts` (the status type, the dry-run return, the summary), `src/jobs/knowledge-reconcile-worker.ts` (the closing log line).
- Tests: `tests/unit/core/knowledge-cutover-reconciler.test.ts`, `tests/unit/jobs/knowledge-reconcile-worker.test.ts`. No integration test (design D5).
- Docs: `docs/troubleshooting.md`, `docs/knowledge-ingestion-architecture.md`, the comment above `knowledgeReconcile` in `charts/values.yaml`, one sentence of `openspec/changes/guard-concurrent-kb-ingest-versions/design.md`; changelog fragment `changelog.d/279-reconciler-dry-run-status.bugfix.md`.
- Interfaces: the worker's JSON summary line gains one key and, in a dry run, reports `converged: 0`. No REST, request body, MCP tool schema or plugin change.
- Operations: none. No migration; a revert restores the old output.
