## ADDED Requirements

### Requirement: A fixture write that loses a concurrent ingest of the same uri is resubmitted
The KB fixture helper shared by the AI edge-case integration files SHALL answer a fixture write that the API refuses with `INGEST_SUPERSEDED` or `INGEST_VERSION_CONFLICT` (HTTP 409: a concurrent ingest of the same uri won) by submitting the same document again, at most 5 attempts in all, and SHALL treat the write as done only when an attempt is accepted. It SHALL NOT report a refused attempt as written, SHALL NOT resubmit after any other refusal or after a request that rejects, and SHALL log each resubmission.

#### Scenario: A superseded write is resubmitted and then accepted
- **WHEN** a fixture write is answered with `INGEST_SUPERSEDED` and the next attempt is accepted
- **THEN** the helper reports the uri as written, the two requests carried the same uri and the same content, and the resubmission was logged with the code and the attempt number

#### Scenario: A lost version claim is resubmitted
- **WHEN** a fixture write is answered with `INGEST_VERSION_CONFLICT` and the next attempt is accepted
- **THEN** the helper reports the uri as written after the second attempt

#### Scenario: A write that keeps losing fails loudly after 5 attempts
- **WHEN** every one of 5 attempts for a document is answered with `INGEST_SUPERSEDED`
- **THEN** the helper throws an error that names the uri, the code and the number of attempts, sends no sixth request, and writes no later document

#### Scenario: Any other refusal is not retried
- **WHEN** a fixture write is refused with any other code, with a body that carries no code, or with a different 409 such as `DUPLICATE_CONTENT`
- **THEN** the helper throws on that first attempt, naming the uri, and sends no second request

#### Scenario: A request that rejects is not retried
- **WHEN** the client rejects a fixture write (network error, timeout)
- **THEN** the rejection propagates unchanged after one request

#### Scenario: Both write paths are covered by the one helper
- **WHEN** the unconditional start-of-file ingest or the per-test restore of a missing document is answered with a conflict code and then accepted
- **THEN** both complete, and no test file carries its own retry

#### Scenario: One uri always maps to one source document
- **WHEN** the declared fixture sets of the edge files, the gate and the no-bearer file are combined
- **THEN** every uri in them maps to exactly one source file, so concurrent writers of a uri send the same content
