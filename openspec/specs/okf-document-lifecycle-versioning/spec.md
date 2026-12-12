## Purpose

Defines how a knowledge-base document's version and active/retired lifecycle state are tracked
and transitioned in Qdrant payload metadata as documents are re-ingested or rolled back, so that
an update supersedes rather than orphans a document's prior chunks.

## Requirements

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

### Requirement: Points written before versioning existed default to version 1, active
A chunk with no `version` field (written before this capability existed) SHALL be treated as
`version: 1`, and if it also has no `lifecycleState` field, SHALL be treated as `lifecycleState:
"active"` — both are explicit defaults for absent fields, not an unhandled case.

#### Scenario: Pre-existing unversioned point is treated as version 1, active
- **WHEN** a search or version-listing operation encounters a chunk with no `version` field
- **THEN** it is treated identically to a chunk explicitly stored with `version: 1` and, absent a
  `lifecycleState` field, `lifecycleState: "active"`

### Requirement: Re-ingestion cuts over atomically — never a gap with zero active chunks
Re-ingesting a `uri` that already has an active version SHALL write every chunk of the new version
with `lifecycleState: "active"` before any chunk of the previous active version is transitioned to
`lifecycleState: "retired"`. If the new version's write fails partway through, the previous
version's chunks SHALL remain `active` and unmodified, and any partially-written new-version
chunks SHALL be removed.

#### Scenario: Successful re-ingestion retires the prior version only after the new one is complete
- **WHEN** a `uri` at active version `N` is re-ingested and all new-version chunks are written
  successfully
- **THEN** the new version's chunks are `active`, and only afterward are the previous version `N`
  chunks transitioned to `retired`

#### Scenario: A failed re-ingestion leaves the previous version active
- **WHEN** a re-ingestion's write of the new version's chunks fails partway through
- **THEN** the previous active version's chunks remain `active` and are not deleted or retired, and
  any chunks already written for the failed new version are removed

#### Scenario: A brief window may have two active versions
- **WHEN** a re-ingestion's new-version chunks have been written and marked active, but the
  previous version has not yet been transitioned to retired
- **THEN** default search retrieval (which excludes only `retired` chunks) MAY transiently return
  chunks from both versions until the previous version's retirement completes

### Requirement: A prior version can be restored without re-supplying document content
The system SHALL support restoring a specific prior version of a `uri` as the current active
version without requiring the caller to provide the document's content again. Restoring a version
SHALL transition that version's chunks to `active` and transition the chunks of whichever version
was previously active to `retired`, following the same no-gap ordering as re-ingestion.

A rollback SHALL read the `uri` with the plugin's write guard (capability `vector-write-guard`,
the `uri` as the key) and SHALL write every flip with the guard, so that a flip is not written
when another lifecycle operation (another rollback, an ingest cutover or the cutover reconciler)
has written the `uri` since the rollback read it. When a flip is refused, the rollback SHALL read
the `uri` again and restore the version again from that read, at most 5 attempts in all; after the
fifth it SHALL return a controlled error saying that the `uri` kept changing, that the rollback may
be partly applied and that it can be retried. When the plugin does not return a guard token (a
plugin older than the server), the rollback SHALL write nothing and return a controlled error that
names the cause. When the plugin answers a guarded write without saying whether it stored it (the
plugin was replaced by an older one during the rollback), the rollback SHALL stop and return a
controlled error saying that it may be partly applied. The success response and the REST API's
error mapping SHALL NOT change.

#### Scenario: Rollback restores a retired version as active
- **WHEN** a `uri` has an active version `N` and a retired version `N-1`, and a rollback to version
  `N-1` is requested
- **THEN** version `N-1`'s chunks become `active` and version `N`'s chunks become `retired`,
  without the caller supplying document content

#### Scenario: Rollback to a non-existent version is rejected
- **WHEN** a rollback is requested to a version number that does not exist for the given `uri`
- **THEN** the operation is rejected with a controlled validation error and no chunks are modified

#### Scenario: A rollback that loses a race to another lifecycle write repeats itself
- **WHEN** a rollback to version 1 has activated version 1 and, before it retires version 2,
  another operation retires chunks of version 1
- **THEN** the rollback's next write is refused, it reads the `uri` again and restores version 1
  again, it returns a success, and version 1 is the only active version, with every chunk active

#### Scenario: Two rollbacks that read at the same time
- **WHEN** two rollbacks of one `uri` to different versions both read it before either writes
- **THEN** both return a success and exactly one version is active afterwards: the target of the
  rollback that finished last, with every chunk active

