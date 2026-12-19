## Purpose

Defines how `dispatchIntent` decides that a real dispatch needs a verified
confirmation token, so that the decision is made from the operation catalogue and
not from the class label the caller sends back. It covers only the confirmation
requirement, not the rest of `dispatchIntent`.

## ADDED Requirements

### Requirement: The confirmation requirement is derived from the operation catalogue
For a real (non-dry-run) dispatch, `dispatchIntent` SHALL decide whether a
verified confirmation token is required from the safety class that the operation
catalogue assigns to the operation named in the resolve result, and SHALL NOT use
the `operationClass` value carried in the resolve result for that decision. Only
an operation the catalogue classifies as `read` is exempt. An operation that the
catalogue does not contain, or whose catalogue class is not one of `create`,
`conditional`, `read` or `destructive`, SHALL NOT be exempt. The decision SHALL be
the same whether or not the readiness flag in the resolve result is set and
whether or not `override:true` was passed. A token SHALL be accepted only when it
verifies against the confirmation body; an unverified token SHALL NOT reach
request execution.

#### Scenario: A write labelled as a read is verified, create
- **WHEN** a real dispatch names a catalogue `create` operation, the resolve
  result's `operationClass` is `read`, `override:true` is passed, and the
  confirmation token is a non-empty string that was not signed by the server
- **THEN** the result has `status: "rejected"` and `error.code: "INVALID_TOKEN"`,
  and no request is sent to IC-MS or ID-MS

#### Scenario: A write labelled as a read is verified, conditional
- **WHEN** a real dispatch names a catalogue `conditional` operation with a
  target id, the resolve result's `operationClass` is `read`, and the
  confirmation token is a non-empty string that was not signed by the server
- **THEN** the result has `status: "rejected"` and `error.code: "INVALID_TOKEN"`,
  and no request is sent to IC-MS or ID-MS

#### Scenario: A write labelled as a read is verified, destructive
- **WHEN** a real dispatch names a catalogue `destructive` operation with a
  target id, the resolve result's `operationClass` is `read`, and the
  confirmation token is a non-empty string that was not signed by the server
- **THEN** the result has `status: "rejected"` and `error.code: "INVALID_TOKEN"`,
  and no request is sent to IC-MS or ID-MS

#### Scenario: A mislabelled write without a token enters the confirmation step
- **WHEN** a real dispatch with `override:true` names a catalogue write operation,
  the resolve result is not dispatch-ready, its `operationClass` is `read`, and no
  confirmation token is supplied
- **THEN** the result has `status: "needs_confirmation"`, carries a freshly signed
  confirmation token and the request that would be sent, and no request is sent
  to IC-MS or ID-MS

#### Scenario: A mislabelled write with a valid token dispatches exactly like the honest one
- **WHEN** a real dispatch names a catalogue write operation with the label
  `read` and supplies the token returned by the `needs_confirmation` step for the
  same operation, target and body
- **THEN** the dispatch proceeds and sends the same request it would send for the
  same input carrying the catalogue's own class

#### Scenario: An honestly labelled read needs no token
- **WHEN** a real dispatch names a catalogue `read` operation, the resolve result's
  `operationClass` is `read`, and no confirmation token is supplied
- **THEN** the read is dispatched and no confirmation token is demanded

#### Scenario: A read operation carrying a write-class label needs no token
- **WHEN** a real dispatch names a catalogue `read` operation and the resolve
  result's `operationClass` is a write class such as `create`
- **THEN** the read is dispatched without a confirmation token, because the class
  that governs the decision is the catalogue's

#### Scenario: An operation the catalogue does not contain is never exempt
- **WHEN** a real dispatch names an operation that is not in the catalogue and the
  resolve result's `operationClass` is `read`
- **THEN** the result is not `dispatched` and no request is sent to IC-MS or ID-MS

#### Scenario: An operation whose catalogue class is not a standard class is never exempt
- **WHEN** a real dispatch names an operation that the catalogue lists with a
  class other than `create`, `conditional`, `read` or `destructive` (for example a
  missing `x-safety-class`, which parses as `unknown`), the resolve result's
  `operationClass` is `read`, and the confirmation token is a non-empty string that
  was not signed by the server
- **THEN** the result has `status: "rejected"` and `error.code: "INVALID_TOKEN"`,
  because the confirmation requirement applies, and no request is sent to IC-MS or
  ID-MS

