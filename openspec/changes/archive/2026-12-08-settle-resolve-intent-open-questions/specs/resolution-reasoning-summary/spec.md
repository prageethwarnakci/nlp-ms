## MODIFIED Requirements

### Requirement: The service reports an explicit submit override on every path that returns a request body
When the caller passes `submit: true`, the query text asks for a draft, the result is resolved and its
`requestBody.submit` is a boolean, the result SHALL carry exactly one warning with `code`
`SUBMIT_OVERRIDE`, `reason` `NL_DRAFT_OVERRIDDEN` and `httpStatus` 200. Before the warning is computed, and before a
confirmation token is signed, the caller's explicit `submit` (`true` or `false`) SHALL be imposed on every resolved
result whose `requestBody.submit` is a boolean, in both directions, whichever path wrote the body: the AI-only result
and the AI side the domain-ambiguity divergence keeps included. A body the deterministic path wrote already carries the
caller's value, so it is unchanged. No `submit` SHALL be added to a body that carries none, an unresolved result SHALL
be left as it is, and when the caller sent no `submit` the body keeps the `submit` it was resolved with (the NLP
inference). Each body changed this way SHALL be logged once as a structured info entry with the request identifier and
the imposed value only. The warning's `message` SHALL describe the request body it is attached to: when
`requestBody.submit` is `true` it is the one the service has always used for it (it says the service is forcing
Acknowledged); a body with `submit: false` SHALL NOT be described as forced to Acknowledged, and the text for it says
the body has `submit:false`, creates a Draft, and did not get the caller's `submit:true` (after the imposition above no
returned body is in that state). For a specification activation (`authorSpecDraft`), whose body the service replaces
with its activation constant after this warning is computed, the message follows the body as resolved, before that
replacement. The query text asks for a draft when it contains, as a whole word and in any
letter case, `draft`, `save as draft`, `create draft` or `make draft`. The service SHALL write this warning
itself, from the query as received, the `submit` value the caller sent and the `submit` of the returned body, on every
path that returns such a result: both the AI path and the deterministic path resolved, only the AI path resolved, only
the deterministic path resolved, and no AI provider available. It SHALL NOT depend on the deterministic path
having succeeded, and no part of it SHALL come from the AI's output. The warning SHALL NOT withhold
dispatch: `NL_DRAFT_OVERRIDDEN` is not among the reasons that withhold dispatch, and `dispatch.ready`, the
confirmation token, `guidance`, `draftDetectedInNLP` and every other warning SHALL be exactly what they are without
the warning. The imposed `submit` is the only change to the body, and it changes no dispatch-gating warning, so
`dispatch.ready` is what it is for the same body carrying the caller's value.

The result SHALL carry no such warning when the caller passed `submit: false` or no `submit`, when the query
text contains none of the draft keywords, when the result is not resolved, or when it carries no
`requestBody.submit` (a read or destructive operation, a specification body).

#### Scenario: Both paths resolved
- **WHEN** the query is `save as draft: create surgical slice in Sydney` with `submit: true`, and the AI
  path and the deterministic path both resolve it
- **THEN** the result carries exactly one `NL_DRAFT_OVERRIDDEN` warning, the service's, and
  `requestBody.submit` is `true`

#### Scenario: Both paths resolved, the AI wrote submit false
- **WHEN** the same query and `submit: true` resolve on both paths and the AI's body carries `submit: false`
- **THEN** the merged `requestBody.submit` is `true` (the deterministic value is imposed) and the result carries
  exactly one `NL_DRAFT_OVERRIDDEN` warning, with the message that says the service is forcing Acknowledged

#### Scenario: Only the AI path resolved
- **WHEN** the same query and `submit: true` resolve on the AI path and the deterministic path fails, the AI's body
  carries `submit: true`, and the AI's output contains no override warning
- **THEN** the result carries exactly one `NL_DRAFT_OVERRIDDEN` warning, the service's, beside the
  `DETERMINISTIC_PATH_FAILED` warning, with the message that says the service is forcing Acknowledged

#### Scenario: Only the AI path resolved, the AI kept submit false
- **WHEN** the same query and `submit: true` resolve on the AI path alone and the AI's body carries `submit: false`
- **THEN** `requestBody.submit` is `true` (the caller's value is imposed), the result carries exactly one
  `NL_DRAFT_OVERRIDDEN` warning, with the message that says the service is forcing Acknowledged, and its warnings,
  `requestBody` and `dispatch` equal those of the same answer with `submit: true` in the AI's body

#### Scenario: Only the AI path resolved, an explicit false wins over the AI's true
- **WHEN** a query resolves on the AI path alone with `submit: false`, and the AI's body carries `submit: true`
- **THEN** `requestBody.submit` is `false`, the result carries no `NL_DRAFT_OVERRIDDEN` warning, and `dispatch.ready`
  is what it is for the same answer with `submit: false` in the AI's body

#### Scenario: The divergence keeps the AI's body, and it gets the caller's value
- **WHEN** `save as draft: create surgical slice with load balancing in Sydney` is sent with `submit: true`, the
  deterministic path flags domain ambiguity, and the AI resolves it with `submit: false` in its body
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE`, `requestBody.submit` is `true`, and the result carries
  exactly one `NL_DRAFT_OVERRIDDEN` warning, with the message that says the service is forcing Acknowledged

#### Scenario: An omitted submit keeps the NLP inference on an AI-only body
- **WHEN** a query resolves on the AI path alone with no `submit`
- **THEN** `requestBody.submit` is the value the AI's body carries, and no body is changed

#### Scenario: Only the deterministic path resolved, or no AI provider
- **WHEN** the same query and `submit: true` resolve on the deterministic path alone because the AI path
  failed, did not resolve, or was not run
- **THEN** the result carries exactly one `NL_DRAFT_OVERRIDDEN` warning, the service's, with the message that says the
  service is forcing Acknowledged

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
