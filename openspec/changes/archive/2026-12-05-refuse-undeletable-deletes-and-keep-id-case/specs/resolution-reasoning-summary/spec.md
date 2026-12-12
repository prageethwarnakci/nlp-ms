## MODIFIED Requirements

### Requirement: The result reports which resolution paths succeeded
The `resolveIntent` result SHALL include a `reasoning` object whenever the intent went through entity
resolution, and SHALL omit it for results that carry none: a read or destructive operation, a
specification-authoring operation, a request no operation performs (a delete that names a report or a
specification, which the deterministic classifier reads as `unknown` with `reason: "unsupported"`), and a
missing or too-short query. `reasoning` SHALL be set by the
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

#### Scenario: A request no operation performs has no reasoning block
- **WHEN** the query is "delete report rep-2 of intent int-1", with or without an AI provider
- **THEN** the result has no `reasoning`
