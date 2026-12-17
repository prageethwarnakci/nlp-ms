# ai-integration-job-throughput Specification

## Purpose
Defines how the AI-provider-driven integration jobs (the intent-resolution suite and the intent edge-case suite) spend their time: they must not repeat idempotent knowledge-base ingests, must keep the knowledge-base documents they depend on present and deterministic, and the intent-resolution suite is partitioned into shards that each run on their own cluster. It covers test and CI behavior only, not product behavior. Created by change `speed-up-ai-integration-jobs`; extended by change `resubmit-superseded-kb-fixture-ingest`.

## Requirements

### Requirement: A KB fixture whose documents are present is not re-ingested before each test
In the AI integration jobs, a test file that depends on a knowledge-base fixture SHALL NOT write that fixture to the knowledge base before every test when every document it declares is already present. A declared document is present when the knowledge-base document listing contains its URI and the number of chunks stored for that URI is at least the largest chunk total recorded for it; the stored count includes every stored version, retired chunks among them. Presence SHALL be decided without any embedding request and without any AI-provider request. Presence does not establish that the document's active version is complete or searchable; that limit is the subject of the requirement "The presence check states what it does not prove".

#### Scenario: Documents that are present cause no writes between tests
- **WHEN** a test file with a declared fixture has finished its start-of-file ingest and its next test is about to run, and every declared document is present
- **THEN** no knowledge-base write request is issued for that test, and the test runs against the existing documents

#### Scenario: The presence check is free of embedding and AI calls
- **WHEN** the presence of the declared documents is checked before a test
- **THEN** the check issues only a document-listing read of the knowledge-base API, and no embedding request and no AI-provider request is made by it

#### Scenario: Per-job write count is bounded by the number of files
- **WHEN** an AI integration job runs to completion with every declared document present throughout
- **THEN** the number of knowledge-base write requests issued by test setup equals the sum over its test files of that file's start-of-file ingest, and does not grow with the number of tests

