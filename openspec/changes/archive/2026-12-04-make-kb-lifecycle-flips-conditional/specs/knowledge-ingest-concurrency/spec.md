## MODIFIED Requirements

### Requirement: The outcome of a concurrent ingest is a success or a controlled conflict, never a silent loss
Of two overlapping ingests of one uri, or of an ingest and a rollback of that uri, each caller SHALL receive either a success or a controlled error that says what happened. An ingest that finishes storing its chunks and then finds that a higher version of the uri is complete and active (a concurrent ingest that claimed a later version finished first) SHALL set its own chunks to `retired` and SHALL return the error `INGEST_SUPERSEDED` whose details carry `uri`, `version` (its own), `currentVersion` (the higher one) and `retired` (whether its own chunks were retired). An ingest that finishes storing its chunks and then finds that a chunk it stored as `active` was set to `retired` while another version of the uri has an active chunk (a rollback ran while it was storing) SHALL set its own remaining active chunks to `retired`, SHALL NOT retire any chunk of another version, and SHALL return the same error `INGEST_SUPERSEDED`, whose `currentVersion` is the highest complete version that has an active chunk, or, when none is complete, the highest version that has one. In both cases its document SHALL remain stored as a retired version that a rollback can restore. `INGEST_SUPERSEDED` and `INGEST_VERSION_CONFLICT` SHALL be returned in the error payload as `code`, by the ingest core, by the `manageKnowledge` tool in both ingestion modes, and by the REST API.

#### Scenario: The ingest that claimed the later version finishes first
- **WHEN** ingest A claimed version 2 and ingest B claimed version 3, B has stored all its chunks and retired version 1, and then A finishes storing
- **THEN** A returns `INGEST_SUPERSEDED` with `version: 2` and `currentVersion: 3`, A's chunks are retired, version 3 is the only active version, and both versions hold one whole document each

#### Scenario: The ingest that claimed the earlier version finishes first
- **WHEN** ingest A claimed version 2 and ingest B claimed version 3, A finishes and retires version 1, and then B finishes
- **THEN** both callers receive a success, B retires version 2, and version 3 is the only active version

#### Scenario: A version that is not complete does not supersede
- **WHEN** an ingest finishes storing and the only higher version of the uri has fewer stored chunks than its `totalChunks`
- **THEN** the ingest is not superseded, retires the lower active versions and returns a success

#### Scenario: A superseded ingest whose own retire fails says so
- **WHEN** an ingest is superseded and setting its own chunks to retired fails
- **THEN** it still returns `INGEST_SUPERSEDED`, with `retired: false`, and the failure is logged

#### Scenario: A rollback that ran while the ingest was storing
- **WHEN** an ingest of version 3 finishes storing after a rollback to version 1 retired some of its chunks and activated version 1
- **THEN** the ingest returns `INGEST_SUPERSEDED` with `version: 3` and `currentVersion: 1`, all of version 3's chunks are retired, and version 1 is the only active version
