## Purpose

Lets a `resolveIntent` caller see, in one place, how the AI path read the whole query, whether that
reading also resolves deterministically, and which resolution paths succeeded, so the caller can proceed
or re-send without decoding several separate warnings. It adds response fields only and does not change
what is gated.

## ADDED Requirements

### Requirement: The result carries the AI's rewrite of the query when the AI had to reason about it
When the AI path returns a rewrite of the whole query and that rewrite differs from the query as
received, the `resolveIntent` result SHALL include `interpretedQuery`, a string holding the rewrite. Two
strings do not differ when they are equal after trimming, collapsing runs of whitespace and ignoring
letter case. `interpretedQuery` SHALL be omitted when the AI returned no rewrite, when the rewrite does
not differ from the query, when the AI path did not run or failed, and when the rewrite is not safe
display text. Safe display text is a non-empty single line of at most 200 characters made only of
letters, digits, spaces and the characters `. , % ' ’ - / ( ) & + : _ #`; it therefore contains no
double quotation mark, backtick, angle bracket, brace, square bracket or control character. A rewrite
that is not safe display text SHALL be omitted, not truncated or cleaned. `interpretedQuery` is
AI-written and is not verified by this requirement; it SHALL NOT be used to build `requestBody`, and
`requestBody.humanExpression` SHALL remain the query as received.

#### Scenario: A misspelled query is rewritten
- **WHEN** the query is `crat lb in melb` and the AI path rewrites it as `create lb in melbourne`
- **THEN** the result includes `interpretedQuery: "create lb in melbourne"` and
  `requestBody.humanExpression` is `crat lb in melb`

#### Scenario: A correctly typed query carries no rewrite
- **WHEN** the query is `create lb in sydney` and the AI path returns a rewrite equal to it, or none
- **THEN** the result has no `interpretedQuery`

#### Scenario: A rewrite that differs only in case or spacing is omitted
- **WHEN** the query is `create lb in sydney` and the AI path returns `Create  LB in Sydney`
- **THEN** the result has no `interpretedQuery`

#### Scenario: An unsafe rewrite is omitted
- **WHEN** the AI path returns a rewrite that is empty, contains a line break, is longer than 200
  characters, or contains a double quotation mark, a backtick, an angle bracket, a brace, a square
  bracket or a control character
- **THEN** the result has no `interpretedQuery`, and the rest of the result is unaffected

#### Scenario: A rewrite with allowed punctuation is kept
- **WHEN** the query is `crat lb at st. george's` and the AI path rewrites it as
  `create lb at st. george's hospital (main site)`
- **THEN** the result includes that rewrite as `interpretedQuery`

#### Scenario: No rewrite when the AI path did not produce a result
- **WHEN** the AI path is unavailable, or fails, so the result comes from the deterministic path alone
- **THEN** the result has no `interpretedQuery`

### Requirement: The rewrite is marked verified only when it resolves deterministically to the same result
Whenever `interpretedQuery` is present, the result SHALL include `interpretedQueryVerified`, set by the
service and never by the AI. It SHALL be `true` only when a deterministic resolution of the
`interpretedQuery` text, made without the AI path, is resolved, has a grounded location, and has the
same operation, specification, location, targets, constraints and preferences as the result being
returned. The targets, constraints and preferences compared are the same fields that the existing
warnings `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE` and `PREFERENCE_DIVERGENCE` compare, so a
rewrite is never marked verified while the returned request still differs from the deterministic one on
any of them. In every other case, including when that deterministic resolution cannot be completed,
`interpretedQueryVerified` SHALL be `false`. Verifying the rewrite SHALL NOT make a request fail, and
`interpretedQueryVerified` SHALL be omitted when `interpretedQuery` is omitted.

#### Scenario: A rewrite that resolves to the same result is verified
- **WHEN** `crat lb in melb` is resolved with the rewrite `create lb in melbourne`, and the
  deterministic resolution of `create lb in melbourne` is resolved with a grounded location
  `AU-VIC-MEL-REG-001` and the same operation, specification, targets, constraints and preferences as
  the returned result
