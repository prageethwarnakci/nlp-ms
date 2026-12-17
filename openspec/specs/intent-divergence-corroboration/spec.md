# intent-divergence-corroboration Specification

## Purpose
Detects when a `resolveIntent` AI-resolved value for a `targets`/`constraints` field is
uncorroborated by both the deterministic path and the system's hardcoded fallback defaults,
and surfaces a distinct, stronger-severity warning (`AI_VALUE_UNCORROBORATED`) for it — in
addition to, not instead of, the existing `TARGETS_DIVERGENCE`/`CONSTRAINTS_DIVERGENCE`
warnings. Dispatch is already blocked for any divergence regardless of severity; this
capability adds triage information so a human (or an automated override workflow) can tell
"AI's number is a bit off" from "AI's number isn't corroborated by anything the system
knows" when deciding whether a blocked resolution is safe to manually override. Created by
change `surface-uncorroborated-ai-divergence-severity`.

## Requirements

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
Detecting an uncorroborated AI value SHALL NOT change which value (AI's or the
deterministic path's) is used in the final resolved `requestBody` — the existing AI-wins
merge policy is unchanged.

#### Scenario: AI's uncorroborated value still appears in requestBody
- **WHEN** AI's `maxPacketLossPercent` value is flagged `AI_VALUE_UNCORROBORATED`
- **THEN** the resolved `requestBody`'s `targets.maxPacketLossPercent` still equals AI's
  value, not the deterministic path's value or the hardcoded fallback default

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
resolution" or "the deterministic path") wherever it names that path, and SHALL NOT call it
"regex". This covers the
warning reasons `LOCATION_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`,
`AI_VALUE_UNCORROBORATED`, `PREFERENCE_DIVERGENCE`, `OPERATION_DIVERGENCE`,
`DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_PATH_FAILED`. Apart from the clause added to the
`LOCATION_DIVERGENCE` message in which AI's location is kept (see that scenario) and the
sentence that says dispatch is withheld, required by the requirement "Every dispatch-gating
reconciliation warning states that dispatch is withheld", only the wording that names the
path changes: each warning keeps its `code`, `reason` and `httpStatus`, is emitted under the
same conditions, carries the same interpolated values, and gates dispatch exactly as before
(the dispatch gate reads `reason`, not `message`). The `AI_PATH_FAILED` message built from an
unresolved AI result SHALL NOT carry text the AI wrote: it names the AI's failure reason only
when that reason is exactly one of a fixed set of reasons the service knows (see the scenario
"AI path fails while the deterministic path resolves"), and reads `unknown reason` otherwise.

#### Scenario: Location divergence where the deterministic location replaces AI's
- **WHEN** AI and the deterministic path disagree on the location and the deterministic
  location is used in place of AI's
- **THEN** the `LOCATION_DIVERGENCE` warning's `message` is
  `AI and deterministic resolution disagreed on location; the deterministic location ("<deterministic id>") was used instead of AI's ("<AI id>"). Dispatch is withheld. Confirm the location, then use override:true to dispatch if the operation allows an override.`

#### Scenario: Location divergence where AI's location is kept
- **WHEN** AI and the deterministic path disagree on the location and AI's value is kept
- **THEN** the `LOCATION_DIVERGENCE` warning's `message` is
  `AI and deterministic resolution disagreed on location; AI's value was kept ("<AI id>"), but the deterministic path computed a different value ("<deterministic id>") that it could not verify against knowledge base aliases. Dispatch is withheld. Confirm the location, then use override:true to dispatch if the operation allows an override.`

#### Scenario: Targets and constraints divergence
- **WHEN** AI's `targets` values differ from the deterministic path's for one or more
  fields
- **THEN** the `TARGETS_DIVERGENCE` warning's `message` is
  `AI and deterministic resolution disagreed on targets (<fields>). AI values returned as authoritative. Dispatch is withheld. Confirm the targets, then use override:true to dispatch if the operation allows an override.`
- **AND** when AI's `constraints` values differ, the `CONSTRAINTS_DIVERGENCE` warning's
  `message` is
  `AI and deterministic resolution disagreed on constraints (<fields>). AI values returned as authoritative. Dispatch is withheld. Confirm the constraints, then use override:true to dispatch if the operation allows an override.`

#### Scenario: Uncorroborated AI value
- **WHEN** an `AI_VALUE_UNCORROBORATED` warning is emitted for a `targets` or
  `constraints` field
- **THEN** its `message` is
  `AI's value for <fields> matches neither the deterministic path's resolved value nor the system's fallback default — treat with extra caution before overriding.`

#### Scenario: Preferred access technology divergence
- **WHEN** AI's `preferredAccessTechnology` is valid for the domain but differs from the
  deterministic path's value, and AI's value is kept
- **THEN** the `PREFERENCE_DIVERGENCE` warning's `message` is
  `AI and deterministic resolution disagreed on preferredAccessTechnology (both valid for <serviceType>); AI's value ("<AI value>") was kept (soft preference), but the deterministic path independently computed "<deterministic value>". Dispatch is withheld. Confirm the preference, then use override:true to dispatch if the operation allows an override.`
- **AND** when AI's value is not valid for the domain and the deterministic path's value
  is used instead, the message is
  `AI's preferredAccessTechnology ("<AI value>") is not valid for <serviceType>; the deterministic path's value ("<deterministic value>") was used instead. Dispatch is withheld. Confirm the preference, then use override:true to dispatch if the operation allows an override.`
- **AND** when AI's value is not valid for the domain and the deterministic path has no
  value, the message is
  `AI's preferredAccessTechnology ("<AI value>") is not valid for <serviceType> and the deterministic path had no fallback value — it was removed. Dispatch is withheld. Confirm the preference, then use override:true to dispatch if the operation allows an override.`
- **AND** when the intent text excludes the technology that AI's value names for the domain, the message is
  `AI's preferredAccessTechnology ("<AI value>") names a technology excluded from <serviceType>'s enum by the intent text — it was removed. Dispatch is withheld. Confirm the preference, then use override:true to dispatch if the operation allows an override.`

#### Scenario: Competing-services divergence
- **WHEN** one path flags competing services and the other resolves confidently
- **THEN** when AI flagged them, the `DOMAIN_AMBIGUITY_DIVERGENCE` warning's `message` is
  `AI flagged competing services (<services>), but deterministic resolution resolved confidently to "<service>". Dispatch is withheld. Confirm the service, then use override:true to dispatch if the operation allows an override.`
- **AND** when the deterministic path flagged them, the message is
  `Deterministic resolution flagged competing services (<services>), but AI resolved confidently to "<service>". Dispatch is withheld. Confirm the service, then use override:true to dispatch if the operation allows an override.`

#### Scenario: Operation divergence against a concrete deterministic operation
- **WHEN** AI's operation classification differs from the deterministic path's and the
  deterministic path classified a concrete operation (its operation is neither absent nor
  `unknown`)
- **THEN** the `OPERATION_DIVERGENCE` warning's `message` is
  `AI and deterministic operations differ. AI operation returned as authoritative. Dispatch is withheld. Re-send the request with an explicit operation and, for an existing resource, its id.`

#### Scenario: Operation divergence
- **WHEN** AI's operation classification differs from the deterministic path's and the
  deterministic path classified no operation (its operation is absent or `unknown`)
- **THEN** the `OPERATION_DIVERGENCE` warning's `message` is
  `AI and deterministic operations differ. AI operation returned as authoritative. Dispatch is withheld. Confirm the operation, then use override:true to dispatch if the operation allows an override.`

#### Scenario: AI path fails while the deterministic path resolves
- **WHEN** the AI path fails (it returns an unresolved result, its tool loop throws, or
  its tool loop returns a failure) and the deterministic path resolves the intent
- **THEN** the `AI_PATH_FAILED` warning's `message` is
  `AI resolution failed (<failure reason>); this result is from the deterministic path only.`
- **AND** when the AI path returned an unresolved result, `<failure reason>` is the `reason` of
  the first entry of that result's `errors` if, and only if, it is exactly one of
  `PARSE_FAILURE`, `INCOMPLETE_AI_RESPONSE`, `RESOLUTION_FAILED`, `CONFIDENCE_TOO_LOW`,
  `LOCATION_NOT_PROVIDED`, `SPEC_NOT_FOUND` or `KB_UNAVAILABLE`, and is `unknown reason`
  otherwise (a reason that is not one of these, a reason that is not a string, or no entry at all)
- **AND** when the AI path's tool loop threw or returned a failure, `<failure reason>` is the
  error text the provider reported, as before

#### Scenario: An AI-written failure reason never reaches the message
- **WHEN** the AI path returns an unresolved result whose first error entry has a `reason` that
  is not one of the seven reasons above (for example a long string, a string that differs from
  one of them only in letter case, padding or a suffix, or a value that is not a string) and
  the deterministic path resolves the intent
- **THEN** the `AI_PATH_FAILED` warning's `message` is
  `AI resolution failed (unknown reason); this result is from the deterministic path only.`
- **AND** no character of the AI's `reason` or of the entry's `message` appears in the warning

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

### Requirement: Every dispatch-gating reconciliation warning states that dispatch is withheld
The `message` of each of these warnings SHALL end with a sentence that says dispatch is
withheld and names what the caller should confirm before using `override:true`, in the form
`Dispatch is withheld. Confirm the <thing>, then use override:true to dispatch if the operation
allows an override.`:
`LOCATION_DIVERGENCE` (both variants; <thing> is `location`), `OPERATION_DIVERGENCE`
(`operation`), `TARGETS_DIVERGENCE` (`targets`), `CONSTRAINTS_DIVERGENCE` (`constraints`),
every variant of `PREFERENCE_DIVERGENCE` (`preference`) and `DOMAIN_AMBIGUITY_DIVERGENCE`
(`service`). The one exception is an `OPERATION_DIVERGENCE` raised when the deterministic path
classified a concrete operation (neither absent nor `unknown`) that differs from AI's: its
`message` SHALL end with `Dispatch is withheld. Re-send the request with an explicit operation
and, for an existing resource, its id.` and SHALL NOT mention `override:true`, because the two
paths disagree about the action to take and an override would dispatch AI's operation, with its
target, as authoritative. An `OPERATION_DIVERGENCE` raised when the deterministic path
classified no operation keeps the first form: AI inferred an operation the deterministic
classifier could not, which is the case an override exists for. Each of these reasons gates
dispatch by itself, so none may rely on another warning to say so. `LOCATION_NOT_GROUNDED` states it, with the same sentence, and `AI_ONLY_UNCORROBORATED` states it, with the
re-send sentence, in their own requirements in `ai-fuzzy-match-confidence-gate`. Only the message changes: each warning keeps
its `code`, `reason` and `httpStatus`, is emitted under the same conditions, carries the same
interpolated values, and gates dispatch exactly as before (the dispatch gate reads `reason`, not
`message`). The qualifier "if the operation allows an override" is there because the dispatch
layer rejects `override:true` for an operation that is unresolved (confidence 0.0) or ambiguous
(it has candidates), with `OVERRIDE_NOT_ALLOWED`; the sentence states what already happens and
SHALL NOT be taken to promise that an override is always accepted. Leaving `override:true` out
of the one exception above changes its text only: whether `dispatchIntent` accepts an override
for such a result is unchanged by this requirement.

#### Scenario: Each divergence warning names what to confirm
- **WHEN** a `LOCATION_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`,
  `PREFERENCE_DIVERGENCE` or `DOMAIN_AMBIGUITY_DIVERGENCE` warning is emitted, or an
  `OPERATION_DIVERGENCE` warning whose deterministic operation is absent or `unknown`
- **THEN** its `message` ends with `Dispatch is withheld. Confirm the <thing>, then use
  override:true to dispatch if the operation allows an override.`, where <thing> is `location`, `targets`, `constraints`,
  `preference`, `service` or `operation` respectively

#### Scenario: A concrete deterministic operation gets the re-send form
- **WHEN** an `OPERATION_DIVERGENCE` warning is emitted because the deterministic path classified
  `deleteIntent` and AI returned `createIntent`
- **THEN** its `message` ends with `Dispatch is withheld. Re-send the request with an explicit
  operation and, for an existing resource, its id.`
- **AND** the `message` does not contain `override`
- **AND** `dispatch.ready` is false and no confirmation token is issued, exactly as before

#### Scenario: The sentence is present whenever the warning gates dispatch
- **WHEN** a result carries any warning whose reason is `LOCATION_DIVERGENCE`,
  `OPERATION_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`,
  `PREFERENCE_DIVERGENCE` or `DOMAIN_AMBIGUITY_DIVERGENCE`
- **THEN** that warning's `message` contains the words "dispatch is withheld" in any letter case
- **AND** `dispatch.ready` is false and no confirmation token is issued, exactly as before

#### Scenario: A divergence warning that is the only gate still says so
- **WHEN** a read or destructive operation has a `LOCATION_DIVERGENCE` and no
  `LOCATION_NOT_GROUNDED` warning (that warning is not raised for those operations)
- **THEN** the `LOCATION_DIVERGENCE` message says dispatch is withheld
