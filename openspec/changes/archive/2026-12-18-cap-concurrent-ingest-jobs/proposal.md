## Why

In Job mode, the only mode the chart sets, every knowledge ingest request creates a Kubernetes Job and waits for it, and nothing limits how many run at once. `manageKnowledge` calls `runKnowledgeIngestionJob` once per request (`src/tools/manage-knowledge.ts:281`) and the runner holds no counter (`src/core/knowledge-ingestion-job.ts:1221`). Each Job asks for 50m CPU and 128Mi of memory and may use 500m and 1Gi (`knowledge.ingestionJob.resources`, `charts/values.yaml:415-422`), so the scheduler admits many pods and a burst can overcommit a node's memory by up to 8x. Under memory pressure the kubelet evicts or OOM-kills other pods on that node, other workloads included (audit finding F4 of #584, GitHub issue #621, severity low).

## What Changes

- A server process waits on at most `knowledge.ingestionJob.maxConcurrent` ingest Jobs at once (default 4). It counts the ingests it is waiting on, not the Job objects of the cluster: a Job it has stopped waiting on (deleted after a timeout, or left by a failed deletion, a lost submit answer or a restart) is not counted. The next ingest is refused at once, before any Job is created: REST answers 503 with code `INGEST_BUSY` and a `Retry-After` header, and the MCP tool returns the same error object. Nothing is stored. The caller retries.
- New chart value `knowledge.ingestionJob.maxConcurrent`, rendered as `KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT` on the server container. The chart refuses anything but a whole number of at least 1.
- The integration test deployment raises the value, so the suite's parallel ingests (up to 30 test workers) never meet the cap.
- Documentation: the value, that the count is per server replica, what a cluster-wide bound is (a namespace `ResourceQuota`, which the chart does not render) and the memory-request guidance.

The issue leaves the choice between three options to a human; the owner has not chosen yet. Design D1 states the three options and why this change builds the first.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `knowledge-ingestion-job-wait`: a cap on the ingest Jobs one server waits on at once, and the controlled error for the ingest over it.

## Impact

- `src/core/knowledge-ingestion-job.ts`: the guard around the runner. A new module for the counter. `src/core/knowledge-ingestion-job-error.ts`: the error. `src/core/knowledge-ingest-conflict.ts`: the code and its status. `src/tools/manage-knowledge.ts`: the MCP result. `src/interfaces/rest-api.ts`: the `Retry-After` header. The OpenAPI document of `POST` and `PUT /api/v1/knowledge` gains the 503 code.
- `charts/values.yaml`, `charts/templates/deployment.yaml`: the value and the environment variable.
- `tests/integration/infrastructure/run-integration-tests.sh`: the value for the suite's deployment.
- Behaviour: a caller that runs more ingests at once against one replica than the value allows now gets 503 `INGEST_BUSY` where it used to be served. The error code and the status are new and no existing field or status changes, so the change is additive (changelog fragment `feature`), but the behaviour for a bulk loader differs, and the changelog and the PR say so.
