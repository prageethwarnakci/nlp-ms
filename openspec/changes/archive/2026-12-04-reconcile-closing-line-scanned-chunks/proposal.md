## Why

GitHub issue #315 collects four small gaps found by #297 (PR #298) and #305 (PR #310):

1. The cutover reconcile worker's closing log line (`Knowledge cutover reconcile complete`) carries the counts and chunk totals of the summary, but not `scannedChunks`, although the summary has it and the JSON line on stdout carries it.
2. The comment above the plugin's `storeIfAbsent` says that a database-side insert-only write (Qdrant 1.17+) "would replace the body of this function and nothing else". PR #298 measured Qdrant 1.17.1: `update_mode: "insert_only"` is honoured, but its response does not say whether the point was created, so it cannot replace the body alone.
3. The chart's comment on `knowledgeReconcile.dryRun` says a dry run counts what it would retire as `wouldConverge`, and does not mention the chunk total `chunksWouldRetire` that #297 added.
4. The integration-test helper that keeps the replaced nlp-ms pod's log reports a pod listing that hit its time bound as "kubectl could not run: spawnSync kubectl ETIMEDOUT", which reads as if kubectl were missing.

## What Changes

- **Worker:** the closing log line carries `scannedChunks`, with the summary's value, beside every key it has. The JSON line on stdout and the exit status are unchanged.
- **Helper:** a pod listing that hits its time bound is reported as a timeout, with the bound, in the note the helper writes. A new optional `listingTimeoutMs` (default 70 s, the bound it has today) lets the unit test reach that case quickly. Every other note, and the rule that the helper never throws or prints, are unchanged.
- **Comments only:** the plugin's `storeIfAbsent` comment and the chart's `dryRun` comment say what the code does and what PR #298 measured.
- **Docs:** `docs/troubleshooting.md`'s check run is re-run against the changed code, and the note that the closing line carries every count "except `scannedChunks`" is corrected.
- Unchanged: what the reconciler retires and reports, the JSON summary line, every per-`uri` result, the plugin's behaviour, the chart's defaults, the pinned Qdrant version, every REST path and body, every MCP tool schema.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `knowledge-cutover-reconciliation`: the requirement "The worker's closing log line carries the unchanged count and the dry run's chunk total" lists the keys of the closing line, so it is modified to add `scannedChunks` and a scenario for it (design D1).

`ci-failure-diagnostics` is not modified (design D3).

## Impact

- Code: `src/jobs/knowledge-reconcile-worker.ts` (the closing log line); `tests/integration/tools/helpers/outgoing-pod-log.ts` (the listing's timeout note and an optional bound).
- Comments: `packages/agentic-tools/src/qdrant/operations.ts` (above `storeIfAbsent`), `charts/values.yaml` (`knowledgeReconcile`).
- Tests: `tests/unit/jobs/knowledge-reconcile-worker.test.ts`, `tests/unit/ci/outgoing-pod-log.test.ts`. No integration test (design D4).
- Docs: `docs/troubleshooting.md` (the reconciler's check run and the note under it); changelog fragment `changelog.d/315-reconcile-closing-line-scanned-chunks.misc.md`.
- Interfaces: the closing log line gains one key. No key is removed or renamed. No REST, MCP tool schema, plugin behaviour or chart default change.
- Operations: none. No migration; a revert restores the old output.
