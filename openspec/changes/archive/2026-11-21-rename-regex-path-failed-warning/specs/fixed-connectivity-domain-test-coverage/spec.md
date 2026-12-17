## MODIFIED Requirements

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
