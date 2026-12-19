## ADDED Requirements

### Requirement: A server process waits on at most a configured number of ingest Jobs at once
The ingestion job runner SHALL count, per server process, the ingest Jobs it has taken a slot for and not yet finished with, and SHALL refuse an ingest that would make the count exceed `KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT`. The value is read at each ingest. It is 4 when unset, empty or not a plain base-10 positive integer, and a non-empty value that is not one SHALL be logged once per process as a warning. The chart sets it from `knowledge.ingestionJob.maxConcurrent`, which SHALL be a whole number of at least 1 (a number or a string of digits, read as decimal), and the chart SHALL refuse to render any other value and name the key. A slot SHALL be taken after the Job manifest is built and before the first plugin call, in one synchronous step with the check, so that no request makes a plugin call for a Job it was refused, and two requests cannot take the last slot together. A request that the runner refuses for its own content (a size over a limit or a U+0000, answered `INVALID_CONTENT`) SHALL be refused for its content whether or not the server is full, and SHALL take no slot. The count SHALL belong to the process: two server processes SHALL NOT share it. It SHALL be of the ingests the process is waiting on, not of the Job objects of the cluster: a Job the process has stopped waiting on (one whose deletion it asked for after a timeout or a failed status query, whether or not the deletion worked, one whose submit answer was lost, or one a restarted process never knew) SHALL NOT be counted.

#### Scenario: The ingest over the cap
- **WHEN** the cap is 4, four ingests are waiting on their Jobs and a fifth arrives
- **THEN** the fifth is refused at once with `INGEST_BUSY`, the runner makes no plugin call for it, and the four are unaffected

#### Scenario: A request that is wrong in itself, on a full server
- **WHEN** four ingests are waiting and a request whose content is over the Job-mode byte limit arrives
- **THEN** it is refused with `INVALID_CONTENT` and not `INGEST_BUSY`, and the count stays 4

#### Scenario: Two server processes
- **WHEN** one server process is full and a second process of the same release receives an ingest
- **THEN** the second process serves it, because each process counts its own Jobs

#### Scenario: The value is not a whole number of at least 1
- **WHEN** `knowledge.ingestionJob.maxConcurrent` is `0`, `-1`, `2.5` or `4k`
- **THEN** the chart fails to render and its message names `knowledge.ingestionJob.maxConcurrent`

#### Scenario: The key is absent
- **WHEN** the values hold no `knowledge.ingestionJob.maxConcurrent` (a release upgraded with `--reuse-values` from before this change), or a null for it (Helm removes a null for a key that has a default in the chart)
- **THEN** the chart renders `KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT` as `4`

#### Scenario: A server given an unusable value
- **WHEN** `KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT` is `4k`, `0` or `-1`
- **THEN** the cap is 4 and one warning is logged

### Requirement: The slot is released on every way out of the ingest
The runner SHALL release its slot when the ingest ends, whichever way it ends: a result returned, a Job that reported `Failed`, a Job that did not finish before the timeout (after its diagnostics and the Job's deletion), a worker result that reports failure, a plugin or kubectl call that fails or is rejected, and any other exception. The release SHALL happen once however many times it is asked for. After the release, the next ingest SHALL be served as if the first had never run.

#### Scenario: After a success
- **WHEN** the ingests of every slot succeed
- **THEN** the next ingest is served

#### Scenario: After a failed Job
- **WHEN** an ingest ends because its Job reported the `Failed` condition
- **THEN** its slot is free again

#### Scenario: After a timeout
- **WHEN** an ingest ends because its Job did not reach a terminal condition before the timeout
- **THEN** its slot is free again, after the Job's deletion was attempted

#### Scenario: After an exception
- **WHEN** the submit of the Job is rejected, or the pod lookup, the log read or the parse of the result throws
- **THEN** its slot is free again

#### Scenario: After a failed deletion
- **WHEN** an ingest ends because its Job did not finish before the timeout, or its status query failed, and the deletion of the Job is rejected or answers a failure
- **THEN** the caller gets the original error, the failure of the deletion is logged and does not replace it, and the slot is free again, although the Job may still be running (it is no longer counted)

### Requirement: An ingest refused for the cap is a controlled, retryable error
An ingest refused for the cap SHALL fail with the code `INGEST_BUSY`, with a fixed message that names `knowledge.ingestionJob.maxConcurrent`, says that nothing was stored and no Job was created, and says to retry, and with the whole numbers `maxConcurrent` and `retryAfterSeconds` (30), and no part of the request. `manageKnowledge` SHALL return it as `{ success: false, error: { message, code, operation: 'ingest', maxConcurrent, retryAfterSeconds } }`. `POST` and `PUT /api/v1/knowledge` SHALL answer it with status 503, the REST error code `INGEST_BUSY`, `details` holding those two numbers only, and a `Retry-After` header of `retryAfterSeconds`. The refusal SHALL be logged once as a warning with the requestId, the cap and `retryAfterSeconds`, and never the uri or the content.

#### Scenario: REST
- **WHEN** `POST /api/v1/knowledge` is refused for the cap
- **THEN** the status is 503, `error.code` is `INGEST_BUSY`, `error.details` is `{ maxConcurrent, retryAfterSeconds }` and the `Retry-After` header is `30`

#### Scenario: MCP
- **WHEN** the `manageKnowledge` ingest is refused for the cap
- **THEN** the result is `success: false` with `error.code` `INGEST_BUSY` and the two numbers beside `operation: 'ingest'`

#### Scenario: Nothing of the request in the answer or the log
- **WHEN** an ingest of a document with a long uri and content is refused for the cap
- **THEN** neither the answer nor the log line holds the uri or any of the content
