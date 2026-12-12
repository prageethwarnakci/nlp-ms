## Why

When a knowledge-ingestion Job reports the `Failed` condition or times out, the runner puts the failed pod's last 50 log lines, verbatim, into the error it throws (`describeJobFailureForDiagnostics`, `src/core/knowledge-ingestion-job.ts:540-577`). `manageKnowledge` hands that error to the caller as `message` and `error.error`, and `POST`/`PUT /api/v1/knowledge` return it as the `INGEST_ERROR` message. Those lines are the worker's server log: each is unbounded and unredacted, and they carry plugin error text, URIs and request details (`Starting document ingestion {"requestId":…,"uri":…}` is the first of them in the simplest failure). That is the disclosure #375 and #385 closed for every other dependency text, and it contradicts the active Engram decision `architecture/controlled-unexpected-errors`: text the service did not write itself never reaches an MCP or REST caller. #385 left it alone because the spec and an integration test pin the message, and filed it as GitHub issue #400.

## What Changes

- The message a caller receives after a `Failed` Job or a timeout no longer contains log lines. It keeps the prefix `Knowledge ingestion job did not complete`, the pods summary, and the closing `: the Job reported the Failed condition` or `: timed out after <n>s`. Where the log text was, it carries the worker's own failure result, when there is one: `; <pod> result: <message>`, with the message bounded to 500 characters and redacted.
- The worker's result is its last output line, a JSON `{"success":false,"error":{"message":…}}`. A worker that crashed before it printed one (its stack trace is the last output) gives no text at all: the message carries only `pods: <summary>`.
- The full 50-line tail moves to the server log: one warning with the request id, Job name, namespace and pod, bounded and redacted like every logged exception text.
- The pinned text changes with it: the unit cases that expect `<pod> logs: Error: worker crashed`, the spec requirements that say "carries the existing pod diagnostics", and the docs that describe them. The integration test's existing assertions all still hold; it gains assertions that no worker log line reaches the response.
- No response shape, status, code or field changes, so this is a `bugfix` changelog fragment, not `breaking`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `knowledge-ingestion-job-wait`: a new requirement defines what the failed-pod diagnostics carry (the pod summary and the worker's bounded result, never log lines, with the tail logged only on the server), and the requirements "A failed Job ends the wait at once" and "A Job that does not finish in time fails with diagnostics" point to it instead of "the existing pod diagnostics".

## Impact

- Code: `src/core/knowledge-ingestion-job.ts` (`describeJobFailureForDiagnostics` and its three call sites, which gain the request id and the logger); the comment at `src/tools/manage-knowledge.ts:289-293`.
- Tests: `tests/unit/core/knowledge-ingestion-job.test.ts` (pinned cases change, new cases), `tests/unit/tools/manage-knowledge-dependency-text.test.ts` (checked), `tests/integration/tools/manage-knowledge-failed-ingest-job.test.ts` (new negative assertions).
- Docs: `docs/knowledge-restful-api.md`, `docs/troubleshooting.md`; the main spec `openspec/specs/knowledge-ingestion-job-wait/spec.md` is updated in the same PR, as #385 did.
- APIs, MCP tool schemas, dependencies, the chart and the worker: unchanged. No migration; reverting the PR restores the old message.
- Known limitation: a worker crash before it prints a result no longer shows its cause to the caller; the cause is in the server log, found by Job name, pod and request id. This is the same trade #385 made for plugin and kubectl text.