- **THEN** `interpretedQueryVerified` is `true`

#### Scenario: A rewrite that resolves to a different location is not verified
- **WHEN** the AI rewrites the query so that its deterministic resolution gives a different location
  from the returned result
- **THEN** `interpretedQueryVerified` is `false`

#### Scenario: A rewrite that differs on targets, constraints or preferences is not verified
- **WHEN** the deterministic resolution of the rewrite has the same operation, specification and
  location as the returned result but a different value for any target, any constraint, or the
  preferred access technology
- **THEN** `interpretedQueryVerified` is `false`

#### Scenario: A rewrite that does not resolve deterministically is not verified
- **WHEN** the deterministic resolution of the rewrite is not resolved, or its location is not grounded
- **THEN** `interpretedQueryVerified` is `false`

#### Scenario: A failure while verifying does not fail the request
- **WHEN** the deterministic resolution of the rewrite throws, for example because the knowledge base
  cannot be read
- **THEN** `interpretedQueryVerified` is `false` and the result is otherwise the same as it would have
  been without the verification

#### Scenario: No verification without a rewrite
- **WHEN** the result has no `interpretedQuery`
- **THEN** it has no `interpretedQueryVerified`

### Requirement: The result reports which resolution paths succeeded
The `resolveIntent` result SHALL include a `reasoning` object whenever the intent went through entity
resolution, and SHALL omit it for results that carry none: a read or destructive operation, a
specification-authoring operation, and a missing or too-short query. `reasoning` SHALL be set by the
service from the outcome of the paths and SHALL NOT be taken from the AI's output. In this requirement
the deterministic result is the result of the deterministic path run on the query as received, whether
or not the AI path ran. `reasoning` SHALL contain:

- `semanticAi`: `SKIPPED` when the AI path did not run because no AI provider is available; `FAILED`
  when the AI path ran but failed or returned an unresolved result; otherwise `SUCCESS`. `SUCCESS` means
  the AI path returned a usable result, not that the result was verified.
- `operation`: omitted when the returned result has no operation. Otherwise `MATCHED` when the returned
  operation is the operation the deterministic result classified from the query and that operation is a
  determined one, and `DIVERGED` otherwise: when the returned operation differs, when the deterministic
  result has no operation, and when it classified the query as `unknown` because it found no verb.
- `serviceType`: `MATCHED` when the deterministic result matched a knowledge base service type for the
  query, by an exact or a partial alias, and `UNMATCHED` otherwise, including when the deterministic path stopped before establishing
  one. `UNMATCHED` means not established by the deterministic result, not that no such service exists.
- `location`: `GROUNDED` when the deterministic result verified the location against knowledge base
  aliases; `NOT_GROUNDED` when it resolved a named location without verifying it; `ABSENT` when the query
  names no location. When the deterministic path stopped before establishing a location status, the
  value is `ABSENT` if the query names no location and `NOT_GROUNDED` if it names one.
- `deterministic`: describes the query as received. `SUCCESS` only when the deterministic result is
  resolved, `operation` is `MATCHED`, `serviceType` is `MATCHED` and `location` is `GROUNDED`;
  `FAILED` otherwise.

The values SHALL be the same whichever path produced the returned result, including when the
post-resolution location check replaces an unresolved result with a deterministic one.

#### Scenario: A query only the AI path can resolve
- **WHEN** the query is `crat lb in melb`, and the AI path returns a usable result while the
  deterministic path does not agree on the operation and cannot verify the location
- **THEN** `reasoning.semanticAi` is `SUCCESS`, `reasoning.deterministic` is `FAILED`,
  `reasoning.operation` is `DIVERGED` and `reasoning.location` is `NOT_GROUNDED`

#### Scenario: A correctly typed query succeeds on both paths
- **WHEN** the query is `create lb in sydney`
- **THEN** `reasoning.semanticAi` is `SUCCESS`, `reasoning.deterministic` is `SUCCESS`,
  `reasoning.operation` is `MATCHED`, `reasoning.serviceType` is `MATCHED` and `reasoning.location` is
  `GROUNDED`

