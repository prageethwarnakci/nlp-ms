## Why

GitHub issue #297 collects four small gaps found by the units of #279 (PR #287) and #285 (PR #290):

1. The cutover reconciler's dry-run summary has a `wouldConverge` count but no total of the chunks the run would retire. Each `would-converge` entry carries `chunksToRetire`, so an operator who reviews a dry run before the first real deploy adds them up by hand.
2. The worker's closing log line (`Knowledge cutover reconcile complete`) carries `converged`, `wouldConverge`, `skipped` and `failed` but not `unchanged`, although the JSON summary line has it.
3. The unarchived spec of `audit-accepted-dispatch-overrides` gives, in brackets, `dispatched` as the audit `outcome` of a dry run of a read. #285 (PR #290) makes a dry-run read return `dry_run`, so the example is wrong once that merges.
4. The design of #255 (`guard-concurrent-kb-ingest-versions`) assumes that Qdrant 1.17's insert-only upsert would make its version claim one conditional call. That needs a response that says whether the call created the point. #263 measured that v1.15.5's responses do not say; no one had measured 1.17.

## What Changes

- **Reconciler summary:** a new key, `chunksWouldRetire`, the sum of `chunksToRetire` over the `uri`s with the status `would-converge`. It is in every summary: in a dry run it is the number of chunks the run would retire, and in a normal run it is 0 (a normal run counts what it wrote in `chunksRetired`). Every existing key stays, with the same value.
- **Worker:** the closing log line carries `unchanged` and `chunksWouldRetire` beside the counts it has. The JSON summary line carries `chunksWouldRetire` through the summary. The exit status is unchanged.
- **Docs:** `docs/troubleshooting.md` (the check run re-run against the changed code, the note under it and the summary table) and `docs/knowledge-ingestion-architecture.md` (the summary table).
- **#285's example:** the bracketed example in `openspec/changes/audit-accepted-dispatch-overrides/specs/dispatch-override-audit/spec.md` says `dry_run`. Nothing else in that folder changes.
- **#255's Open Question:** measured on a throwaway `qdrant/qdrant:v1.17.1` container. The insert-only upsert is honoured, but its response is the same whether it created the point or not, so it cannot be the whole claim. The Open Question, and the sentence of D5 that made the assumption, are corrected with the measurement. The pinned Qdrant version is not changed.
- Unchanged: what a real run retires, its order, guard and safety rules (#242, #263, #278), the scan and its paging (#266, #268), every per-`uri` status, every REST path and body, every MCP tool schema, every plugin tool, the chart.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `knowledge-cutover-reconciliation` (from the unarchived change `reconcile-stuck-kb-cutover`, merged in #262): two ADDED requirements, one for the summary's `chunksWouldRetire` and one for the worker's closing log line. Neither existing requirement about the summary is modified, because each is already modified by another unarchived change (design D3). Archive order: after `reconcile-stuck-kb-cutover`, which creates the capability; any order relative to `page-the-cutover-reconciler-scan` and `report-reconciler-dry-run-honestly`.

## Impact

- Code: `src/core/knowledge-cutover-reconciler.ts` (`ReconcileSummary` and the summary it returns), `src/jobs/knowledge-reconcile-worker.ts` (the closing log line).
- Tests: `tests/unit/core/knowledge-cutover-reconciler.test.ts`, `tests/unit/jobs/knowledge-reconcile-worker.test.ts`. No integration test (design D5).
- Docs: `docs/troubleshooting.md`, `docs/knowledge-ingestion-architecture.md`; one bracketed example in `openspec/changes/audit-accepted-dispatch-overrides/specs/dispatch-override-audit/spec.md`; D5 and the Open Questions of `openspec/changes/guard-concurrent-kb-ingest-versions/design.md`; changelog fragment `changelog.d/297-reconciler-dry-run-chunk-total.feature.md`.
- Interfaces: the worker's JSON summary line gains one key; its closing log line gains two. No key is removed or renamed. No REST, request body, MCP tool schema, plugin or chart change.
- Operations: none. No migration; a revert restores the old output.
