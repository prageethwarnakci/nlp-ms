## MODIFIED Requirements

### Requirement: Backfill adds no warning beyond DETERMINISTIC_PATH_FAILED
Filling a gap from KB defaults in the "only AI succeeded" branch SHALL NOT
itself add a `warnings[]` entry: the backfill contributes no warning of its
own. Warnings that an AI-only result carries for independent reasons are
unaffected by whether a backfill occurred, and the backfill neither adds nor
removes them. They include: `DETERMINISTIC_PATH_FAILED` (emitted for this
branch), any dispatch-gating warning decided independently of the backfill (for
example `LOCATION_NOT_GROUNDED`), and any warning the AI itself returned (for
example `AI_SEMANTICALLY_REASONED`).

#### Scenario: Only DETERMINISTIC_PATH_FAILED is present after backfill
- **WHEN** a targets/constraints backfill occurs in the "only AI succeeded"
  branch
- **THEN** `warnings[]` contains `DETERMINISTIC_PATH_FAILED` (as before) and no
  additional warning reason related to the backfill itself

#### Scenario: Independent gating warnings are not attributed to the backfill
- **WHEN** a write operation (neither read nor destructive) resolves in the
  "only AI succeeded" branch with a non-empty location and no model-supplied
  grounding status (the result's `entityConfidence.locationStatus` is absent or
  not `'grounded'`), and a targets/constraints backfill occurs
- **THEN** `warnings[]` contains `DETERMINISTIC_PATH_FAILED` and
  `LOCATION_NOT_GROUNDED`
- **AND** neither of them is contributed by the backfill: the same result with
  no gap to fill carries the same two warnings, and the backfill adds no
  warning reason of its own
- **AND** a warning the AI itself returned, such as `AI_SEMANTICALLY_REASONED`, is
  still present and was not added by the backfill
