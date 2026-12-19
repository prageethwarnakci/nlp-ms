## Purpose

Defines how the knowledge ingestion job waits for its Kubernetes Job, so a slow Job is not reported
as a failed ingest, a failed Job is reported quickly, and no limit in the plugin or its client ends
the wait before the configured time.

## ADDED Requirements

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
add up to two more such limits, so at the defaults and only when the API server answers slowly the
error can follow the timeout by up to 95 seconds.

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

### Requirement: A failed Job ends the wait at once
When a poll shows the `Failed` condition, the runner SHALL stop polling and fail the ingest with an
error that starts with `Knowledge ingestion job did not complete`, carries the existing pod
diagnostics, and says that the Job reported the `Failed` condition. The failure SHALL be reported
at the first successful poll after the Job fails, which is normally within one poll interval of the Job failing and, at worst, when the API server answers slowly (a status query is already in flight at that moment and every query takes up to the 30 second process limit), within two query limits plus one poll interval (65 seconds at the default interval) before the runner
starts the two pod-diagnostic calls, each of which can take up to the same 30 second limit, so the
error follows the failure by at most 125 seconds at the default interval, not when the
timeout elapses. A query that fails instead ends the wait as a query error, as the requirement "A
status query that fails ends the wait" says.

#### Scenario: A crashed Job is reported on the next poll
- **WHEN** the Job reports `Failed` on the third poll with the timeout at 600
- **THEN** no fourth status query is made and the ingest fails with `INGEST_ERROR` whose message
  starts with `Knowledge ingestion job did not complete`, includes the pod summary, and names the
  `Failed` condition

#### Scenario: A failure that appears while a query is in flight
- **WHEN** the Job fails while a status query that started before the failure is still running, that
  query returns the pre-failure (empty) state after 29 seconds, the next query reports `Failed`, and
  the poll interval is 5 seconds
- **THEN** the next query starts 5 seconds later (34 seconds in all), exactly two queries are made,
  and the ingest fails with the `Failed` message, not when the timeout elapses; with every query at the
  30 second limit the same sequence takes 65 seconds before the diagnostics (125 seconds with them),
  the bound stated above

### Requirement: A Job that does not finish in time fails with diagnostics
When the timeout elapses before the Job reports `Complete` or `Failed`, the runner SHALL fail the
ingest with an error that starts with `Knowledge ingestion job did not complete`, carries the
existing pod diagnostics, and states the timeout that elapsed.

#### Scenario: Timeout
- **WHEN** the Job never reports a terminal condition and the timeout is 42 seconds
- **THEN** the ingest fails with `INGEST_ERROR` whose message starts with `Knowledge ingestion job did
  not complete`, includes the pod summary, and says it timed out after 42 seconds

### Requirement: A status query that fails ends the wait
When a status query fails, whether kubectl returns an error (the Job is not found, access is
denied) or the plugin call itself fails, the runner SHALL stop polling at once and fail the ingest
with that error, and SHALL NOT retry the query. For a kubectl error the message carries the
`Knowledge ingestion job did not complete` prefix and the pod diagnostics; when the plugin call itself
fails or is rejected the plugin's own message is passed through unchanged, as the single wait did.

#### Scenario: The Job cannot be read
- **WHEN** the first status query returns a nested failure such as `Error from server (NotFound)`
- **THEN** no second query is made and the ingest fails with that error text

#### Scenario: The plugin call itself fails
- **WHEN** the first status query is answered with a plugin-level failure (the call returns
  `success: false` with a message, or the call is rejected)
- **THEN** no second query is made and the ingest fails with the plugin's message unchanged, without
  the `Knowledge ingestion job did not complete` prefix and without pod diagnostics

### Requirement: Unusable configuration falls back to the defaults
When `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` is not a finite number greater than zero, the runner
SHALL use 600. When `KNOWLEDGE_INGESTION_JOB_POLL_MS` is not a finite number greater than zero, the
runner SHALL use 5000.

#### Scenario: A bad timeout value
- **WHEN** `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` is `abc`, `0` or `-5`
- **THEN** the runner waits up to 600 seconds, where the single wait passed `--timeout=NaNs` or a
  nonpositive value to kubectl
