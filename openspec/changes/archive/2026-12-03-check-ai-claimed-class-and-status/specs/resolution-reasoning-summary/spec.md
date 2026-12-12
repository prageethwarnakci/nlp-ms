## MODIFIED Requirements

### Requirement: The service reports an explicit submit override on every path that returns a request body
When the caller passes `submit: true`, the query text asks for a draft, the result is resolved and its
`requestBody.submit` is a boolean, the result SHALL carry exactly one warning with `code`
`SUBMIT_OVERRIDE`, `reason` `NL_DRAFT_OVERRIDDEN` and `httpStatus` 200. Its `message` SHALL describe the request body it
is attached to: when `requestBody.submit` is `true` it is the one the service has always used for it (it says the
service is forcing Acknowledged); when `requestBody.submit` is `false` (a result whose body the AI wrote and kept at
`false` against the caller's explicit value) it SHALL NOT say the service is forcing Acknowledged, and SHALL say that
the body has `submit:false`, creates a Draft, and did not get the caller's `submit:true`. The service SHALL NOT change
the body to make either text true. For a specification activation (`authorSpecDraft`), whose body the service replaces
with its activation constant after this warning is computed, the message follows the body as resolved, before that
replacement. The query text asks for a draft when it contains, as a whole word and in any
letter case, `draft`, `save as draft`, `create draft` or `make draft`. The service SHALL write this warning
itself, from the query as received, the `submit` value the caller sent and the `submit` of the returned body, on every
path that returns such a result: both the AI path and the deterministic path resolved, only the AI path resolved, only
the deterministic path resolved, and no AI provider available. It SHALL NOT depend on the deterministic path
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
- **THEN** `requestBody.submit` is still `false`, the result carries exactly one `NL_DRAFT_OVERRIDDEN` warning whose
  message does not say the service is forcing Acknowledged and says the body has `submit:false` and creates a Draft,
  and `dispatch.ready`, the confirmation token and every other warning are what they are for a body with `submit: true`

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
