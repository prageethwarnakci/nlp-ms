## MODIFIED Requirements

### Requirement: The ingestion Job is waited on for the configured time
After it submits the ingestion Job, the ingestion job runner SHALL wait for the Job by polling its
conditions with short plugin calls, one `kubectl get job/<name>` per poll interval, until the Job
reports the `Complete` condition, reports the `Failed` condition, or the configured timeout has
elapsed. The timeout is `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` (600 when unset) and the poll
interval is `KNOWLEDGE_INGESTION_JOB_POLL_MS` (5000 when unset), both measured from the first poll.
A Job that reports `Complete` at any time within the timeout SHALL be reported as complete, however
long it took. Each status query SHALL run without `--request-timeout`, because a non-zero value makes
kubectl in the plugin pod ignore its in-cluster configuration and fail every query. The bound on one
query is therefore the 30 second process limit of the plugin, which ends a query that hangs and is far
below the plugin's other limits, so that none of the limits that apply to one plugin call ends the
wait. The deadline is checked before each poll, so the wait can overrun the configured timeout by at
most one poll interval plus that 30 second limit; the pod-diagnostic calls that precede a timeout
error (`kubectl get pods`, then `kubectl_logs`, each a plugin call with the same 30 second limit) can
add up to two more such limits, and the deletion of the Job that follows them (the requirement "A Job
whose wait ended without a result is deleted"), a plugin call with the same limit, up to one more, so
at the defaults and only when the API server answers slowly the error can follow the timeout by up to
125 seconds.

#### Scenario: A slow Job still succeeds
- **WHEN** the Job reports `Complete` 90 seconds after it was submitted and the timeout is 600
- **THEN** the ingest call reports success, where a single 30 second process limit reported
  `INGEST_ERROR`

#### Scenario: Polling continues while the Job has no terminal condition
- **WHEN** the Job reports no condition with status `True` on the first four polls and `Complete`
  on the fifth
- **THEN** exactly five status queries are made, the fifth ends the wait, and the pod lookup and log
  read follow as before

#### Scenario: Each poll is one short status query
- **WHEN** the runner polls
- **THEN** it invokes the `kubectl_exec_command` plugin tool with `get job/<name> -n <namespace>
  -o jsonpath={.status.conditions[?(@.status=="True")].type}` and neither a `--request-timeout` nor a
  `--timeout` flag, and it makes no `kubectl wait` call

#### Scenario: A hung status query is ended by the plugin's process limit
- **WHEN** the API server does not answer a status query
- **THEN** the plugin's 30 second process limit ends the query, the query fails, and the wait ends as
  described in the requirement "A status query that fails ends the wait"

## ADDED Requirements

### Requirement: A Job whose wait ended without a result is deleted
When the wait for the ingestion Job ends because the timeout elapsed, or because a status query failed (whether kubectl returned an error or the plugin call itself failed or was rejected), the runner SHALL delete the Job, in the Job's namespace, before it throws, so that a Job that is still running can no longer write to the knowledge base after the caller has received an error. The delete SHALL be a `kubectl delete` of `job/<name>` that ignores a Job that is not found and does not wait for the deletion to finish, invoked through the same plugin tool as the status queries, and without a `--request-timeout` or `--timeout` flag. The delete SHALL run after the existing pod diagnostics have been collected, so the error message the caller receives is the same as it was before this requirement.

The runner SHALL NOT delete the Job when it reports the `Failed` condition, because a Job in that state has stopped and cannot write, and its pods and their logs stay available for the Job's existing 300 second retention. The runner SHALL NOT delete the Job when it reports `Complete`, or after any later step of a completed Job (pod lookup, log read, result parsing).

#### Scenario: A timed-out Job is deleted
- **WHEN** the Job never reports a terminal condition and the timeout elapses
- **THEN** the runner issues one `kubectl delete job/<name> -n <namespace>` that ignores a missing Job and does not wait, and then fails the ingest with the same `Knowledge ingestion job did not complete` message, pod summary and timeout text as before

#### Scenario: A failed status query deletes the Job
- **WHEN** a status query fails, either with a kubectl error or because the plugin call itself fails or is rejected
- **THEN** the runner issues the same delete before it throws, and the thrown message is the same one the requirement "A status query that fails ends the wait" describes

#### Scenario: A Job that reported Failed is left in place
- **WHEN** a poll shows the `Failed` condition
- **THEN** the runner makes no delete call and fails the ingest as the requirement "A failed Job ends the wait at once" describes

#### Scenario: A Job that completes is never deleted
- **WHEN** the Job reports `Complete` and the ingest returns its result
- **THEN** no delete call is made

### Requirement: A failed cancellation never replaces the original error
Deleting the Job is best-effort. When the delete call fails (the plugin call returns `success: false`, the call returns a nested kubectl failure, or the call is rejected), the runner SHALL log a warning that carries the request id, the Job name and the namespace, and SHALL still throw the error that ended the wait, with its message unchanged. A failed delete SHALL NOT add text to that message, change its prefix, or end the wait a second time.

#### Scenario: The delete returns a failure
- **WHEN** the wait times out and the delete call returns `success: false`, or a nested `{ success: false }` result, or is rejected
- **THEN** a warning naming the request id, the Job name and the namespace is logged, and the ingest fails with exactly the timeout error it would have thrown if the delete had succeeded

#### Scenario: The delete fails after a failed status query
- **WHEN** a status query fails with a plugin-level message and the delete call also fails
- **THEN** the ingest fails with the plugin's message unchanged, and the failed delete only appears in the log

### Requirement: The ingestion worker stops at once when its pod is told to terminate
When the ingestion worker process receives `SIGTERM`, which Kubernetes sends when the Job or its pod is deleted, it SHALL exit at once with code 143 (128 plus the signal number), without finishing the document it is ingesting, instead of continuing to run until the pod's termination grace period ends and the container is killed. A worker that is not signalled SHALL behave as before: it ingests one document, prints its result line and exits with the result's status.

#### Scenario: A deleted Job's worker stops writing
- **WHEN** the worker is part-way through ingesting a document and receives `SIGTERM`
- **THEN** the process exits at once with code 143, and stores no further chunk after the signal

#### Scenario: An unsignalled worker is unaffected
- **WHEN** the worker is never sent `SIGTERM`
- **THEN** it ingests the document, writes its result line to standard output and exits with code 0 on success or 1 on failure, as before
