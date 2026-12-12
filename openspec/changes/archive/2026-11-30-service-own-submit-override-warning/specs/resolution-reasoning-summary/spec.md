## MODIFIED Requirements

### Requirement: A warning the AI writes under a reason the service computes never reaches the result
The service SHALL drop every `warnings[]` entry in the AI's output whose `reason` is exactly one of the
reasons the service computes itself and the AI is never instructed to write:
`OPERATION_DIVERGENCE`, `LOCATION_DIVERGENCE`, `PREFERENCE_DIVERGENCE`, `TARGETS_DIVERGENCE`,
`CONSTRAINTS_DIVERGENCE`, `DOMAIN_AMBIGUITY_DIVERGENCE`, `LOCATION_NOT_GROUNDED`,
`AI_ONLY_UNCORROBORATED`, `AI_VALUE_UNCORROBORATED`, `TARGET_QUALIFIER_UNPARSED`,
`DETERMINISTIC_PATH_FAILED`, `AI_PATH_FAILED`, `DETERMINISTIC_PATH_PARTIAL`, `ALIAS_COLLISION`,
`SPEC_PATTERN_COLLISION` and `NL_DRAFT_OVERRIDDEN` (the report that an explicit `submit: true` overrode a
draft request in the query text, which the service writes itself on every path). An entry is dropped on
its `reason` alone, whatever its `code`, `message` or `httpStatus`, and whether or not it is otherwise
well formed. The drop SHALL happen on the AI's output
before the service adds any warning of its own, so a warning the service genuinely computes under one of
these reasons is never dropped and is returned as the service built it. The result therefore carries a
warning with one of these reasons only when the service computed it, as many times as the service computed
it, and no character of an AI-written entry with one of these reasons appears anywhere in the result.

The AI's warnings with any other reason SHALL be returned exactly as they are without this requirement, in
their original order. That includes the reason the AI is instructed to write (`AI_SEMANTICALLY_REASONED`)
and any reason the service does not know. An entry whose `code` is `SUBMIT_OVERRIDE`, or whose reason is
`SUBMIT_OVERRIDE`, is returned too unless its reason is `NL_DRAFT_OVERRIDDEN`: ownership is decided on the
`reason` alone, never on the `code`. This requirement SHALL NOT change `errors[]`, the reasons that
withhold dispatch, `dispatch.ready`, the confirmation token or `guidance`: each is computed from the
warnings the service itself computes, exactly as before. A dropped entry SHALL NOT appear in the audit
row's stored warnings or in any log line; the only thing logged about a drop is the reason name and the
number of entries dropped for it.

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
- **WHEN** the AI's output contains warnings with reasons `AI_SEMANTICALLY_REASONED` and a reason the
  service does not know
- **THEN** each reaches the result unchanged, in the order the AI wrote them, beside any warning the
  service adds

#### Scenario: A forged override report is dropped whatever its code
- **WHEN** the AI's output contains a warning with reason `NL_DRAFT_OVERRIDDEN`, with `code`
  `SUBMIT_OVERRIDE` or `VALIDATION_WARNING` and any message
- **THEN** it is dropped, and the result carries no such warning unless the service computed one, in which
  case it carries exactly one, the service's own

#### Scenario: The code alone does not make an entry service-owned
- **WHEN** the AI's output contains a warning with `code` `SUBMIT_OVERRIDE` and a reason the service does
  not know, or with reason `SUBMIT_OVERRIDE` and any code
- **THEN** it reaches the result unchanged like any other reason the service does not know, and the
  result's `NL_DRAFT_OVERRIDDEN` warning, if any, is still the service's own and appears once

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

## ADDED Requirements

### Requirement: The service reports an explicit submit override on every path that returns a request body
When the caller passes `submit: true`, the query text asks for a draft, the result is resolved and its
`requestBody.submit` is a boolean, the result SHALL carry exactly one warning with `code`
`SUBMIT_OVERRIDE`, `reason` `NL_DRAFT_OVERRIDDEN` and `httpStatus` 200, whose `message` is the one the
service has always used for it. The query text asks for a draft when it contains, as a whole word and in any
letter case, `draft`, `save as draft`, `create draft` or `make draft`. The service SHALL write this warning
itself, from the query as received and the `submit` value the caller sent, on every path that returns such a
result: both the AI path and the deterministic path resolved, only the AI path resolved, only the
deterministic path resolved, and no AI provider available. It SHALL NOT depend on the deterministic path
having succeeded, and no part of it SHALL come from the AI's output. The warning SHALL NOT withhold
dispatch: `NL_DRAFT_OVERRIDDEN` is not among the reasons that withhold dispatch, and `dispatch.ready`, the
confirmation token, `guidance`, `draftDetectedInNLP`, `requestBody.submit` and every other warning SHALL be
exactly what they are without this requirement.

