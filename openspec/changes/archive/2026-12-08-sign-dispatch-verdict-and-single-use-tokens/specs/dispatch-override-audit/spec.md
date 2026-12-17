## REMOVED Requirements

### Requirement: Recording an override does not change the dispatch
**Reason**: It pinned, as a known gap, that an override of an `AI_ONLY_UNCORROBORATED` result still dispatches; issue #237 Phase 2 closes that gap.

**Migration**: Replaced by "Recording an override does not decide which overrides are accepted", which keeps the rule that recording changes nothing and points at `dispatch-confirmation-gate` for which overrides are accepted.

## MODIFIED Requirements

### Requirement: Every dispatch audit row says whether an override was accepted
The audit row that `dispatchIntent` writes for a call, whatever its outcome (`dispatched`,
`needs_confirmation`, `rejected`, `error`, `dry_run`, `needs_renegotiation`), SHALL carry
`override_accepted`. It SHALL be `true` when the caller posted `override: true` and the call
passed every check that rejects an override: the checks for an unresolvable operation
(confidence 0.0 or missing) and an ambiguous one (it has candidates), and the check that the
posted result carries a valid dispatch verdict whose holds all allow an override. It SHALL be
`false` in every other case, including a call with no `override`, a call with `override: false`,
and a call whose override was rejected with `OVERRIDE_NOT_ALLOWED`. It states that the override
gate was passed, not that the override changed the outcome: an accepted override on a result whose
verdict was already ready is recorded as accepted, and the posted readiness (next requirement) is
what tells the two apart. A row written before this requirement existed SHALL read `NULL`, never
`false`, so that a query can tell "no override" from "not recorded".

#### Scenario: An override bootstraps a token for a withheld result
- **WHEN** a caller posts a result whose verdict is not ready and allows an override, with
  `dispatch.ready: false`, `override: true` and no confirmation token, and the call returns
  `needs_confirmation`
- **THEN** the call's row has `override_accepted: true`, `posted_dispatch_ready: false` and
  `outcome: needs_confirmation`

#### Scenario: The confirmed call is recorded as an override too
- **WHEN** the caller posts the same result with `override: true` and the token that call returned,
  and the request is dispatched
- **THEN** that call's row has `override_accepted: true` and `outcome: dispatched`, and the
  earlier row is not altered, so the two calls leave two rows

#### Scenario: No override
- **WHEN** a dispatch-ready result is dispatched with its own token and no `override`
- **THEN** the row has `override_accepted: false`

#### Scenario: A rejected override is not an accepted one
- **WHEN** a caller posts `override: true` for a result whose operation confidence is `0` (or
  missing), whose `operation.candidates` is non-empty, whose verdict is missing, invalid, expired or
  does not match the posted request, or whose verdict has a hold that refuses an override
- **THEN** the call returns `OVERRIDE_NOT_ALLOWED` and the row has `override_accepted: false` and
  `outcome: rejected`

#### Scenario: An override on a result that was already ready
- **WHEN** a caller posts `override: true` for a result whose verdict is ready, with
  `dispatch.ready: true`
- **THEN** the row has `override_accepted: true` and `posted_dispatch_ready: true`

#### Scenario: A dry run with an override
- **WHEN** a caller posts `override: true` with `dryRun: true` for a result for a write operation
  that passes the override checks
- **THEN** the row has `override_accepted: true` and `outcome: dry_run`
- **AND** for a read operation the row has `override_accepted: true` too, and its `outcome` is
  whatever a dry run of a read returns today (`dry_run`, as for every dry run since GitHub issue
  #285: a read has no confirmation step and nothing is sent in a dry run)

#### Scenario: A row from before the change
- **WHEN** a dispatch row was written before the audit table carried `override_accepted`
- **THEN** the audit query returns `override_accepted: null` for it

## ADDED Requirements

### Requirement: Recording an override does not decide which overrides are accepted
Writing the new audit fields and the log entry SHALL NOT change which overrides are accepted, which
request is built or sent, the token, the status or any other field of the result the caller
receives, or the MCP and REST input and output shapes. Which overrides are accepted is decided by
`dispatch-confirmation-gate`: a result held with `AI_ONLY_UNCORROBORATED`, or with
`OPERATION_DIVERGENCE` against a concrete deterministic operation, is refused, and a result held
only by a hold that allows an override is accepted and dispatched on the confirmed second call.

#### Scenario: An override of an uncorroborated AI-only delete is refused
- **WHEN** a caller dispatches a result held with `AI_ONLY_UNCORROBORATED` with `override: true`,
  then again with any token
- **THEN** both calls return `OVERRIDE_NOT_ALLOWED`, no token is issued, nothing is sent, and both
  rows have `override_accepted: false`

### Requirement: Each refusal of a verdict, a hold or a token leaves its own audit row
A call refused because of its dispatch verdict, a hold that refuses an override, or its
confirmation token SHALL write the call's audit row, like every other call. The row SHALL have:
- `outcome` set to the refusal's status (`rejected` or `error`);
- `error_detail` set to its code (`DISPATCH_NOT_READY`, `CONFIRMATION_MISMATCH`,
  `OVERRIDE_NOT_ALLOWED`, `INVALID_TOKEN`, `TOKEN_EXPIRED` or `TOKEN_ALREADY_USED`) and its message;
- `override_accepted: false` for every override refusal;
- `request_path: null` when no request was built.

Neither the row nor any log line of the refusal SHALL contain the verdict string, a token, the
request body or the confirmation body. No column is added for these refusals.

#### Scenario: A forged ready result
- **WHEN** a hand-built `deleteIntent` result with `dispatch.ready: true` and no verdict is
  dispatched with a token it minted
- **THEN** the row has `outcome: error`, `error_detail.code: DISPATCH_NOT_READY`,
  `posted_dispatch_ready: true`, `override_accepted: false` and `request_path: null`

#### Scenario: A refused override
- **WHEN** a result held with `AI_ONLY_UNCORROBORATED` is dispatched with `override: true`
- **THEN** the row has `outcome: rejected`, `error_detail.code: OVERRIDE_NOT_ALLOWED`,
  `override_accepted: false`, the posted `target_id` and `request_path: null`

#### Scenario: A replayed token
- **WHEN** a spent token is posted again
- **THEN** that call's row has `outcome: rejected` and `error_detail.code: TOKEN_ALREADY_USED`,
  and the row of the call that spent it has `outcome: dispatched`
