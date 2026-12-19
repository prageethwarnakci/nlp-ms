## ADDED Requirements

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

#### Scenario: AI omits targets/constraints entirely, regex fails on location extraction
- **WHEN** resolving an intent where regex fails with `LOCATION_NOT_PROVIDED`
  (e.g. a bare lowercase place name with no preposition) and AI resolves
  successfully but returns no `targets` and no `serviceClass`/`priority`/
  `redundancyRequired` in `constraints`
- **THEN** the merged result's `targets` and `constraints` are filled from
  the resolved domain's KB defaults (e.g. load-balancer's
  `premium`/`high`/`true`/10ms/99.99%/5ms/0.01%), not left empty or defaulted
  to unrelated hardcoded values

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

### Requirement: Backfill does not introduce a new warning
Filling a gap from KB defaults in this scenario SHALL NOT add a new
`warnings[]` entry beyond the existing `REGEX_PATH_FAILED` warning already
emitted for this branch.

#### Scenario: Only REGEX_PATH_FAILED is present after backfill
- **WHEN** a targets/constraints backfill occurs in the "only AI succeeded"
  branch
- **THEN** `warnings[]` contains `REGEX_PATH_FAILED` (as before) and no
  additional warning reason related to the backfill itself
