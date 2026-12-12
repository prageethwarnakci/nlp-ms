## MODIFIED Requirements

### Requirement: AI remains authoritative regardless of corroboration status
Detecting an uncorroborated AI value SHALL NOT change which value (AI's or the
deterministic path's) is used in the final resolved `requestBody` — the existing AI-wins
merge policy is unchanged.

#### Scenario: AI's uncorroborated value still appears in requestBody
- **WHEN** AI's `maxPacketLossPercent` value is flagged `AI_VALUE_UNCORROBORATED`
- **THEN** the resolved `requestBody`'s `targets.maxPacketLossPercent` still equals AI's
  value, not the deterministic path's value or the hardcoded fallback default

## ADDED Requirements

### Requirement: Uncorroborated AI target/constraint values are flagged with AI_VALUE_UNCORROBORATED
When `resolveIntent` detects that AI's resolved value for a `targets` field
(`maxLatencyMs`, `minAvailabilityPercent`, `maxJitterMs`, `maxPacketLossPercent`) or a
`constraints` field (`serviceClass`, `priority`, `redundancyRequired`) differs from both
the value the deterministic path resolved for that field AND the hardcoded fallback
default for that field (as defined in `parseDefaultsFromConfig`), the system SHALL emit
an additional warning with `reason: "AI_VALUE_UNCORROBORATED"` naming that field,
alongside the existing `TARGETS_DIVERGENCE`/`CONSTRAINTS_DIVERGENCE` warning for the
same divergence.

#### Scenario: AI value matches neither the deterministic path's value nor the hardcoded fallback default
- **WHEN** resolving an intent where AI returns `maxPacketLossPercent: 0.5` for a field
  where the deterministic path's resolved value is `0.01` and the hardcoded fallback
  default is `0.1`
- **THEN** the response's `warnings[]` includes a warning with `reason:
  "AI_VALUE_UNCORROBORATED"` naming `maxPacketLossPercent`, in addition to the existing
  `TARGETS_DIVERGENCE` warning

#### Scenario: AI value matches the hardcoded fallback default even though it diverges from the deterministic path
- **WHEN** resolving an intent where AI returns `serviceClass: "standard"` for a field
  where the deterministic path's resolved value is `"premium"` (from a KB default), and
  the hardcoded fallback default for `serviceClass` is also `"standard"`
- **THEN** the response's `warnings[]` includes the existing `CONSTRAINTS_DIVERGENCE`
  warning for `serviceClass`, but SHALL NOT include an `AI_VALUE_UNCORROBORATED` warning
  for that field

#### Scenario: AI value matches the deterministic path even though it diverges from the hardcoded fallback default
- **WHEN** resolving an intent where AI's resolved value for a target field equals the
  deterministic path's resolved value for that field, but differs from the hardcoded
  fallback default
- **THEN** no divergence warning of any kind is emitted for that field (AI and the
  deterministic path agree), and `AI_VALUE_UNCORROBORATED` SHALL NOT be emitted for that
  field

#### Scenario: No divergence occurs
- **WHEN** resolving an intent where AI's resolved `targets`/`constraints` values equal
  the deterministic path's resolved values for every compared field
- **THEN** no `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`, or `AI_VALUE_UNCORROBORATED`
  warning is emitted

### Requirement: Reconciliation warning messages call the non-AI path deterministic
The `message` of every warning that `resolveIntent` raises while reconciling the AI path
with the non-AI path SHALL name the non-AI path as the deterministic path ("deterministic
resolution" or "the deterministic path") and SHALL NOT call it "regex". This covers the
warning reasons `LOCATION_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`,
`AI_VALUE_UNCORROBORATED`, `PREFERENCE_DIVERGENCE`, `OPERATION_DIVERGENCE`,
`DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_PATH_FAILED`. Only the wording that names the path
changes: each warning keeps its `code`, `reason` and `httpStatus`, is emitted under the
same conditions, carries the same interpolated values, and gates dispatch exactly as
before (the dispatch gate reads `reason`, not `message`).

#### Scenario: Location divergence where the deterministic location replaces AI's
- **WHEN** AI and the deterministic path disagree on the location and the deterministic
  location is used in place of AI's
- **THEN** the `LOCATION_DIVERGENCE` warning's `message` is
  `AI and deterministic resolution disagreed on location; the deterministic location ("<deterministic id>") was used instead of AI's ("<AI id>").`

#### Scenario: Location divergence where AI's location is kept
- **WHEN** AI and the deterministic path disagree on the location and AI's value is kept
- **THEN** the `LOCATION_DIVERGENCE` warning's `message` is
  `AI and deterministic resolution disagreed on location; AI's value was kept ("<AI id>"), but the deterministic path independently computed a different value ("<deterministic id>").`

#### Scenario: Targets and constraints divergence
- **WHEN** AI's `targets` values differ from the deterministic path's for one or more
  fields
- **THEN** the `TARGETS_DIVERGENCE` warning's `message` is
  `AI and deterministic resolution disagreed on targets (<fields>). AI values returned as authoritative.`
- **AND** when AI's `constraints` values differ, the `CONSTRAINTS_DIVERGENCE` warning's
  `message` is
  `AI and deterministic resolution disagreed on constraints (<fields>). AI values returned as authoritative.`

#### Scenario: Uncorroborated AI value
- **WHEN** an `AI_VALUE_UNCORROBORATED` warning is emitted for a `targets` or
  `constraints` field
- **THEN** its `message` is
  `AI's value for <fields> matches neither the deterministic path's resolved value nor the system's fallback default — treat with extra caution before overriding.`

#### Scenario: Preferred access technology divergence
- **WHEN** AI's `preferredAccessTechnology` is valid for the domain but differs from the
  deterministic path's value, and AI's value is kept
- **THEN** the `PREFERENCE_DIVERGENCE` warning's `message` is
  `AI and deterministic resolution disagreed on preferredAccessTechnology (both valid for <serviceType>); AI's value ("<AI value>") was kept (soft preference), but the deterministic path independently computed "<deterministic value>".`
- **AND** when AI's value is not valid for the domain and the deterministic path's value
  is used instead, the message is
  `AI's preferredAccessTechnology ("<AI value>") is not valid for <serviceType>; the deterministic path's value ("<deterministic value>") was used instead.`
- **AND** when AI's value is not valid for the domain and the deterministic path has no
  value, the message is
  `AI's preferredAccessTechnology ("<AI value>") is not valid for <serviceType> and the deterministic path had no fallback value — it was removed.`

#### Scenario: Competing-services divergence
- **WHEN** one path flags competing services and the other resolves confidently
- **THEN** when AI flagged them, the `DOMAIN_AMBIGUITY_DIVERGENCE` warning's `message` is
  `AI flagged competing services (<services>), but deterministic resolution resolved confidently to "<service>". Use override:true to dispatch anyway.`
- **AND** when the deterministic path flagged them, the message is
  `Deterministic resolution flagged competing services (<services>), but AI resolved confidently to "<service>". Use override:true to dispatch anyway.`

#### Scenario: Operation divergence
- **WHEN** AI's operation classification differs from the deterministic path's
- **THEN** the `OPERATION_DIVERGENCE` warning's `message` is
  `AI and deterministic operations differ. AI operation returned as authoritative.`

#### Scenario: AI path fails while the deterministic path resolves
- **WHEN** the AI path fails (it returns an unresolved result, its tool loop throws, or
  its tool loop returns a failure) and the deterministic path resolves the intent
- **THEN** the `AI_PATH_FAILED` warning's `message` is
  `AI resolution failed (<failure reason>); this result is from the deterministic path only.`

#### Scenario: No reconciliation warning message calls the path regex
- **WHEN** any of the warnings listed in this requirement is emitted
- **THEN** its `message` does not contain the word "regex" in any letter case

#### Scenario: Reasons and gating are unchanged
- **WHEN** a resolution carries any of these warnings
- **THEN** each warning's `code` is `VALIDATION_WARNING`, its `httpStatus` is `200`, its
  `reason` is the same value as before this requirement, and `dispatch.ready` is the
  same as it would have been before the wording change (a divergence warning still gates
  dispatch; `AI_VALUE_UNCORROBORATED` and `AI_PATH_FAILED` still do not gate it on their
  own)

## REMOVED Requirements

### Requirement: Uncorroborated AI target/constraint values are flagged distinctly
**Reason**: Its text and three of its scenario titles name the non-AI path "regex"
("regex-resolved value", "diverges from regex", "matches regex"). Scenario titles cannot
be renamed through a MODIFIED delta (a MODIFIED requirement must keep every scenario
title the current spec has), and a requirement cannot appear in both REMOVED and ADDED
under one title, so it is replaced by an equivalent requirement under a new title that
says "the deterministic path". Behaviour is unchanged: the same condition emits the same
`AI_VALUE_UNCORROBORATED` warning alongside the same divergence warning.
**Migration**: See "Uncorroborated AI target/constraint values are flagged with
AI_VALUE_UNCORROBORATED" above.
