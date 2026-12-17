## MODIFIED Requirements

### Requirement: Every ingested chunk carries a version number

Every chunk written to the knowledge base SHALL carry an integer `version` field, starting at `1`
for a `uri`'s first ingestion. Re-ingesting an existing `uri` with content its active version does
not already hold (as the requirement "Re-ingesting content the active version already holds writes
nothing" defines) SHALL write the new chunks at a version number strictly greater than every
version already recorded for that `uri` — active or retired — never reusing a version number that
any existing chunk (of any lifecycle state) already carries. A version number SHALL belong to
exactly one ingest: two ingests of the same `uri` that overlap in time SHALL NOT write chunks at
the same version number, SHALL NOT write the same point ID, and SHALL NOT leave a version that
holds chunks of both documents; the number is claimed as the requirement "An ingest claims its
version by storing its first chunk only if absent" of the capability `knowledge-ingest-concurrency`
describes. Version numbers are unique and increasing for a `uri` but are not guaranteed to be
consecutive: a version that was claimed by an ingest that then failed or was stopped is never
reused.

#### Scenario: First ingestion is version 1
- **WHEN** a document is ingested at a `uri` that has never been ingested before
- **THEN** every chunk for that document is written with `version: 1` and `lifecycleState: "active"`

#### Scenario: Re-ingestion increments past the highest existing version
- **WHEN** a document already at active version `N`, where `N` is also the highest version ever
  recorded for that `uri` (the common case: no version of this `uri` has ever been rolled back),
  is re-ingested at the same `uri` with changed content and no other ingest of that `uri` is
  running
- **THEN** the new chunks are written with `version: N+1`

#### Scenario: Re-ingestion after a rollback never reuses a retired version's number
- **WHEN** a `uri` has reached version `M` and has since been rolled back so that an earlier
  version `N` (`N < M`) is the currently active one, and the `uri` is re-ingested again with
  content version `N` does not hold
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
  again with content its active version does not hold
- **THEN** the new chunks are written at a version greater than `N+1`, so the numbering has a gap
  and no existing chunk is overwritten

### Requirement: Version history for a URI can be listed
The system SHALL support listing every version known for a given `uri`, including each version's
number and current `lifecycleState`. When the read of the `uri` reaches the per-uri read limit,
listing SHALL fail with the controlled error the requirement "An operation that needs every point
of a uri fails at the read cap instead of acting on part of it" defines, and SHALL NOT list part of
the versions.

#### Scenario: Listing versions after multiple re-ingestions
- **WHEN** a `uri` has been ingested three times with changed content each time (versions 1, 2, 3,
  with 3 active)
- **THEN** listing that `uri`'s versions returns all three, with versions 1 and 2 shown as
  `retired` and version 3 shown as `active`

#### Scenario: Listing a uri whose read reaches the limit
- **WHEN** a `uri` holds as many stored points as the per-uri read limit or more
- **THEN** listing its versions answers an error with code `KNOWLEDGE_URI_READ_CAPPED`, the `uri`
  and the read limit, and no list

## ADDED Requirements

### Requirement: Re-ingesting content the active version already holds writes nothing
An ingest of a `uri` SHALL compare the chunks it would write with the `uri`'s active version
before it embeds or writes anything, and when they are equal SHALL write nothing: no point, no
lifecycle flip, no claimed version number. They are equal only when exactly one version of the
`uri` has a chunk that is not retired, none of that version's chunks is retired, it holds exactly
one stored chunk for each new chunk, and each new chunk's payload equals the stored payload at the
same `chunkIndex` in everything except `version`, `ingestedAt`, `lifecycleState` and
`supersedesVersion`. The compared payload includes the chunk text and checksum, `chunkIndex` and
`totalChunks`, the merged frontmatter and caller metadata, the OKF payload fields, and
`embeddingModel`, the `<provider>/<model>/<dimensions>` of the embedding service, which every
written chunk SHALL carry. A chunk without `embeddingModel` SHALL compare as changed. Such an ingest
SHALL answer success with `chunksCreated: 0`, `chunkIds: []`, `unchanged: true` and
`activeVersion` set to the active version, and the REST ingest answer's `data` SHALL carry the same
`unchanged` and `activeVersion`; an ingest that writes SHALL carry neither field. The decision SHALL
be made from the read of the claim attempt that makes it, so an attempt that lost its claim decides
again from its re-read.

#### Scenario: Identical content is not written again
- **WHEN** a `uri` has version `N` active and a document with the same body, frontmatter and
  caller metadata is ingested again with the same embedding model
- **THEN** nothing is embedded or written, version `N` stays active, and the answer is a success
  with `chunksCreated: 0`, `unchanged: true` and `activeVersion: N`

#### Scenario: Any difference is a change
- **WHEN** the new document differs from the active version in one chunk's text, in its chunk
  count, in its chunk order, in its caller metadata, in a frontmatter field, or in the embedding
  model
- **THEN** the ingest writes a new version and retires the previous one, and its answer carries
  neither `unchanged` nor `activeVersion`

#### Scenario: Only the active version is compared
- **WHEN** a `uri` was rolled back so that version `N` is active and a newer version `M` is
  retired, and the content of version `M` is ingested
- **THEN** it is written as a new version greater than `M`; and an ingest of version `N`'s content
  is answered unchanged against `N`

#### Scenario: A uri that is not settled is not compared
- **WHEN** the `uri` has two versions with chunks that are not retired (an ingest storing a new
  version, or a rollback half applied), or its active version has a retired chunk, a missing
  chunk or an extra chunk
- **THEN** the ingest writes a new version, and exactly one version is active once the cutover
  ends

#### Scenario: Two ingests of the active content at once
- **WHEN** two ingests of the content the active version holds read the `uri` at the same time
- **THEN** both answer unchanged, and neither writes nor is refused

#### Scenario: Chunks stored before the embedding model was recorded
- **WHEN** a `uri`'s active version was stored without `embeddingModel` and the same document is
  ingested again
- **THEN** the ingest writes a new version whose chunks carry `embeddingModel`

### Requirement: An operation that needs every point of a uri fails at the read cap instead of acting on part of it
A per-uri read returns at most `URI_QUERY_LIMIT` points. When a read of a `uri` returns that many,
the ingest, the version listing and the rollback SHALL fail with a controlled error that carries
the code `KNOWLEDGE_URI_READ_CAPPED`, the `uri` and the read limit, and SHALL write nothing from
that read. A delete of every point of a `uri` SHALL be complete: it SHALL delete what each read
returned and read again while a read returned the limit, and SHALL fail with an error, not loop,
when a point it deleted is read again. The ingest's re-read before its cutover SHALL fall back to
the read the ingest started from when that re-read reaches the limit. The cutover reconciler SHALL
keep skipping such a `uri` as `read-capped`.

#### Scenario: An ingest of a uri at the cap
- **WHEN** a `uri` holds `URI_QUERY_LIMIT` stored points or more and a document is ingested at it
- **THEN** the answer is an error with code `KNOWLEDGE_URI_READ_CAPPED`, and nothing is chunked,
  embedded or stored

#### Scenario: A rollback of a uri at the cap
- **WHEN** a `uri` holds `URI_QUERY_LIMIT` stored points or more and a rollback of it is requested
- **THEN** the answer is an error with code `KNOWLEDGE_URI_READ_CAPPED` that says nothing was
  written, and no lifecycle state changes

#### Scenario: A delete of a uri past the cap removes every point
- **WHEN** a `uri` holds more stored points than `URI_QUERY_LIMIT` and it is deleted by uri, or
  git sync deletes it because its file is gone upstream
- **THEN** every point of the `uri` is deleted and the count deleted is the number it held

#### Scenario: The reconciler is unchanged
- **WHEN** the cutover reconciler reads a `uri` and the read returns `URI_QUERY_LIMIT` points
- **THEN** it skips the `uri` with reason `read-capped` and writes nothing, as before

### Requirement: An ingest of a uri that holds many points logs a growth warning
An ingest SHALL log one warning, on the first read of its `uri`, when the `uri` holds more than
`URI_POINTS_WARN_THRESHOLD` (half of `URI_QUERY_LIMIT`) stored points, with the `uri`, the number
of points, the number of versions, the threshold and the read limit, and SHALL then go on as
usual. It SHALL NOT log it at or below the threshold.

#### Scenario: Above the threshold
- **WHEN** a document is ingested at a `uri` that holds `URI_POINTS_WARN_THRESHOLD + 1` points
- **THEN** exactly one warning is logged with the `uri`, the point and version counts, the
  threshold and the read limit, and the ingest completes

#### Scenario: At the threshold
- **WHEN** a document is ingested at a `uri` that holds exactly `URI_POINTS_WARN_THRESHOLD` points
- **THEN** no growth warning is logged