### Requirement: A class that disagrees with the catalogue is observable and never trusted
When the `operationClass` in a resolve result differs from the catalogue's class
for a catalogued operation (a missing `operationClass` counts as a difference),
`dispatchIntent` SHALL log one structured warning that records the operation name,
the supplied class in a bounded form, the catalogue class and the request
identifier. The bounded form is the supplied class itself when it is one of
`create`, `conditional`, `read`, `destructive` or `unknown`; the fixed marker
`invalid` when it is any other string or a value that is not a string; and the
fixed marker `absent` when none was supplied (undefined or null). The warning
SHALL NOT include the raw supplied value when it is not one of those classes (it is
free text chosen by the caller), the request body, the confirmation body or any
token. The mismatch alone SHALL NOT produce a new status or error code. For a
catalogued operation, the `operationClass` on a `needs_confirmation`
response SHALL be the catalogue's class. For an operation the catalogue does not
contain there is no catalogue class to report: a `needs_confirmation` response
SHALL echo the supplied class unchanged, and the dispatcher's own
`UNKNOWN_OPERATION` and `UNSUPPORTED_CLASS` outcomes keep echoing the supplied
class as they do today. In none of those places SHALL the supplied class influence
whether confirmation is required or which request is built.

#### Scenario: A mismatch is logged
- **WHEN** a dispatch names a catalogue `create` operation and the supplied
  `operationClass` is `read`
- **THEN** exactly one structured warning is logged that names the operation, the
  supplied class `read` (a recognised class, so logged as it is) and the catalogue
  class `create`, and it contains no token or request body

#### Scenario: A non-class label is logged as invalid
- **WHEN** a dispatch names a catalogue `create` operation and the supplied
  `operationClass` is not one of the recognised classes, for example a nonsense
  word, an oversized string, a multi-line string, a string that looks like a token,
  or a value that is not a string
- **THEN** exactly one structured warning is logged whose supplied class is
  `invalid`, the raw supplied value appears nowhere in the logged call, and the
  request is otherwise handled exactly as for any other mismatching label

#### Scenario: A missing class is logged as absent
- **WHEN** a real dispatch with `override:true` and no token names a catalogue
  write operation, the resolve result is not dispatch-ready, and the result carries
  no `operationClass`
- **THEN** the confirmation requirement still applies, so the result has
  `status: "needs_confirmation"` with a freshly signed confirmation token and no
  request is sent to IC-MS or ID-MS, its `operationClass` is the catalogue's class,
  and exactly one structured warning is logged whose supplied class is `absent`

#### Scenario: A consistent class is not logged
- **WHEN** a dispatch names a catalogue `create` operation and the supplied
  `operationClass` is `create`
- **THEN** no class-mismatch warning is logged

#### Scenario: The echoed class is the catalogue's for a catalogued operation
- **WHEN** a mislabelled write on a catalogued operation receives a
  `needs_confirmation` response
- **THEN** the response's `operationClass` is the catalogue's class for the
  operation, not the supplied `read`

#### Scenario: An uncatalogued operation echoes the supplied class unchanged
- **WHEN** a real dispatch with `override:true` and no token names an operation
  that is not in the catalogue, the resolve result is not dispatch-ready, and its
  `operationClass` is `read`
- **THEN** the result has `status: "needs_confirmation"`, its `operationClass` is
  the supplied `read` because no catalogue class exists, and no request is sent to
  IC-MS or ID-MS

### Requirement: Dry-run, override and readiness behaviour are unchanged
Deriving the confirmation requirement from the catalogue SHALL NOT change how
`dryRun`, `override` or the readiness flag behave. A dry-run SHALL still skip token
verification and send no request. `override:true` SHALL still be rejected for an
unresolvable (confidence 0.0) or ambiguous operation and SHALL still only bypass
the readiness check. A result that is not dispatch-ready SHALL still be refused
with `DISPATCH_NOT_READY` when `override` is not set.

#### Scenario: A mislabelled write in dry-run is previewed as before
- **WHEN** a dispatch with `dryRun:true` names a catalogue write operation labelled
  `read`
- **THEN** the result has `status: "dry_run"`, carries the request that would be
  sent, no token is verified and no request is sent to IC-MS or ID-MS

#### Scenario: Override rules still apply to a mislabelled write
- **WHEN** a dispatch with `override:true` names a catalogue write operation
  labelled `read` whose confidence is 0.0
- **THEN** the result has `status: "rejected"` and `error.code:
  "OVERRIDE_NOT_ALLOWED"`

#### Scenario: A not-ready mislabelled write without override is refused as before
- **WHEN** a dispatch without `override` names a catalogue write operation labelled
  `read` in a result that is not dispatch-ready
- **THEN** the result has `status: "error"` and `error.code: "DISPATCH_NOT_READY"`
