## Purpose

Defines how a knowledge-base document's version and active/retired lifecycle state are tracked
and transitioned in Qdrant payload metadata as documents are re-ingested or rolled back, so that
an update supersedes rather than orphans a document's prior chunks.

## ADDED Requirements

### Requirement: Every ingested chunk carries a version number
Every chunk written to the knowledge base SHALL carry an integer `version` field, starting at `1`
for a `uri`'s first ingestion and incrementing by exactly `1` on each subsequent re-ingestion of
that same `uri`.

#### Scenario: First ingestion is version 1
- **WHEN** a document is ingested at a `uri` that has never been ingested before
- **THEN** every chunk for that document is written with `version: 1` and `lifecycleState: "active"`

#### Scenario: Re-ingestion increments the version
- **WHEN** a document already at version `N` (active) is re-ingested at the same `uri`
- **THEN** the new chunks are written with `version: N+1`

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

#### Scenario: Rollback restores a retired version as active
- **WHEN** a `uri` has an active version `N` and a retired version `N-1`, and a rollback to version
  `N-1` is requested
- **THEN** version `N-1`'s chunks become `active` and version `N`'s chunks become `retired`,
  without the caller supplying document content

#### Scenario: Rollback to a non-existent version is rejected
- **WHEN** a rollback is requested to a version number that does not exist for the given `uri`
- **THEN** the operation is rejected with a controlled validation error and no chunks are modified

### Requirement: Version history for a URI can be listed
The system SHALL support listing every version known for a given `uri`, including each version's
number and current `lifecycleState`.

#### Scenario: Listing versions after multiple re-ingestions
- **WHEN** a `uri` has been ingested three times (versions 1, 2, 3, with 3 active)
- **THEN** listing that `uri`'s versions returns all three, with versions 1 and 2 shown as
  `retired` and version 3 shown as `active`