#### Scenario: The AI path is unavailable and the deterministic path resolves
- **WHEN** no AI provider is available and the deterministic path resolves `create lb in sydney`
- **THEN** `reasoning.semanticAi` is `SKIPPED`, `reasoning.deterministic` is `SUCCESS`,
  `reasoning.operation` is `MATCHED`, `reasoning.serviceType` is `MATCHED` and `reasoning.location` is
  `GROUNDED`

#### Scenario: The AI path fails and the deterministic path resolves
- **WHEN** the AI path rejects, returns a failed result, or returns an unresolved result, and the
  deterministic path resolves `create lb in sydney`, so the result falls back to the deterministic path
- **THEN** `reasoning.semanticAi` is `FAILED`, `reasoning.deterministic` is `SUCCESS` and
  `reasoning.operation` is `MATCHED`

#### Scenario: The AI path resolves and the deterministic path does not
- **WHEN** the AI path returns a resolved result and the deterministic result is unresolved
- **THEN** `reasoning.semanticAi` is `SUCCESS`, `reasoning.deterministic` is `FAILED`, and
  `reasoning.operation` is `MATCHED` if the returned operation is the one the deterministic result
  classified and `DIVERGED` if it is not

#### Scenario: The deterministic path stops before establishing entity confidence
- **WHEN** the deterministic result is unresolved because no location was provided, because no
  specification matched, or because the knowledge base returned nothing
- **THEN** `reasoning.serviceType` is `UNMATCHED`, `reasoning.location` is `ABSENT` if the query names
  no location and `NOT_GROUNDED` if it names one, and `reasoning.deterministic` is `FAILED`

#### Scenario: Neither path resolves
- **WHEN** both the AI path and the deterministic path are unresolved
- **THEN** `reasoning.semanticAi` is `FAILED`, `reasoning.deterministic` is `FAILED`, and the part
  statuses follow the same rules as above

#### Scenario: A rescued location reports the final result
- **WHEN** the AI result is unresolved on confidence with no location, the query does name a location,
  and the post-resolution location check replaces that result with the deterministic one
- **THEN** `reasoning.semanticAi` is `FAILED` and every other status describes the replacing result

#### Scenario: The deterministic path finds no verb
- **WHEN** the query is `crat lb in melb`, the deterministic result classified it as `unknown`, and the
  returned result is that deterministic result because the AI path did not run or failed
- **THEN** `reasoning.operation` is `DIVERGED`, not `MATCHED`, and `reasoning.deterministic` is `FAILED`

#### Scenario: A partial alias still counts as a matched service type
- **WHEN** the deterministic result matched the service type by a partial alias, for example `create lbs
  in sydney`
- **THEN** `reasoning.serviceType` is `MATCHED`

#### Scenario: No operation on the returned result
- **WHEN** the returned result carries no operation
- **THEN** `reasoning` has no `operation` and `reasoning.deterministic` is `FAILED`

#### Scenario: A specification-authoring or read operation has no reasoning block
- **WHEN** the operation is a read, a destructive operation, or the authoring of a specification
- **THEN** the result has no `reasoning`

### Requirement: Guidance offers proceed or re-send only for a verified rewrite
When dispatch is withheld by a gate that `override:true` can lift, and the result has an
`interpretedQuery`, the service SHALL set `guidance` as follows, and only when `guidance` is not already
set. `<subject>` is `Your query "<query>"` when the query as received is safe display text (as defined
in the first requirement), and `Your query` when it is not.

- when `interpretedQueryVerified` is `true`: `<subject> was semantically reasoned as
  "<interpretedQuery>", which also resolves deterministically. Proceed with it (dispatch with
  override:true), or re-send the query.`
- when `interpretedQueryVerified` is `false`: `<subject> was semantically reasoned to a different
  reading, but that reading could not be verified deterministically. Please re-send the query.` This
  text SHALL NOT contain the rewrite and SHALL NOT mention `override:true`.

When `dispatchIntent` would reject `override:true` for the result (the operation is unresolved or
ambiguous), the service SHALL set neither text. Existing `guidance` text, including the
domain-ambiguity guidance, SHALL be left unchanged.

