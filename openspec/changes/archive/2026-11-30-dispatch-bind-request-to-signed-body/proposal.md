## Why

`dispatchIntent` verifies a confirmation token against one object and then builds
the request it executes from another. The token is checked against the
`dispatch.confirmationBody` the caller posts back (`src/tools/dispatch-intent.ts:336-338`,
`:372`). The HTTP request is built by `dispatchOperation` from the posted
`operation.target` and `requestBody` (`dispatch-intent.ts:391-398`), and the
service that receives it (base URL and bearer token) from the posted
`operation.service` (`:287-292`). Nothing compares the two. The signed body does
carry everything the request needs (method, path, operation, request body and
target: `buildConfirmationBody`, `src/tools/operation-dispatcher.ts:38-60`), but
the executed request does not read it.

This was reproduced, not only read, with the HTTP layer stubbed (the new unit tests,
run against the code before this change):

- A token and confirmation body signed for `deleteIntent` on target A, posted with
  `operation.target` edited to B: the stub received `GET /intent/B` and
  `DELETE /intent/B`. The same for `replaceIntent`, `authorSpecDraft` and `deleteDraft`.
- The operation name edited (a token signed for `replaceIntent` posted as
  `deleteIntent`, or a token signed for a create posted as a delete): the edited
  operation ran. The token gate only asks whether the token verifies against the
  body that was posted beside it, not whether that body is the request.
- The request body edited, for a create or a conditional write: the edited body was
  sent.
- A `null` member added to the posted `requestBody` of a JSON merge patch
  (`authorSpecDraft`): sent as `{"description":"kept","name":null}`, which asks the
  server to delete `name`. The signature cannot see it, because the token is an
  HMAC over JSON text from which `null` members are dropped
  (`src/tools/confirmation-tokens.ts:23`).
- `operation.service` flipped between `ic-ms` and `id-ms`: the confirmed path was
  sent to the other service's base URL with the other service's bearer token.

The caller is an authenticated client, so this is not a bypass of authentication.
The defect is that a confirmation does not bind what runs: a client or agent that
confirms one action can perform another with the same token, and a confirmation
prompt that shows the signed body is not what is executed.

## What Changes

- After the token verifies, `dispatchIntent` builds the request from the **signed
  body**, not from the posted `operation.target`, `requestBody` or operation name.
  The signed body is first reduced to its canonical form, the parse of the exact JSON
  text the signature covers, so a member the signature does not see (a `null`) is not
  in it and is never sent.
- The posted `operation` name, `target` and `requestBody` must still describe the
  signed request: they are rebuilt into a confirmation body and compared with the
  signed one, ignoring key order and `null` members, which the signature ignores. A
  difference is refused with `status: "rejected"`, a new error code
  `CONFIRMATION_MISMATCH`, a message that names only which parts differ (`method`,
  `path`, `operation`, `requestBody`, `target`) and never a value, and no HTTP call.
- A last check before sending compares the built request's method, path and body with
  the signed body and refuses on a difference, so the invariant holds at the place
  the request leaves.
- One path builder: `buildConfirmationBody` and `dispatchOperation` fill a catalogue
  path with the same id, using the dispatcher's existing rule (first of `id`,
  `draftId`, `intentId`, `specId`). The request sent for an honest result does not
  change. The signed path changes only for a target that carries more than one id, or
  names the id under a label the path does not use, where it used to differ from the
  path that was dispatched.
- The service that receives the request, its base URL and its bearer token come from
  the catalogue entry of the operation, not from the posted `operation.service`; the
  dispatch audit row's `target_service` follows the same rule.
- **Behaviour change (no schema change).** A real write whose posted operation, target
  or body differs from what the token signed is now `rejected` with
  `CONFIRMATION_MISMATCH` instead of executing the posted request. A posted `null`
  member is no longer sent. A confirmation body that does not carry the target, method
  and path of the request (a hand-built one) now fails the comparison.
- No change to the token format or the signed text, the input or output schemas (the
  error code is a new value of an existing free-text field), the REST and MCP shapes,
  the prompts, `dryRun`, `override`, the readiness checks, the catalogue-class lookup
  that decides whether a token is needed, or reads.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `dispatch-confirmation-gate`: adds the requirement that a real write executes the
  request its confirmation token signed, that the signed path is the dispatched path,
  and that the destination service follows the catalogue; extends the requirement that
  dry-run, override and readiness are unchanged.

## Impact

- `src/tools/dispatch-intent.ts`: the verification block (`:368-385`) canonicalises
  the body, compares, and passes the signed operation, target and body to
  `dispatchOperation` (`:391-398`); a final check before `executeRequest` /
  `executeConditionalRequest` (`:448-453`); the service lookup (`:287`).
- `src/tools/operation-dispatcher.ts`: new helpers (`canonicalConfirmationBody`,
  `differingConfirmationParts`, `differingRequestParts`) and one shared path builder
  used by `buildConfirmationBody` and the four handlers.
- Not touched: `src/tools/intent-resolution.ts` (it only calls `buildConfirmationBody`
  and `signConfirmation`, `:4114-4119`), `src/tools/confirmation-tokens.ts`, the
  catalogue, the prompts.
- Callers: a client that passes `resolveIntent` output back unchanged sees no
  difference (tests pin the executed request for every write operation, three ways
  of posting it). A client that edits the posted request after confirmation is now
  refused. A token issued before this change still verifies and runs the request
  its body describes.
- Tests: two new unit files (`tests/unit/tools/dispatch-intent-signed-body.test.ts`,
  `tests/unit/tools/operation-dispatcher-signed-body.test.ts`); existing fixtures that
  sign a hand-built body without method, path or target are changed to sign what
  `resolveIntent` signs. No integration test is added or changed; the existing CI
  integration jobs are the regression evidence for the honest round trips.
- Out of scope: reads (nothing is signed); `override:true` minting a token for any
  body; token expiry or replay; per-caller authorization.
