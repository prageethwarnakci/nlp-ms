## ADDED Requirements

### Requirement: A controlled conflict result completes the Job and reaches the caller with its code
When the ingestion worker's result is a failure whose error carries the code `INGEST_VERSION_CONFLICT` or `INGEST_SUPERSEDED`, the worker SHALL print that result as its one JSON result line and end with exit status 0, so the Job reports `Complete` and the Job controller does not run the ingest a second time. Every other failed result SHALL still end the worker with exit status 1, as before. When the runner parses a result line that is a failure carrying one of those two codes, it SHALL throw an error that carries the `code` and the error details, and SHALL NOT wrap it as a failure to parse the Job output. `manageKnowledge` SHALL return that error as its error payload with the same `code` and details that direct mode returns, so the REST API answers with HTTP 409 for both modes. A failure result without one of the two codes SHALL be reported exactly as before.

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
- **THEN** the thrown error is the same one as before this change
