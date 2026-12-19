# ai-only-resolution-defaults-backfill Specification

## Purpose
Fills `targets`/`constraints` gaps in an AI-only `resolveIntent` resolution — the
"only AI succeeded" branch of `mergeAIandRegexResultsInner`, taken whenever regex
fails entirely (e.g. `LOCATION_NOT_PROVIDED`) while the AI path still resolves —
from the resolved domain's KB-parsed defaults (`locationSemantics.defaults`).
Mirrors how `reconcileTargetsFromRegex`/`reconcileConstraintsFromRegex` already
treat a one-side-omitted field as a gap-fill, not a divergence, in the
both-succeeded branch — but applied here with only one source (AI) plus a
known-good default, since there is no independently-computed regex value to
diverge from. Created by change `backfill-targets-constraints-when-regex-fails`.

## Requirements

### Requirement: AI-only resolutions backfill missing targets/constraints from KB defaults
When `resolveIntent`'s regex path fails entirely (e.g. `LOCATION_NOT_PROVIDED`)
while the AI path resolves successfully, the system SHALL fill any
`targets` field (`maxLatencyMs`, `minAvailabilityPercent`, `maxJitterMs`,
`maxPacketLossPercent`) that AI left unset — initializing `targets` itself
to an empty object first if AI omitted it entirely — using the resolved
domain's KB-parsed defaults (`locationSemantics.defaults`). The system
SHALL apply the same per-field backfill to `constraints`
(`serviceClass`, `priority`, `redundancyRequired`) **only when a
`constraints` object is already present**; a wholly absent `constraints`
container is left `undefined`, not synthesized (see the dedicated scenario
below for why).

#### Scenario: AI omits fields from present targets/constraints objects, regex fails on location extraction
- **WHEN** resolving an intent where regex fails with `LOCATION_NOT_PROVIDED`
  (e.g. a bare lowercase place name with no preposition) and AI resolves
  successfully but returns an entirely-empty `targets` object and a
  `constraints` object that is present (with `locationId`/`serviceType`
  set, as `validateAIResolvedResult` already requires for a create-class
  resolution) but omits `serviceClass`/`priority`/`redundancyRequired`
- **THEN** the merged result's `targets` and `constraints` are filled from
  the resolved domain's KB defaults (e.g. load-balancer's
  `premium`/`high`/`true`/10ms/99.99%/5ms/0.01%), not left empty or defaulted
  to unrelated hardcoded values — this scenario does not cover a wholly
  absent `constraints` container; see the dedicated scenario below for that
  case

#### Scenario: AI supplies some fields but not others
- **WHEN** AI's result includes `maxLatencyMs` but omits
  `minAvailabilityPercent`, `maxJitterMs`, and `maxPacketLossPercent`
- **THEN** only the omitted fields are filled from KB defaults; AI's
  `maxLatencyMs` value is preserved unchanged

#### Scenario: AI supplies all fields
- **WHEN** AI's result already includes every `targets`/`constraints` field
  this requirement covers
- **THEN** none of them are overwritten by KB defaults, regardless of
  whether AI's values match the KB defaults or not

#### Scenario: AI supplies a generic-looking but present constraints value (out of scope)
- **WHEN** AI's result includes `constraints.serviceClass: "standard"` (a
  value that happens to equal a generic fallback rather than the resolved
  domain's real KB default) while `targets` is genuinely empty
- **THEN** the backfill fills `targets` from KB defaults but leaves
  `constraints.serviceClass` unchanged — a present value, even a
  suspicious-looking one, is not a gap this requirement fills

#### Scenario: No domain resolved (locationSemantics unavailable)
- **WHEN** regex fails entirely and no domain could be selected, so
  `locationSemantics` is undefined
- **THEN** no backfill is attempted and AI's `targets`/`constraints` pass
  through unchanged (existing behavior, no crash)

#### Scenario: constraints is wholly absent (not synthesized, unlike targets)
- **WHEN** AI's result has no `constraints` object at all (only reachable
  for an exempt read/destructive operation — `validateAIResolvedResult`
  already downgrades any `resolved:true`, non-read/destructive result
  missing `constraints.serviceType` to `resolved:false` before this
  backfill runs, so a genuine create-class resolution always has
  `constraints` present here) even though `locationSemantics` is available
- **THEN** `constraints` stays `undefined` — it is not synthesized into
  `{}` and filled, unlike `targets` (which has no required fields and is
  always safe to initialize). `constraints` requires `locationId`, which
  has no KB default; fabricating one would be wrong, not just risky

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
