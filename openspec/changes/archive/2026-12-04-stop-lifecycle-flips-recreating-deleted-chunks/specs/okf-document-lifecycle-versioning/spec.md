## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: Re-ingestion cutover retires only lower versions and never a higher one
After an ingest has stored every chunk of its version, it SHALL read the existing chunks of the
`uri` again, with the plugin's write guard (capability `vector-write-guard`, the `uri` as the key),
and decide the cutover from that fresh read, not from the read it made before it started. It SHALL
set to `retired` every chunk that is `active` and whose version is lower than its own, including a
lower version stored by another ingest that is still running. It SHALL NOT change the lifecycle
state of any chunk of a higher version. If a higher version of the `uri` is complete (the number of
distinct chunk indexes stored for it equals its `totalChunks`) and has active chunks, the ingest
SHALL NOT make its own version the active one: it SHALL set its own chunks to `retired` and report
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
the outcome of its last decision SHALL stand and the chunks it could not flip SHALL be logged. When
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
