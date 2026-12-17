## Why

A knowledge-base cutover can stop with two versions of one `uri` active, and nothing repairs it until someone happens to ingest that same `uri` again. In the meantime search can return chunks of both versions (GitHub issue #242, item 2, third bullet). Three ways into that state are on `main` today:

- The cutover of an ingest cannot finish: the fresh re-read of the `uri` fails, or the retire of a lower active version fails. The ingest still returns success (accepted in design D2 and in the Risks of `guard-concurrent-kb-ingest-versions`, PR #255), so the caller never learns of it and no retry follows.
- The superseded writer of #255 could not retire its own chunks (`retired: false`).
- A writer died half way: the runner deletes a timed-out ingestion Job (#247) and the worker exits on `SIGTERM`, so a stopped writer is routine, not exotic. It leaves its claimed version partly stored and active next to the previous complete version.

The ingest path cannot repair these by itself: a retry inside the ingest does nothing for a writer that is already dead, and the next ingest of the `uri` may be days away or never.

## What Changes

- A **reconciler** makes such a `uri` converge to exactly one active version: the highest version that is **complete** (the definition of #255's design D2: the number of distinct chunk indexes stored for the version equals its `totalChunks`) and still has an active chunk. It sets to `retired` every other active chunk of the `uri` except those of a version that may still be being written. It never deletes a point and never sets a chunk to `active`.
- A version that is **not complete** is retired only when it is old enough to be presumed dead: its `ingestedAt` is more than a grace period in the past (default 1 hour, configurable). A younger incomplete version, or one whose age is unknown, is left alone, so a concurrent claimer of #255 is not disturbed and an incomplete version never wins.
- The reconciler runs as a **periodic sweep**: a new Kubernetes CronJob of the existing server image, every 15 minutes by default, following the pattern of the audit-retention CronJob. The sweep lists the non-retired chunks of the knowledge base, finds the uris that have two or more non-retired versions, and reconciles each of those from a fresh read. It is idempotent and safe to run twice at once, a failure for one `uri` is logged with `requestId` and `uri` and does not stop the sweep, and a dry-run switch reports what it would retire without writing.
- The ingest path is **not changed in behavior**: the ingest never calls the reconciler, so a reconciler failure cannot turn a successful ingest into an error. Two small, behavior-preserving refactors make one definition of "complete" and one per-uri read available to both: the completeness test inside `findSupersedingVersion` becomes an exported `isVersionComplete`, and `queryChunksByUri` becomes a thin wrapper over a generic filtered read.
- No REST path, request body, response shape or MCP tool schema changes, and no plugin tool is added or changed. The chart gains a `knowledgeReconcile` values block and one template.

Out of scope (recorded in the design's Open Questions, not implemented): **retention or garbage collection of retired versions.** It needs an owner decision on how many versions to keep, for how long and what rollback needs. The design records the options and the growth data readable from the code. The pull request says `Refs #242`, not `Closes`, because retention stays open.

## Capabilities

### New Capabilities

- `knowledge-cutover-reconciliation`: what the reconciler retires and never retires, how "complete" and "possibly still being written" are decided, its idempotency, concurrency and failure containment, the sweep that finds the uris, and the CronJob that runs it.

### Modified Capabilities

None. The behavior of `okf-document-lifecycle-versioning` and `knowledge-ingest-concurrency` (the latter still in the unarchived change `guard-concurrent-kb-ingest-versions`) is not changed, so this change adds a capability and does not edit theirs.

## Impact

- Code: `src/core/knowledge-cutover-reconciler.ts` (new: the pure plan, the per-uri reconcile, the sweep), `src/jobs/knowledge-reconcile-worker.ts` (new: the CronJob entry point), `src/core/knowledge-ingestion.ts` (export `isVersionComplete`, `chunkVersion`, `chunkLifecycleState`, the plugin and collection constants; `queryChunksByUri` delegates to a generic filtered read; no behavior change).
- Chart: `charts/templates/kb-reconcile-cronjob.yaml` (new), `charts/values.yaml` (`knowledgeReconcile`).
- Tests: `tests/unit/core/knowledge-cutover-reconciler.test.ts`, `tests/unit/jobs/knowledge-reconcile-worker.test.ts`, `tests/unit/helm/kb-reconcile-cronjob.test.ts`, a shared stateful fake in `tests/unit/core/_helpers/`, and the existing `knowledge-ingestion*.test.ts` files re-run unchanged to show the refactors did not move behavior. No integration test is added (see design D9).
- Docs: `docs/knowledge-ingestion-architecture.md` and `docs/troubleshooting.md` (the "there is no reconciler" statements are replaced), `changelog.d/242-reconcile-stuck-kb-cutover.feature.md`.
- Interfaces: none. No REST path, request body, success or error shape, MCP tool schema or plugin tool schema changes.
- Operations: one more CronJob, enabled by default, retire-only, no RBAC, no new image, no new dependency. Plugin-first deploy order stays safe (design D8): no plugin change, and the reconciler uses only plugin tools that every plugin version since lifecycle versioning has.
