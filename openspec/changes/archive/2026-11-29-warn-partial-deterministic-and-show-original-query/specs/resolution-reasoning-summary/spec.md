## ADDED Requirements

### Requirement: The result carries the query as received beside the AI's rewrite
Whenever `interpretedQuery` is present, the `resolveIntent` result SHALL include `originalQuery`, a string
equal, character for character, to the query as received: the same text that `requestBody.humanExpression`
carries. `originalQuery` SHALL be omitted whenever `interpretedQuery` is omitted. It is set by the service
and SHALL NOT be taken from the AI's output: a value the AI writes into it SHALL NOT reach the caller.
`originalQuery` SHALL NOT be copied into `guidance`, into any warning message, or into a log line, and
SHALL NOT be used to build `requestBody`. It is the caller's own text returned as data, so it is not
subject to the safe-display-text rule that applies to `interpretedQuery`; it is returned unchanged and
untruncated. `interpretedQuery` remains a string, and `interpretedQueryVerified`, `reasoning` and
`guidance` SHALL have the same values they would have without `originalQuery`.

#### Scenario: A rewritten query carries both strings
- **WHEN** the query is `crat lb in melb` and the AI path rewrites it as `create lb in melbourne`
- **THEN** the result includes `originalQuery: "crat lb in melb"` and `interpretedQuery: "create lb in
  melbourne"`, and `requestBody.humanExpression` is `crat lb in melb`

#### Scenario: No rewrite means no original query
- **WHEN** the query is `create lb in sydney` and the AI path returns no rewrite, or a rewrite equal to it
- **THEN** the result has neither `interpretedQuery` nor `originalQuery`

#### Scenario: An unsafe rewrite is omitted together with the original query
- **WHEN** the AI path returns a rewrite that is not safe display text, so `interpretedQuery` is omitted
- **THEN** the result has no `originalQuery` either

#### Scenario: The original query is returned unchanged even when it holds unsafe characters
- **WHEN** the query contains a double quotation mark or an angle bracket, and the AI path returns a
  rewrite that is safe display text
- **THEN** `originalQuery` equals the query exactly, with nothing removed, cleaned or truncated

#### Scenario: A value the AI writes into originalQuery never reaches the caller
- **WHEN** the AI's JSON contains an `originalQuery` of its own, whether or not it also contains a usable
  rewrite
- **THEN** the result has `originalQuery` equal to the query as received if a rewrite is kept, and has no
  `originalQuery` if no rewrite is kept; the AI's value appears in neither case

#### Scenario: The original query never reaches guidance
- **WHEN** dispatch is withheld by a gating warning and a rewrite exists
- **THEN** `guidance` is the same fixed sentence it is without this requirement and contains no character
  of the query as received

#### Scenario: The verification of the rewrite is unchanged
- **WHEN** `interpretedQuery` and `originalQuery` are both present
- **THEN** `interpretedQueryVerified` has the value the existing verification rule gives, the same value
  it would have if `originalQuery` were not returned

### Requirement: A deterministic path that resolved only part of the query is named in a warning
When the result is resolved, the deterministic result for the query as received is resolved, and
`reasoning.deterministic` is `FAILED` (at least one of: `reasoning.operation` is `DIVERGED`,
`reasoning.serviceType` is `UNMATCHED`, `reasoning.location` is not `GROUNDED`), the result SHALL include
a warning with `code` `VALIDATION_WARNING`, `reason` `DETERMINISTIC_PATH_PARTIAL` and `httpStatus` 200. The
`message` SHALL state that the deterministic path only partly resolved the query, SHALL give the
`reasoning` statuses for operation, service type and location, and SHALL say that the deterministic path
did not confirm the result on its own. It SHALL contain no text from the query as received and no text from
the AI's output, and it SHALL NOT say that dispatch is withheld. The warning SHALL NOT withhold dispatch
and SHALL NOT change any other field: `dispatch.ready`, the confirmation token, `guidance`, and every other
warning, in content and in relative order, SHALL be the same as without it. The warning SHALL be omitted
when `DETERMINISTIC_PATH_FAILED` is already present, when `reasoning.deterministic` is `SUCCESS`, when the
result is not resolved, and when the result carries no `reasoning`. The reason is owned by the service: a
warning with reason `DETERMINISTIC_PATH_PARTIAL` that the AI writes SHALL NOT reach the result, whatever
its message, so the result carries this reason only when the service adds it under the rule above, and at
most once. The AI's warnings with any other reason are not affected by this requirement. No existing
warning reason is removed, renamed or reworded.

