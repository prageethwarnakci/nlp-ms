## ADDED Requirements

### Requirement: AI-only resolution is flagged with DETERMINISTIC_PATH_FAILED
When AI resolves an intent but the deterministic (non-AI) resolution path
fails for the same request, the result SHALL carry a `warnings[]` entry with
`code` `VALIDATION_WARNING` and `reason` `DETERMINISTIC_PATH_FAILED`. The
entry's `message` SHALL begin `Deterministic resolution failed (` followed by
the deterministic path's failure reason and `); this result is from the AI
path only.` The reason `REGEX_PATH_FAILED` SHALL NOT be emitted for this
case.

#### Scenario: Deterministic path fails while AI resolves
- **WHEN** AI resolves an intent and the deterministic path fails for it
  (e.g. with `SPEC_NOT_FOUND`)
- **THEN** `warnings[]` contains an entry with `reason`
  `DETERMINISTIC_PATH_FAILED` whose `message` is
  `Deterministic resolution failed (SPEC_NOT_FOUND); this result is from the AI path only.`
- **AND** `warnings[]` contains no entry with `reason` `REGEX_PATH_FAILED`

#### Scenario: Both paths resolve
- **WHEN** AI and the deterministic path both resolve the intent
- **THEN** `warnings[]` contains no entry with `reason`
  `DETERMINISTIC_PATH_FAILED`

### Requirement: Backfill adds no warning beyond DETERMINISTIC_PATH_FAILED
Filling a gap from KB defaults in the "only AI succeeded" branch SHALL NOT add
a new `warnings[]` entry beyond the existing `DETERMINISTIC_PATH_FAILED`
warning already emitted for this branch.

#### Scenario: Only DETERMINISTIC_PATH_FAILED is present after backfill
- **WHEN** a targets/constraints backfill occurs in the "only AI succeeded"
  branch
- **THEN** `warnings[]` contains `DETERMINISTIC_PATH_FAILED` (as before) and no
  additional warning reason related to the backfill itself

## REMOVED Requirements

### Requirement: Backfill does not introduce a new warning
**Reason**: Its text and scenario title name the warning by its old reason,
`REGEX_PATH_FAILED`. Scenario titles cannot be renamed through a MODIFIED
delta, so the requirement is replaced by an equivalent one that names
`DETERMINISTIC_PATH_FAILED`. Behaviour is unchanged.
**Migration**: See "Backfill adds no warning beyond DETERMINISTIC_PATH_FAILED"
above.