#### Scenario: A verified rewrite offers proceed or re-send
- **WHEN** `crat lb in melb` is withheld by the location and operation gates and
  `interpretedQueryVerified` is `true`
- **THEN** `guidance` is `Your query "crat lb in melb" was semantically reasoned as "create lb in
  melbourne", which also resolves deterministically. Proceed with it (dispatch with override:true), or
  re-send the query.`

#### Scenario: A query that is not safe display text is not echoed
- **WHEN** the query as received contains a double quotation mark, is longer than 200 characters, or
  contains a line break, and the rewrite is verified
- **THEN** `guidance` starts with `Your query was semantically reasoned as` and does not contain the
  query text

#### Scenario: An unverified rewrite asks for a re-send only
- **WHEN** dispatch is withheld by an override-able gate, `interpretedQuery` is present and
  `interpretedQueryVerified` is `false`
- **THEN** `guidance` is `Your query "crat lb in melb" was semantically reasoned to a different reading,
  but that reading could not be verified deterministically. Please re-send the query.`, does not contain
  the rewrite, and does not mention `override:true`

#### Scenario: An operation that cannot be overridden is not offered
- **WHEN** the result is withheld because the operation is ambiguous or unresolved, so `dispatchIntent`
  would answer `OVERRIDE_NOT_ALLOWED`
- **THEN** `guidance` is not set by this requirement

#### Scenario: Existing guidance is preserved
- **WHEN** `guidance` is already set, for example by domain-ambiguity detection
- **THEN** it is not replaced

#### Scenario: No guidance when dispatch is not withheld
- **WHEN** the result is dispatch-ready
- **THEN** this requirement adds no `guidance`

### Requirement: The new fields do not change what is gated or returned today
The fields `interpretedQuery`, `interpretedQueryVerified` and `reasoning` SHALL be optional and
additive. They SHALL NOT change `dispatch.ready`, the confirmation token, the content or order of
`warnings` and `errors`, `entityConfidence`, `requestBody`, or any other field a `resolveIntent` result
carries today, except that `guidance` MAY be set as the previous requirement says. A result with
`interpretedQueryVerified: true` SHALL still require `override:true` to dispatch when a gating warning
withholds dispatch. `dispatchIntent` SHALL accept a `resolveResult` that carries the new fields.

#### Scenario: Verified does not lift the gate
- **WHEN** `crat lb in melb` has `interpretedQueryVerified: true` and its gating warnings are present
- **THEN** `dispatch.ready` is `false` and no confirmation token is issued

#### Scenario: Existing warnings are kept
- **WHEN** a result gains `interpretedQuery`
- **THEN** every warning it carried before, including `AI_SEMANTICALLY_REASONED`, is still present with
  the same `code`, `reason`, `message` and `httpStatus`

#### Scenario: Dispatch accepts a result carrying the new fields
- **WHEN** a caller passes a `resolveResult` that includes `interpretedQuery`, `interpretedQueryVerified`
  and `reasoning` to `dispatchIntent` with `override:true`
- **THEN** the call is processed the same as for a result without them

### Requirement: The AI prompt asks for the rewrite without changing how it is used
The prompt the AI path is given SHALL describe an optional `interpretedQuery` field in the output
format: the whole query rewritten with any misspelled or shorthand terms replaced by the terms the AI
resolved them to, as a single line of at most 200 characters using only letters, digits, spaces and basic
punctuation, to be included only when the AI had to reason about the input. The prompt SHALL state that
the rewrite is for display and is not used to build the request, and SHALL NOT name the retired warning
reason `INPUT_TYPO_CORRECTED`.

#### Scenario: The rendered prompt describes the field
- **WHEN** the AI resolution prompt is rendered
- **THEN** it describes `interpretedQuery` as optional, single-line and at most 200 characters, and does
  not contain the text `INPUT_TYPO_CORRECTED`

#### Scenario: A result without the field is still valid
- **WHEN** the AI returns a resolution with no `interpretedQuery`
- **THEN** the result is processed exactly as it was before this capability existed