#### Scenario: A rollback that keeps losing gives up with a controlled error
- **WHEN** every one of 5 attempts of a rollback has a write refused
- **THEN** the rollback returns a controlled error that says the `uri` kept changing and the
  rollback may be partly applied, and makes no further write

#### Scenario: A plugin that cannot guard
- **WHEN** a rollback reads the `uri` and the plugin returns no guard token
- **THEN** the rollback writes nothing and returns a controlled error that names the plugin as
  older than the server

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

### Requirement: Re-ingestion cutover retires only lower versions and never a higher one
After an ingest has stored every chunk of its version, it SHALL read the existing chunks of the
`uri` again, with the plugin's write guard (capability `vector-write-guard`, the `uri` as the key),
and decide the cutover from that fresh read, not from the read it made before it started. It SHALL
set to `retired` every chunk that is `active` and whose version is lower than its own, including a
lower version stored by another ingest that is still running. It SHALL NOT change the lifecycle
state of any chunk of a higher version. If a higher version of the `uri` is complete (the number of
distinct chunk indexes stored for it equals its `totalChunks`) and has active chunks, the ingest
SHALL NOT make its own version the active one: it SHALL set to `retired` its own chunks that the
fresh read does not show `retired` already (a flip that changes nothing SHALL NOT be written) and report
the outcome as the requirement "The outcome of a concurrent ingest is a success or a controlled
conflict, never a silent loss" of the capability `knowledge-ingest-concurrency` describes. A higher
version that is not complete SHALL NOT cause this.

If no higher complete active version exists, but a chunk that the ingest stored as `active` is
`retired` in the fresh read and another version of the `uri` has an active chunk, the ingest SHALL
NOT retire any chunk of another version: it SHALL set its own chunks that are still `active` to
`retired` and report the outcome as that same requirement describes. This SHALL NOT apply when no
other version has an active chunk, nor to a chunk the ingest stored as `retired`.

Every flip of the cutover SHALL be written with the guard and with the payload-only update
(requirement "A lifecycle flip never brings back a deleted chunk"); a chunk deleted after the fresh
read SHALL stay deleted and SHALL NOT be counted as a chunk the cutover could not retire. When a
flip is refused (another lifecycle operation wrote the `uri` since the fresh read), the ingest SHALL
read the `uri` again and decide again from that read, at most 5 attempts in all; after the fifth,
the outcome of its last decision SHALL stand and the chunks it could not flip SHALL be logged. A
read after a refusal SHALL NOT count as one of those attempts when it shows fewer chunks of the
`uri` `active` than the read before it and no chunk `active` that the read before it did not show
`active` (the `uri` moved toward one active version: only retirements or deletes happened); every
other read SHALL count, the first one included, so the cutover still ends. When
the plugin returns no guard token for the fresh read, or answers a flip with `UNKNOWN_TOOL` (a
plugin older than the server), the cutover SHALL write no flip: the outcome of its decision SHALL
stand with none of its flips made, the ingest SHALL return what that outcome returns, and it SHALL
log one warning that names the plugin as older than the server. When the plugin answers a guarded
flip without saying whether the guard let it through, the cutover SHALL go on without the guard. If
the fresh read fails, the ingest SHALL fall back to the chunks it read before it started, without
the guard, and the failure SHALL NOT turn a finished ingest into an error.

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

#### Scenario: A rollback while the ingest is storing is not undone by its cutover
- **WHEN** version 2 of a `uri` is active, an ingest of version 3 has stored some of its chunks, a
  rollback to version 1 retires version 2 and those chunks and activates version 1, and the ingest
  then stores its last chunk and cuts over
- **THEN** the ingest retires its remaining chunks, does not retire version 1, and returns
  `INGEST_SUPERSEDED` with `version: 3` and `currentVersion: 1`, and version 1 is the only active
  version

#### Scenario: A rollback whose retire lands between the cutover's read and its write
- **WHEN** the ingest's fresh read sees version 1 activated by a rollback that has not yet retired
  the other versions, and the rollback then retires versions 2 and 3 before the cutover writes
- **THEN** the cutover's write is refused, it reads the `uri` again, retires nothing of version 1,
  and returns `INGEST_SUPERSEDED` with `currentVersion: 1`, and version 1 is the only active version

#### Scenario: A pre-retired first ingest is not stood down
- **WHEN** a first ingest of a `uri` stores its chunks as `retired` because its frontmatter declares
  `lifecycle-state: retired`
- **THEN** the ingest returns a success as before

#### Scenario: A plugin older than the server
- **WHEN** the plugin returns no guard token for the fresh read, or answers the cutover's first
  flip with `UNKNOWN_TOOL`
