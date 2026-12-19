## MODIFIED Requirements

### Requirement: A controlled conflict result completes the Job and reaches the caller with its code
When the ingestion worker's result is a failure whose error carries the code `INGEST_VERSION_CONFLICT` or `INGEST_SUPERSEDED`, the worker SHALL print that result as its one JSON result line and end with exit status 0, so the Job reports `Complete` and the Job controller does not run the ingest a second time. Every other failed result SHALL still end the worker with exit status 1, as before. When the runner parses a result line that is a failure carrying one of those two codes, it SHALL throw an error that carries the `code` and the conflict payload of the requirement "Conflict outcomes are reported as HTTP 409 by the REST API" (capability `knowledge-ingest-concurrency`), built from the result by the same function that builds it for direct mode, and SHALL NOT wrap it as a failure to parse the Job output. `manageKnowledge` SHALL return that error as its error payload with the same `code` and details that direct mode returns, so the REST API answers with HTTP 409 for both modes. A failure result without one of the two codes SHALL be reported as the worker's own failure: a `KnowledgeIngestionJobError` (not a conflict error) whose message is `Knowledge ingestion job failed: <message>`, or `Knowledge ingestion job failed` when the result has no usable message. `<message>` SHALL be the worker's `error.message` as one line of at most 500 characters with credential-shaped values redacted, the same bound and redaction as the worker message in the diagnostics of a `Failed` Job. The message of the conflict error the runner throws, and the `message` of the payload `manageKnowledge` returns, SHALL be the fixed text of the code and SHALL NOT contain any text of the worker's result, so the worker's own message and every field of its error object that the payload does not list never reach the caller; the worker's own message stays in the Job's pod log. A last log line is the worker's own failure only when it is a JSON object whose `success` is `false`. The text `Failed to parse knowledge ingestion job output` SHALL be used for a last line that is not JSON, and for JSON that is neither an object with a truthy `success` nor an object with `success` of `false` (`{}`, an array, a stray log line, `success` of `null` or `0`). A truthy `success` that is not the boolean `true` (`"yes"`, `1`, `"false"`) is still read as a success, as it was before this change; the current worker always writes a real boolean.

#### Scenario: A superseded result in job mode reaches the caller as a 409
- **WHEN** the worker's ingest returns `INGEST_SUPERSEDED`
- **THEN** the worker prints the result and exits 0, the Job is `Complete`, and the caller receives the error with `code: INGEST_SUPERSEDED` and its details

#### Scenario: A lost claim in job mode is not retried by the Job controller
- **WHEN** the worker's ingest returns `INGEST_VERSION_CONFLICT`
- **THEN** the worker exits 0 and no second pod runs for that Job

#### Scenario: An ordinary failure still fails the Job
- **WHEN** the worker's ingest returns a failure with any other error
- **THEN** the worker prints the result and exits 1, and the runner's behavior for a `Failed` Job is unchanged

#### Scenario: A failure result without a conflict code is not given one
- **WHEN** the runner parses a failure result line whose error has no `code` or a different one
- **THEN** the thrown error is a `KnowledgeIngestionJobError`, not a conflict error, with no `code`

#### Scenario: A worker's own failure is not reported as a parse failure
- **WHEN** a `Complete` Job's last log line is `{"success":false,"error":{"message":"embedding failed"}}`
- **THEN** the ingest fails with the message `Knowledge ingestion job failed: embedding failed`, not `Failed to parse knowledge ingestion job output: embedding failed`

#### Scenario: A worker's failure message is bounded and redacted
- **WHEN** a `Complete` Job's result line is a failure whose `error.message` is over 500 characters, spans lines, or holds a credential-shaped value such as `https://user:<password>@host` or `Authorization: Bearer <token>`
- **THEN** the message the caller receives after `Knowledge ingestion job failed: ` is one line of at most 500 characters, ending in `...(truncated)` when it was cut, with the credential-shaped value replaced by `***`

#### Scenario: A last line that does not parse is still a parse failure
- **WHEN** a `Complete` Job's last log line is not valid JSON, or is JSON that is neither an object with a truthy `success` nor an object with `success` of `false` (`{}`, `[]`, `{"level":"info"}`, `{"success":null}`)
- **THEN** the ingest fails with a plain error whose message starts with `Failed to parse knowledge ingestion job output`, which the caller sees as the fixed text naming the `requestId`

#### Scenario: A conflict result's own message and extra fields do not reach the caller
- **WHEN** a `Complete` Job's result is a conflict failure whose `error.message` is long, spans lines or is credential-shaped, and whose error object carries a field the payload does not list
- **THEN** the thrown `KnowledgeIngestionConflictError` has the fixed message of its code and its details hold only the listed fields, and the `manageKnowledge` payload built from it holds neither the worker's message, nor the credential-shaped text, nor the extra field
