## MODIFIED Requirements

### Requirement: Every ingested chunk carries a version number

Every chunk written to the knowledge base SHALL carry an integer `version` field, starting at `1`
for a `uri`'s first ingestion. Re-ingesting an existing `uri` with a document the `uri` does not
already hold (as the requirements "Re-ingesting content the active version already holds writes
nothing" and "Re-ingesting a document the uri holds only as retired writes nothing" define) SHALL
write the new chunks at a version number strictly greater than every version already recorded for
that `uri` — active or retired — never reusing a version number that any existing chunk (of any
lifecycle state) already carries. A version number SHALL belong to exactly one ingest: two ingests
of the same `uri` that overlap in time SHALL NOT write chunks at the same version number, SHALL NOT
write the same point ID, and SHALL NOT leave a version that holds chunks of both documents; the
number is claimed as the requirement "An ingest claims its version by storing its first chunk only
if absent" of the capability `knowledge-ingest-concurrency` describes. Version numbers are unique
and increasing for a `uri` but are not guaranteed to be consecutive: a version that was claimed by
an ingest that then failed or was stopped is never reused.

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

#### Scenario: A changed pre-retired document is written at the next version
- **WHEN** every version of a `uri` is retired, its highest version is `N`, and a document that
  declares `lifecycle-state: retired` and differs from version `N` is ingested
- **THEN** the new chunks are written with `version: N+1` and `lifecycleState: "retired"`

## ADDED Requirements

### Requirement: Re-ingesting a document the uri holds only as retired writes nothing
When a `uri` has stored chunks and none of them is active, an ingest SHALL compare the chunks it
would write with the `uri`'s highest version before it embeds or writes anything, and when they are
equal SHALL write nothing: no point, no lifecycle flip, no claimed version number. They are equal
only when the highest version holds exactly one stored chunk for each new chunk, each new chunk's
payload equals the stored payload at the same `chunkIndex` as the requirement "Re-ingesting content
the active version already holds writes nothing" compares them (everything except `version`,
`ingestedAt`, `lifecycleState` and `supersedesVersion`), and every stored chunk of that version is
in the lifecycle state the new chunk would be written in. A document that would be written active
SHALL therefore never be answered unchanged by a retired version. A lower version SHALL NOT be
compared. Such an ingest SHALL answer success with `chunksCreated: 0`, `chunkIds: []`,
`unchanged: true` and `retiredVersion` set to the highest version, and SHALL NOT carry
`activeVersion`; the REST ingest answer's `data` SHALL carry the same `unchanged` and
`retiredVersion`. An ingest that writes SHALL carry neither field. When the `uri` has an active
chunk, this requirement does not apply, and the comparison with the active version is unchanged.
The decision SHALL be made from the read of the claim attempt that makes it, so an attempt that
lost its claim decides again from its re-read.

#### Scenario: An unchanged pre-retired document is not written again
- **WHEN** a `uri`'s only version `N` was stored retired because its document declares
  `lifecycle-state: retired`, and the same document with the same caller metadata is ingested again
  with the same embedding model
- **THEN** nothing is embedded or written, the `uri` still holds only version `N`, retired, and the
  answer is a success with `chunksCreated: 0`, `unchanged: true` and `retiredVersion: N`, and no
  `activeVersion`

#### Scenario: Any difference from the highest version is a change
- **WHEN** every version of a `uri` is retired and the new document differs from the highest
  version in one chunk's text, its chunk count, its chunk order, its caller metadata, a frontmatter
  field or the embedding model
- **THEN** the ingest writes a new version, and its answer carries neither `unchanged` nor
  `retiredVersion`

#### Scenario: Only the highest version is compared
- **WHEN** every version of a `uri` is retired, version 1 holds document A and version 2 holds
  document B, and document A is ingested again
- **THEN** it is written as version 3; and an ingest of document B instead is answered unchanged
  with `retiredVersion: 2`

#### Scenario: A document that would be written active is not unchanged against a retired copy
- **WHEN** every version of a `uri` is retired, and a document equal to the highest version in
  every compared field is ingested, but it declares no `lifecycle-state: retired` (so it would be
  written active)
- **THEN** the ingest writes a new version, active, and the `uri` has one active version

#### Scenario: An incomplete highest version is not unchanged
- **WHEN** every version of a `uri` is retired and its highest version is missing a chunk or has an
  extra one (an ingest still storing it, or one that stopped)
- **THEN** the ingest writes a new version

#### Scenario: An active document is compared as before
- **WHEN** a `uri` has version `N` active and the same document is ingested again
- **THEN** the answer is a success with `unchanged: true` and `activeVersion: N`, and no
  `retiredVersion`

#### Scenario: A lost claim finds the same pre-retired document stored
- **WHEN** two ingests of the same changed pre-retired document read the `uri` at once, one claims
  the next version and stores it whole, and the other loses its claim and reads again
- **THEN** the second answers unchanged with `retiredVersion` set to the first one's version, and
  writes nothing more
