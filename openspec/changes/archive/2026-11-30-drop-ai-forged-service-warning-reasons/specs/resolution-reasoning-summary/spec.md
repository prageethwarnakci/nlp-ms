## ADDED Requirements

### Requirement: A warning the AI writes under a reason the service computes never reaches the result
The service SHALL drop every `warnings[]` entry in the AI's output whose `reason` is exactly one of the
reasons the service computes itself and the AI is never instructed to write:
`OPERATION_DIVERGENCE`, `LOCATION_DIVERGENCE`, `PREFERENCE_DIVERGENCE`, `TARGETS_DIVERGENCE`,
`CONSTRAINTS_DIVERGENCE`, `DOMAIN_AMBIGUITY_DIVERGENCE`, `LOCATION_NOT_GROUNDED`,
`AI_ONLY_UNCORROBORATED`, `AI_VALUE_UNCORROBORATED`, `TARGET_QUALIFIER_UNPARSED`,
`DETERMINISTIC_PATH_FAILED`, `AI_PATH_FAILED`, `DETERMINISTIC_PATH_PARTIAL`, `ALIAS_COLLISION` and
`SPEC_PATTERN_COLLISION`. An entry is dropped on its `reason` alone, whatever its `code`, `message` or
`httpStatus`, and whether or not it is otherwise well formed. The drop SHALL happen on the AI's output
before the service adds any warning of its own, so a warning the service genuinely computes under one of
these reasons is never dropped and is returned as the service built it. The result therefore carries a
warning with one of these reasons only when the service computed it, as many times as the service computed
it, and no character of an AI-written entry with one of these reasons appears anywhere in the result.

The AI's warnings with any other reason SHALL be returned exactly as they are without this requirement, in
their original order. That includes the reasons the AI is instructed to write (`AI_SEMANTICALLY_REASONED`),
the reasons for the submit-versus-draft override that the AI is told to report and that the service also
computes (`SUBMIT_OVERRIDE` and `NL_DRAFT_OVERRIDDEN`), and any reason the service does not know. This
requirement SHALL NOT change `errors[]`, the reasons that withhold dispatch, `dispatch.ready`, the
confirmation token or `guidance`: each is computed from the warnings the service itself computes, exactly
as before. A dropped entry SHALL NOT appear in the audit row's stored warnings or in any log line; the
only thing logged about a drop is the reason name and the number of entries dropped for it.

#### Scenario: A forged DETERMINISTIC_PATH_FAILED does not suppress the real partial-resolution warning
- **WHEN** the AI's output contains a warning with reason `DETERMINISTIC_PATH_FAILED` and the query is one
  on which the deterministic path resolved only part of it (for example `create lb in sydni`)
- **THEN** the result has no `DETERMINISTIC_PATH_FAILED` warning, and has exactly one
  `DETERMINISTIC_PATH_PARTIAL` warning, the service's own

#### Scenario: A genuine service warning survives an AI-written warning with the same reason
- **WHEN** the AI's output contains a warning with reason `LOCATION_NOT_GROUNDED` and the service also
  computes `LOCATION_NOT_GROUNDED` for the same query because the location could not be verified
- **THEN** the result carries exactly one `LOCATION_NOT_GROUNDED` warning, and its message is the one the
  service builds, not the AI's

#### Scenario: Each service-owned reason is dropped
- **WHEN** the AI's output contains one warning with each reason in the list above, each with a message of
  the AI's choosing, and the service computes none of them for the query
- **THEN** the result carries none of those reasons and none of the AI's message text

#### Scenario: A forged gating reason does not withhold a result the service does not gate
- **WHEN** the AI's output contains a warning with a reason that withholds dispatch, and the service's own
  checks add no such warning
- **THEN** the result carries no such warning, and `dispatch.ready`, the confirmation token and `guidance`
  are exactly what the service's own warnings give

#### Scenario: A forged gating reason does not lift a gate the service computes
- **WHEN** the AI's output contains a warning with a reason that withholds dispatch, and the service also
  computes a warning that withholds dispatch for the same result
