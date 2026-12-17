## REMOVED Requirements

### Requirement: A fixture write that loses a concurrent ingest of the same uri is resubmitted
**Reason**: Its bound was a fixed 5 attempts, and one of its scenarios names that number in its title ("A write that keeps losing fails loudly after 5 attempts"), which a MODIFIED block cannot rename. The `intent-edge-cases` job gains a sixth concurrent writer of the fixture uris (GitHub issue #775), so the bound is tied to the number of writers and becomes 7.
**Migration**: The requirement "A lost concurrent ingest of a fixture uri is resubmitted, as often as the writers can need" below has the same text and the same scenarios, with the bound of 7 and one added scenario; nothing else changes.

## ADDED Requirements

### Requirement: A lost concurrent ingest of a fixture uri is resubmitted, as often as the writers can need
The KB fixture helper shared by the AI edge-case integration files SHALL answer a fixture write that the API refuses with `INGEST_SUPERSEDED` or `INGEST_VERSION_CONFLICT` (HTTP 409: a concurrent ingest of the same uri won) by submitting the same document again, at most 7 attempts in all, and SHALL treat the write as done only when an attempt is accepted. The number of attempts SHALL be at least one more than the number of files of the `intent-edge-cases` CI job that write the fixture as concurrent forks (six, so 7): with one write per uri per file, each round of refused writes has at least one winner, so the last of n concurrent writers needs at most n attempts. The number bounds the files' initial ingests; it does not bound extra writes by a per-test restore, a risk that the helper makes visible by logging each resubmission with its attempt number. It SHALL NOT report a refused attempt as written, SHALL NOT resubmit after any other refusal or after a request that rejects, and SHALL log each resubmission.

#### Scenario: A superseded write is resubmitted and then accepted
- **WHEN** a fixture write is answered with `INGEST_SUPERSEDED` and the next attempt is accepted
- **THEN** the helper reports the uri as written, the two requests carried the same uri and the same content, and the resubmission was logged with the code and the attempt number

#### Scenario: A lost version claim is resubmitted
- **WHEN** a fixture write is answered with `INGEST_VERSION_CONFLICT` and the next attempt is accepted
- **THEN** the helper reports the uri as written after the second attempt

#### Scenario: A write that keeps losing fails loudly after 7 attempts
- **WHEN** every one of 7 attempts for a document is answered with `INGEST_SUPERSEDED`
- **THEN** the helper throws an error that names the uri, the code and the number of attempts, sends no eighth request, and writes no later document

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

#### Scenario: The attempts cover every concurrent writer of the edge job
- **WHEN** the files that the `intent-edge-cases` job reaches are read and those that install the fixture hooks are counted
- **THEN** the helper's number of attempts is at least that count plus one, and a job that gains a writer without a higher number fails the automated check, naming both numbers


### Requirement: The local edge batch runs the files of the CI edge job
The `intent-edge` batch of the integration runner SHALL list exactly the test files that the CI job `intent-edge-cases` runs, so that a local run of the batch covers what CI covers, and the files of that job SHALL be reached by the job's bare file-name filters without a workflow entry per file. A test file of the edge suite that is split into several files SHALL keep every test, with the same describe path and title, in exactly one of them.

#### Scenario: The batch and the job list the same files
- **WHEN** the files that the job's file-name filters reach are compared with the files of `BATCH_INTENT_EDGE`
- **THEN** the two sets are equal, and a file in one and not the other makes the automated check fail and name the file

#### Scenario: A part of the split suite is reached by the job
- **WHEN** a new `intent-edge-cases-N.test.ts` file is added to `tests/integration/tools/`
- **THEN** the job's bare filter `intent-edge-cases` reaches it without a change to the workflow, and the automated check fails until `BATCH_INTENT_EDGE` lists it

#### Scenario: A split keeps every test once
- **WHEN** an edge test file is split into two files by moving tests
- **THEN** the full test names (describe path and title) of the job's files before and after are the same list, each name once
