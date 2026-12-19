## MODIFIED Requirements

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

Every flip of the cutover SHALL be written with the guard. When a flip is refused (another
lifecycle operation wrote the `uri` since the fresh read), the ingest SHALL read the `uri` again and
decide again from that read, at most 5 attempts in all; after the fifth, the outcome of its last
decision SHALL stand and the chunks it could not flip SHALL be logged. When the plugin returns no
guard token, or answers a guarded write without saying whether it stored it, the cutover SHALL run
without the guard, as before this requirement had one, and SHALL log a warning that names the
plugin as older than the server. If the fresh read fails, the ingest SHALL fall back to the chunks
it read before it started, without the guard, and the failure SHALL NOT turn a finished ingest
into an error.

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

#### Scenario: A plugin that cannot guard
- **WHEN** the plugin returns no guard token for the fresh read
- **THEN** the cutover retires the lower active versions as before this requirement had a guard,
  logs a warning that names the plugin as older than the server, and returns a success