- **THEN** the result is still not dispatch-ready, carries no confirmation token, and the withholding
  warning it carries is the service's own

#### Scenario: A forged warning does not stop the provenance gate for a write only the AI path resolved
- **WHEN** the deterministic path fails to resolve a write, the AI path resolves it, and the AI's output
  contains a warning with reason `LOCATION_NOT_GROUNDED` or `AI_ONLY_UNCORROBORATED`
- **THEN** the result carries a withholding warning computed by the service, `dispatch.ready` is `false`
  and no confirmation token is issued

#### Scenario: A forged warning with a malformed shape is dropped too
- **WHEN** the AI's output contains an entry with a service-owned reason and no `message`, or a `message`
  that is not a string
- **THEN** the entry is dropped, and the AI's other entries are unaffected

#### Scenario: Reasons the AI writes legitimately are kept
- **WHEN** the AI's output contains warnings with reasons `AI_SEMANTICALLY_REASONED`, `SUBMIT_OVERRIDE`,
  `NL_DRAFT_OVERRIDDEN` and a reason the service does not know
- **THEN** each reaches the result unchanged, in the order the AI wrote them, beside any warning the
  service adds

#### Scenario: Only an exact reason is dropped
- **WHEN** the AI's output contains a warning whose reason differs from a service-owned reason in case, in
  spacing or by an added suffix, or a warning whose message is the text of a service-owned reason
- **THEN** the entry is returned unchanged

#### Scenario: Dropping logs no text
- **WHEN** the service drops AI-written warnings
- **THEN** each log line about it carries one reason name and a count, and no part of any dropped entry, of
  the query or of the AI's output; and nothing is logged when nothing is dropped

#### Scenario: The audit row stores no forged entry
- **WHEN** the AI's output contains a warning with a service-owned reason and the request is audited
- **THEN** the warnings stored in the audit row hold only the service's own entries and the AI's entries
  with other reasons

#### Scenario: Errors are not affected
- **WHEN** the AI's output contains an `errors[]` entry whose reason equals a service-owned warning reason
- **THEN** this requirement does not touch it

## MODIFIED Requirements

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
when the service's own `DETERMINISTIC_PATH_FAILED` warning is present (an AI-written warning with that
reason is dropped and does not count), when `reasoning.deterministic` is `SUCCESS`, when the result is not
resolved, and when the result carries no `reasoning`. The reason is owned by the service: a warning with
reason `DETERMINISTIC_PATH_PARTIAL` that the AI writes SHALL NOT reach the result, whatever its message, so
the result carries this reason only when the service adds it under the rule above, and at most once. The
AI's warnings under the other reasons the service owns are dropped as well, as the requirement "A warning
the AI writes under a reason the service computes never reaches the result" says; the AI's warnings with
every other reason are not affected by this requirement. No existing warning reason is removed, renamed or
reworded.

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

#### Scenario: A forged DETERMINISTIC_PATH_FAILED does not stand in for the real one
- **WHEN** the deterministic path resolved the query only in part, so the service adds no
  `DETERMINISTIC_PATH_FAILED`, and the AI's output contains a warning with that reason
- **THEN** the AI's warning is dropped, and the result carries the service's own
  `DETERMINISTIC_PATH_PARTIAL` warning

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
- **THEN** the result carries no `DETERMINISTIC_PATH_PARTIAL` warning, and the AI's warnings with reasons
  the AI legitimately writes are returned exactly as they are without this requirement

#### Scenario: Dropping a forged warning logs no text
- **WHEN** the service drops an AI-written warning with reason `DETERMINISTIC_PATH_PARTIAL`
- **THEN** any log line about it carries a count and the reason name, and no part of the dropped entry

#### Scenario: The message carries no query text
- **WHEN** the query contains a double quotation mark, markup, or instruction-like text
- **THEN** the `DETERMINISTIC_PATH_PARTIAL` message is the same text it would be for any query with the
  same three statuses
