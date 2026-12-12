# fixed-connectivity-domain-test-coverage Specification

## Purpose
Guarantees the fixed-connectivity KB domain's alias corroboration is
exercised by the intent-resolution integration suite, so a future
regression in `spec-identity-catalogue.md`'s Query Patterns surfaces as a
failing test rather than a silent `DETERMINISTIC_PATH_FAILED`/`LOCATION_NOT_GROUNDED`
warning pair in production.

## Requirements

### Requirement: fixed-connectivity domain KB docs are ingested by the intent-resolution integration suite
The intent-resolution integration suite's KB ingestion step SHALL include
the `fixed-connectivity` domain alongside the other domains it already
ingests, so this domain's `resolution-config.md` and
`spec-identity-catalogue.md` are loaded into the knowledge base before any
resolution test runs.

#### Scenario: fixed-connectivity domain is present in the ingested domain set
- **WHEN** the intent-resolution integration suite's KB ingestion step runs
- **THEN** the `fixed-connectivity` domain's KB documents are ingested,
  alongside `surgical-slice`, `load-balancer`, and `ran-energy`

### Requirement: a bare-alias fixed-connectivity intent resolves as fully grounded
An intent that names a fixed-connectivity service using only a bare alias
term from the domain's Query Patterns (e.g. "broadband", without a
qualifying word like "fiber") SHALL resolve to the correct specification
with the location entity fully grounded, and SHALL NOT surface a
`DETERMINISTIC_PATH_FAILED` or `LOCATION_NOT_GROUNDED` warning caused by the alias
match failing.

#### Scenario: "provision broadband in Sydney" resolves fully grounded
- **WHEN** a user submits the intent "provision broadband in Sydney"
- **THEN** the resolution result's `specification.specId` is `ispec-fc-001`,
  `entityConfidence.locationStatus` is `'grounded'`, and `warnings` contains
  no entry with reason `DETERMINISTIC_PATH_FAILED` or `LOCATION_NOT_GROUNDED`
