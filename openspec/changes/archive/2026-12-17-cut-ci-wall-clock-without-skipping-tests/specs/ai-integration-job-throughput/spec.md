## MODIFIED Requirements

### Requirement: A failed shard is rerun within its own cluster, one file at a time
The existing failed-file rerun SHALL apply to each shard independently: when a shard's initial step fails with a known transient-provider signature, only that shard's failed files SHALL be rerun, on that shard's cluster, one file at a time. A failure in one shard SHALL NOT cause another shard's files to be rerun.

#### Scenario: One shard fails and the others pass
- **WHEN** one shard's initial step fails on a transient-provider error and the other shards pass
- **THEN** only the failed shard's rerun step executes, and it re-runs only that shard's failed files

#### Scenario: A rerun of a shard is bounded by its own files
- **WHEN** a shard's failed file is rerun
- **THEN** the rerun's duration is bounded by the durations of that shard's own failed files, not by the suite's total duration

## ADDED Requirements

### Requirement: The location-type file shares its shard with a larger file
The intent-resolution test file `intent-resolution-location-type.test.ts` waits, for a bounded time, for a sibling file of its own shard to have ingested the documents it needs, and the test runner starts a shard's larger files first. It SHALL therefore be in a shard that also holds at least one intent-resolution file that is larger than it on disk, so that a sibling has ingested those documents before it starts. A partition that leaves it alone in a shard, or with only smaller files, SHALL be detected by the automated partition check before the change merges.

#### Scenario: The waiting file has a larger sibling
- **WHEN** the shards' file lists are read
- **THEN** exactly one shard holds `intent-resolution-location-type.test.ts`, and that shard also holds a file with more bytes on disk

#### Scenario: A partition without a larger sibling fails the check
- **WHEN** a partition places the file alone in a shard, or with only files smaller than it
- **THEN** the automated partition check fails and names the file
