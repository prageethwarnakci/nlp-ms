## Context

What the code does on `main` at `48e17631`:

- `manageKnowledge`'s Job-mode branch calls `runKnowledgeIngestionJob` once per request (`src/tools/manage-knowledge.ts:281`). It is the only caller. REST `POST` and `PUT /api/v1/knowledge` reach it through the `manageKnowledge` handler (`src/interfaces/rest-api.ts:1597`). The git-sync worker ingests in process with `ingestKnowledgeDocument` (`src/jobs/knowledge-git-sync-worker.ts:158`), not through a Job.
- The runner builds the Job manifest (`src/core/knowledge-ingestion-job.ts:1229`), submits it (`:1237`), waits for it (`:1256`, 600 s by default, polled every 5 s: `:553-554`), then reads the pod and its log and parses the result (`:1263-1321`). A wait that ends without a result deletes the Job (`cancelKnowledgeIngestionJob`, `:1179`).
- Nothing counts or limits the Jobs: no semaphore or counter in `manage-knowledge.ts`, the runner or `rest-api.ts`, and the chart renders no ResourceQuota or LimitRange (`charts/templates/`).
- A Job asks for 50m CPU and 128Mi and may use 500m and 1Gi (`knowledge.ingestionJob.resources`, `charts/values.yaml:415-422`). The chart's own comment says ingests can run in parallel and that a Job the scheduler cannot place waits inside the ingest's 600 s timeout (`charts/values.yaml:410-411`).
- Controlled errors of this path today: `KnowledgeIngestionConflictError`, answered 409 (`src/tools/manage-knowledge.ts:294-308`, `src/core/knowledge-ingest-conflict.ts:175-179`), and `KnowledgeIngestionRequestRefusedError`, code `INVALID_CONTENT`, answered 400 (`manage-knowledge.ts:309-324`, `knowledge-ingest-conflict.ts:180-194`). `PLUGIN_UNAVAILABLE` is a 503 (`rest-api.ts:1587-1594`).
- Precedent for a per-pod cap: `mcp.maxSessions` becomes `MCP_MAX_SESSIONS`, an `initialize` past it is refused with 503 and `Retry-After` (`src/interfaces/mcp.ts:768-782`, `src/interfaces/mcp-session-limits.ts:31`), and the chart checks the value with `nlp-ms.wholeNumber` (`charts/templates/deployment.yaml:261`, `:367-368`).
- The integration suite runs up to 30 test workers and 10 concurrent tests per file (`vitest.integration.config.ts`), and `tests/integration/tools/manage-knowledge.test.ts` is a `describe.concurrent` file that ingests from many of its tests against the one server of the cluster. The runner installs the chart at `tests/integration/infrastructure/run-integration-tests.sh:1302-1325`.

## Goals / Non-Goals

**Goals**
- A server process waits on at most N ingest Jobs at once, N set in the chart. The ingest over N is refused at once with a controlled, retryable error, before any Job is created. The unit is the ingests the process is waiting on, not the Job objects of the cluster (D1 and the Risks say what that leaves out).
- A slot is released on every way out of the guarded region: success, a failed Job, a timeout, any exception.
- A request that is wrong in itself is still answered with its own error (400) when the server is full.
- The bound, its unit (per server replica) and the other two ways to bound the Jobs are documented.

**Non-Goals**
- A `ResourceQuota` rendered by the chart (option 2 of D1), a queue or a wait for a free slot, and any count shared between replicas.
- Any change to the git-sync worker or the KB-reconcile, audit-retention and migrate Jobs: they do not go through the runner.
- Fairness between callers, metrics, and any other finding of the audit of #584.

## Decisions

### D1. Three options for the bound; this change builds the first

