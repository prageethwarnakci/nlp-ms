## MODIFIED Requirements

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