- **THEN** the ingest's version is stored and active, no chunk of another version is written, the
  ingest returns a success, and one warning names the plugin as older than the server

#### Scenario: Two overlapping cutovers whose retirements keep refusing each other
- **WHEN** ingest A (version 2) and ingest B (version 3) of a `uri` at version 1 overlap, B's
  cutover has read version 1 and part of version 2, A's cutover reads with the same guard token and
  finds version 3 complete, and each of B's retirements lands between a read and a write of A's
  cutover, more than 5 times in a row
- **THEN** A is refused each time, reads again, and still retires every chunk of version 2; A
  returns `INGEST_SUPERSEDED` with `version: 2` and `currentVersion: 3`, B returns a success, and
  version 3 is the only active version

#### Scenario: A superseded ingest does not re-retire what the winner retired
- **WHEN** the higher version's cutover has already retired some chunks of the superseded ingest's
  version when the superseded ingest's cutover reads the `uri`
- **THEN** the superseded ingest writes no flip for those chunks, and every lifecycle flip written
  for the `uri` changes the chunk it writes

#### Scenario: A cutover that keeps losing to activations still gives up after 5
- **WHEN** every write of an ingest's cutover is refused and each read after a refusal shows a
  chunk `active` that was not `active` in the read before it
- **THEN** the cutover reads the `uri` 5 times, its last decision stands with the flips it could
  not make, and a warning says it lost every attempt

### Requirement: A lifecycle flip never brings back a deleted chunk
Every flip of a chunk's `lifecycleState` (the re-ingestion cutover, a rollback and the cutover
reconciler) SHALL be written with the plugin's payload-only update (capability
`vector-payload-update`), with the guard where the flip has one, and SHALL NOT be written with a
write that can create a point. A chunk that no longer exists when its flip is written (deleted by
`deleteByUri`, `deleteAll`, a delete of its source, or anything else, after the flip read it) SHALL
stay deleted. A flip to `retired` of such a chunk SHALL count as nothing to flip: it SHALL NOT be
reported as a chunk that could not be flipped. A rollback whose flip to `active` finds such a chunk
SHALL NOT go on with that read: it SHALL read the `uri` again and restore the version again from
that read, within its 5 attempts, and SHALL return the controlled validation error for a version
that does not exist when the version is gone. When part of the version is gone (a delete that is
still running, one point at a time), it SHALL NOT activate the rest and report the version restored:
it SHALL return a controlled error that the version does not exist whole any more and that says
whether anything was written.

When the plugin does not have the payload-only update (it answers `UNKNOWN_TOOL`: a plugin older
than the server), no flip SHALL be written: a rollback SHALL return a controlled error that names
the plugin as older than the server and says whether anything was written, and the cutover and the
reconciler SHALL behave as their requirements state for a plugin older than the server.

#### Scenario: A delete between the cutover's read and its retire
- **WHEN** an ingest's cutover has read the `uri` and, before it retires the lower version, a
  `deleteByUri` of the `uri` completes
- **THEN** the ingest returns a success and no chunk of the `uri` exists afterwards

#### Scenario: A delete between a rollback's read and its activation
- **WHEN** a rollback to version 1 has read the `uri` and, before it activates version 1, a
  `deleteByUri` or a `deleteAll` completes
- **THEN** no chunk of the `uri` exists or is active afterwards, and the rollback returns the
  controlled validation error that version 1 does not exist

#### Scenario: A delete still running removes part of a rollback's target
- **WHEN** a rollback to version 1 has activated chunk 0 of version 1 and, before it activates chunk
  1, a delete of the `uri` that is still running has deleted chunk 1
- **THEN** chunk 1 is not recreated, and the rollback returns a controlled error that version 1
  does not exist whole any more and may be partly applied

#### Scenario: A delete between a rollback's activation and its retire
- **WHEN** a rollback to version 1 has activated version 1 and, before it retires version 2, a
  `deleteByUri` of the `uri` completes
- **THEN** the rollback returns a success and no chunk of the `uri` exists afterwards

#### Scenario: A chunk deleted under the cutover by something else
- **WHEN** one of two lower-version chunks the cutover is retiring is deleted before its flip
- **THEN** the other is retired, the deleted one stays deleted, and the ingest returns a success
  without logging that it could not retire chunks

#### Scenario: A plugin without the payload-only update
- **WHEN** a rollback's first flip is answered with `UNKNOWN_TOOL`
- **THEN** nothing is written and the rollback returns a controlled error that names the plugin as
  older than the server and says that nothing was written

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