### Requirement: A missing or under-stored KB fixture document is restored before the test runs
When at least one declared document is not present at the moment a test is about to run, every document that is not present SHALL be ingested before the test body runs. Documents that are present SHALL NOT be rewritten. When presence cannot be determined (the listing request fails, returns a non-success body, or its scan is truncated at the request's limit), every declared document SHALL be ingested.

#### Scenario: A wiped knowledge base is restored
- **WHEN** all documents are deleted from the knowledge base between two tests of a file with a declared fixture
- **THEN** before the next test body runs every declared document is ingested again, so every declared document is present when the test runs

#### Scenario: Only the missing document is rewritten
- **WHEN** exactly one declared document is absent from the knowledge base before a test
- **THEN** only that document is ingested before the test body runs, and the other declared documents are not written

#### Scenario: A document stored with fewer chunks than its recorded total is restored
- **WHEN** a declared document is listed but the number of chunks stored for it is lower than the largest chunk total recorded for it
- **THEN** that document is ingested again before the test body runs

#### Scenario: Undeterminable presence falls back to a full ingest
- **WHEN** the document listing request fails, or its scan is truncated at the request's limit, before a test
- **THEN** every declared document is ingested before the test body runs, and the check never skips a write because of an error

### Requirement: Every test file starts from freshly ingested fixture content
The first ingest in a test file SHALL be unconditional, so that a test file never starts on fixture content that predates the working tree. The presence check SHALL apply only between tests, after that first ingest.

#### Scenario: Edited fixture content is served from the first test on
- **WHEN** a fixture document's source content is edited and a test file that declares it is run against a cluster that already holds the previous content
- **THEN** the file's start-of-file ingest replaces the stored content before its first test runs

### Requirement: The presence check states what it does not prove
The presence check SHALL NOT be described, or relied on, as proof that a document's active version is complete or searchable, because the document listing does not report lifecycle state and counts retired chunks. The exposure this leaves SHALL be bounded: a state the check cannot see lasts at most until the next test file's start-of-file ingest, and the limit SHALL be pinned by an automated test so that a change that closes or widens it is deliberate.

#### Scenario: A document whose chunks are all retired passes the presence check
- **WHEN** every stored chunk of a declared document is retired and the number of chunks stored for it is at least its recorded total
- **THEN** the presence check reports the document present and writes nothing for it, and an automated test pins this behavior

#### Scenario: The exposure ends at the next file's start
- **WHEN** a later test file that declares the same document starts
- **THEN** its start-of-file ingest writes the document again, and the document has an active version from that point

### Requirement: The KB an edge test sees does not depend on another file's setup timing
The domain set that an intent edge-case test runs against SHALL be declared by the edge test files and SHALL NOT depend on when another test file in the same job finishes its own setup. A change to how long an edge test's per-test setup takes SHALL NOT change which domains are present when the test runs.

#### Scenario: A slow sibling setup does not change the edge KB
- **WHEN** an edge-case test is about to run while another file in the same job has not yet finished ingesting its own documents
- **THEN** every domain the edge file declares is already present, and the set of domains the test can resolve against is the declared set

#### Scenario: The declared domain set is documented where tests assume it
- **WHEN** an edge test's comment or assertion assumes a particular set of domains
- **THEN** that set equals the declared set, and the declaration and the assumption are in the same file or reference each other

### Requirement: The intent-resolution shards partition the suite exactly
The intent-resolution test files SHALL be divided into shards such that every intent-resolution test file belongs to exactly one shard and no shard contains a file that is not an intent-resolution test file. A file added to the suite without being placed in a shard, and a file placed in two shards, SHALL be detected by an automated partition check before the change merges. That check SHALL compare the shards' file lists with the intent-resolution test files in the repository directly, and SHALL NOT depend on the coverage audit, which unions every local batch definition.

#### Scenario: No file is in two shards
- **WHEN** the file lists of all shards are compared
- **THEN** no file appears in more than one shard, and a file listed in two shards makes the partition check fail

#### Scenario: No file is missing from the shards
- **WHEN** the shards' union is compared with the set of intent-resolution test files in the repository
- **THEN** the two sets are equal, and a new intent-resolution test file that is in no shard makes the partition check fail

#### Scenario: The sharded suite runs the same tests as the unsharded suite
- **WHEN** all shards of one workflow run have completed
- **THEN** the total number of tests executed equals the number the unsharded suite executes, and each test has the same name and outcome as in the unsharded suite

### Requirement: Each shard runs on its own cluster with one worker
Each shard SHALL run in its own CI job on its own cluster, and within that job its files SHALL execute one at a time. No two shards SHALL share a cluster or a knowledge-base collection.

#### Scenario: A shard runs its files serially
- **WHEN** a shard with several files runs
- **THEN** at most one of its files executes at any moment

#### Scenario: A shard's knowledge-base reset cannot affect another shard
- **WHEN** one shard's file deletes and re-ingests the knowledge base
- **THEN** no file of another shard observes that delete, because the shards use separate clusters

### Requirement: Every shard receives the settings the workflow keys by job name
Every setting the CI workflow applies to the unsharded intent-resolution job by its job name SHALL apply equally to every shard, in both the initial test step and the failed-file rerun step: the audit database SHALL be enabled (not skipped), and the job-level and step-level timeouts SHALL be at least those of the unsharded job. The matrix concurrency limit SHALL admit every matrix entry to start at the same time. A shard added without these settings SHALL be detected by an automated check.

#### Scenario: A shard runs with the audit database
- **WHEN** a shard's initial test step and its rerun step start
- **THEN** neither skips the audit database, so the audit-resolution assertions in its tests read real rows and do not receive a deterministic not-found

#### Scenario: A shard is not killed by a default timeout
- **WHEN** a shard's job is configured
- **THEN** its job-level and step-level timeouts are no lower than the timeouts the unsharded intent-resolution job had

#### Scenario: All matrix entries start together
- **WHEN** the integration matrix is configured
- **THEN** its concurrency limit is at least the number of matrix entries, so no shard waits for another job to finish before starting

#### Scenario: A forgotten shard name fails the check
- **WHEN** a matrix entry for a shard is added but one of the name-keyed settings does not cover its name
- **THEN** the automated consistency check fails

### Requirement: The coverage audit resolves a shard entry by batch name and rejects an unknown name
The integration-test coverage audit SHALL treat a matrix entry of the form `--batch <name>` as a reference to the local batch of that name: it SHALL attribute to the entry the files of that batch, and SHALL NOT read the name as a filename filter. It SHALL fail when the named batch does not exist. The audit's existing rule, that every integration test file is claimed by some local batch, matrix entry or documented exclusion, SHALL be unchanged. The audit SHALL NOT be relied on to detect a file dropped from one shard while the legacy intent batch continues to list every intent-resolution file: that protection belongs to the partition check of the requirement "The intent-resolution shards partition the suite exactly".

#### Scenario: A shard entry is resolved to its batch's files
- **WHEN** the audit reads a matrix entry that selects one shard by batch name
- **THEN** the files it attributes to that entry are the files of that batch, and no test file is attributed to it because its name contains the batch name

#### Scenario: An entry naming a missing batch fails the audit
- **WHEN** a matrix entry selects a batch name for which no batch is defined
- **THEN** the audit fails and names the entry

#### Scenario: A file claimed by nothing is still reported
- **WHEN** an integration test file is in no local batch, no matrix entry and no documented exclusion
- **THEN** the audit reports it as orphaned and exits non-zero, as it did before this change

#### Scenario: A file dropped from one shard is not an audit failure by itself
- **WHEN** an intent-resolution test file is removed from one shard but the legacy intent batch still lists it
- **THEN** the audit still passes, and the partition check fails

### Requirement: A failed shard is rerun within its own cluster, one file at a time
The existing failed-file rerun SHALL apply to each shard independently: when a shard's initial step fails with a known transient-provider signature, only that shard's failed files SHALL be rerun, on that shard's cluster, one file at a time. A failure in one shard SHALL NOT cause another shard's files to be rerun.

#### Scenario: One shard fails and the others pass
- **WHEN** one shard's initial step fails on a transient-provider error and the other shards pass
- **THEN** only the failed shard's rerun step executes, and it re-runs only that shard's failed files

#### Scenario: A rerun of a shard is bounded by its own files
- **WHEN** a shard's failed file is rerun
- **THEN** the rerun's duration is bounded by the durations of that shard's own failed files, not by the suite's total duration

### Requirement: The shards are one coverage unit for job selection
Any mechanism that decides which integration jobs run in a workflow run SHALL treat the intent-resolution shards as one unit: either all of them run or none of them run. A selection that includes any intent-resolution shard SHALL include all of them.

#### Scenario: Selecting the intent-resolution coverage selects every shard
- **WHEN** a selection decides that the intent-resolution suite must run
- **THEN** all shards are selected for that run

#### Scenario: Without a selection mechanism every shard runs
- **WHEN** the integration matrix runs with no selection mechanism in effect
- **THEN** every shard runs in the same workflow run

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

### Requirement: The location-type file shares its shard with a larger file
The intent-resolution test file `intent-resolution-location-type.test.ts` waits, for a bounded time, for a sibling file of its own shard to have ingested the documents it needs, and the test runner starts a shard's larger files first. It SHALL therefore be in a shard that also holds at least one intent-resolution file that is larger than it on disk, so that a sibling has ingested those documents before it starts. A partition that leaves it alone in a shard, or with only smaller files, SHALL be detected by the automated partition check before the change merges.

#### Scenario: The waiting file has a larger sibling
- **WHEN** the shards' file lists are read
- **THEN** exactly one shard holds `intent-resolution-location-type.test.ts`, and that shard also holds a file with more bytes on disk

#### Scenario: A partition without a larger sibling fails the check
- **WHEN** a partition places the file alone in a shard, or with only files smaller than it
- **THEN** the automated partition check fails and names the file