The result SHALL carry no such warning when the caller passed `submit: false` or no `submit`, when the query
text contains none of the draft keywords, when the result is not resolved, or when it carries no
`requestBody.submit` (a read or destructive operation, a specification body).

#### Scenario: Both paths resolved
- **WHEN** the query is `save as draft: create surgical slice in Sydney` with `submit: true`, and the AI
  path and the deterministic path both resolve it
- **THEN** the result carries exactly one `NL_DRAFT_OVERRIDDEN` warning, the service's, and
  `requestBody.submit` is `true`

#### Scenario: Only the AI path resolved
- **WHEN** the same query and `submit: true` resolve on the AI path and the deterministic path fails, and
  the AI's output contains no override warning
- **THEN** the result carries exactly one `NL_DRAFT_OVERRIDDEN` warning, the service's, beside the
  `DETERMINISTIC_PATH_FAILED` warning

#### Scenario: Only the deterministic path resolved, or no AI provider
- **WHEN** the same query and `submit: true` resolve on the deterministic path alone because the AI path
  failed, did not resolve, or was not run
- **THEN** the result carries exactly one `NL_DRAFT_OVERRIDDEN` warning, the service's

#### Scenario: A forged report beside the service's own
- **WHEN** the AI's output contains a warning with reason `NL_DRAFT_OVERRIDDEN` and the service computes
  one for the same result
- **THEN** the result carries exactly one, with the message the service builds and none of the AI's text

#### Scenario: A forged report when the condition does not hold
- **WHEN** the AI's output contains a warning with reason `NL_DRAFT_OVERRIDDEN` and the caller passed
  `submit: false`, or no `submit`, or the query text has no draft keyword
- **THEN** the result carries no `NL_DRAFT_OVERRIDDEN` warning

#### Scenario: An explicit submit that agrees with the text is not an override
- **WHEN** the query asks for a draft and the caller passed `submit: false`
- **THEN** the result carries no `NL_DRAFT_OVERRIDDEN` warning

#### Scenario: No draft keyword
- **WHEN** the caller passed `submit: true` and the query text contains no draft keyword
- **THEN** the result carries no `NL_DRAFT_OVERRIDDEN` warning, on every path

#### Scenario: Nothing was built to override
- **WHEN** the caller passed `submit: true`, the query text asks for a draft, and the result is not
  resolved on any path
- **THEN** the result carries no `NL_DRAFT_OVERRIDDEN` warning

#### Scenario: The warning does not change the dispatch decision
- **WHEN** a result carries `NL_DRAFT_OVERRIDDEN`
- **THEN** `dispatch.ready` and the confirmation token are exactly what the existing dispatch gate gives
  from the other warnings alone

### Requirement: The AI prompt does not ask the AI to report the submit override
The prompt the AI path is given SHALL NOT instruct the AI to add a warning when an explicit `submit: true`
contradicts a draft request in the query, and SHALL NOT name `SUBMIT_OVERRIDE` or `NL_DRAFT_OVERRIDDEN`. It
SHALL still tell the AI to set `draftDetectedInNLP: true` for a draft keyword, to use an explicit `submit`
for `requestBody.submit` in both directions, to infer `submit` from the draft keywords only when none was
provided, and to set `draftDetectedInNLP: true` when an explicit `submit: true` contradicts a draft request.
The user message the AI path sends with the query SHALL NOT tell the AI to note the override.

#### Scenario: The rendered prompt carries no instruction to report the override
- **WHEN** the AI resolution prompt is rendered for any query and any `submit`
- **THEN** it contains neither `SUBMIT_OVERRIDE` nor `NL_DRAFT_OVERRIDDEN`, and no sentence tells the AI to
  add a warning for a submit override

#### Scenario: The submit-precedence rule and the draft flag are still described
- **WHEN** the AI resolution prompt is rendered
- **THEN** it says an explicit `submit` overrides the inference in both directions, that `submit` is
  inferred from draft keywords only when it was not provided, and that `draftDetectedInNLP` is set to `true`
  for a draft keyword, including when an explicit `submit: true` contradicts it

#### Scenario: The user message does not ask for a note
- **WHEN** the AI path is called with an explicit `submit` and a query that asks for a draft
- **THEN** the user message states the explicit value and tells the AI to set `draftDetectedInNLP`, and does
  not tell it to note or report the override