#### Scenario: A location with no knowledge-base alias
- **WHEN** the query is `create lb in sydni`, the AI path resolves it, and the deterministic path resolves
  the operation and the service type but cannot verify the location against knowledge-base aliases
- **THEN** the result's warnings include `DETERMINISTIC_PATH_PARTIAL`, whose message gives operation
  `MATCHED`, service type `MATCHED` and location `NOT_GROUNDED`, and `dispatch.ready` is `false` exactly as
  it is without the new warning

#### Scenario: A query with a mistyped verb
- **WHEN** the query is `crat lb in melb`, and the deterministic path resolves it with a different
  operation and an unverified location
- **THEN** the result's warnings include `DETERMINISTIC_PATH_PARTIAL` in addition to the warnings it
  carries today, none of which is removed or changed

#### Scenario: A query the deterministic path fully resolves
- **WHEN** the query is `create lb in sydney` and `reasoning.deterministic` is `SUCCESS`
- **THEN** the result has no `DETERMINISTIC_PATH_PARTIAL` warning

#### Scenario: The deterministic path resolved nothing
- **WHEN** the AI path resolves the query and the deterministic result is unresolved, so
  `DETERMINISTIC_PATH_FAILED` is present
- **THEN** the result has no `DETERMINISTIC_PATH_PARTIAL` warning, and `DETERMINISTIC_PATH_FAILED` appears
  exactly once

#### Scenario: The AI path did not run
- **WHEN** no AI provider is available and the deterministic path resolves the query with an unverified
  location
- **THEN** `reasoning.semanticAi` is `SKIPPED` and the result's warnings include
  `DETERMINISTIC_PATH_PARTIAL`

#### Scenario: A result that is not resolved
- **WHEN** the result is not resolved
- **THEN** it has no `DETERMINISTIC_PATH_PARTIAL` warning

#### Scenario: A result with no reasoning block
- **WHEN** the intent is a read operation, a destructive operation, a specification-authoring operation,
  or a missing or too-short query, so the result carries no `reasoning`
- **THEN** it has no `DETERMINISTIC_PATH_PARTIAL` warning

#### Scenario: The warning does not change the dispatch decision
- **WHEN** a result carries `DETERMINISTIC_PATH_PARTIAL`
- **THEN** `dispatch.ready` and the confirmation token are exactly what the existing dispatch gate gives
  from the other warnings alone, and `DETERMINISTIC_PATH_PARTIAL` is not among the reasons that withhold
  dispatch

#### Scenario: A warning the AI writes with this reason never reaches the caller
- **WHEN** the AI's JSON contains a warning with reason `DETERMINISTIC_PATH_PARTIAL` and any message,
  for a query on which the rule above applies
- **THEN** the result carries exactly one `DETERMINISTIC_PATH_PARTIAL` warning, it is the service's own
  with the message the service builds, and no text of the AI's entry appears anywhere in the result

#### Scenario: A forged warning is dropped even when the rule does not apply
- **WHEN** the AI's JSON contains a warning with reason `DETERMINISTIC_PATH_PARTIAL` and the rule above
  does not apply (for example `create lb in sydney`, where every status is matched or grounded)
- **THEN** the result carries no `DETERMINISTIC_PATH_PARTIAL` warning, and the AI's warnings with other
  reasons are returned exactly as they are without this requirement

#### Scenario: Dropping a forged warning logs no text
- **WHEN** the service drops an AI-written warning with reason `DETERMINISTIC_PATH_PARTIAL`
- **THEN** any log line about it carries a count and the reason name, and no part of the dropped entry

#### Scenario: The message carries no query text
- **WHEN** the query contains a double quotation mark, markup, or instruction-like text
- **THEN** the `DETERMINISTIC_PATH_PARTIAL` message is the same text it would be for any query with the
  same three statuses