The issue (#621) leaves the choice to a human. The owner has not made it, so the change is built, reviewed and left unmerged until the owner answers. The options, and what each does:

1. **A server-side cap**: a counter around the runner, value `knowledge.ingestionJob.maxConcurrent`, the next ingest refused with a controlled error. *Effect:* a server process waits on at most N ingest Jobs, so, while those are the only ingest Jobs running, at most N x 1Gi of memory limit and N x 128Mi of requests per replica; the refusal is immediate, retryable and the same on REST and MCP; only ingest Jobs are counted. *Cost:* the bound is on the ingests the process is waiting on, not on the Job objects of the cluster (review CR-001, CR-002). A Job the process has stopped waiting on is not counted: one whose wait ended without a result (the process asks for its deletion, best-effort and without waiting for its pod to end, `--wait=false`; a deletion that fails leaves it running), one whose submit answer was lost (the process never learns that it exists), and every Job of a process that has restarted. The Job has no deadline of its own, because its manifest sets only `backoffLimit` and `ttlSecondsAfterFinished` (`src/core/knowledge-ingestion-job.ts:479-480`), and the 600 s timeout is enforced by the process's own wait loop, which a restart ends; so such a Job runs until it ends by itself. That was true before this change, and the cap does not make it worse, but it does not remove it either: the cap is backpressure on the server's own waits, and a bound on the objects is what option 2 gives. The count is also per process, so R replicas wait on up to R x N Jobs; it lives in memory, so a restarted pod starts at 0; and it is one more code path that must release on every exit (D2).
2. **A namespace `ResourceQuota` on `count/jobs.batch`** rendered by the chart. *Effect:* the API server bounds the Jobs of every replica together. *Why not:* the quota counts Job objects, not running ingests: the KB-sync, KB-reconcile, audit-retention and migrate Jobs of the release count with them, and so does every finished ingest Job until `ttlSecondsAfterFinished` deletes it (300 s by default), so a quota of 4 would refuse ingests while four finished Jobs wait for their TTL, and a sync Job could be refused because ingests fill it. A refused `kubectl apply` reaches the caller as a failed submit, a 500 `INGEST_ERROR` with the fixed text, not as a retryable answer. It also adds an object to the namespace that the release does not own today. Operators who want a cluster-wide bound can still add one; the documentation says how and what it counts. The chart does not render it.
3. **Guidance only**: set `knowledge.ingestionJob.resources.requests.memory` near the limit. *Effect:* the scheduler then places no more Jobs than the node's memory holds, so memory is no longer overcommitted by requests. *Why not alone:* it caps no count. A Job the scheduler cannot place stays Pending and its caller waits inside the 600 s timeout and then gets a 500 timeout error, not a retryable refusal, while the server still holds one request and one Job object per caller. A request equal to the limit also changes the scheduling of every deployment (1Gi per Job instead of 128Mi), so it cannot be the default. It stays in the documentation for nodes where overcommit matters, next to the cap.

Why 1: it is the only option that answers at once with a controlled, retryable error, bounds the ingests the server waits on (and only ingests, no other Job), adds no object, permission or dependency, and follows the repository's own precedent (`mcp.maxSessions`). Its limits (per replica, in memory, the ingests the server waits on and not the Job objects) are stated in the documentation, and option 2 stays open to any operator who needs the cluster-wide bound on the objects, which also counts a Job the server has stopped waiting on for as long as its object exists.

### D2. The guard sits in the runner, after the manifest is built, and covers the rest of the function

`runKnowledgeIngestionJob` takes a slot right after `buildKnowledgeIngestionJobManifest` returns (`knowledge-ingestion-job.ts:1229`) and releases it in a `finally` that wraps everything to the end of the function.

- *After the build*, because the build refuses a request that a Job cannot carry (`assertJobRequestWithinLimits`, `:540`): a request that is wrong in itself is answered `INVALID_CONTENT` (400) whether or not the server is full, and takes no slot.
- *Before the first plugin call*, so a refused ingest creates no Job and makes no call.
- *One synchronous step.* The check and the increment have no `await` between them, and Node runs one thread, so two requests cannot both take the last slot and no lock is needed. The slot is taken on the line before the `try`, with nothing between that can throw.
- *A `finally`* covers every way out: a return, an error thrown by the submit, the wait, the pod lookup, the log read or the parse, and a rejected plugin call. The release is idempotent (a second call does nothing), so a later edit cannot release twice and take the count below zero.
- *The slot is held for the Job's whole wait*, including the diagnostics and the deletion after a timeout (`waitForJobCompletion`, `:632-718`). A stuck Job keeps its slot until its wait ends: at most the timeout (600 s by default) plus the bound the job-wait spec gives for the diagnostics.
- *The slot is given back when the invocation ends, not when the Job's pod is gone* (review CR-001). After a timeout or a failed status query the runner asks for the Job's deletion (`cancelKnowledgeIngestionJob`, best-effort, `--wait=false`) and then gives the slot back, whether or not the deletion worked; a failed deletion is logged and never replaces the error, as before. Waiting for the pod to go would lengthen a failure path that is already slow (up to 125 s after a timeout, by the job-wait spec) and still cover only the deletions that succeed, and keeping the slot after a failed deletion would need state that outlives the invocation: a record of the Jobs left behind, and something to clear it. Counting the objects themselves is what option 2 does, and it is not built here. Two unit tests pin the failed deletion: the caller gets the original error and the slot is free.
- *Not in `manageKnowledge`.* A guard at the call (`manage-knowledge.ts:281`) would sit before the build, so a too-large request would be answered busy instead of 400 when the server is full, and a second caller of the runner would bypass it.

### D3. The value: `knowledge.ingestionJob.maxConcurrent`, default 4

- The chart renders it as `KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT` on the server container, named with the other `KNOWLEDGE_INGESTION_JOB_*` settings (`_TIMEOUT_SECONDS`, `_POLL_MS`, `_TTL_SECONDS`).
- It is a whole number of at least 1, a number or a string of digits, checked by `nlp-ms.wholeNumber` as `mcp.maxSessions` is. There is no "0 means off": a very large number lifts the cap in effect. A release upgraded with `--reuse-values` from before the key has no `maxConcurrent`; the chart reads it with `dig` and gets 4, as it does for `knowledge.ingestionJob.resources` (`deployment.yaml:336`). A null given for the key is the same state: Helm deletes a null for a key that has a default in the chart's `values.yaml`, so it reads as 4 and does not fail the render (checked with `--set`, `--set-json` and a values file).
- The server reads it at each ingest, as it reads the timeout and the poll interval (`knowledge-ingestion-job.ts:633-634`). A value that is not a plain positive integer (set outside the chart) is ignored: the default is used and one warning is logged per process, as `MCP_MAX_SESSIONS` does (`parsePositiveIntEnv`, `src/core/env-parse.ts`).
- *Why 4:* the ingests one replica waits on are at most 4Gi of memory limit (512Mi of requests) and 2 CPUs of limit (a Job it has stopped waiting on comes on top, D1), a size one node holds, and it still lets a loader run a few requests in parallel. It is a bound, not a measurement: no ingest's memory has been measured, as the chart already says of the Job's numbers. Raise it for larger nodes, lower it for smaller.

### D4. The refusal: `INGEST_BUSY`, 503, `Retry-After`, the same object on REST and MCP

- `KnowledgeIngestionBusyError extends KnowledgeIngestionJobError`, with `code = 'INGEST_BUSY'` and `details = { maxConcurrent, retryAfterSeconds }`, both whole numbers. The message is fixed: it names `knowledge.ingestionJob.maxConcurrent`, says that nothing was stored and no Job was created, and says to retry. No part of the request is in it.
- MCP: `manageKnowledge` returns `{ success: false, error: { message, code, operation: 'ingest', maxConcurrent, retryAfterSeconds } }`, the shape it returns for `INVALID_CONTENT`.
- REST: `classifyIngestFailure` maps the code to 503 and passes on the two numbers only, as it does for `INVALID_CONTENT`, and the handler sets `Retry-After`. 503 and not 429: the limit is the server's capacity across all callers, not a rate per caller, and 503 with `Retry-After` is what the MCP session cap answers.
- `Retry-After` is 30 seconds. It is a hint: a slot frees when any ingest of the replica ends, and an ingest takes seconds to minutes (a 5 s poll, a pod to start). It is not measured.
- *No queue, no wait.* A queue would hold the caller's request, and its connection, open for a time the server cannot bound better than the 600 s of a Job, and the ingress or the client would cut it first. The caller's retry is the queue.
- One `warn` line per refusal, written by `manageKnowledge` (the counter logs none), with the requestId, the cap and `retryAfterSeconds`; never the uri or the content. The count is not in it: at a refusal it equals the cap.
- OpenAPI: the 503 of `POST` and `PUT /api/v1/knowledge` documents both `PLUGIN_UNAVAILABLE` and `INGEST_BUSY`.

### D5. The integration deployment lifts the cap

The suite's 30 workers and the concurrent tests of `manage-knowledge.test.ts` would meet a cap of 4 and fail with 503s that say nothing about the change under test. `helm_install_nlp_ms` passes `--set knowledge.ingestionJob.maxConcurrent=100`. The refusal itself is covered by unit tests that run the real runner against a scripted plugin. An integration test of it would need Jobs held open on a cluster with a low cap, and with the default cap it would depend on timing (a Job ends in seconds), so there is none (Known limitation, stated in the PR).

## Risks / Trade-offs

[A caller that ran more ingests at once than N per replica gets 503s it did not get before] → The error is controlled and carries `Retry-After`; the value is one chart setting; the changelog, the API documentation and the troubleshooting page say so.

[The bound is per replica: R replicas wait on up to R x N ingests] → Documented, with the `ResourceQuota` recipe and what it counts as the cluster-wide bound.

[The count is in memory: a restart or a rollout starts at 0 while the old pod's Jobs still run] → Those Jobs run until they end by themselves: nothing stops them, because the 600 s timeout is enforced by the old process's wait loop, which a restart ends, and the Job has no `activeDeadlineSeconds` (review CR-002). The new process can wait on a full cap of its own while up to a cap of its predecessor's tracked Jobs, and any Job the predecessor had stopped waiting on, still run; this lasts until those end, and repeated restarts add up. Documented. A deadline on the Job would bound it, but it changes the Job manifest and the ValidatingAdmissionPolicy that pins the Job's shape (`charts/templates/job-admission-policy.yaml:235-238`), which is a change of its own, so it is not made here.

[A Job outlives the invocation that created it: its deletion failed or was only asked for, its submit answer was lost, or the server restarted] → The cap counts the ingests the server waits on, so such a Job is not counted. It runs until it ends by itself, as every Job did before this change, when nothing was counted at all (review CR-001). A deletion asked for with `--wait=false` leaves the pod its termination grace period, so for a moment a new Job and the old pod can both hold memory. Repeated failures of the cluster or the plugin can leave more such Jobs. Documented in the chart comment, the deployment guide, the API doc and the troubleshooting page. A bound on the objects themselves is a `ResourceQuota` (option 2), and a deadline on the Job is the change named above.

[A leaked slot would refuse every ingest until a restart] → The release is in a `finally`, which covers every exit of the guarded region; each plugin call has its own bound (the plugin client's 300 s timeout, the plugin's 30 s process limit), so no call waits forever; one unit test per way out (success, failed Job, timeout, a thrown error, a refused request).

[One caller can hold every slot until its ingests end] → A slot frees when its ingest ends, and the wait of an ingest is bounded by the timeout plus the diagnostics (the life of the Job itself is not: D1). There is no fairness between callers. The trust model is the one before the change: any holder of the token could already create unbounded Jobs.

[The integration suite meets the cap] → D5.

## Migration

No data or storage migration. An upgrade adds one environment variable to the server container, a pod-template change, so the server rolls. The default changes behaviour (a cap of 4 where there was none) and the documentation says so. Rolling back is a revert of the change, or setting the value above any burst; there is no state to undo.

## Open Questions

Which of the three options (D1)? The owner decides. If the owner picks option 2 or 3, this change is replaced by the matching one. The default of 4 is part of the question, and so is the unit of the bound: option 1 bounds the ingests the server waits on and leaves a Job it has stopped waiting on outside the count, where option 2 bounds the objects.
