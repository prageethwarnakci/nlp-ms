## MODIFIED Requirements

### Requirement: Every ingested chunk carries a version number

Every chunk written to the knowledge base SHALL carry an integer `version` field, starting at `1`
for a `uri`'s first ingestion. Re-ingesting an existing `uri` SHALL write the new chunks at a
version number strictly greater than every version already recorded for that `uri` — active or
retired — never reusing a version number that any existing chunk (of any lifecycle state) already
carries. A version number SHALL belong to exactly one ingest: two ingests of the same `uri` that
overlap in time SHALL NOT write chunks at the same version number, SHALL NOT write the same point
ID, and SHALL NOT leave a version that holds chunks of both documents; the number is claimed as
the requirement "An ingest claims its version by storing its first chunk only if absent" of the
capability `knowledge-ingest-concurrency` describes. Version numbers are unique and increasing
for a `uri` but are not guaranteed to be consecutive: a version that was claimed by an ingest that
then failed or was stopped is never reused.

#### Scenario: First ingestion is version 1
- **WHEN** a document is ingested at a `uri` that has never been ingested before
- **THEN** every chunk for that document is written with `version: 1` and `lifecycleState: "active"`

#### Scenario: Re-ingestion increments past the highest existing version
- **WHEN** a document already at active version `N`, where `N` is also the highest version ever
  recorded for that `uri` (the common case: no version of this `uri` has ever been rolled back),
  is re-ingested at the same `uri` and no other ingest of that `uri` is running
- **THEN** the new chunks are written with `version: N+1`

#### Scenario: Re-ingestion after a rollback never reuses a retired version's number
- **WHEN** a `uri` has reached version `M` and has since been rolled back so that an earlier
  version `N` (`N < M`) is the currently active one, and the `uri` is re-ingested again
- **THEN** the new chunks are written with a version strictly greater than `M` (not `N+1`), so no
  existing chunk — active or retired — is ever overwritten by the new version's write

#### Scenario: Two overlapping ingests of one uri get different versions
- **WHEN** two ingests of the same `uri`, with documents of different chunk counts, both read the
  existing chunks before either has stored one
- **THEN** one is written at version `N+1` and the other at `N+2` (or at `1` and `2` for a new
  `uri`), each version holds exactly the chunks of one document with a consistent `totalChunks`,
  and no point ID is written twice

#### Scenario: A claimed version is not reused after its ingest failed
- **WHEN** an ingest claimed version `N+1` and then failed or was stopped, and the `uri` is ingested
  again
- **THEN** the new chunks are written at a version greater than `N+1`, so the numbering has a gap
  and no existing chunk is overwritten

### Requirement: Re-ingestion cutover retires only lower versions and never a higher one
After an ingest has stored every chunk of its version, it SHALL read the existing chunks of the
`uri` again and decide the cutover from that fresh read, not from the read it made before it
started. It SHALL set to `retired` every chunk that is `active` and whose version is lower than its
own, including a lower version stored by another ingest that is still running. It SHALL NOT change
the lifecycle state of any chunk of a higher version. If a higher version of the `uri` is complete
(the number of distinct chunk indexes stored for it equals its `totalChunks`) and has active
chunks, the ingest SHALL NOT make its own version the active one: it SHALL set its own chunks to
`retired` and report the outcome as the requirement "The outcome of a concurrent ingest is a
success or a controlled conflict, never a silent loss" of the capability
`knowledge-ingest-concurrency` describes. A higher version that is not complete SHALL NOT cause
this. If the fresh read fails, the ingest SHALL fall back to the chunks it read before it started,
and the failure SHALL NOT turn a finished ingest into an error.

#### Scenario: The previous version is retired by an ingest that is not superseded
- **WHEN** a `uri` at active version 1 is re-ingested and no higher version exists when the ingest
  finishes storing
- **THEN** version 1 is retired and the new version is the only active one, as before

#### Scenario: A lower version that is still being stored is retired too
- **WHEN** ingest B (version 3) finishes while ingest A (version 2) has stored some of its chunks
- **THEN** B retires version 1 and the chunks of version 2 stored so far, and A, when it finishes,
  is superseded and retires the rest of its chunks, leaving version 3 as the only active version

#### Scenario: A higher incomplete version does not supersede
- **WHEN** an ingest finishes storing and the only higher version has fewer stored chunks than its
  `totalChunks` (its ingest is still running or stopped)
- **THEN** the ingest retires the lower active versions, its version stays active, and it returns
  a success

#### Scenario: A failed fresh read does not fail a finished ingest
- **WHEN** the re-read before the cutover fails
- **THEN** the ingest retires the versions that were active when it started, as before, and
  returns a success
