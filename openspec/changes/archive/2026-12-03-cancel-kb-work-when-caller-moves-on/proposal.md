## Why

Two knowledge-base paths keep working after the caller has been told the outcome (GitHub issue #242, items 1 and 3). When the wait for an ingestion Job fails or times out, the caller gets an error while the Job may still be running and can still write to the knowledge base. When the reranking call times out, the search moves on but the provider call keeps running and keeps costing money. Both were recorded as deferred gaps in archived designs and had no issue until #242.

## What Changes

- When the wait for an ingestion Job ends in a timeout, or because a status query failed, the runner deletes the Job (best-effort) before it throws, so a still-running Job can no longer write to the knowledge base. A Job that has already reported the `Failed` condition is not deleted. The thrown error is unchanged, and a delete that fails is logged and never replaces the original error.
- The ingestion worker exits at once on `SIGTERM` (code 143). It is the container's PID 1 and had no handler, so a deleted Job's pod kept running for the 30 second grace period and a healthy ingest could finish writing after the caller got its error; this makes the delete effective.
- When the reranking call times out, the in-flight provider call is aborted. `AIProvider.sendMessage` gains an optional `abortSignal` option, forwarded by the Vercel and Host providers. The fail-open contract (`rerankCandidates` returns `null`, never throws) and `RERANK_TIMEOUT_MS` are unchanged.
- The "Not determined" question of #242 (can two concurrent PUTs of the same uri derive the same version number) is answered with a read of the version-counter code and a deterministic concurrent-ingest unit test. The test characterizes the behavior it finds. If that behavior is a defect it is recorded as a new GitHub issue and is not fixed here.
- No MCP tool schema, REST API path or response shape changes. No plugin change: `kubectl_exec_command` already allows `delete`, and the chart ClusterRole already grants it.

Out of scope (non-goals): issue item 2, that is retention or garbage collection of retired versions, a concurrent-writer guard for two PUTs of the same uri, and a reconciler for a cutover that stopped with two versions active. These need owner decisions and stay open under #242, so the pull request says `Refs #242`, not `Closes`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `knowledge-ingestion-job-wait`: adds the requirement that the ingestion Job is deleted, best-effort, when the wait ends in a timeout or a failed status query, and is not deleted on the `Failed` condition or on success; adds that the worker exits at once on `SIGTERM`; amends the stated worst-case delay of the timeout error from 95 to 125 seconds.
- `okf-hybrid-reranking`: adds the requirement that the in-flight provider call is aborted when the rerank timeout elapses, with the fail-open behavior unchanged.

## Impact

- Code: `src/core/knowledge-ingestion-job.ts` (cancel helper and its call site), `src/tools/knowledge-rerank.ts`, `src/core/ai-provider.interface.ts`, `src/core/providers/vercel-provider.ts`, `src/core/providers/host-provider.ts`, `src/core/providers/noop-provider.ts`, `src/jobs/knowledge-ingest-worker.ts` (the `SIGTERM` handler).
- Tests: `tests/unit/core/knowledge-ingestion-job.test.ts`, `tests/unit/tools/manage-knowledge-rerank.test.ts`, provider unit tests, one new concurrent-ingest unit test, and the scoped integration files for the knowledge Job path.
- Docs: `docs/troubleshooting.md`, `docs/knowledge-ingestion-architecture.md`.
- Interfaces: `AIProvider.sendMessage` gets an optional parameter (additive, no existing caller or test double changes). MCP and REST schemas are untouched.
- Operations: the plugin's service account already holds `delete` on Jobs, so no RBAC change.
