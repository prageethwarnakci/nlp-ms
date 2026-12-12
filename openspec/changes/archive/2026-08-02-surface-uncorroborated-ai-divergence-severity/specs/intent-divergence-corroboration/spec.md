## ADDED Requirements

### Requirement: Uncorroborated AI target/constraint values are flagged distinctly
When `resolveIntent` detects that AI's resolved value for a `targets` field
(`maxLatencyMs`, `minAvailabilityPercent`, `maxJitterMs`, `maxPacketLossPercent`) or a
`constraints` field (`serviceClass`, `priority`, `redundancyRequired`) differs from both
the regex-resolved value for that field AND the hardcoded fallback default for that field
(as defined in `parseDefaultsFromConfig`), the system SHALL emit an additional warning with
`reason: "AI_VALUE_UNCORROBORATED"` naming that field, alongside the existing
`TARGETS_DIVERGENCE`/`CONSTRAINTS_DIVERGENCE` warning for the same divergence.

#### Scenario: AI value matches neither regex-resolved value nor hardcoded fallback default
- **WHEN** resolving an intent where AI returns `maxPacketLossPercent: 0.5` for a field
  where the regex-resolved value is `0.01` and the hardcoded fallback default is `0.1`
- **THEN** the response's `warnings[]` includes a warning with `reason:
  "AI_VALUE_UNCORROBORATED"` naming `maxPacketLossPercent`, in addition to the existing
  `TARGETS_DIVERGENCE` warning

#### Scenario: AI value matches the hardcoded fallback default even though it diverges from regex
- **WHEN** resolving an intent where AI returns `serviceClass: "standard"` for a field
  where the regex-resolved value is `"premium"` (from a KB default), and the hardcoded
  fallback default for `serviceClass` is also `"standard"`
- **THEN** the response's `warnings[]` includes the existing `CONSTRAINTS_DIVERGENCE`
  warning for `serviceClass`, but SHALL NOT include an `AI_VALUE_UNCORROBORATED` warning
  for that field

#### Scenario: AI value matches regex even though it diverges from the hardcoded fallback default
- **WHEN** resolving an intent where AI's resolved value for a target field equals the
  regex-resolved value for that field, but differs from the hardcoded fallback default
- **THEN** no divergence warning of any kind is emitted for that field (AI and regex
  agree), and `AI_VALUE_UNCORROBORATED` SHALL NOT be emitted for that field

#### Scenario: No divergence occurs
- **WHEN** resolving an intent where AI's resolved `targets`/`constraints` values equal the
  regex-resolved values for every compared field
- **THEN** no `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`, or `AI_VALUE_UNCORROBORATED`
  warning is emitted

### Requirement: New warning is additive and does not alter dispatch gating
The `AI_VALUE_UNCORROBORATED` warning SHALL NOT be added to
`DISPATCH_GATING_WARNING_REASONS` and SHALL NOT change the computed value of
`dispatch.ready` for any resolution, since ordinary `TARGETS_DIVERGENCE`/
`CONSTRAINTS_DIVERGENCE` warnings already gate `dispatch.ready` to `false` for both
severities.

#### Scenario: dispatch.ready is unaffected by the new warning
- **WHEN** a resolution has both a `TARGETS_DIVERGENCE` warning and its paired
  `AI_VALUE_UNCORROBORATED` warning for the same field
- **THEN** `dispatch.ready` is `false` — identical to what it would be with only the
  `TARGETS_DIVERGENCE` warning present and no `AI_VALUE_UNCORROBORATED` warning

### Requirement: AI remains authoritative regardless of corroboration status
Detecting an uncorroborated AI value SHALL NOT change which value (AI's or regex's) is
used in the final resolved `requestBody` — the existing AI-wins merge policy is unchanged.

#### Scenario: AI's uncorroborated value still appears in requestBody
- **WHEN** AI's `maxPacketLossPercent` value is flagged `AI_VALUE_UNCORROBORATED`
- **THEN** the resolved `requestBody`'s `targets.maxPacketLossPercent` still equals AI's
  value, not regex's value or the hardcoded fallback default
